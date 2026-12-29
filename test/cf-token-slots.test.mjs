/**
 * CF API Token 双槽位测试（node --experimental-sqlite test/cf-token-slots.test.mjs）
 *
 * 覆盖「用户令牌 / 账户令牌各存各的，各用各的」（全新部署，无旧数据迁移）：
 *   1. 两个槽位独立保存、独立回显、互不覆盖
 *   2. 当前启用类型（cf_token_type）切换与校验（空槽位不允许切换）
 *   3. 槽位类型校验（cfat_ 前缀归位，填错槽位被拒绝并提示）
 *   4. 按类型清除互不影响；当前启用槽位清空后 configured = false
 *
 * Cloudflare API 全量 mock（globalThis.fetch），零外部依赖，退出码 0 = 通过。
 */
import { DatabaseSync } from 'node:sqlite';

let passed = 0;
const failures = [];
function ok(cond, name) {
  if (cond) {
    passed++;
  } else {
    failures.push(name);
    console.error('❌ ' + name);
  }
}
function eq(actual, expect, name) {
  const same = JSON.stringify(actual) === JSON.stringify(expect);
  if (!same) console.error('❌ ' + name + '  期望 ' + JSON.stringify(expect) + ' 实际 ' + JSON.stringify(actual));
  ok(same, name);
}

/* ---- mock Cloudflare API ---- */
const USER_TOKEN = 'usertest' + '123';
const ACCOUNT_TOKEN = 'cfat' + '_acctest123';
const ACCT_ID = 'acct1234567890abcdef';
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (!u.startsWith('https://api.cloudflare.com/')) return realFetch(url, init);
  const auth = ((init && init.headers && (init.headers.Authorization || init.headers.authorization)) || '').replace('Bearer ', '');
  const j = (obj, status = 200) => new Response(JSON.stringify(obj), { status });
  const good = (result) => j({ success: true, errors: [], messages: [], result });
  const bad = (msg) => j({ success: false, errors: [{ code: 1000, message: msg }], messages: [], result: null }, 400);
  const path = u.slice('https://api.cloudflare.com/client/v4'.length).split('?')[0];
  if (auth === USER_TOKEN) {
    if (path === '/user/tokens/verify') return good({ status: 'active' });
    if (path === '/accounts') return good([{ id: ACCT_ID, name: '测试账户' }]);
    if (path === '/zones') return good([]);
    return bad('unexpected path ' + path);
  }
  if (auth === ACCOUNT_TOKEN) {
    // 账户令牌：/user 端点不认，账户端点可用（与官方行为一致）
    if (path === '/user/tokens/verify') return bad('Invalid API Token');
    if (path === '/accounts') return good([{ id: ACCT_ID, name: '测试账户' }]);
    if (path === '/accounts/' + ACCT_ID + '/tokens/verify') return good({ status: 'active' });
    if (path === '/zones') return good([]);
    return bad('unexpected path ' + path);
  }
  return bad('Invalid API Token');
};

