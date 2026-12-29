/**
 * 转发设置 API + 转发引擎测试（node --experimental-sqlite test/forwards.test.mjs）
 *
 * 覆盖：TGBot 设置（增删改查/状态开关/Token 掩码/删除后清理引用）、
 *       转发配置（TG/邮箱 添加、校验、相同配置拒绝重复创建、编辑、复制语义）、
 *       邮箱验证（Cloudflare 已验证直通 / 6 位验证码 / Cloudflare 验证链接回查）、
 *       搜索（邮箱-TG、规则名称、TGBot 名称）、状态筛选（9 项）、批量导入（跳过/失败明细）、
 *       转发引擎（worker.email 收信 → 匹配 → 屏蔽清单/截断 → TG 图标加粗三行头+「日期时间 | 正文」、
 *                 邮箱：发件人=收件邮箱、显示名=原发件人、主题/正文保持原样 → fwd_count 计数 → 停用/过期不转发）。
 *       回归：四项匹配全空 = 转发所有邮件（旧版判「至少填写一项」→ 400）、
 *             发信失败原因写入 last_error 并随列表返回、
 *             EmailMessage 必须用 (from, to, raw) 三个位置参数构造（传对象 → 永远发不出去）、
 *             记账失败（如旧库缺 last_error 列）不得中断整段转发循环。
 * 外网（Telegram / Cloudflare / dash.cloudflare.com）全部用 fetch 桩替代，结果确定。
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

/* D1 严格语义：绑定参数个数必须与占位符完全一致（node:sqlite 对缺参宽容、D1 直接报错，
   曾因此漏测出「占位符多写一个 → 线上 500」的 bug，故在桩里强制校验两向都匹配） */
function phCount(sql) {
  return String(sql).replace(/'[^']*'/g, '').split('?').length - 1;
}
function checkBind(sql, args) {
  const want = phCount(sql);
  if (want !== args.length) {
    throw new Error('D1 绑定参数数量不匹配：占位符 ' + want + ' 个，实绑 ' + args.length + ' 个 → ' + sql);
  }
}

