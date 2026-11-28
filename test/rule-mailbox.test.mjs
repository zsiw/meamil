/**
 * 「规则邮箱」单向包含规则测试（node --experimental-sqlite test/rule-mailbox.test.mjs）
 *
 * 核心不变式：
 *   1. 规则邮箱 ⊆ 全部邮箱：在「规则邮箱」页新建的邮箱，必须同时出现在「全部邮箱」
 *   2. 全部邮箱 ⊄ 规则邮箱：在「全部邮箱」页新建的邮箱，绝不能出现在「规则邮箱」
 *   3. 旧库（schema_ver=3）升级后自动补 rule 列，存量数据落在全部邮箱侧
 *
 * 零依赖（仅 Node 内置 node:sqlite），退出码 0 = 通过。
 */
import { DatabaseSync } from 'node:sqlite';

/* worker.js 里有一个模块级 dbReady 缓存（ensureDB 只初始化一次，Worker 单库场景正确），
   所以每个场景必须拿一份全新的模块实例，否则第二个内存库永远轮不到 initDB。
   带 query 的动态 import 会被 Node 当成独立模块实例。 */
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
  else { failures.push(name); console.error('❌ ' + name); }
}
function eq(actual, expect, name) {
  const same = JSON.stringify(actual) === JSON.stringify(expect);
  if (!same) console.error('❌ ' + name + '  期望 ' + JSON.stringify(expect) + ' 实际 ' + JSON.stringify(actual));
  ok(same, name);
}

/* node:sqlite → D1 接口适配（与 test/recv-api.test.mjs 同一套） */
function makeD1(db) {
  function wrap(sql, args) {
    return {
      bind(...more) { return wrap(sql, args.concat(more)); },
      async first() { const r = db.prepare(sql).get(...args); return r === undefined ? null : r; },
      async all() { return { results: db.prepare(sql).all(...args), success: true }; },
      async run() { db.prepare(sql).run(...args); return { success: true }; },
    };
  }
  return {
    prepare: (sql) => wrap(sql, []),
    async batch(stmts) { const out = []; for (const s of stmts) out.push(await s.run()); return out; },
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
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }
  return { status: resp.status, body: data };
}

/* 建好一个已登录、已加域名 example.com 的环境 */
async function mkReady() {
  const worker = await freshWorker();
  const { sqlite, env } = mkEnv();
  await call(worker, env, '/api/me');                 // 触发建表 + 迁移
  sqlite.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('captcha','0')").run();
  const login = await call(worker, env, '/api/login', { method: 'POST', body: { username: 'admin', password: '123456' } });
  const cookie = 'meamil_session=' + login.body.token;
  await call(worker, env, '/api/domains', { method: 'POST', body: { domains: ['example.com'] }, headers: { cookie } });
  return { sqlite, env, cookie, worker };
}

const H = (cookie) => ({ cookie });
const addr = (r) => (r.body.items || []).map((x) => x.address).sort();

/* ========== 场景 1：全新库，迁移应带出 rule 列 ========== */
{
  const { sqlite, env, cookie, worker } = await mkReady();
  const cols = sqlite.prepare('PRAGMA table_info(mailboxes)').all().map((c) => c.name);
  ok(cols.includes('rule'), '全新库：mailboxes 表含 rule 列');

  // 规则邮箱页新建 → rule=1
  await call(worker, env, '/api/mailboxes', { method: 'POST', body: { address: 'rule1@example.com', rule: 1 }, headers: H(cookie) });
  // 全部邮箱页新建 → rule=0
  await call(worker, env, '/api/mailboxes', { method: 'POST', body: { address: 'all1@example.com', rule: 0 }, headers: H(cookie) });
  // 全部邮箱页新建但不传 rule（旧前端/接口调用方）→ 默认 0
  await call(worker, env, '/api/mailboxes', { method: 'POST', body: { address: 'all2@example.com' }, headers: H(cookie) });

  const all = await call(worker, env, '/api/mailboxes', { headers: H(cookie) });
  const rule = await call(worker, env, '/api/mailboxes?scope=rule', { headers: H(cookie) });

  // 不变式 1：规则邮箱 ⊆ 全部邮箱
  ok(addr(all).includes('rule1@example.com'), '不变式1：规则邮箱出现在「全部邮箱」');
  // 不变式 2：全部邮箱 ⊄ 规则邮箱
  ok(!addr(rule).includes('all1@example.com'), '不变式2：普通邮箱不出现在「规则邮箱」');
  ok(!addr(rule).includes('all2@example.com'), '不变式2：未传 rule 的邮箱不出现在「规则邮箱」（默认 0）');
  eq(addr(rule), ['rule1@example.com'], '「规则邮箱」只含 rule=1 的邮箱');
  eq(addr(all), ['all1@example.com', 'all2@example.com', 'rule1@example.com'], '「全部邮箱」含全部三个');

  // scope=rule 不影响 q / status 过滤（叠加生效）
  const filtered = await call(worker, env, '/api/mailboxes?scope=rule&q=all1', { headers: H(cookie) });
  eq(addr(filtered), [], 'scope=rule 与 q 叠加：搜索普通邮箱在规则页查不到');

  console.log('  场景1（全新库）通过 ' + passed + ' 项');
}

