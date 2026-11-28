/**
 * 收码 API 兼容层测试（node --experimental-sqlite test/recv-api.test.mjs）
 *
 * 两部分：
 *   1. 静态审计：29 条路由 / 4 种收码方言分组 / 单点最深 5 重路径别名 / 5 种 api_key 传法
 *   2. 冒烟测试：node:sqlite 模拟 D1，真实跑 worker.fetch 走一遍全部方言
 *
 * 零依赖（仅用 Node 内置 node:sqlite），退出码 0 = 通过。
 */
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker.js';

/* ---------------- 迷你断言 ---------------- */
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

/* ---------------- 1. 静态审计 ---------------- */
const src = readFileSync(new URL('../worker.js', import.meta.url), 'utf8');
const start = src.indexOf('const RECV_ROUTES = [');
const block = src.slice(start, src.indexOf('];', start));
const entries = [...block.matchAll(/\[\s*'(GET|POST|DELETE)'\s*,\s*'([^']+)'\s*,\s*(\w+)\s*\]/g)].map((m) => ({
  method: m[1],
  path: m[2],
  handler: m[3],
}));

eq(entries.length, 29, '路由绑定总数 = 29 条');

// 4 种收码方言 + 检索/删除通道的分组
const families = { cfcompat: 0, messages: 0, public: 0, channel: 0, direct: 0 };
for (const e of entries) {
  if (/^\/(api\/|admin\/)?(new_address|mails|parsed_mails|settings|parsed_mail)/.test(e.path)) families.cfcompat++;
  else if (e.path.endsWith('/messages')) families.messages++;
  else if (e.path.startsWith('/public/')) families.public++;
  else if (e.path.endsWith('/search') || e.path.endsWith('/batchDelete')) families.channel++;
  else if (e.path.startsWith('/telegram/')) families.direct++;
}
eq(families, { cfcompat: 15, messages: 4, public: 3, channel: 6, direct: 1 }, '方言分组 = 15/4/3/6/1');

// 单点最深 5 重路径别名
const byHandler = {};
for (const e of entries) byHandler[e.handler] = (byHandler[e.handler] || 0) + 1;
eq(Math.max(...Object.values(byHandler)), 5, '单点最深 5 重路径别名');
eq(byHandler.recvMailList, 5, '/mails 列表 5 重别名');
eq(byHandler.recvMailDetail, 5, '/mails/:id 详情 5 重别名');

// 5 种 api_key 传法
const extractBlock = src.slice(src.indexOf('function recvExtractKey'), src.indexOf('async function recvKeyOk'));
ok(/request\.headers\.get\('authorization'\)/.test(extractBlock), '传法 1：Authorization: Bearer');
ok(/x-admin-auth/.test(extractBlock), '传法 2：x-admin-auth');
ok(/x-api-key/.test(extractBlock), '传法 3：x-api-key');
ok(/searchParams\.get\('key'\)/.test(extractBlock), '传法 4：?key=');
ok(/searchParams\.get\('api_key'\)/.test(extractBlock), '传法 5：?api_key=');

/* ---------------- 2. 冒烟测试 ---------------- */

// node:sqlite → D1 接口适配（prepare().bind() 为累积绑定，与 D1 语义一致）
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

const sqlite = new DatabaseSync(':memory:');
const env = { db: makeD1(sqlite) };
const BASE = 'https://meamil.test';
const KEY = 'MeamilKey2026Abc123';

async function call(path, opts = {}) {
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
  return { status: resp.status, headers: resp.headers, body: data };
}

function withKey(method, path, key, body, extraHeaders) {
  return call(path, {
    method,
    body,
    headers: Object.assign({ 'x-admin-auth': key }, extraHeaders || {}),
  });
}

// 预热：触发 ensureDB/initDB 建表
await call('/api/me');
// 关闭登录验证码 + 种数据
sqlite.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('captcha','0')").run();
sqlite
  .prepare("INSERT OR REPLACE INTO domains (domain, status, created_at) VALUES ('example.com', 1, '2026-01-01T00:00:00.000Z')")
  .run();
sqlite
  .prepare(
    "INSERT OR REPLACE INTO mailboxes (address, status, created_at, query_code) VALUES ('demo@example.com', 1, '2026-01-01T00:00:00.000Z', 'TESTCODE1234567890AB')"
  )
  .run();