// node:sqlite → D1 接口适配（与 recv-api.test.mjs 同款：bind() 不累积参数）
function makeD1(db) {
  function wrap(sql, args) {
    return {
      bind(...more) {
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

const BASE = 'https://meamil.test';
let freshSeq = 0;
async function freshWorker() {
  freshSeq++;
  const url = new URL('../worker.js?cftest=' + freshSeq, import.meta.url);
  return (await import(url.href)).default;
}
async function mkEnv() {
  const sqlite = new DatabaseSync(':memory:');
  // 每个环境配一个全新 worker 实例，避开建表初始化缓存
  return { sqlite, env: { db: makeD1(sqlite) }, w: await freshWorker() };
}
async function call(ctx, path, opts = {}) {
  const init = { method: opts.method || 'GET', headers: opts.headers || {} };
  if (opts.body !== undefined) {
    init.body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
    init.headers['content-type'] = 'application/json';
  }
  const resp = await ctx.w.fetch(new Request(BASE + path, init), ctx.env, {});
  const text = await resp.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch (e) {
    data = text;
  }
  return { status: resp.status, body: data, raw: text };
}
async function login(ctx) {
  await call(ctx, '/api/me'); // 触发建表
  ctx.sqlite.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('captcha','0')").run();
  const l = await call(ctx, '/api/login', { method: 'POST', body: { username: 'admin', password: '123456' } });
  return { cookie: 'meamil_session=' + l.body.token };
}

/* ================= 1. 双槽位独立保存与回显 ================= */
const ctx = await mkEnv();
const H = await login(ctx);
let r = await call(ctx, '/api/settings', { method: 'POST', headers: H, body: { cfApiTokenUser: USER_TOKEN, cfTokenType: 'user' } });
eq(r.status, 200, '保存用户令牌 status 200');
eq(r.body.user_token, USER_TOKEN, '用户令牌存入用户槽位');
eq(r.body.account_token, '', '账户槽位不受影响（仍为空）');
eq(r.body.type, 'user', '当前启用类型为用户令牌');
eq(r.body.configured, true, '已配置 = true');

r = await call(ctx, '/api/settings', { method: 'POST', headers: H, body: { cfApiTokenAccount: ACCOUNT_TOKEN } });
eq(r.status, 200, '保存账户令牌 status 200');
eq(r.body.user_token, USER_TOKEN, '用户槽位不被账户令牌覆盖');
eq(r.body.account_token, ACCOUNT_TOKEN, '账户令牌存入账户槽位');
eq(r.body.account_id, ACCT_ID, '账户 ID 已自动获取');
eq(r.body.type, 'user', '未指定类型时保持原启用类型');

r = await call(ctx, '/api/settings', { method: 'POST', headers: H, body: { cfTokenType: 'account' } });
eq(r.status, 200, '切换到账户令牌 status 200');
eq(r.body.type, 'account', '当前启用类型 = 账户令牌');
eq(r.body.user_token, USER_TOKEN, '切换启用类型不影响用户槽位');
eq(r.body.account_token, ACCOUNT_TOKEN, '账户槽位保持原值');

r = await call(ctx, '/api/settings', { headers: H });
eq(r.body.cf.user_token, USER_TOKEN, 'GET：用户令牌独立回显');
eq(r.body.cf.account_token, ACCOUNT_TOKEN, 'GET：账户令牌独立回显');
eq(r.body.cf.type, 'account', 'GET：当前启用类型 = 账户令牌');
ok(r.body.cf.user_masked && r.body.cf.account_masked, 'GET：两个槽位各有掩码');

/* ================= 2. 槽位类型校验（cfat_ 前缀归位） ================= */
r = await call(ctx, '/api/settings', { method: 'POST', headers: H, body: { cfApiTokenUser: 'cfat_wrongslot123' } });
eq(r.status, 400, '账户令牌填进用户槽位被拒绝');
ok(/账户令牌/.test(r.body.error), '提示切到「账户令牌」填写');
r = await call(ctx, '/api/settings', { method: 'POST', headers: H, body: { cfApiTokenAccount: 'notcfat123' } });
eq(r.status, 400, '非 cfat_ 令牌填进账户槽位被拒绝');
ok(/cfat_/.test(r.body.error), '提示账户令牌应以 cfat_ 开头');
r = await call(ctx, '/api/settings', { method: 'POST', headers: H, body: { cfApiTokenUser: 'bad-token-xyz' } });
eq(r.status, 400, '无效用户令牌校验失败被拒绝');

/* ================= 3. 按类型清除互不影响 + 空槽位不允许切换 ================= */
r = await call(ctx, '/api/settings', { method: 'POST', headers: H, body: { cfApiTokenUser: '' } });
eq(r.status, 200, '清除用户令牌 status 200');
eq(r.body.user_token, '', '用户槽位已清空');
eq(r.body.account_token, ACCOUNT_TOKEN, '账户槽位不受影响');

r = await call(ctx, '/api/settings', { method: 'POST', headers: H, body: { cfTokenType: 'user' } });
eq(r.status, 400, '切换到空槽位（用户）被拒绝');
ok(/尚未填写/.test(r.body.error), '提示先填写 Token 再启用');

r = await call(ctx, '/api/settings', { method: 'POST', headers: H, body: { cfApiTokenAccount: '' } });
eq(r.status, 200, '清除账户令牌（当前启用类型）status 200');
eq(r.body.configured, false, '当前启用槽位清空后 configured = false');
eq(r.body.account_id, '', '清除账户令牌时连带清掉账户 ID');

r = await call(ctx, '/api/settings', { method: 'POST', headers: H, body: { cfApiTokenUser: USER_TOKEN, cfTokenType: 'user' } });
eq(r.status, 200, '重新启用用户令牌 status 200');
eq(r.body.type, 'user', '当前启用类型 = 用户令牌');
eq(r.body.configured, true, 'configured = true');

/* ================= 5. 版本不一致检测：旧前端字段明确报错 ================= */
r = await call(ctx, '/api/settings', { method: 'POST', headers: H, body: { cfApiToken: 'someoldtoken' } });
eq(r.status, 400, '旧字段 cfApiToken 被明确拒绝（而非静默忽略）');
ok(/版本过旧/.test(r.body.error), '提示强制刷新页面');

globalThis.fetch = realFetch;
console.log(failures.length ? `❌ ${failures.length} 项失败 / 共 ${passed + failures.length} 项` : `通过 ${passed} 项断言，全部通过 ✅`);
process.exit(failures.length ? 1 : 0);
