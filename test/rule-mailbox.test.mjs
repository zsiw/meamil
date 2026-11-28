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

/* ========== 汇总 ========== */
console.log('');
if (failures.length) {
  console.error('❌ 失败 ' + failures.length + ' 项 / 共 ' + passed + ' 项通过');
  process.exit(1);
}
console.log('通过 ' + passed + ' 项断言，全部通过 ✅');