const insMail = sqlite.prepare(
  'INSERT INTO emails (mailbox, from_name, from_addr, to_addr, subject, preview, body_html, body_text, raw_src, received_at) VALUES (?,?,?,?,?,?,?,?,?,?)'
);
insMail.run(
  'demo@example.com',
  'GitHub',
  'noreply@github.com',
  'demo@example.com',
  '[GitHub] Please verify your email',
  'code 123456',
  '<p>Your code is <b>123456</b></p>',
  'Your code is 123456',
  'From: GitHub <noreply@github.com>\r\nMessage-ID: <abc@example.com>\r\n\r\nYour code is 123456',
  '2026-01-02T10:00:00.000Z'
);
insMail.run(
  'demo@example.com',
  'Login',
  'sec@example.org',
  'demo@example.com',
  'Login code',
  'code 654321',
  '',
  'Your login code is 654321',
  'From: sec@example.org\r\nMessage-ID: <def@example.org>\r\n\r\nYour login code is 654321',
  '2026-01-02T11:00:00.000Z'
);
insMail.run(
  'demo@example.com',
  'Welcome',
  'hello@example.org',
  'demo@example.com',
  'Welcome to example',
  'hello world',
  '',
  'hello world',
  'From: hello@example.org\r\nMessage-ID: <ghi@example.org>\r\n\r\nhello world',
  '2026-01-02T12:00:00.000Z'
);
insMail.run(
  'demo@example.com',
  'HTMLOnly',
  'html@example.org',
  'demo@example.com',
  'HTML only',
  'code 777',
  '<b>code 777</b>',
  '',
  'From: html@example.org\r\nMessage-ID: <jkl@example.org>\r\n\r\n<b>code 777</b>',
  '2026-01-02T13:00:00.000Z'
);

/* --- A. 开关未开：全部 fail-closed --- */
let r = await call('/mails?address=demo@example.com&key=' + KEY);
eq(r.status, 401, '开关未开：/mails → 401');
eq(r.body, { message: 'Unauthorized' }, '开关未开：cf 方言 401 信封');
r = await call('/messages?address=demo@example.com&key=' + KEY);
eq(r.body, { error: 'Unauthorized' }, '开关未开：messages 方言 401 信封');
r = await call('/public/genToken', { method: 'POST', body: {} });
eq(r.body.code, 401, '开关未开：/public 信封 code=401');

/* --- B. 登录后台 + 开开关 + 设 key --- */
r = await call('/api/login', { method: 'POST', body: { username: 'admin', password: '123456' } });
eq(r.status, 200, '管理员登录');
const cookie = r.body.cookie;
r = await call('/api/settings', {
  method: 'POST',
  headers: { cookie },
  body: { recvApiEnabled: '1', apiKey: KEY },
});
eq(r.body.ok, true, '后台设置模块：开启收码 API + 写入共用 key');
eq(r.body.recvApi.enabled, true, '设置返回 enabled=true');

/* --- C. 5 种 api_key 传法全部生效 --- */
r = await call('/mails?address=demo@example.com&key=' + KEY);
eq(r.status, 200, '传法 ?key= 认证通过');
eq(r.body.count, 4, '/mails 计数正确');
r = await call('/mails?address=demo@example.com&api_key=' + KEY);
eq(r.status, 200, '传法 ?api_key= 认证通过');
r = await call('/mails?address=demo@example.com', { headers: { 'x-admin-auth': KEY } });
eq(r.status, 200, '传法 x-admin-auth 认证通过');
r = await call('/mails?address=demo@example.com', { headers: { 'x-api-key': KEY } });
eq(r.status, 200, '传法 x-api-key 认证通过');
r = await call('/mails?address=demo@example.com', { headers: { authorization: 'Bearer ' + KEY } });
eq(r.status, 200, '传法 Authorization: Bearer 认证通过');
r = await call('/mails?address=demo@example.com&key=wrong-key-xxxx');
eq(r.status, 401, '错误 key → 401');
r = await call('/mails?address=demo@example.com');
eq(r.status, 401, '缺 key → 401（fail-closed）');

