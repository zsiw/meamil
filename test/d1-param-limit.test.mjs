/**
 * D1 绑定参数上限回归测试（node --experimental-sqlite test/d1-param-limit.test.mjs）
 *
 * Cloudflare D1 官方限制：**单条查询最多 100 个绑定参数**。凡是把 id 列表拼进
 * IN (...) 的地方，一次传超过 100 个就会抛 "too many SQL variables"，整个请求 500。
 *
 * 本文件在测试用的 D1 适配层上加上同样限制，确保：
 *   1. /api/mailboxes 在邮箱数 > 100 时仍能正常返回（attachMailboxRules 分批查绑定）
 *   2. 各批量删除接口在 id 数 > 100 时仍能正常执行
 * 零依赖（仅 Node 内置 node:sqlite），退出码 0 = 通过。
 */
import { DatabaseSync } from 'node:sqlite';

let freshSeq = 0;
async function freshWorker() {
  freshSeq++;
  const url = new URL('../worker.js?fresh=' + freshSeq, import.meta.url);
  return (await import(url.href)).default;
}

let passed = 0;
const failures = [];
function ok(cond, name) {
  if (cond) passed++;
  else {
    failures.push(name);
    console.error('❌ ' + name);
  }
}
function eq(actual, expect, name) {
  const same = JSON.stringify(actual) === JSON.stringify(expect);
  ok(same, name + (same ? '' : '  期望 ' + JSON.stringify(expect) + ' 实际 ' + JSON.stringify(actual)));
}

/* D1 上限：单条查询最多 100 个绑定参数（Cloudflare 官方 limits） */
const D1_MAX_PARAMS = 100;

function makeD1(db) {
  function wrap(sql, args) {
    return {
      bind(...more) {
        const total = args.length + more.length;
        if (total > D1_MAX_PARAMS) {
          const e = new Error('D1: too many SQL variables (bound ' + total + ' > ' + D1_MAX_PARAMS + ')');
          e.sql = sql;
          throw e;
        }
        return wrap(sql, args.concat(more));
      },
      async first() {
        const r = db.prepare(sql).get(...args);
        return r === undefined ? null : r;
      },
      async all() {
        return { results: db.prepare(sql).all(...args), success: true };
      },
      async run() {
        db.prepare(sql).run(...args);
        return { success: true };
      },
    };
  }
  return {
    prepare: (sql) => wrap(sql, []),
    async batch(stmts) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
  };
}

function mkEnv() {
  const sqlite = new DatabaseSync(':memory:');
  return { sqlite, env: { db: makeD1(sqlite) } };
}

const BASE = 'https://meamil.test';
async function call(worker, env, path, opts = {}) {
  const init = { method: opts.method || 'GET', headers: opts.headers || {} };
  if (opts.body !== undefined) {
    init.body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
    init.headers['content-type'] = 'application/json';
  }
  try {
    const resp = await worker.fetch(new Request(BASE + path, init), env, {});
    return { status: resp.status, body: await resp.text() };
  } catch (e) {
    return { status: 500, body: 'THROWN: ' + e.message, _err: e };
  }
}
const H = (cookie) => ({ cookie });
const j = (r) => JSON.parse(r.body);

