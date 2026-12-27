/**
 * 预留配置模块测试（node --experimental-sqlite test/settings-ext.test.mjs）
 *
 * 覆盖「Telegram Bot设置」后台设置：
 *   1. GET /api/settings 返回结构（密钥仅掩码回显，不回传明文）
 *   2. POST 保存 / 校验拒绝 / 空值不修改 / 显式清除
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

/* ---------------- GET 初始结构 ---------------- */
let r = await call('/api/settings', { headers: H });
eq(r.body.telegramBot, { chat_id: '', token_masked: '', token_set: false }, 'GET：telegramBot 初始为空结构');

/* ---------------- Telegram Bot ---------------- */
const TG_TOKEN = '123456789:AAF-TelegramBotToken_0123456789';
r = await call('/api/settings', { method: 'POST', headers: H, body: { tgBotToken: TG_TOKEN, tgChatId: '-1001234567890' } });
eq(r.status, 200, 'tg：token/chat_id 保存成功');
eq(r.body.telegramBot.chat_id, '-1001234567890', 'tg：chat_id 回显');
ok(r.body.telegramBot.token_masked !== TG_TOKEN && r.body.telegramBot.token_masked.includes('******'), 'tg：POST 响应仅掩码');

r = await call('/api/settings', { headers: H });
ok(!r.raw.includes(TG_TOKEN), 'tg：GET 不回传 Token 明文');

r = await call('/api/settings', { method: 'POST', headers: H, body: { tgBotToken: 'not-a-token' } });
eq(r.status, 400, 'tg：Token 格式错误被拒绝');
r = await call('/api/settings', { method: 'POST', headers: H, body: { tgChatId: '群组' } });
eq(r.status, 400, 'tg：Chat ID 格式错误被拒绝');

r = await call('/api/settings', { method: 'POST', headers: H, body: { tgChatId: '@my_channel' } });
eq(r.body.telegramBot.chat_id, '@my_channel', 'tg：@用户名 形式 Chat ID 放行');

r = await call('/api/settings', { method: 'POST', headers: H, body: { tgBotToken: '' } });
eq(r.body.telegramBot.token_set, true, 'tg：留空保存 = 不修改');

r = await call('/api/settings', { method: 'POST', headers: H, body: { tgBotTokenClear: '1' } });
eq(r.body.telegramBot.token_set, false, 'tg：清除 Token 后 token_set = false');

/* ---------------- 未登录 401 ---------------- */
r = await call('/api/settings', { method: 'POST', body: { tgChatId: 'x' } });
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
