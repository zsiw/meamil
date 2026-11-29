/**
 * 规则邮箱查询码查看测试（node --experimental-sqlite test/rule-query.test.mjs）
 *
 * 覆盖：规则管理与规则邮箱关联（只用于查询码邮件查看）的执行链：
 *   启用状态 → 搜索范围 → 匹配判定（发件人∧收件人∧正文，匹配方式）→ 显示数量
 *   → 显示方式（HTML/纯文本）→ 屏蔽清单（仅纯文本）→ 显示字符数（仅纯文本）
 * 另含回归：规则邮箱 添加/移出/再加入 查询码不变；普通邮箱查询码页仍是旧查看方式。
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

function makeD1(db) {
  function wrap(sql, args) {
    return {
      bind(...more) {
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
  const resp = await worker.fetch(new Request(BASE + path, init), env, {});
  return { status: resp.status, body: await resp.text() };
}
const H = (cookie) => ({ cookie });
const j = (r) => JSON.parse(r.body);

function seedMail(sqlite, to, from, text, at, html) {
  sqlite
    .prepare(
      'INSERT INTO emails (mailbox, from_name, from_addr, to_addr, subject, preview, body_html, body_text, received_at) VALUES (?,?,?,?,?,?,?,?,?)'
    )
    .run(to, '', from, to, '', '', html || '', text || '', at);
}

async function main() {
  const worker = await freshWorker();
  const { sqlite, env } = mkEnv();
  await call(worker, env, '/api/me'); // 触发建表
  sqlite.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('captcha','0')").run();
  const login = await call(worker, env, '/api/login', {
    method: 'POST',
    body: { username: 'admin', password: '123456' },
  });
  const cookie = 'meamil_session=' + j(login).token;
  await call(worker, env, '/api/domains', { method: 'POST', body: { domains: ['example.com'] }, headers: H(cookie) });

  // ===== 0) 回归：规则邮箱 添加 / 移出 / 再加入，查询码不变 =====
  let r = await call(worker, env, '/api/mailboxes', {
    method: 'POST',
    body: { address: 'rule1@example.com', rule: 1 },
    headers: H(cookie),
  });
  const code1 = j(r).code;
  ok(!!code1, '新建规则邮箱生成查询码');
  let mbRow = sqlite.prepare('SELECT id, rule, query_code FROM mailboxes WHERE address = ?').get('rule1@example.com');
  r = await call(worker, env, '/api/mailboxes', {
    method: 'DELETE',
    body: { ids: [mbRow.id], unrule: true },
    headers: H(cookie),
  });
  ok(j(r).ok, '移出规则邮箱 ok');
  mbRow = sqlite.prepare('SELECT rule, query_code FROM mailboxes WHERE address = ?').get('rule1@example.com');
  ok(mbRow.rule === 0 && mbRow.query_code === code1, '移出后 rule=0 且查询码不变');
  r = await call(worker, env, '/api/mailboxes', {
    method: 'POST',
    body: { address: 'rule1@example.com', rule: 1 },
    headers: H(cookie),
  });
  ok(j(r).adopted === true && j(r).code === code1, '再加入规则邮箱沿用同一查询码');

  // 第二个规则邮箱 + 一个普通邮箱（回归旧查看方式）
  r = await call(worker, env, '/api/mailboxes', {
    method: 'POST',
    body: { address: 'rule2@example.com', rule: 1 },
    headers: H(cookie),
  });
  const code2 = j(r).code;
  r = await call(worker, env, '/api/mailboxes', {
    method: 'POST',
    body: { address: 'all1@example.com' },
    headers: H(cookie),
  });
  const codeAll = j(r).code;

  // ===== 1) 造邮件（规则邮箱收件箱） =====
  seedMail(sqlite, 'rule1@example.com', 'a1@s.com', '屏蔽测试开始\n广告:垃圾内容END尾巴', '2026-01-01T10:00:00.000Z');
  seedMail(sqlite, 'rule1@example.com', 'b1@s.com', 'B内容', '2026-01-02T10:00:00.000Z');
  seedMail(sqlite, 'rule1@example.com', 'b1@s.com', 'C内容', '2026-01-03T10:00:00.000Z');
  seedMail(sqlite, 'rule1@example.com', 'b1@s.com', 'D内容', '2026-01-04T10:00:00.000Z');
  seedMail(sqlite, 'rule1@example.com', 'a2@s.com', '一二三四五六七八九十', '2026-01-05T10:00:00.000Z');
  seedMail(sqlite, 'rule1@example.com', 'a3@s.com', '', '2026-01-06T10:00:00.000Z', '<h1>标题页</h1>');
  seedMail(sqlite, 'rule1@example.com', 'c1@s.com', '这封包含验证字眼', '2026-01-07T10:00:00.000Z');
  seedMail(sqlite, 'rule1@example.com', 'c1@s.com', '这封无关紧要', '2026-01-08T10:00:00.000Z');
  seedMail(sqlite, 'rule2@example.com', 'eq@s.com', '精确一', '2026-01-09T10:00:00.000Z');
  seedMail(sqlite, 'rule2@example.com', 'eq2@s.com', '精确二', '2026-01-10T10:00:00.000Z');
  seedMail(sqlite, 'all1@example.com', 'x@s.com', '普通邮箱内容', '2026-01-11T10:00:00.000Z');
  seedMail(sqlite, 'rule1@example.com', 'd1@s.com', 'E内容', '2026-01-12T10:00:00.000Z');
  seedMail(sqlite, 'rule1@example.com', 'd1@s.com', 'F内容', '2026-01-13T10:00:00.000Z');

  // ===== 2) 建规则（各自触发链路里的一环） =====
  const addRule = (body) =>
    call(worker, env, '/api/rules', { method: 'POST', body, headers: H(cookie) });
  await addRule({ name: '数量规则', sender: 'b1@s.com', search_scope: 10, show_count: 2 });
  await addRule({ name: '范围规则', sender: 'd1@s.com', search_scope: 1, show_count: 5 });
  await addRule({ name: '屏蔽规则', sender: 'a1@s.com', search_scope: 10, show_count: 5, block_list: [{ start: '广告:', end: 'END' }] });
  await addRule({ name: '字符规则', sender: 'a2@s.com', search_scope: 10, show_count: 1, show_chars: 4 });
  await addRule({ name: '停用规则', sender: 'b1@s.com', status: 0 });
  await addRule({ name: 'HTML规则', sender: 'a3@s.com', search_scope: 10, show_mode: 'html' });
  await addRule({ name: '正文或', body: '激活|验证', search_scope: 10, show_count: 5 });
  await addRule({ name: '等值规则', sender: 'eq@s.com', match_type: 'equal', search_scope: 10, show_count: 5 });

  // ===== 3) 规则邮箱查询码页：规则执行链 =====
  const page1 = (await call(worker, env, '/' + code1)).body;
  ok(page1.includes('数量规则') && page1.includes('范围规则') && page1.includes('屏蔽规则'), '启用规则按名渲染');
  ok(page1.includes('字符规则') && page1.includes('HTML规则') && page1.includes('正文或'), '启用规则按名渲染（续）');
  ok(!page1.includes('停用规则'), '启用状态：停用规则整条链不跑');
  ok(page1.includes('D内容') && page1.includes('C内容') && !page1.includes('B内容'), '显示数量：命中里只取最新 2 封（新→旧）');
  ok(!page1.includes('普通邮箱内容') && !page1.includes('精确'), '匹配判定：不匹配的邮件不展示');
  ok(!page1.includes('垃圾内容') && page1.includes('尾巴'), '屏蔽清单：开始→结尾整段删除（含标记）');
  ok(page1.includes('一二三四') && !page1.includes('五六七八九十'), '显示字符数：纯文本截断到 4 字符');
  ok(page1.includes('iframe') && page1.includes('标题页'), '显示方式：HTML 邮件走 iframe 渲染');
  ok(page1.includes('这封包含验证字眼') && !page1.includes('这封无关紧要'), '匹配判定：正文多关键词 | 为或');
  ok(!page1.includes('点击查看'), '旧查看方式（历史列表）对规则邮箱已清除');

  // 范围规则独立验证：搜索范围 1 → 只圈定最近 1 封（F内容 封），E内容 封不进链
  ok(page1.includes('F内容') && !page1.includes('E内容'), '搜索范围：只看最近 X 封收件（范围外不参与匹配）');

  // ===== 4) 规则邮箱 2：匹配方式 等值 =====
  const page2 = (await call(worker, env, '/' + code2)).body;
  ok(page2.includes('等值规则') && page2.includes('精确一'), '等值：from_addr 全等命中');
  ok(!page2.includes('精确二'), '等值：eq2@s.com 不全等，不命中');

  // ===== 5) 回归：普通邮箱查询码页仍是旧查看方式 =====
  const pageAll = (await call(worker, env, '/' + codeAll)).body;
  ok(pageAll.includes('点击查看'), '普通邮箱：旧查看方式保留');

  // ===== 6) 查询码不存在 =====
  const miss = await call(worker, env, '/no-such-code-xx');
  ok(miss.status === 404 && miss.body.includes('查询码不存在'), '无效查询码 404');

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