/* ========== 场景 2：批量添加 / 随机生成 也遵循单向规则 ========== */
{
  const { env, cookie, worker } = await mkReady();
  await call(worker, env, '/api/mailboxes', {
    method: 'POST',
    body: { items: [{ address: 'batch-rule@example.com' }, { address: 'batch-all@example.com' }], status: 1, rule: 1 },
    headers: H(cookie),
  });
  // 批量同一次提交共用一个 rule：两个都应是规则邮箱
  const r1 = await call(worker, env, '/api/mailboxes?scope=rule', { headers: H(cookie) });
  eq(addr(r1), ['batch-all@example.com', 'batch-rule@example.com'], '批量添加：rule=1 时整批都进规则邮箱');

  await call(worker, env, '/api/mailboxes/random-generate', {
    method: 'POST',
    body: { domains: ['example.com'], count: 3, prefixLenMin: 6, prefixLenMax: 6, prefixType: 'digits', domainMode: 'round', codePrefix: '', status: 1, rule: 1 },
    headers: H(cookie),
  });
  const r2 = await call(worker, env, '/api/mailboxes?scope=rule', { headers: H(cookie) });
  const all2 = await call(worker, env, '/api/mailboxes', { headers: H(cookie) });
  eq(r2.body.items.length, 5, '随机生成：rule=1 的 3 个全部进入规则邮箱（原 2 + 3）');
  eq(all2.body.items.length, 5, '随机生成：同一批也出现在全部邮箱（单向包含）');

  await call(worker, env, '/api/mailboxes/random-generate', {
    method: 'POST',
    body: { domains: ['example.com'], count: 2, prefixLenMin: 6, prefixLenMax: 6, prefixType: 'digits', domainMode: 'round', codePrefix: '', status: 1, rule: 0 },
    headers: H(cookie),
  });
  const r3 = await call(worker, env, '/api/mailboxes?scope=rule', { headers: H(cookie) });
  const all3 = await call(worker, env, '/api/mailboxes', { headers: H(cookie) });
  eq(r3.body.items.length, 5, '随机生成：rule=0 的 2 个不进规则邮箱');
  eq(all3.body.items.length, 7, '随机生成：rule=0 的 2 个只进全部邮箱');
}