/* --- D. 5 重路径别名等价 --- */
for (const p of ['/mails', '/api/mails', '/admin/mails', '/parsed_mails', '/api/parsed_mails']) {
  r = await call(p + '?address=demo@example.com&key=' + KEY);
  eq(r.body.count, 4, '别名 ' + p + ' 与 /mails 等价');
}

/* --- E. new_address + 地址令牌 --- */
r = await withKey('POST', '/new_address', KEY, { name: 'auto123' });
eq(r.status, 200, 'POST /new_address 建址');
eq(r.body.address, 'auto123@example.com', '默认域名拼接正确');
ok(!!r.body.jwt && r.body.jwt === r.body.token, 'jwt/token 字段成对返回');
const mbRow = sqlite.prepare("SELECT id FROM mailboxes WHERE address = 'auto123@example.com'").get();
ok(!!mbRow, '邮箱已入库');
eq(r.body.address_id, 0, 'address_id = 0（与源契约一致）');
const jwtParts = r.body.jwt.split('.');
eq(JSON.parse(Buffer.from(jwtParts[0], 'base64url').toString()), { alg: 'HS256', typ: 'JWT' }, '地址令牌 = 标准 JWT 头（HS256）');
const jwtPayload = JSON.parse(Buffer.from(jwtParts[1], 'base64url').toString());
eq(jwtPayload.address, 'auto123@example.com', 'JWT claims 含 address（与源 payload 一致）');
eq(jwtPayload.email, 'auto123@example.com', 'JWT claims 含 email（与源 payload 一致）');
ok(Number.isInteger(jwtPayload.iat) && Number.isInteger(jwtPayload.exp), 'JWT claims 含 iat/exp');
const addrJwt = r.body.jwt;
r = await call('/mails', { headers: { authorization: 'Bearer ' + addrJwt } });
eq(r.status, 200, '地址令牌（Bearer jwt）可收码');
r = await withKey('POST', '/new_address', KEY, { name: 'full@example.com' });
eq(r.body.address, 'full@example.com', 'name 传完整邮箱时拆分域名');
r = await withKey('POST', '/new_address', KEY, { name: 'x', domain: 'unknown.test' });
eq(r.status, 400, '未登记域名 → 400');

/* --- F. /mails/:id 详情（5 重别名）+ 404 --- */
const firstId = sqlite.prepare('SELECT MIN(id) AS id FROM emails').get().id;
r = await call('/mails/' + firstId + '?key=' + KEY);
eq(r.status, 401, 'key 但缺 address → 401（与 mymail-api 契约一致）');
r = await call('/mails/' + firstId + '?key=' + KEY + '&address=demo@example.com');
eq(r.status, 200, '/mails/:id 详情');
eq(r.body.message_id, '<abc@example.com>', 'message_id 从 raw 提取');
ok(r.body.raw.indexOf('From: GitHub') === 0, 'raw 合成 RFC822');
ok(Array.isArray(r.body.html) && r.body.html.length === 1, 'html 为数组');
for (const p of ['/api/mails/', '/admin/mails/', '/parsed_mail/', '/api/parsed_mail/']) {
  r = await call(p + firstId + '?key=' + KEY + '&address=demo@example.com');
  eq(r.status, 200, '详情别名 ' + p + ':id 等价');
}
r = await call('/mails/999999?key=' + KEY + '&address=demo@example.com');
eq(r.status, 404, '不存在的邮件 → 404');

/* --- G. /settings（2 重别名）--- */
r = await call('/settings?key=' + KEY + '&address=demo@example.com');
eq(r.body, { address: 'demo@example.com', send_balance: 9999 }, '/settings 返回地址与余额');
r = await call('/api/settings?key=' + KEY + '&address=demo@example.com');
eq(r.body.send_balance, 9999, '/api/settings 别名等价');

