/**
 * 预留配置模块测试（node --experimental-sqlite test/settings-ext.test.mjs）
 *
 * 覆盖「预留配置模块」后台设置（已移除模块的验证 + 鉴权）：
 *   1. 已移除模块（Telegram Bot / 微软邮箱）GET 不再返回、POST 写入被忽略、数据库无残留
 *   2. 未登录写入设置被拒绝（401）
 *
 * 零依赖（仅用 Node 内置 node:sqlite），退出码 0 = 通过。
 */
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker.js';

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

const sqlite = new DatabaseSync(':memory:');
const env = { db: makeD1(sqlite) };
const BASE = 'https://meamil.test';

// 直接查 settings 表：验证旧键（微软邮箱凭据）真的被清掉
async function getSettingValue(key) {
  const row = sqlite.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : null;
}

async function call(path, opts = {}) {
  const init = { method: opts.method || 'GET', headers: opts.headers || {} };
  if (opts.body !== undefined) {
    init.body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
    init.headers['content-type'] = 'application/json';
  }
  try {
    const resp = await worker.fetch(new Request(BASE + path, init), env, {});
    const text = await resp.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch (e) {
      data = text;
    }
    return { status: resp.status, body: data, raw: text };
  } catch (e) {
    return { status: 500, body: 'THROWN: ' + e.message, raw: '' };
  }
}

// 预热建表 + 关闭验证码 + 登录拿会话
// 先埋入历史遗留的微软邮箱凭据（ms_* 键），验证 initDB 会把它们连根清掉
sqlite.prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)').run();
sqlite
  .prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('ms_client_id','legacy-client-id'),('ms_client_secret','legacy-client-secret'),('ms_refresh_token','legacy-refresh-token')")
  .run();
await call('/api/me');
sqlite.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('captcha','0')").run();
const login = await call('/api/login', { method: 'POST', body: { username: 'admin', password: '123456' } });
const H = { cookie: 'meamil' + '_session=' + login.body.token };
ok(!!login.body.token, '登录拿会话');

/* ---------------- Telegram Bot 预留配置模块已整体移除 ---------------- */
let r = await call('/api/settings', { headers: H });
eq(r.body.telegramBot, undefined, 'tg：GET 不再返回 telegramBot 结构');
ok(!r.raw.includes('telegramBot'), 'tg：GET 响应不含 telegramBot 残留');
r = await call('/api/settings', { method: 'POST', headers: H, body: { tgBotToken: '123456789:AAF-TelegramBotToken_0123456789', tgChatId: '-1001234567890' } });
eq(r.body.telegramBot, undefined, 'tg：POST 写入 tgBotToken/tgChatId 已被忽略（无处可存）');
eq((await getSettingValue('tg_bot_token')) ?? '', '', 'tg：数据库无 tg_bot_token 残留');
eq((await getSettingValue('tg_chat_id')) ?? '', '', 'tg：数据库无 tg_chat_id 残留');

/* ---------------- 未登录 401 ---------------- */
r = await call('/api/settings', { method: 'POST', body: { mailTime: 'china' } });
eq(r.status, 401, '未登录写入设置被拒绝');

/* ---------------- 微软邮箱（Graph API）模块已整体移除 ---------------- */
r = await call('/api/settings', { headers: H });
eq(r.body.msGraph, undefined, 'ms：GET 不再返回 msGraph 结构');
ok(!r.raw.includes('ms_client') && !r.raw.includes('msGraph'), 'ms：GET 响应不含任何微软邮箱配置残留');
r = await call('/api/settings', { method: 'POST', headers: H, body: { msClientId: 'd3590ed6-52b3-4102-aeff-aad2292ab01c' } });
eq(r.body.msGraph, undefined, 'ms：POST 写入 msClientId 已被忽略（无处可存）');
eq((await getSettingValue('ms_client_id')) ?? '', '', 'ms：数据库无 ms_client_id 残留');
eq((await getSettingValue('ms_client_secret')) ?? '', '', 'ms：数据库无 ms_client_secret 残留');
eq((await getSettingValue('ms_refresh_token')) ?? '', '', 'ms：数据库无 ms_refresh_token 残留');

console.log(failures.length ? `❌ ${failures.length} 项失败 / 共 ${passed + failures.length} 项` : `通过 ${passed} 项断言，全部通过 ✅`);
process.exit(failures.length ? 1 : 0);