function makeD1(db) {
  function wrap(sql, args) {
    return {
      bind(...more) {
        return wrap(sql, more);
      },
      async first() {
        checkBind(sql, args);
        const r = db.prepare(sql).get(...args);
        return r === undefined ? null : r;
      },
      async all() {
        checkBind(sql, args);
        return { results: db.prepare(sql).all(...args), success: true };
      },
      async run() {
        checkBind(sql, args);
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
  const sent = []; // send_email 绑定桩捕获的出站邮件 {from,to,raw}
  const env = {
    db: makeD1(sqlite),
    SEND_EMAIL: {
      async send(msg) {
        sent.push({ from: msg.from, to: msg.to, raw: msg.raw });
        return {};
      },
    },
  };
  return { sqlite, env, sent };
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

/* ---------------- 外网桩（Telegram Bot API / Cloudflare API / 验证链接） ---------------- */
const realFetch = globalThis.fetch;
const NET = {
  tgSent: [], // {token, chat_id, text}
  tgReject: new Set(), // getMe 明确拒绝的 token
  cfAddr: new Map(), // email -> {verified: 时间|null}
  dashVerifyCalls: 0,
};
globalThis.fetch = async (url, opts) => {
  const u = String(url);
  const j = (obj, status) =>
    new Response(JSON.stringify(obj), { status: status || 200, headers: { 'content-type': 'application/json' } });
  if (u.indexOf('api.telegram.org/bot') >= 0) {
    const m = u.match(/bot([^/]+)\/(\w+)/);
    const token = m ? m[1] : '';
    const method = m ? m[2] : '';
    const body = opts && opts.body ? JSON.parse(opts.body) : {};
    if (method === 'getMe') {
      if (NET.tgReject.has(token)) return j({ ok: false, error_code: 401, description: 'Unauthorized' });
      return j({ ok: true, result: { id: 1, is_bot: true, username: 'stub_bot' } });
    }
    if (method === 'sendMessage') {
      NET.tgSent.push({ token, chat_id: body.chat_id, text: body.text, parse_mode: body.parse_mode || '' });
      return j({ ok: true, result: { message_id: NET.tgSent.length } });
    }
    return j({ ok: false, description: 'unknown method' });
  }
  if (u.indexOf('api.cloudflare.com/client/v4/accounts/') >= 0 && u.indexOf('/email/routing/addresses') >= 0) {
    const method = (opts && opts.method) || 'GET';
    if (method === 'POST') {
      const body = opts && opts.body ? JSON.parse(opts.body) : {};
      const email = String(body.email || '').toLowerCase();
      if (!NET.cfAddr.has(email)) NET.cfAddr.set(email, { verified: null });
      return j({ success: true, result: { id: 'addr-' + email, email, verified: null } });
    }
    // 列表：按 ?verified=true|false 过滤（与 Cloudflare 文档一致）
    const want = /verified=false/.test(u) ? false : true;
    const result = [];
    for (const [email, v] of NET.cfAddr.entries()) {
      const isVerified = !!v.verified;
      if (isVerified === want) result.push({ id: 'addr-' + email, email, verified: v.verified });
    }
    return j({ success: true, result });
  }
  if (u.indexOf('dash.cloudflare.com/email_fwdr/verify') >= 0) {
    NET.dashVerifyCalls++;
    return new Response('ok', { status: 200 });
  }
  return realFetch(url, opts);
};

/* ---------------- 工具 ---------------- */
function rawMime(subject, body) {
  return [
    'From: Sender <x@sender.com>',
    'To: a@example.com',
    'Subject: ' + subject,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    '',
    body,
  ].join('\r\n');
}
function decodeRaw(raw) {
  // 取 MIME 正文（base64，76 列折行）→ UTF-8 文本
  const parts = String(raw).split(/\r\n\r\n/);
  const b64 = (parts.slice(1).join('\r\n\r\n') || '').replace(/\s+/g, '');
  return Buffer.from(b64, 'base64').toString('utf8');
}
function decodeRawSubject(raw) {
  const m = String(raw).match(/Subject: =\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=/);
  return m ? Buffer.from(m[1], 'base64').toString('utf8') : '';
}

async function main() {
  const worker = await freshWorker();
  const { sqlite, env, sent } = mkEnv();
  await call(worker, env, '/api/me'); // 触发建表
  sqlite.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('captcha','0')").run();
  const login = await call(worker, env, '/api/login', {
    method: 'POST',
    body: { username: 'admin', password: '123456' },
  });
  const cookie = 'meamil_session=' + login.body.token;
  // 前置：域名（发件人 noreply@example.com）+ Cloudflare API Token（邮箱验证走 CF 目标地址）
  sqlite.prepare("INSERT INTO domains (domain, status, created_at, active, route_status) VALUES ('example.com', 1, '2026-01-01T00:00:00.000Z', 1, 1)").run();
  sqlite.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('cf_api_token_user','test-token'),('cf_token_type','user')").run();
  sqlite.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('cf_account_id','acct123')").run();

  /* ================= 1. TGBot 设置 ================= */
  let r = await call(worker, env, '/api/tgbots', {
    method: 'POST',
    body: { name: '主力Bot', token: '123456789:AAAAAAAAAAAAAAAAAAAAAAAAAA' },
    headers: H(cookie),
  });
  eq(r.status, 200, 'TGBot 添加 status 200');
  eq(r.body.ok, true, 'TGBot 添加 ok');

  r = await call(worker, env, '/api/tgbots', {
    method: 'POST',
    body: { name: '坏Token', token: 'not-a-token' },
    headers: H(cookie),
  });
  eq(r.status, 400, 'TGBot Token 格式错 → 400');

  NET.tgReject.add('999999999:BBBBBBBBBBBBBBBBBBBBBBBBBB');
  r = await call(worker, env, '/api/tgbots', {
    method: 'POST',
    body: { name: '无效Bot', token: '999999999:BBBBBBBBBBBBBBBBBBBBBBBBBB' },
    headers: H(cookie),
  });
  eq(r.status, 400, 'getMe 拒绝的 Token → 400');

  r = await call(worker, env, '/api/tgbots', {
    method: 'POST',
    body: { name: '主力Bot', token: '123456789:AAAAAAAAAAAAAAAAAAAAAAAAAA' },
    headers: H(cookie),
  });
  eq(r.status, 400, 'TGBot 重名 → 400');

  r = await call(worker, env, '/api/tgbots', { headers: H(cookie) });
  eq(r.body.items.length, 1, 'TGBot 列表 1 个');
  eq(r.body.items[0].username, 'stub_bot', 'getMe 自动带回 Bot 用户名');
  ok(String(r.body.items[0].token_masked).indexOf('******') > 0, 'Token 只回掩码');
  const botId = r.body.items[0].id;

  // 第二个 Bot（多选用）
  await call(worker, env, '/api/tgbots', {
    method: 'POST',
    body: { name: '备用Bot', token: '222222222:CCCCCCCCCCCCCCCCCCCCCCCCCC' },
    headers: H(cookie),
  });
  r = await call(worker, env, '/api/tgbots', { headers: H(cookie) });
  const bot2 = r.body.items.find((x) => x.name === '备用Bot');
  ok(!!bot2, 'TGBot 支持配置多个');

  // 状态开关（仅 status 的部分更新）
  r = await call(worker, env, '/api/tgbots/' + botId, { method: 'PUT', body: { status: 0 }, headers: H(cookie) });
  eq(r.body.ok, true, 'TGBot 状态开关 ok');
  r = await call(worker, env, '/api/tgbots', { headers: H(cookie) });
  eq(r.body.items.find((x) => x.id === botId).status, 0, 'TGBot 已停用');

  /* ================= 2. TG 转发配置 ================= */
  const tgBase = {
    kind: 'tg',
    tg_type: 'group',
    target: '@mychat',
    bot_ids: [botId, bot2.id],
    name: '转TG',
    body: '激活|验证',
    match_type: '任意匹配',
    block_list: [{ start: '退订START', end: '退订END' }],
    show_chars: 30,
    valid_days: 0,
    status: 1,
  };
  r = await call(worker, env, '/api/forwards', { method: 'POST', body: tgBase, headers: H(cookie) });
  eq(r.status, 200, 'TG 转发添加 ok');

  r = await call(worker, env, '/api/forwards', {
    method: 'POST',
    body: { ...tgBase, bot_ids: [] },
    headers: H(cookie),
  });
  eq(r.status, 400, 'TG 未选 Bot → 400');

  // 四项匹配全空 = 转发所有邮件（catch-all），不再判「至少填写一项」（旧版这里 400）
  r = await call(worker, env, '/api/forwards', {
    method: 'POST',
    body: { ...tgBase, name: '无匹配', sender: '', recipient: '', subject: '', body: '' },
    headers: H(cookie),
  });
  eq(r.status, 200, '发件人/收件人/主题/正文全空 → 允许创建（= 转发所有邮件）');
  // 用完即删，不干扰后面的数量断言（数量语义在第 8 节单独验）
  sqlite.prepare("DELETE FROM forwards WHERE name = '无匹配'").run();

  r = await call(worker, env, '/api/forwards', { method: 'POST', body: tgBase, headers: H(cookie) });
  eq(r.status, 400, '相同配置拒绝重复创建');
  ok(String(r.body.error).indexOf('已存在相同配置') >= 0, '重复创建提示语');

  // 复制新建语义：改一点（规则名称）后可创建
  r = await call(worker, env, '/api/forwards', { method: 'POST', body: { ...tgBase, name: '转TG-副本' }, headers: H(cookie) });
  eq(r.status, 200, '修改后复制新建 ok');

  // 有效时长：7 天 → valid_state=valid、remain_days≈7
  r = await call(worker, env, '/api/forwards', {
    method: 'POST',
    body: { ...tgBase, name: '7天有效', valid_days: 7 },
    headers: H(cookie),
  });
  eq(r.status, 200, '有效时长 7 天 ok');
  r = await call(worker, env, '/api/forwards?q=' + encodeURIComponent('7天有效'), { headers: H(cookie) });
  eq(r.body.items.length, 1, '按规则名称搜索命中');
  eq(r.body.items[0].valid_state, 'valid', '未到期 → valid');
  eq(r.body.items[0].remain_days, 7, '剩余 7 天');
  eq(r.body.items[0].bots.length, 2, '列表带 Bot 明细（多选）');

  // 按 TGBot 名称搜索
  r = await call(worker, env, '/api/forwards?q=' + encodeURIComponent('备用Bot'), { headers: H(cookie) });
  ok(r.body.items.length >= 3, '按 TGBot 名称搜索命中');

  /* ================= 3. 邮箱验证 + 邮箱转发配置（「验证」= 触发验证邮件 + 复查状态二合一） ================= */
  // ① Cloudflare 已验证 → 直接通过
  NET.cfAddr.set('ready@example.net', { verified: '2026-01-01T00:00:00Z' });
  r = await call(worker, env, '/api/forwards/verify', { method: 'POST', body: { email: 'ready@example.net' }, headers: H(cookie) });
  eq(r.body.verified, true, 'Cloudflare 已验证 → 直接通过');

  // ② 未验证 → 触发 Cloudflare 验证邮件（登记目标地址），提示点完链接回来复查
  r = await call(worker, env, '/api/forwards/verify', { method: 'POST', body: { email: 'code@example.net' }, headers: H(cookie) });
  eq(r.body.verified, false, '未验证 → verified=false');
  ok(String(r.body.message).indexOf('再点一次') > 0, '提示点完邮件链接后再点「验证」复查');
  ok(NET.cfAddr.has('code@example.net'), '已向 Cloudflare 登记目标地址（触发验证邮件）');

  // 未验证的邮箱不允许添加
  r = await call(worker, env, '/api/forwards', {
    method: 'POST',
    body: { kind: 'email', target: 'nocheck@example.net', name: '未验证', body: 'x', match_type: 'equal' },
    headers: H(cookie),
  });
  eq(r.status, 400, '未验证邮箱不允许添加');

  // ③ 用户点完 Cloudflare 验证链接 → 回来再点「验证」→ 复查通过
  NET.cfAddr.set('code@example.net', { verified: '2026-01-01T00:00:00Z' });
  r = await call(worker, env, '/api/forwards/verify', { method: 'POST', body: { email: 'code@example.net' }, headers: H(cookie) });
  eq(r.body.verified, true, '点完验证链接后复查 → 通过');

  // 验证通过后可添加
  const emailFwd = {
    kind: 'email',
    target: 'code@example.net',
    name: '转邮箱',
    body: '激活',
    match_type: '全部匹配',
    show_chars: 1000,
    valid_days: 0,
    status: 1,
  };
  r = await call(worker, env, '/api/forwards', { method: 'POST', body: emailFwd, headers: H(cookie) });
  eq(r.status, 200, '已验证邮箱可添加');
  r = await call(worker, env, '/api/forwards?q=' + encodeURIComponent('code@example.net'), { headers: H(cookie) });
  eq(r.body.items[0].match_type, 'equal', '全部匹配 → equal');

  /* ================= 4. 状态筛选 / 运行状态开关 / 编辑 ================= */
  r = await call(worker, env, '/api/forwards?filter=email-on', { headers: H(cookie) });
  ok(r.body.items.every((x) => x.kind === 'email' && x.status === 1) && r.body.items.length === 1, 'filter=email-on');
  r = await call(worker, env, '/api/forwards?filter=tg-on', { headers: H(cookie) });
  eq(r.body.items.length, 3, 'filter=tg-on');
  r = await call(worker, env, '/api/forwards?filter=tg-valid', { headers: H(cookie) });
  eq(r.body.items.length, 3, 'filter=tg-valid（未过期含永久）');
  r = await call(worker, env, '/api/forwards?filter=tg-off', { headers: H(cookie) });
  eq(r.body.items.length, 0, 'filter=tg-off');

  // 运行状态开关（部分更新）
  const tgRow = (await call(worker, env, '/api/forwards?q=' + encodeURIComponent('转TG-副本'), { headers: H(cookie) })).body.items[0];
  r = await call(worker, env, '/api/forwards/' + tgRow.id, { method: 'PUT', body: { status: 0 }, headers: H(cookie) });
  eq(r.body.ok, true, '运行状态开关 ok');
  r = await call(worker, env, '/api/forwards?filter=tg-off', { headers: H(cookie) });
  eq(r.body.items.length, 1, 'filter=tg-off 命中停用的转发');

  // 编辑：改截断字符数
  r = await call(worker, env, '/api/forwards/' + tgRow.id, {
    method: 'PUT',
    body: { ...tgBase, name: '转TG-副本', show_chars: 66 },
    headers: H(cookie),
  });
  eq(r.body.ok, true, '编辑保存 ok');
  r = await call(worker, env, '/api/forwards?q=' + encodeURIComponent('转TG-副本'), { headers: H(cookie) });
  eq(r.body.items[0].show_chars, 66, '编辑后截断字符数已更新');

  /* ================= 5. 批量导入（重复跳过 / 未验证失败明细） ================= */
  const sep = '\t';
  const impLines = [
    ['TG', '频道', '@chan', '主力Bot|备用Bot', '导入TG', '-', '-', '-', '码', '任意匹配', '-', '500', '0', '启用'].join(sep),
    ['TG', '频道', '@chan', '主力Bot|备用Bot', '导入TG', '-', '-', '-', '码', '任意匹配', '-', '500', '0', '启用'].join(sep), // 相同配置 → 跳过
    ['邮箱', '-', 'ghost@example.net', '-', '导入邮箱', '-', '-', '-', '码', '任意匹配', '-', '500', '0', '启用'].join(sep), // 未验证 → 失败
  ].join('\n');
  r = await call(worker, env, '/api/forwards', { method: 'POST', body: { items: [] }, headers: H(cookie) });
  eq(r.status, 400, '空导入 → 400');
  // 批量导入走 items（列解析在前端，这里按 API 契约直接给字段）
  r = await call(worker, env, '/api/forwards', {
    method: 'POST',
    body: {
      items: [
        { kind: 'tg', tg_type: 'channel', target: '@chan', bot_ids: [botId, bot2.id], name: '导入TG', body: '码', match_type: 'contains', line: impLines.split('\n')[0] },
        { kind: 'tg', tg_type: 'channel', target: '@chan', bot_ids: [botId, bot2.id], name: '导入TG', body: '码', match_type: 'contains', line: impLines.split('\n')[1] },
        { kind: 'email', target: 'ghost@example.net', name: '导入邮箱', body: '码', match_type: 'contains', line: impLines.split('\n')[2] },
      ],
    },
    headers: H(cookie),
  });
  eq(r.body.added, 1, '批量导入成功 1 条');
  eq(r.body.skipped, 1, '相同配置跳过 1 条');
  ok((r.body.results || []).some((x) => x.error && String(x.error).indexOf('尚未验证') >= 0), '未验证邮箱回传失败明细');

  /* ================= 6. 转发引擎（worker.email 真实收信 → 转发） ================= */
  // 引擎测试只留两条配置生效，避免其它行（7天有效/导入TG 等）干扰发送断言
  sqlite.prepare("UPDATE forwards SET status = 0 WHERE name NOT IN ('转TG','转邮箱')").run();

  const tgFwd = (await call(worker, env, '/api/forwards?q=' + encodeURIComponent('转TG'), { headers: H(cookie) })).body.items.find((x) => x.name === '转TG');
  ok(!!tgFwd, '引擎测试前置：转TG 配置存在');

  sent.length = 0;
  NET.tgSent.length = 0;
  const waitList = [];
  const ctx = { waitUntil: (p) => waitList.push(Promise.resolve(p).catch(() => {})) };
  await worker.email(
    {
      to: 'a@example.com',
      from: 'x@sender.com',
      raw: rawMime('订单确认', '您好 激活 码123 退订START退订END 尾部还有很长很长很长很长的文本内容需要被截断处理'),
    },
    env,
    ctx
  );
  await Promise.all(waitList);

  // TG：勾选的 2 个 Bot 都发送，文案 = 图标+主题/发件人/收件人（三行加粗头，HTML）+ 日期时间 | 正文
  eq(NET.tgSent.length, 2, 'TG 勾选的 2 个 Bot 各发一条');
  const tgText = NET.tgSent[0] ? NET.tgSent[0].text : '';
  eq(NET.tgSent[0] && NET.tgSent[0].parse_mode, 'HTML', 'TG 以 HTML parse_mode 发送');
  ok(tgText.indexOf('📧主题：<b>订单确认</b>\n') === 0, 'TG 首行 = 📧主题：加粗原主题');
  ok(tgText.indexOf('📤发件人：<b>x@sender.com</b>\n') > 0, 'TG 第二行 = 📤发件人：加粗发件地址');
  ok(tgText.indexOf('📥收件人：<b>a@example.com</b>\n') > 0, 'TG 第三行 = 📥收件人：加粗收件邮箱');
  ok(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \| /.test(tgText), 'TG 文案含「日期时间 | 正文」格式');
  ok(tgText.indexOf('退订START') < 0, '屏蔽清单组已删除对应段落');
  const tgBody = tgText.split(' | ').slice(1).join(' | ');
  ok(Array.from(tgBody).length <= 30, '截断字符数生效（≤30）：' + tgBody);

  // 邮箱：raw MIME 主题 = 原主题，正文 = 日期时间 | 纯文本正文（未设屏蔽清单 → 原文保留）
  eq(sent.length, 1, '邮箱转发发 1 封');
  eq(sent[0].to, 'code@example.net', '邮箱转发到目标地址');
  eq(sent[0].from, 'a@example.com', '发件人 = 收件邮箱地址本身');
  ok(sent[0].raw.indexOf('From: =?UTF-8?B?') >= 0, '发件显示名 = 原发件人（RFC2047 编码）');
  eq(decodeRawSubject(sent[0].raw), '订单确认', '转发主题 = 原主题（不加前缀，保持原样）');
  const mailBody = decodeRaw(sent[0].raw);
  ok(mailBody.indexOf('收件：') < 0 && mailBody.indexOf('发件：') < 0, '转发正文不加收件/发件行（保持原样）');
  ok(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \| /.test(mailBody), '转发正文 = 日期时间 | 纯文本正文');
  ok(mailBody.indexOf('退订START退订END') >= 0, '邮箱配置未设屏蔽清单 → 不删段');

  // 转发数量累计
  let rows = sqlite.prepare("SELECT name, fwd_count FROM forwards WHERE name IN ('转TG','转邮箱') ORDER BY name").all();
  eq(rows.map((x) => x.fwd_count), [1, 1], '转发数量各 +1');

  // 停用后不再转发
  sqlite.prepare("UPDATE forwards SET status = 0 WHERE name IN ('转TG','转邮箱')").run();
  sent.length = 0;
  NET.tgSent.length = 0;
  const waitList2 = [];
  await worker.email(
    { to: 'a@example.com', from: 'x@sender.com', raw: rawMime('第二封', '激活 再来一次') },
    env,
    { waitUntil: (p) => waitList2.push(Promise.resolve(p).catch(() => {})) }
  );
  await Promise.all(waitList2);
  eq(NET.tgSent.length + sent.length, 0, '停用的转发不执行');

  // 过期后不再转发
  sqlite.prepare("UPDATE forwards SET status = 1, expires_at = '2020-01-01T00:00:00.000Z' WHERE name IN ('转TG','转邮箱')").run();
  const waitList3 = [];
  await worker.email(
    { to: 'a@example.com', from: 'x@sender.com', raw: rawMime('第三封', '激活 过期测试') },
    env,
    { waitUntil: (p) => waitList3.push(Promise.resolve(p).catch(() => {})) }
  );
  await Promise.all(waitList3);
  eq(NET.tgSent.length + sent.length, 0, '已过期的转发不执行');

  /* ================= 7. 批量删除 + TGBot 删除清理引用 ================= */
  const allRows = (await call(worker, env, '/api/forwards', { headers: H(cookie) })).body.items;
  const delIds = allRows.filter((x) => x.kind === 'tg').map((x) => x.id);
  ok(delIds.length > 0, '删除前置：存在 TG 转发');
  r = await call(worker, env, '/api/forwards', { method: 'DELETE', body: { ids: delIds }, headers: H(cookie) });
  eq(r.body.ok, true, '批量删除 ok');
  r = await call(worker, env, '/api/forwards', { headers: H(cookie) });
  eq(r.body.items.filter((x) => x.kind === 'tg').length, 0, '删除后无 TG 转发');

  r = await call(worker, env, '/api/tgbots', { method: 'DELETE', body: { ids: [botId, bot2.id] }, headers: H(cookie) });
  eq(r.body.ok, true, 'TGBot 批量删除 ok');
  r = await call(worker, env, '/api/tgbots', { headers: H(cookie) });
  eq(r.body.items.length, 0, 'TGBot 已清空');

  /* ================= 8. 回归：四项全空 = 转发所有邮件 / 发信失败写 last_error ================= */
  // 旧版把「发件人/收件人/主题/正文」判为至少填一项，全空直接 400 → 前台只剩一张空表“没反应”
  r = await call(worker, env, '/api/forwards', {
    method: 'POST',
    body: { kind: 'email', target: 'ready@example.net', name: '全部转发', match_type: 'equal', show_chars: 500, valid_days: 0, status: 1 },
    headers: H(cookie),
  });
  eq(r.status, 200, '四项全空允许创建（= 转发所有邮件）');
  eq(r.body.error, undefined, '不再报「发件人、收件人、主题、正文至少填写一项」');

  // 引擎：全空配置对任意来信都命中（与 match_type 无关）
  sent.length = 0;
  sqlite.prepare("UPDATE forwards SET expires_at = NULL WHERE name = '全部转发'").run();
  const waitList4 = [];
  await worker.email(
    { to: 'a@example.com', from: 'nobody@x.com', raw: rawMime('随便什么主题', '随便什么正文') },
    env,
    { waitUntil: (p) => waitList4.push(Promise.resolve(p).catch(() => {})) }
  );
  await Promise.all(waitList4);
  eq(sent.length, 1, '全空配置命中任意来信并转发 1 封');
  eq(sqlite.prepare("SELECT last_error FROM forwards WHERE name = '全部转发'").get().last_error, '', '转发成功后 last_error 清空');

  // 发信失败 → 原因写入 last_error 并随列表返回（不用翻活动日志也能查到“为什么没反应”）
  const realSend = env.SEND_EMAIL.send;
  env.SEND_EMAIL.send = async () => {
    throw new Error('模拟发信失败');
  };
  const waitList5 = [];
  await worker.email(
    { to: 'a@example.com', from: 'nobody@x.com', raw: rawMime('失败测试', '正文') },
    env,
    { waitUntil: (p) => waitList5.push(Promise.resolve(p).catch(() => {})) }
  );
  await Promise.all(waitList5);
  env.SEND_EMAIL.send = realSend;
  const errRow = (await call(worker, env, '/api/forwards?q=' + encodeURIComponent('全部转发'), { headers: H(cookie) })).body.items[0];
  ok(errRow && String(errRow.last_error).indexOf('模拟发信失败') >= 0, '发信失败原因写入 last_error 并随列表返回');

  // EmailMessage 构造函数是 (from, to, raw) 三个位置参数：传对象会被当成 from 而直接抛错，
  // 导致邮箱转发“永远没反应”（Node 测试环境 import 不到 cloudflare:email，只能用源码断言锁住）
  const workerSrc = readFileSync(new URL('../worker.js', import.meta.url), 'utf8');
  ok(/new mod\.EmailMessage\(from,\s*to,\s*raw\)/.test(workerSrc), 'EmailMessage 用 (from, to, raw) 三个位置参数构造');
  ok(!/new mod\.EmailMessage\(\s*\{/.test(workerSrc), 'EmailMessage 不再传单个对象参数');

  /* ================= 9. 回归：单条记账失败不得中断转发循环 ================= */
  // 建表语句就是最终 schema，不做自动迁移。旧库的 forwards 可能缺 last_error 列，
  // 记账的 UPDATE 会抛错；曾经一抛就把整个 for 循环打断，导致一封来信只有一条
  // 配置生效（表现为“邮箱能转、TG 不能转”或反过来）。
  // 约定：记账失败只影响记账本身，不影响本次转发结果，更不中断后面的配置。
  const worker2 = await freshWorker();
  const { sqlite: sq2, env: env2, sent: sent2 } = mkEnv();
  // 先手工建一张「旧版结构」的 forwards 表（无 last_error 列），模拟存量库
  sq2.prepare(
    "CREATE TABLE forwards (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, target TEXT NOT NULL, tg_type TEXT DEFAULT '', bot_ids TEXT DEFAULT '[]', name TEXT NOT NULL, sender TEXT DEFAULT '', recipient TEXT DEFAULT '', subject TEXT DEFAULT '', body TEXT DEFAULT '', match_type TEXT DEFAULT 'contains', block_list TEXT DEFAULT '[]', show_chars INTEGER DEFAULT 500, valid_days INTEGER DEFAULT 0, expires_at TEXT, status INTEGER DEFAULT 1, fwd_count INTEGER DEFAULT 0, created_at TEXT)"
  ).run();
  await call(worker2, env2, '/api/me'); // 触发建表（forwards 已存在，CREATE IF NOT EXISTS 不会补列）
  sq2.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('captcha','0')").run();
  sq2.prepare("INSERT INTO domains (domain, status, created_at, active, route_status) VALUES ('example.com', 1, '2026-01-01T00:00:00.000Z', 1, 1)").run();
  sq2.prepare("INSERT INTO fwd_verify (email, verified_at) VALUES ('a@example.net','2026-01-01T00:00:00.000Z'),('b@example.net','2026-01-01T00:00:00.000Z')").run();
  // 两条配置都四项全空（= 转发所有邮件），任意来信都命中
  sq2
    .prepare("INSERT INTO forwards (kind,target,name,status,created_at) VALUES ('email','a@example.net','存量一',1,'2026-01-01T00:00:00.000Z'),('email','b@example.net','存量二',1,'2026-01-01T00:00:00.000Z')")
    .run();

  sent2.length = 0;
  const waitList6 = [];
  await worker2.email(
    { to: 'inbox@example.com', from: 'nobody@x.com', raw: rawMime('存量库回归', '正文') },
    env2,
    { waitUntil: (p) => waitList6.push(Promise.resolve(p).catch(() => {})) }
  );
  await Promise.all(waitList6);
  eq(sent2.length, 2, '缺列时两条转发都要执行（单条记账失败不得中断循环）');
  const okLogs = sq2.prepare("SELECT COUNT(*) AS c FROM activity WHERE type='forward' AND detail LIKE '转发成功%'").get().c;
  eq(okLogs, 2, '转发成功的事实照常写活动日志（不被记账失败抹掉）');
  ok(
    sq2.prepare("SELECT COUNT(*) AS c FROM activity WHERE detail LIKE '记账失败%缺 last_error 列%'").get().c >= 1,
    '记账失败单独报错并指出缺列，方便手工补 SQL'
  );

  /* ---------------- 汇总 ---------------- */
  if (failures.length) {
    console.error('失败 ' + failures.length + ' 项：');
    for (const f of failures) console.error('  - ' + f);
    process.exit(1);
  }
  console.log('通过 ' + passed + ' 项断言，全部通过 ✅');
  globalThis.fetch = realFetch;
}

await main();