/* --- H. messages 方言（内容协商 + 清空）--- */
r = await call('/messages?address=demo@example.com&key=' + KEY);
eq(Array.isArray(r.body), true, 'messages：无 Authorization → 裸数组');
eq(r.body.length, 3, 'messages：默认 limit=3 取回 3 封');
eq(r.body[0].attachments, [], 'messages：attachments 字段');
const onlyHtml = r.body.find((x) => x.subject === 'HTML only');
eq(onlyHtml.text, '<b>code 777</b>', 'messages：text 回退原始 content（不剥标签，与源 e.text||e.content 一致）');
eq(onlyHtml.html, '<b>code 777</b>', 'messages：html 恒取 content（与源 e.html||e.content 一致）');r = await call('/messages?address=demo@example.com&limit=1', {
  headers: { authorization: 'Bearer ' + KEY },
});
ok(!!r.body.messages && r.body.messages.length === 1, 'messages：带 Authorization → {messages} 包装 + limit 生效');
r = await call('/messages?limit=3&key=' + KEY);
eq(r.status, 400, 'messages：缺 address → 400');
r = await withKey('DELETE', '/messages?address=auto123@example.com', KEY);
eq(r.body, { success: true }, 'DELETE /messages → {success:true}');

/* --- I. public 令牌方言 --- */
r = await call('/public/genToken', { method: 'POST', body: { email: 'admin', password: 'bad' } });
eq(r.body.code, 401, '/public/genToken 错误密码 → code 401');
r = await call('/public/genToken', { method: 'POST', body: { email: 'admin', password: '123456' } });
eq(r.body.code, 200, '/public/genToken 成功');
const dynToken = r.body.data.token;
ok(!!dynToken, '动态令牌已签发');
r = await call('/public/emailList', { method: 'POST', headers: { authorization: dynToken }, body: { subject: '%verify%' } });
eq(r.body.code, 200, '/public/emailList 动态令牌可用');
eq(r.body.data.length, 1, '/public/emailList 明文检索命中');
eq(r.body.data[0].emailId, firstId, '/public/emailList 返回 emailId 等字段');
r = await call('/public/emailList', { method: 'POST', headers: { authorization: dynToken }, body: {} });
eq(r.body.code, 400, '/public/emailList 无筛选条件 → code 400');
r = await call('/public/addUser', {
  method: 'POST',
  headers: { 'x-admin-auth': KEY },
  body: { list: [{ email: 'batch1@example.com' }, { email: 'batch2@example.com' }] },
});
eq(r.body.data.created, 2, '/public/addUser 批量建邮箱');

/* --- J. key 全库明文检索通道 --- */
r = await call('/search?q=654321&key=' + KEY);
eq(r.body.code, 200, '/search 检索成功');
eq(r.body.data.count, 1, '/search 全库明文命中 1 封');
ok(/\/telegram\/getEmail\/eyJ/.test(r.body.data.results[0].link), '/search 附带深链（标准 JWT）');
const deepLink = r.body.data.results[0].link;
r = await call('/api/search?q=654321&key=' + KEY);
eq(r.body.data.count, 1, '/api/search 别名等价');
r = await call('/admin/search?sendEmail=sec@example.org&key=' + KEY);
eq(r.body.data.count, 1, '/admin/search 定向字段检索');
r = await call('/search?toEmail=%40example.com&key=' + KEY);
eq(r.body.data.count, 4, '/search toEmail 模糊 + 自带 % 通配');
r = await call('/search?key=' + KEY);
eq(r.body.code, 400, '/search 无检索条件 → code 400');

/* --- L. 直取方言（深链令牌 / 查询码）--- */
r = await call('/telegram/getEmail/' + deepLink.split('/telegram/getEmail/')[1]);
eq(r.status, 200, '深链令牌渲染');
ok(/immutable/.test(r.headers.get('cache-control') || ''), '深链 Cache-Control: immutable');
ok(typeof r.body === 'string' && r.body.indexOf('654321') > 0, '深链渲染出正文');
const linkPayload = JSON.parse(Buffer.from(deepLink.split('/telegram/getEmail/')[1].split('.')[1], 'base64url').toString());
ok(Number.isInteger(linkPayload.emailId), '深链令牌 claims 为 emailId（与源一致）');
r = await call('/telegram/getEmail/eyJhbGciOiJub25lIn0.eyJmb28iOiJiYXIifQ.bogus');
ok(typeof r.body === 'string' && r.body.indexOf('Access denied') > 0, '伪造令牌 → Access denied');
// HTML 正文必须走沙箱 iframe，禁止脚本执行（XSS 回归）
r = await call('/search?q=123456&key=' + KEY);
const htmlLinkToken = r.body.data.results[0].link.split('/telegram/getEmail/')[1];
r = await call('/telegram/getEmail/' + htmlLinkToken);
ok(typeof r.body === 'string' && r.body.indexOf('sandbox=""') > 0, 'HTML 正文深链 → 沙箱 iframe 渲染');
ok(typeof r.body === 'string' && r.body.indexOf('<p>Your code') === -1, '邮件 HTML 不裸拼进页面（已转义进 srcdoc）');
r = await call('/telegram/getEmail/TESTCODE1234567890AB');
eq(r.body.code, 200, '查询码直取');
eq(r.body.data.address, 'demo@example.com', '查询码直取返回地址');
eq(r.body.data.count, 4, '查询码直取返回最近 20 封内全部');
r = await call('/telegram/getEmail/NOPE1234');
eq(r.body.code, 404, '无效查询码 → code 404');

