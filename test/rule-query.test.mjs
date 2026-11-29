/**
 * 规则邮箱查询码查看测试（node --experimental-sqlite test/rule-query.test.mjs）
 *
 * 覆盖：规则管理与规则邮箱关联（邮箱多选绑定规则，只用于查询码邮件查看）的执行链：
 *   启用状态 → 搜索范围 → 匹配判定（等值=条件全部满足 / 包含=任一满足，关键字包含）→ 显示数量
 *   → 显示方式（HTML/纯文本）→ 屏蔽清单（仅纯文本）→ 显示字符数（仅纯文本）
 * 另含：绑定增删改查（未绑定不参与、新建可带 rule_ids、删规则同步清理）、
 *   回归：规则邮箱 添加/移出/再加入 查询码不变；普通邮箱查询码页仍是旧查看方式。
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
  const code1 = j(r).rule_code; // 规则查询码（规则执行链查看）
  const code1all = j(r).code; // 普通查询码（全部邮箱旧查看方式）
  ok(!!code1 && !!code1all && code1 !== code1all, '新建规则邮箱自动生成双查询码（规则码 ≠ 普通码）');
  let mbRow = sqlite.prepare('SELECT id, rule, query_code, rule_query_code FROM mailboxes WHERE address = ?').get('rule1@example.com');
  r = await call(worker, env, '/api/mailboxes', {
    method: 'DELETE',
    body: { ids: [mbRow.id], unrule: true },
    headers: H(cookie),
  });
  ok(j(r).ok, '移出规则邮箱 ok');
  mbRow = sqlite.prepare('SELECT rule, query_code, rule_query_code FROM mailboxes WHERE address = ?').get('rule1@example.com');
  ok(mbRow.rule === 0 && mbRow.query_code === code1all && mbRow.rule_query_code === code1, '移出后 rule=0 且双查询码均不变');
  r = await call(worker, env, '/api/mailboxes', {
    method: 'POST',
    body: { address: 'rule1@example.com', rule: 1 },
    headers: H(cookie),
  });
  ok(j(r).adopted === true && j(r).code === code1all && j(r).rule_code === code1, '再加入规则邮箱沿用同一对查询码');

  // 第二个规则邮箱 + 一个普通邮箱（回归旧查看方式）
  r = await call(worker, env, '/api/mailboxes', {
    method: 'POST',
    body: { address: 'rule2@example.com', rule: 1 },
    headers: H(cookie),
  });
  const code2 = j(r).rule_code;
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
  seedMail(sqlite, 'rule2@example.com', 'f1@s.com', '关键词X', '2026-01-14T10:00:00.000Z');
  seedMail(sqlite, 'rule2@example.com', 'f2@s.com', '关键词Y', '2026-01-15T10:00:00.000Z');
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
  // 组合逻辑对照：同条件（发件人 f1@s.com + 正文 关键词Y），等值=全满足 / 包含=任一满足
  await addRule({ name: '与规则', sender: 'f1@s.com', body: '关键词Y', match_type: 'equal', search_scope: 10, show_count: 5 });
  await addRule({ name: '或规则', sender: 'f1@s.com', body: '关键词Y', match_type: 'contains', search_scope: 10, show_count: 5 });
  await addRule({ name: '未绑定规则', sender: 'a1@s.com', search_scope: 10 });

  // ===== 2.5) 邮箱 ↔ 规则绑定（可多选） =====
  const rl = j(await call(worker, env, '/api/rules', { headers: H(cookie) })).items;
  const rid = {};
  for (const it of rl) rid[it.name] = it.id;
  const mb1 = sqlite.prepare('SELECT id FROM mailboxes WHERE address = ?').get('rule1@example.com');
  const mb2 = sqlite.prepare('SELECT id FROM mailboxes WHERE address = ?').get('rule2@example.com');
  await call(worker, env, '/api/mailboxes/' + mb1.id, {
    method: 'PUT',
    body: { rule_ids: [rid['数量规则'], rid['范围规则'], rid['屏蔽规则'], rid['字符规则'], rid['停用规则'], rid['HTML规则'], rid['正文或']] },
    headers: H(cookie),
  });
  await call(worker, env, '/api/mailboxes/' + mb2.id, {
    method: 'PUT',
    body: { rule_ids: [rid['等值规则'], rid['与规则'], rid['或规则']] },
    headers: H(cookie),
  });
  // 列表返回关联规则（含名称），供「规则名称」列展示
  const mbList = j(await call(worker, env, '/api/mailboxes?scope=rule', { headers: H(cookie) })).items;
  const m1 = mbList.find((x) => x.address === 'rule1@example.com');
  ok(m1 && m1.rules.length === 7, '列表返回关联规则（7 条）');
  ok(!!(m1 && m1.rules.find((x) => x.name === '数量规则')), '关联规则带规则名称');
  // 新建时直接带 rule_ids；不带绑定 → 查询码页提示暂无关联规则
  r = await call(worker, env, '/api/mailboxes', {
    method: 'POST',
    body: { address: 'rule3@example.com', rule: 1, rule_ids: [rid['数量规则']] },
    headers: H(cookie),
  });
  const code3 = j(r).rule_code;
  const m3 = j(await call(worker, env, '/api/mailboxes?scope=rule&q=rule3', { headers: H(cookie) })).items[0];
  ok(m3.rules.length === 1 && m3.rules[0].name === '数量规则', '新建邮箱时绑定生效');
  r = await call(worker, env, '/api/mailboxes', { method: 'POST', body: { address: 'rule4@example.com', rule: 1 }, headers: H(cookie) });
  const code4 = j(r).rule_code;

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
  ok(!page1.includes('点击查看'), '旧查看方式（历史列表）对规则查询码已清除');
  // 双查询码互不干扰：同一邮箱的普通查询码仍走旧查看方式
  const page1all = (await call(worker, env, '/' + code1all)).body;
  ok(page1all.includes('点击查看'), '同一邮箱的普通查询码 → 旧查看方式（与规则码互不干扰）');
  ok(!page1.includes('未绑定规则'), '绑定：未关联的规则不参与查询码查看');
  const page3 = (await call(worker, env, '/' + code3)).body;
  ok(page3.includes('暂无匹配内容'), '有绑定但无匹配邮件 → 暂无匹配内容');
  const page4 = (await call(worker, env, '/' + code4)).body;
  ok(page4.includes('暂无关联规则'), '无绑定规则 → 提示暂无关联规则');

  // 范围规则独立验证：搜索范围 1 → 只圈定最近 1 封（F内容 封），E内容 封不进链
  ok(page1.includes('F内容') && !page1.includes('E内容'), '搜索范围：只看最近 X 封收件（范围外不参与匹配）');

  // ===== 4) 规则邮箱 2：匹配方式 等值 =====
  const page2 = (await call(worker, env, '/' + code2)).body;
  ok(page2.includes('等值规则') && page2.includes('精确一'), '等值（单条件）：关键字命中才通过');
  ok(!page2.includes('精确二'), '关键字 eq@s.com 不含于 eq2@s.com，不命中');
  ok(!page2.includes('与规则'), '等值：条件要全部满足（发件人对/正文不对的邮件不通过）');
  ok(page2.includes('或规则') && page2.includes('关键词X') && page2.includes('关键词Y'), '包含：任一条件满足即通过（发件人命中、正文命中的都展示）');

  // ===== 5) 回归：普通邮箱查询码页仍是旧查看方式 =====
  const pageAll = (await call(worker, env, '/' + codeAll)).body;
  ok(pageAll.includes('点击查看'), '普通邮箱：旧查看方式保留');

  // ===== 5.5) 绑定替换 + 删规则同步清理绑定 =====
  await addRule({ name: '待删规则', sender: 'eq@s.com', search_scope: 10 });
  const delId = j(await call(worker, env, '/api/rules?q=待删规则', { headers: H(cookie) })).items[0].id;
  await call(worker, env, '/api/mailboxes/' + mb2.id, {
    method: 'PUT',
    body: { rule_ids: [rid['等值规则'], delId] },
    headers: H(cookie),
  });
  let m2 = j(await call(worker, env, '/api/mailboxes?scope=rule&q=rule2', { headers: H(cookie) })).items[0];
  ok(m2.rules.length === 2, 'PUT rule_ids 覆盖式替换绑定');
  await call(worker, env, '/api/rules', { method: 'DELETE', body: { ids: [delId] }, headers: H(cookie) });
  m2 = j(await call(worker, env, '/api/mailboxes?scope=rule&q=rule2', { headers: H(cookie) })).items[0];
  ok(m2.rules.length === 1 && m2.rules[0].name === '等值规则', '删除规则后绑定同步清理');

  // ===== 5.7) 双码同库全局唯一：两列互查，不能有一样的 =====
  r = await call(worker, env, '/api/mailboxes', {
    method: 'POST',
    body: { address: 'clash1@example.com', rule: 1, rule_query_code: code1all },
    headers: H(cookie),
  });
  ok(r.status === 400, '规则查询码与已有普通查询码重复 → 拒绝');
  r = await call(worker, env, '/api/mailboxes', {
    method: 'POST',
    body: { address: 'clash1@example.com', query_code: code1 },
    headers: H(cookie),
  });
  ok(r.status === 400, '普通查询码与已有规则查询码重复 → 拒绝');
  r = await call(worker, env, '/api/mailboxes/' + mb1.id, {
    method: 'PUT',
    body: { rule_query_code: code1all },
    headers: H(cookie),
  });
  ok(r.status === 400, '规则查询码不能改成自己的普通查询码');
  r = await call(worker, env, '/api/mailboxes/' + mb1.id, {
    method: 'PUT',
    body: { query_code: code2 },
    headers: H(cookie),
  });
  ok(r.status === 400, '普通查询码不能改成别的规则查询码');
  r = await call(worker, env, '/api/mailboxes/' + mb1.id, {
    method: 'PUT',
    body: { query_code: code1all },
    headers: H(cookie),
  });
  ok(j(r).ok === true, '改成自己原查询码不算冲突');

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