/* ========== 场景 3：旧库升级（schema_ver=3，无 rule 列） ========== */
{
  const sqlite = new DatabaseSync(':memory:');
  // 手工搭一个「旧版本」库：mailboxes 无 rule 列，schema_ver=3
  sqlite.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE mailboxes (id INTEGER PRIMARY KEY AUTOINCREMENT, address TEXT UNIQUE NOT NULL, status INTEGER DEFAULT 1, created_at TEXT, query_code TEXT);
    INSERT INTO mailboxes (address, status, created_at, query_code) VALUES ('legacy@example.com', 1, '2026-01-01T00:00:00.000Z', 'LEGACYCODE00000000AA');
    INSERT INTO settings (key, value) VALUES ('schema_ver', '3');
    INSERT INTO settings (key, value) VALUES ('username', 'admin');
    INSERT INTO settings (key, value) VALUES ('password', 'x');
    INSERT INTO settings (key, value) VALUES ('secret', 'x');
    INSERT INTO settings (key, value) VALUES ('captcha', '0');
    INSERT INTO settings (key, value) VALUES ('mailTime', 'original');
    CREATE TABLE domains (id INTEGER PRIMARY KEY AUTOINCREMENT, domain TEXT UNIQUE NOT NULL, status INTEGER DEFAULT 1, created_at TEXT, nameservers TEXT, cf_zone_id TEXT, active INTEGER DEFAULT 0, route_status INTEGER DEFAULT 0, https_on INTEGER DEFAULT 0);
    CREATE TABLE emails (id INTEGER PRIMARY KEY AUTOINCREMENT, mailbox TEXT, from_name TEXT, from_addr TEXT, to_addr TEXT, subject TEXT, preview TEXT, body_html TEXT, body_text TEXT, raw_src TEXT, received_at TEXT);
    CREATE TABLE activity (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT, detail TEXT, created_at TEXT);
  `);
  const env = { db: makeD1(sqlite) };
  await call(await freshWorker(), env, '/api/me'); // 触发迁移

  const cols = sqlite.prepare('PRAGMA table_info(mailboxes)').all().map((c) => c.name);
  ok(cols.includes('rule'), '旧库升级：自动补出 rule 列');

  const legacy = sqlite.prepare('SELECT address, rule FROM mailboxes').all();
  eq(legacy, [{ address: 'legacy@example.com', rule: 0 }], '旧库升级：存量邮箱 rule 默认 0（落在全部邮箱侧）');
}

/* ========== 场景 4：删除语义——规则邮箱页是「移出」，全部邮箱页才是真删除 ========== */
{
  const { sqlite, env, cookie, worker } = await mkReady();
  await call(worker, env, '/api/mailboxes', { method: 'POST', body: { address: 'keep@example.com', rule: 1 }, headers: H(cookie) });
  await call(worker, env, '/api/mailboxes', { method: 'POST', body: { address: 'gone@example.com', rule: 1 }, headers: H(cookie) });
  sqlite.prepare('INSERT INTO emails (mailbox, to_addr, subject, received_at) VALUES (?,?,?,?)')
    .run('keep@example.com', 'keep@example.com', 'hello', '2026-01-01T00:00:00.000Z');

  const before = await call(worker, env, '/api/mailboxes', { headers: H(cookie) });
  const ids = {};
  for (const it of before.body.items) ids[it.address] = it.id;

  // 规则邮箱页「移出」keep@example.com
  const r1 = await call(worker, env, '/api/mailboxes', { method: 'DELETE', body: { ids: [ids['keep@example.com']], unrule: true }, headers: H(cookie) });
  eq(r1.body.removed, 1, '移出：返回 removed=1');
  const ruleA = await call(worker, env, '/api/mailboxes?scope=rule', { headers: H(cookie) });
  const allA = await call(worker, env, '/api/mailboxes', { headers: H(cookie) });
  ok(!addr(ruleA).includes('keep@example.com'), '移出后：不在「规则邮箱」');
  ok(addr(allA).includes('keep@example.com'), '移出后：仍保留在「全部邮箱」（不删行）');
  eq(sqlite.prepare('SELECT COUNT(*) AS c FROM emails WHERE to_addr = ?').get('keep@example.com').c, 1,
    '移出后：已收邮件不丢');

  // 全部邮箱页删除规则邮箱 → 被拦截（必须先去「规则邮箱」移出）
  const block = await call(worker, env, '/api/mailboxes', { method: 'DELETE', body: { ids: [ids['gone@example.com']], unrule: false }, headers: H(cookie) });
  eq(block.status, 409, '全部邮箱删规则邮箱：后端拦截 409');
  ok(/已在规则邮箱里使用/.test(block.body.error), '拦截提示文案含「已在规则邮箱里使用」');
  ok(/gone@example\.com/.test(block.body.error), '拦截提示列出被占用的邮箱');
  const allB = await call(worker, env, '/api/mailboxes', { headers: H(cookie) });
  ok(addr(allB).includes('gone@example.com'), '拦截后：邮箱仍在（未被误删）');

  // 先去「规则邮箱」移出，再从「全部邮箱」删 → 成功（两步走）
  await call(worker, env, '/api/mailboxes', { method: 'DELETE', body: { ids: [ids['gone@example.com']], unrule: true }, headers: H(cookie) });
  const del2 = await call(worker, env, '/api/mailboxes', { method: 'DELETE', body: { ids: [ids['gone@example.com']], unrule: false }, headers: H(cookie) });
  eq(del2.status, 200, '移出后再删：成功');
  const ruleC = await call(worker, env, '/api/mailboxes?scope=rule', { headers: H(cookie) });
  const allC = await call(worker, env, '/api/mailboxes', { headers: H(cookie) });
  ok(!addr(ruleC).includes('gone@example.com'), '删后：不在「规则邮箱」');
  ok(!addr(allC).includes('gone@example.com'), '删后：也不在「全部邮箱」');
  eq(sqlite.prepare('SELECT COUNT(*) AS c FROM mailboxes').get().c, 1, '删后：表里只剩 keep@example.com');

  // 混选：只要有一个是规则邮箱，整批都拦（避免部分删除）
  await call(worker, env, '/api/mailboxes', { method: 'POST', body: { address: 'mix-rule@example.com', rule: 1 }, headers: H(cookie) });
  await call(worker, env, '/api/mailboxes', { method: 'POST', body: { address: 'mix-plain@example.com', rule: 0 }, headers: H(cookie) });
  const before2 = await call(worker, env, '/api/mailboxes', { headers: H(cookie) });
  const ids2 = {};
  for (const it of before2.body.items) ids2[it.address] = it.id;
  const mix = await call(worker, env, '/api/mailboxes', {
    method: 'DELETE',
    body: { ids: [ids2['mix-rule@example.com'], ids2['mix-plain@example.com']], unrule: false },
    headers: H(cookie),
  });
  eq(mix.status, 409, '混选含规则邮箱：整批拦截');
  const after2 = await call(worker, env, '/api/mailboxes', { headers: H(cookie) });
  ok(addr(after2).includes('mix-rule@example.com') && addr(after2).includes('mix-plain@example.com'),
    '整批拦截：两个都未被误删（含普通邮箱）');
}

/* ========== 场景 5：移出后可加回（避免单向陷阱） ========== */
{
  const { env, cookie, worker } = await mkReady();
  await call(worker, env, '/api/mailboxes', { method: 'POST', body: { address: 'a@example.com', rule: 1 }, headers: H(cookie) });
  const one = await call(worker, env, '/api/mailboxes', { headers: H(cookie) });
  const aid = one.body.items[0].id;
  await call(worker, env, '/api/mailboxes', { method: 'DELETE', body: { ids: [aid], unrule: true }, headers: H(cookie) });

  // 单个添加：规则邮箱页重复添加 = 纳入规则列表
  const back = await call(worker, env, '/api/mailboxes', { method: 'POST', body: { address: 'a@example.com', rule: 1 }, headers: H(cookie) });
  eq(back.body.adopted, true, '加回：重复添加返回 adopted=true');
  const ruleB = await call(worker, env, '/api/mailboxes?scope=rule', { headers: H(cookie) });
  ok(addr(ruleB).includes('a@example.com'), '加回：重新出现在「规则邮箱」');

  // 全部邮箱页重复添加仍拒绝，且不得偷偷纳入规则列表
  await call(worker, env, '/api/mailboxes', { method: 'DELETE', body: { ids: [aid], unrule: true }, headers: H(cookie) });
  const dup = await call(worker, env, '/api/mailboxes', { method: 'POST', body: { address: 'a@example.com', rule: 0 }, headers: H(cookie) });
  eq(dup.status, 400, '全部邮箱页重复添加仍然拒绝');
  const ruleD = await call(worker, env, '/api/mailboxes?scope=rule', { headers: H(cookie) });
  ok(!addr(ruleD).includes('a@example.com'), '被拒绝的重复添加不得改变 rule 归属');

  // 批量添加：已存在的邮箱在规则页 = 纳入而非跳过
  const bat = await call(worker, env, '/api/mailboxes', {
    method: 'POST',
    body: { items: [{ address: 'a@example.com' }, { address: 'b@example.com' }], status: 1, rule: 1 },
    headers: H(cookie),
  });
  eq(bat.body.adopted, 1, '批量：已存在的 1 个计入 adopted');
  eq(bat.body.added, 1, '批量：新建的 1 个计入 added');
  eq(bat.body.skipped, 0, '批量：规则页不应出现 skipped');
  const ruleE = await call(worker, env, '/api/mailboxes?scope=rule', { headers: H(cookie) });
  eq(addr(ruleE), ['a@example.com', 'b@example.com'], '批量后：两个都进了「规则邮箱」');
}

/* ========== 汇总 ========== */
console.log('');
if (failures.length) {
  console.error('❌ 失败 ' + failures.length + ' 项 / 共 ' + passed + ' 项通过');
  process.exit(1);
}
console.log('通过 ' + passed + ' 项断言，全部通过 ✅');