/* --- L2. 根路径全库接码入口 GET /?key=*** （mymail-api 风格纯文本） --- */
r = await call('/?key=' + KEY);
eq(r.status, 200, 'GET /?key=*** catch-all');
eq(String(r.body).trim().split('\n\n').length, 4, '根入口无条件全库拉取（4 封全在，空行分隔）');
ok(String(r.body).indexOf('654321') > 0, '根入口纯文本输出含正文');
r = await call('/?key=' + KEY + '&limit=2');
eq(String(r.body).trim().split('\n\n').length, 2, '根入口支持 limit');
r = await call('/?key=' + KEY + '&q=654321');
eq(String(r.body).trim().split('\n\n').length, 1, '根入口同样支持 q/定向字段过滤');
r = await call('/?key=WrongKey999');
eq(r.body.code, 401, '根入口错误 key → 401 信封（fail-closed，信封 HTTP 200 与源一致）');
eq(r.body.message, '暗号错误，无权访问', '根入口错误 key 文案与 mymail-api 一致');
r = await call('/');
eq(r.status, 404, '根路径不带凭据不进收码层（测试环境无静态资源 → 404；线上返回管理页）');

/* --- K. 批量删除通道 --- */
r = await withKey('DELETE', '/batchDelete', KEY, {});
eq(r.body.code, 400, '/batchDelete 无条件 → code 400（防误删全库）');
r = await withKey('DELETE', '/batchDelete', KEY, { q: '654321' });
eq(r.body.data.count, 1, '/batchDelete 按检索条件删除');
r = await call('/search?q=654321&key=' + KEY);
eq(r.body.data.count, 0, '删除后检索不到');
const ids = sqlite.prepare('SELECT id FROM emails ORDER BY id LIMIT 2').all().map((x) => x.id);
r = await withKey('DELETE', '/api/batchDelete?ids=' + ids.join(','), KEY);
eq(r.body.data.count, 2, '/api/batchDelete 按 ids 删除（别名）');

/* --- M. 回归：GET /api/settings 不带 key 时仍归后台 --- */
r = await call('/api/settings', { headers: { cookie } });
eq(r.body.username, 'admin', 'GET /api/settings（会话）仍返回后台设置');
ok(r.body.recvApi && r.body.recvApi.key === KEY, '后台设置包含收码 API key 回显');
r = await call('/api/settings');
eq(r.status, 401, 'GET /api/settings（无凭据）→ 后台 401 未登录');

/* --- N2. key 字符规则：只认字母+数字 --- */
r = await call('/api/settings', { method: 'POST', headers: { cookie }, body: { apiKey: 'bad_key.with-symbols' } });
eq(r.status, 400, '含符号的 key 被拒绝（只认字母+数字）');
r = await call('/api/settings', { method: 'POST', headers: { cookie }, body: { apiKey: 'CustomKey987654' } });
eq(r.body.recvApi.key, 'CustomKey987654', '字母+数字 key 完全自定义可保存');
r = await call('/api/settings', { method: 'POST', headers: { cookie }, body: { apiKey: '888' } });
eq(r.body.recvApi.key, '888', '短 key 如 888 可保存（长度完全自定义）');
r = await call('/?key=' + '888');
eq(String(r.body).trim().split('\n\n').length, 1, '短 key 888 全链路认证通过（根入口接码，前序用例删剩 1 封）');
r = await call('/api/settings', { method: 'POST', headers: { cookie }, body: { apiKey: KEY } });

