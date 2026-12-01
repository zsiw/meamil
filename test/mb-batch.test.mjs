/**
 * 全部邮箱 · 批量添加/导出 往返测试（node --experimental-sqlite test/mb-batch.test.mjs）
 *
 * 覆盖：parseBatchLines（与「导出」格式互逆：5 列、自定义分隔符、- 空值、
 *       旧「邮箱---查询码」/Tab 两列兼容、回退策略）；
 *       /api/mailboxes 批量添加每行 status / rule_ids（缺省回退弹窗全局默认值）。
 * 零依赖（仅 Node 内置 node:sqlite），退出码 0 = 通过。
 */
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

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
  if (!same) console.error('❌ ' + name + '  期望 ' + JSON.stringify(expect) + ' 实际 ' + JSON.stringify(actual));
  ok(same, name);
}

function makeD1(db) {
  function wrap(sql, args) {
    return {
      bind(...more) {
        // 与真实 D1 语义一致：bind() 返回只带「本次参数」的新语句，不累积
        return wrap(sql, more);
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
  const resp = await worker.fetch(new Request(BASE + path, init), env, {});
  const text = await resp.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch (e) {
    data = text;
  }
  return { status: resp.status, body: data };
}
const H = (cookie) => ({ cookie });

/* 从 src/admin.js 原样抽出解析函数（与 recv-api.test.mjs 同款手法，避免手抄走样） */
function loadParser() {
  const src = readFileSync(new URL('../src/admin.js', import.meta.url), 'utf8');
  const code = src.slice(src.indexOf('function dashEmpty'), src.indexOf('/* 批量区分隔符'));
  return new Function(code + '; return parseBatchLines;')();
}

async function main() {
  const parseBatchLines = loadParser();

  /* ---------- 1) 解析：导出 5 列 ↔ 批量添加 互逆 ---------- */
  let items = parseBatchLines(
    'a1@ex.com\tCODEAAAA1111\t启用\t规则A|规则B\t2026-11-29T20:35:06.000Z',
    '\t'
  );
  eq(items.length, 1, '导出格式解析出行数');
  eq(items[0].address, 'a1@ex.com', '列1 邮箱地址');
  eq(items[0].query_code, 'CODEAAAA1111', '列2 查询码');
  eq(items[0].status, 1, '列3 状态 启用→1');
  eq(items[0].rule_names, ['规则A', '规则B'], '列4 规则名称按 | 拆分');
  eq(items[0].created_at, '2026-11-29T20:35:06.000Z', '列5 添加时间原样保留');

  items = parseBatchLines('b@ex.com\t-\t停用\t-\t-', '\t');
  eq(items[0].query_code, '', '查询码 - 视为空（自动生码）');
  eq(items[0].status, 0, '状态 停用→0');
  eq(items[0].rule_names, [], '规则名称 - 视为空数组（不绑定）');
  eq(items[0].created_at, undefined, '添加时间 - 视为空（取导入时间）');

  /* ---------- 2) 自定义分隔符 ---------- */
  items = parseBatchLines('c@ex.com;CODE999999;启用;-;', ';');
  eq(items[0].query_code, 'CODE999999', '自定义分隔符（分号）拆列');
  eq(items[0].status, 1, '自定义分隔符下状态解析');

  /* ---------- 3) 兼容旧写法 ---------- */
  items = parseBatchLines('d@ex.com---CODE888888', '\t');
  eq([items[0].address, items[0].query_code], ['d@ex.com', 'CODE888888'], '旧「邮箱---查询码」写法兼容');
  eq([items[0].status, items[0].rule_names], [undefined, undefined], '旧 2 列写法不带状态/规则 → 用弹窗默认值');

  items = parseBatchLines('e@ex.com\tCODE777777', '\t');
  eq([items[0].address, items[0].query_code], ['e@ex.com', 'CODE777777'], 'Tab 两列写法兼容');
  eq(items[0].rule_names, undefined, 'Tab 两列 → 规则用弹窗默认值');

  items = parseBatchLines('f@ex.com,CODE666666', ',');
  eq([items[0].address, items[0].query_code], ['f@ex.com', 'CODE666666'], '逗号分隔符拆列');

  items = parseBatchLines('g@ex.com\tCODE555555\t启用\t-', ','); // 选了逗号但行里是 Tab
  eq(items[0].query_code, 'CODE555555', '行里无所选分隔符时回退 Tab');

  /* ---------- 4) 批量添加 API：每行 status / rule_ids ---------- */
  const worker = await freshWorker();
  const { sqlite, env } = mkEnv();
  await call(worker, env, '/api/me'); // 触发建表
  sqlite.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('captcha','0')").run();
  sqlite.prepare("INSERT INTO domains (domain, status, created_at) VALUES ('ex.com', 1, '2026-01-01T00:00:00.000Z')").run();
  const login = await call(worker, env, '/api/login', {
    method: 'POST',
    body: { username: 'admin', password: '123456' },
  });
  const cookie = 'meamil_session=' + login.body.token;

  await call(worker, env, '/api/rules', {
    method: 'POST', headers: H(cookie), body: { name: '规则A', sender: 'a@b.com' },
  });
  await call(worker, env, '/api/rules', {
    method: 'POST', headers: H(cookie), body: { name: '规则B', sender: 'c@d.com' },
  });
  const rl = await call(worker, env, '/api/rules', { headers: H(cookie) });
  const byName = {};
  for (const it of (rl.body.items || [])) byName[it.name] = it.id;
  const idA = byName['规则A'], idB = byName['规则B'];
  ok(idA > 0 && idB > 0, '准备规则 A/B');

  const batch = await call(worker, env, '/api/mailboxes', {
    method: 'POST',
    headers: H(cookie),
    body: {
      status: 1,
      rule_ids: [idB],
      items: [
        { address: 'a1@ex.com', query_code: 'CODEAAAA1111', status: 0, rule_ids: [idA], created_at: '2020-01-02 03:04:05' }, // 行内自带
        { address: 'a2@ex.com', query_code: 'CODEBBBB2222' }, // 缺省 → 全局默认 + 导入时间
        { address: 'a3@ex.com', query_code: 'CODECCCC3333', status: 0, rule_ids: [], created_at: '-' }, // 明确不绑规则，时间取导入时间
      ],
    },
  });
  eq(batch.body.added, 3, '批量添加成功 3 个');

  const rows = sqlite.prepare('SELECT address, status, query_code, created_at FROM mailboxes ORDER BY address').all();
  eq(rows.map((r) => r.status), [0, 1, 0], '每行状态：行内覆盖/缺省用全局/行内覆盖');
  eq(rows.map((r) => r.query_code), ['CODEAAAA1111', 'CODEBBBB2222', 'CODECCCC3333'], '查询码按行写入');
  eq(rows[0].created_at, '2020-01-02T03:04:05.000Z', '添加时间：填写则保留原时间（归一化为 UTC ISO）');
  ok(Date.now() - Date.parse(rows[1].created_at) < 60000, '添加时间：未填则取导入时间');
  ok(Date.now() - Date.parse(rows[2].created_at) < 60000, '添加时间：- 同样取导入时间');

  const links = sqlite
    .prepare('SELECT m.address, mr.rule_id FROM mailbox_rules mr JOIN mailboxes m ON m.id = mr.mailbox_id ORDER BY m.address, mr.rule_id')
    .all();
  eq(
    links.map((r) => r.address + ':' + r.rule_id),
    ['a1@ex.com:' + idA, 'a2@ex.com:' + idB],
    '规则绑定：行内覆盖 / 缺省用全局 / 明确空数组不绑定'
  );

  // 仅日期的添加时间：按当天 00:00 UTC 保留
  const b2 = await call(worker, env, '/api/mailboxes', {
    method: 'POST',
    headers: H(cookie),
    body: { items: [{ address: 'd1@ex.com', query_code: 'CODE999999', created_at: '2021-03-04' }] },
  });
  eq(b2.body.added, 1, '仅日期批量添加成功');
  const t2 = sqlite.prepare("SELECT created_at FROM mailboxes WHERE address='d1@ex.com'").get().created_at;
  eq(t2, '2021-03-04T00:00:00.000Z', '仅日期 2021-03-04 → 按当天 00:00 UTC 保留');

  console.log('通过 ' + passed + ' 项断言' + (failures.length ? '，失败 ' + failures.length + ' 项' : '，全部通过 ✅'));
  if (failures.length) process.exit(1);
}

main().catch((e) => {
  console.error('❌ 测试执行异常：', e);
  process.exit(1);
});
