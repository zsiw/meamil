/**
 * 预留配置模块测试（node --experimental-sqlite test/settings-ext.test.mjs）
 *
 * 覆盖「微软邮箱设置（Graph API）」「Telegram Bot设置」两组后台设置：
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
await call('/api/me');
sqlite.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('captcha','0')").run();
const login = await call('/api/login', { method: 'POST', body: { username: 'admin', password: '123456' } });
const H = { cookie: 'meamil' + '_session=' + login.body.token };
ok(!!login.body.token, '登录拿会话');

/* ---------------- GET 初始结构 ---------------- */
let r = await call('/api/settings', { headers: H });
eq(
  r.body.msGraph,
  { client_id: '', tenant_id: 'common', secret_masked: '', secret_set: false, refresh_token_masked: '', refresh_token_set: false },
  'GET：msGraph 初始为空结构（租户固定 common）'
);
eq(r.body.telegramBot, { chat_id: '', token_masked: '', token_set: false }, 'GET：telegramBot 初始为空结构');

/* ---------------- 微软邮箱（Graph API）：公共/私有应用兼容 ---------------- */
r = await call('/api/settings', {
  method: 'POST',
  headers: H,
  body: { msClientId: 'd3590ed6-52b3-4102-aeff-aad2292ab01c' },
});
eq(r.status, 200, 'ms：Client ID 保存成功');
eq(r.body.msGraph.client_id, 'd3590ed6-52b3-4102-aeff-aad2292ab01c', 'ms：client_id 回显');
eq(r.body.msGraph.tenant_id, 'common', 'ms：tenant_id 固定为 common');

r = await call('/api/settings', { method: 'POST', headers: H, body: { msClientId: 'bad id!' } });
eq(r.status, 400, 'ms：client_id 格式错误被拒绝');
// 租户已写死 common：msTenantId 字段被忽略，不再校验或保存
r = await call('/api/settings', { method: 'POST', headers: H, body: { msClientId: 'd3590ed6-52b3-4102-aeff-aad2292ab01c', msTenantId: 'consumers' } });
eq(r.status, 200, 'ms：tenant_id 字段被忽略（写死 common）');
eq(r.body.msGraph.tenant_id, 'common', 'ms：tenant_id 不随输入变化，恒为 common');

// 私有应用：客户端机密可选，保存/掩码/留空不改/清除
const MS_SECRET = 'MsSecr…6789';
r = await call('/api/settings', { method: 'POST', headers: H, body: { msClientSecret: MS_SECRET } });
eq(r.body.msGraph.secret_set, true, 'ms：机密保存后 secret_set = true');
ok(r.body.msGraph.secret_masked !== MS_SECRET && r.body.msGraph.secret_masked.includes('******'), 'ms：机密 POST 响应仅掩码');
r = await call('/api/settings', { method: 'POST', headers: H, body: { msClientSecret: '' } });
eq(r.body.msGraph.secret_set, true, 'ms：机密留空保存 = 不修改');
r = await call('/api/settings', { method: 'POST', headers: H, body: { msClientSecretClear: '1' } });
eq(r.body.msGraph.secret_set, false, 'ms：清除机密后 secret_set = false');

// 公共 / 私有应用共用：刷新令牌
const MS_RT = '0.AAAA…refresh_token_payload…BBBB';
r = await call('/api/settings', { method: 'POST', headers: H, body: { msRefreshToken: MS_RT } });
eq(r.body.msGraph.refresh_token_set, true, 'ms：刷新令牌保存后 refresh_token_set = true');
ok(r.body.msGraph.refresh_token_masked !== MS_RT && r.body.msGraph.refresh_token_masked.includes('******'), 'ms：POST 响应仅掩码');
r = await call('/api/settings', { headers: H });
ok(!r.raw.includes(MS_RT), 'ms：GET 不回传刷新令牌明文');
ok(!r.raw.includes(MS_SECRET), 'ms：GET 不回传机密明文');

r = await call('/api/settings', { method: 'POST', headers: H, body: { msRefreshToken: '' } });
eq(r.body.msGraph.refresh_token_set, true, 'ms：留空保存 = 不修改');

r = await call('/api/settings', { method: 'POST', headers: H, body: { msRefreshTokenClear: '1' } });
eq(r.body.msGraph.refresh_token_set, false, 'ms：清除刷新令牌后 refresh_token_set = false');
eq(r.body.msGraph.refresh_token_masked, '', 'ms：清除后掩码为空');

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
r = await call('/api/settings', { method: 'POST', body: { msClientId: 'x' } });
eq(r.status, 401, '未登录写入设置被拒绝');

console.log(failures.length ? `❌ ${failures.length} 项失败 / 共 ${passed + failures.length} 项` : `通过 ${passed} 项断言，全部通过 ✅`);
process.exit(failures.length ? 1 : 0);