/* --- N. 开关关闭 / 清 key / 自动再生成 --- */
r = await call('/api/settings', { method: 'POST', headers: { cookie }, body: { recvApiEnabled: '0' } });
eq(r.body.recvApi.enabled, false, '开关可关闭');
r = await call('/mails?address=demo@example.com&key=' + KEY);
eq(r.status, 401, '关闭后收码路由一律 401');
r = await call('/api/settings', { method: 'POST', headers: { cookie }, body: { apiKey: '' } });
eq(r.body.recvApi.key, '', 'key 可清空');
r = await call('/api/settings', { method: 'POST', headers: { cookie }, body: { recvApiEnabled: '1' } });
eq(r.body.recvApi.key.length, 48, '空 key 开启时自动生成 48 位随机 key');
ok(/^[A-Za-z0-9]{48}$/.test(r.body.recvApi.key), '自动生成 key 为纯字母+数字');
r = await call('/mails?address=demo@example.com&key=' + KEY);
eq(r.status, 401, '换 key 后旧 key 失效');

/* --- O. 静态资源兜底回归（run_worker_first 边界无关性） --- */
const envAssets = {
  db: env.db,
  ASSETS: {
    async fetch(req) {
      const u = req instanceof URL ? req : new URL(req.url); // worker 对壳页传 URL 对象
      if (u.pathname.startsWith('/assets/')) return new Response('ASSET:' + u.pathname, { status: 200 });
      if (u.pathname === '/' || u.pathname === '/index.html') return new Response('INDEX', { status: 200 });
      return new Response('', { status: 404 });
    },
  },
};
let ra = await worker.fetch(new Request(BASE + '/assets/admin.abc.css'), envAssets, {});
eq(await ra.text(), 'ASSET:/assets/admin.abc.css', '静态资源原样透传（不被管理页壳吞掉）');
ra = await worker.fetch(new Request(BASE + '/some/spa/route'), envAssets, {});
eq(await ra.text(), 'INDEX', '未命中静态资源的路径兜底到管理页壳');
ra = await worker.fetch(new Request(BASE + '/'), envAssets, {});
eq(await ra.text(), 'INDEX', '不带凭据的 / 给管理页');