async function main() {
  const worker = await freshWorker();
  const { sqlite, env } = mkEnv();
  await call(worker, env, '/api/me');
  sqlite.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('captcha','0')").run();
  const login = await call(worker, env, '/api/login', {
    method: 'POST',
    body: { username: 'admin', password: '123456' },
  });
  const cookie = 'meamil' + '_session=' + j(login).token;
  await call(worker, env, '/api/domains', { method: 'POST', body: { domains: ['example.com'] }, headers: H(cookie) });

  // ===== 1) 邮箱数远超 100：/api/mailboxes 不能 500 =====
  const N = 150;
  const ins = sqlite.prepare('INSERT INTO mailboxes (address,status,created_at,query_code) VALUES (?,?,?,?)');
  for (let i = 0; i < N; i++) {
    ins.run('mb' + i + '@example.com', 1, '2026-01-01T00:00:00.000Z', 'C' + String(i).padStart(19, '0'));
  }
  // 给其中 5 个绑规则（验证分批后 rules 仍正确挂载）
  let r = await call(worker, env, '/api/rules', { method: 'POST', body: { name: 'R1', sender: 'a@b.com' }, headers: H(cookie) });
  const rid = j(r).id || j(await call(worker, env, '/api/rules', { headers: H(cookie) })).items[0].id;
  for (let i = 0; i < 5; i++) {
    const row = sqlite.prepare('SELECT id FROM mailboxes WHERE address = ?').get('mb' + i + '@example.com');
    await call(worker, env, '/api/mailboxes/' + row.id, { method: 'PUT', body: { rule_ids: [rid] }, headers: H(cookie) });
  }

  r = await call(worker, env, '/api/mailboxes?q=&status=', { headers: H(cookie) });
  ok(r.status === 200, '邮箱 ' + N + ' 个时 /api/mailboxes 不 500（实际 ' + r.status + (r._err ? ' · ' + r._err.message : '') + '）');
  const items = j(r).items || [];
  eq(items.length, N, '返回全部 ' + N + ' 个邮箱');
  const withRules = items.filter((x) => Array.isArray(x.rules) && x.rules.length === 1 && x.rules[0].name === 'R1');
  eq(withRules.length, 5, '分批查询后 rules 仍正确挂载（5 个绑了 R1）');

  // ===== 2) 批量删除 id > 100 =====
  // 邮箱
  const mbIds = sqlite.prepare('SELECT id FROM mailboxes').all().map((x) => x.id);
  r = await call(worker, env, '/api/mailboxes', { method: 'DELETE', body: { ids: mbIds }, headers: H(cookie) });
  ok(r.status === 200 && !r._err, '批量删除 ' + mbIds.length + ' 个邮箱不 500（实际 ' + r.status + '）');
  eq(sqlite.prepare('SELECT COUNT(*) c FROM mailboxes').get().c, 0, '邮箱已全部删除');

  // 邮件
  const insMail = sqlite.prepare('INSERT INTO emails (mailbox,from_addr,to_addr,subject,body_text,received_at) VALUES (?,?,?,?,?,?)');
  for (let i = 0; i < 130; i++) insMail.run('x@example.com', 'a@b.com', 'x@example.com', 's' + i, 't', '2026-01-01T00:00:00.000Z');
  const mailIds = sqlite.prepare('SELECT id FROM emails').all().map((x) => x.id);
  r = await call(worker, env, '/api/emails', { method: 'DELETE', body: { ids: mailIds }, headers: H(cookie) });
  ok(r.status === 200 && !r._err, '批量删除 ' + mailIds.length + ' 封邮件不 500（实际 ' + r.status + '）');
  eq(sqlite.prepare('SELECT COUNT(*) c FROM emails').get().c, 0, '邮件已全部删除');

  // 规则
  const insRule = sqlite.prepare("INSERT INTO rules (name,sender,status,created_at) VALUES ('r'||?,?,1,?)");
  for (let i = 0; i < 120; i++) insRule.run(i, 'a@b.com', '2026-01-01T00:00:00.000Z');
  const ruleIds = sqlite.prepare('SELECT id FROM rules').all().map((x) => x.id);
  r = await call(worker, env, '/api/rules', { method: 'DELETE', body: { ids: ruleIds }, headers: H(cookie) });
  ok(r.status === 200 && !r._err, '批量删除 ' + ruleIds.length + ' 条规则不 500（实际 ' + r.status + '）');
  eq(sqlite.prepare('SELECT COUNT(*) c FROM rules').get().c, 0, '规则已全部删除');

  console.log('通过 ' + passed + ' 项断言，全部通过 ✅');
  if (failures.length) {
    console.error('失败 ' + failures.length + ' 项');
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