/* --- P. 公开查信页显示封数（pubListCount） --- */
for (let i = 0; i < 5; i++) {
  insMail.run(
    'demo@example.com',
    'Bot',
    'bot@example.com',
    'demo@example.com',
    'mail ' + i,
    '',
    '<p>hi ' + i + '</p>',
    'hi ' + i,
    'raw ' + i,
    '2026-02-0' + (i + 1) + 'T10:00:00.000Z'
  );
}
const totalMails = sqlite.prepare("SELECT COUNT(*) AS c FROM emails WHERE to_addr = 'demo@example.com'").get().c;
const countLinks = (html) => (String(html).match(/class="pub-mail-link/g) || []).length;
r = await call('/api/settings', { method: 'POST', headers: { cookie }, body: { pubListCount: 3 } });
eq(r.body.ok, true, 'pubListCount 可保存');
r = await call('/TESTCODE1234567890AB');
eq(countLinks(r.body), 3, '公开查询页按设置只列出 3 封');
ok(String(r.body).includes('共 ' + totalMails + ' 封，显示最近 3 封'), '列表标题标注总数与显示数');
r = await call('/api/settings', { method: 'POST', headers: { cookie }, body: { pubListCount: 0 } });
eq(r.body.ok, true, 'pubListCount=0 不报错（自动钳制）');
r = await call('/api/settings', { headers: { cookie } });
eq(r.body.pubListCount, '1', '低于下限自动钳到 1');
r = await call('/api/settings', { method: 'POST', headers: { cookie }, body: { pubListCount: 99999 } });
r = await call('/api/settings', { headers: { cookie } });
eq(r.body.pubListCount, '1000', '超上限自动钳到 1000');
r = await call('/TESTCODE1234567890AB');
eq(countLinks(r.body), totalMails, '上限钳制后全量列出（总数 < 1000）');
ok(String(r.body).includes('全部邮件（' + totalMails + ' 封，点击查看）'), '未超上限时标题不拆分总数/显示数');
r = await call('/api/settings', { method: 'POST', headers: { cookie }, body: { pubListCount: 2, pubPlain: '1' } });
r = await call('/TESTCODE1234567890AB');
eq((String(r.body).match(/ \| /g) || []).length, 2, '纯文本模式同样受显示封数控制');
const oneId = sqlite.prepare("SELECT id FROM emails WHERE to_addr = 'demo@example.com' ORDER BY id DESC LIMIT 1").get().id;
r = await call('/TESTCODE1234567890AB?m=' + oneId);
eq((String(r.body).match(/ \| /g) || []).length, 1, '纯文本模式 ?m= 指定单封不受封数影响');
r = await call('/api/settings', { method: 'POST', headers: { cookie }, body: { pubPlain: '0', pubListCount: 200 } });
eq(r.body.ok, true, '用例收尾恢复默认设置');

/* --- P2. 根入口纯文本格式（mymail-api 全收件风格） --- */
r = await call('/api/settings', { method: 'POST', headers: { cookie }, body: { apiKey: KEY } });
r = await call('/?key=' + KEY);
const rootLines = String(r.body).trim().split('\n\n');
eq(rootLines.length, totalMails, '根入口纯文本逐封列出（条目间空行）');
ok(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \| \S+ -> \S+ \| /.test(rootLines[0]), 'mymail-api 行格式：时间 | 发件人 -> 收件人 | 主题 | 正文');
ok(rootLines[0].indexOf('<') === -1, '正文 HTML 已清理（不出现标签乱码）');
ok(String(r.body).indexOf('-> demo@example.com') > 0, '收件人单行展示');
/* created_at 时间格式与 mymail-api 一致（YYYY-MM-DD HH:mm:ss） */
const tsRe = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
r = await call('/mails?address=demo@example.com&key=' + KEY);
ok(tsRe.test(r.body.results[0].created_at), 'cf 兼容 /mails created_at 为 YYYY-MM-DD HH:mm:ss');
r = await call('/parsed_mails?address=demo@example.com&key=' + KEY);
ok(tsRe.test(r.body.results[0].created_at), 'parsed 别名同格式');
r = await call('/messages?address=demo@example.com&key=' + KEY);
ok(tsRe.test(r.body[0].created_at), 'messages 方言同格式');
r = await call('/telegram/getEmail/TESTCODE1234567890AB');
ok(tsRe.test(r.body.data.results[0].created_at), '查询码直取 JSON 同格式');
/* 无主题 / 纯文本邮件的 subject、html 与 mymail-api 逐方言一致 */
insMail.run(
  'demo@example.com',
  'Bot',
  'bot@example.com',
  'demo@example.com',
  '(无主题)',
  '',
  '<pre>plain only</pre>',
  'plain only',
  'raw plain',
  '2026-02-09T10:00:00.000Z'
);
r = await call('/mails?address=demo@example.com&key=' + KEY);
eq(r.body.results[0].subject, '', 'cf 兼容：无主题 → subject 空串');
eq(r.body.results[0].html, [], 'cf 兼容：纯文本邮件 → html 空数组');
r = await call('/messages?address=demo@example.com&key=' + KEY);
eq(r.body[0].subject, null, 'messages：无主题 → subject null（与源一致）');
eq(r.body[0].html, null, 'messages：纯文本邮件 → html null（与源一致）');
eq(r.body[0].text, 'plain only', 'messages：text 仍是纯文本');
r = await call('/parsed_mails?address=demo@example.com&key=' + KEY);
eq(r.body.results[0].html, [], 'parsed 别名同 cf 格式');
eq(r.body.results[0].subject, '', 'parsed 别名同 cf 格式（subject）');
r = await call('/?key=' + KEY + '&q=NO_SUCH_MAIL_XYZ');
eq(r.body, '暂无相关邮件', '带过滤无命中 → 暂无相关邮件');
sqlite.prepare('DELETE FROM emails').run();
r = await call('/?key=' + KEY);
eq(r.body, '没有匹配邮件', '库空无过滤 → 没有匹配邮件');

/* ---------------- 汇总 ---------------- */
console.log('\n通过 ' + passed + ' 项断言' + (failures.length ? '，失败 ' + failures.length + ' 项' : '，全部通过 ✅'));
if (failures.length) {
  console.error('失败清单：\n - ' + failures.join('\n - '));
  process.exit(1);
}
