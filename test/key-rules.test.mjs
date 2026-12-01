/**
 * 收码规则测试（node --experimental-sqlite test/key-rules.test.mjs）
 *
 * 覆盖 key 接码查看页（根路径带收码凭据访问）与「系统设置 → 收码规则」：
 *   1. 未设置规则 → 默认显示最新 15 封纯文本（text/plain 原样），行格式
 *      「日期时间 | 发件地址 -> 收件地址 | 正文」，不含主题（原「全部接码」显示已移除）
 *   2. 设置规则后按规则显示（只取最新一条规则）；&rule=名称 指定单条；纯文本一律 text/plain
 *   3. 匹配语义（等值=全满足 / 包含=任一满足，发件人/收件人/正文多关键词 | 分隔）
 *   4. 显示设置：搜索范围 / 显示数量 / 屏蔽清单 / 显示字符数 / HTML 显示方式
 *   5. CRUD 校验：重名、至少填一项、删除；status 仅存档不影响显示（开关已移除）
 *   6. GET /api/test/delete（mymail-api 兼容删除，用法保持不变）：多发件人 / 多收件人 /
 *      时间段 / 组合条件 / 无条件 400 / 鉴权 fail-closed
 *
 * 零依赖（仅用 Node 内置 node:sqlite），退出码 0 = 通过。
 */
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

/* ---------------- 冒烟测试 ---------------- */

// node:sqlite → D1 接口适配（bind() 与真实 D1 语义一致：返回只带「本次参数」的新语句，不累积）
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
const KEY = 'MeamilTestKey2026x1';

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
  return { status: resp.status, headers: resp.headers, body: data, text: text };
}

function withKey(method, path, body) {
  return call(path, { method, body, headers: { 'x-admin-auth': KEY } });
}

// HTML 页面里的纯文本提取（htmlResponse 正文），用于断言 HTML 显示方式
function pageText(html) {
  return String(html || '')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

// 预热：触发 ensureDB/initDB 建表
await call('/api/me');
// 关闭登录验证码 + 开启收码 API + 种数据
sqlite.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('captcha','0')").run();
sqlite.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('recvApi','1')").run();
sqlite.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('apiKey',?)").run(KEY);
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
// 邮件 1（10:00，shop → demo，正文含 code）：搜索范围/显示数量/等值测试用
insMail.run(
  'demo@example.com', 'Shop', 'shop@example.com', 'demo@example.com', 'Your order',
  'code 111111', '', 'Your code is 111111',
  'From: shop@example.com\r\nMessage-ID: <m1@example.com>\r\n\r\nYour code is 111111',
  '2026-01-02T10:00:00.000Z'
);
// 邮件 2（11:00，GitHub → demo，HTML 正文含 code）
insMail.run(
  'demo@example.com', 'GitHub', 'noreply@github.com', 'demo@example.com', '[GitHub] Please verify',
  'code 123456', '<p>Your code is <b>123456</b></p>', 'Your code is 123456',
  'From: GitHub <noreply@github.com>\r\nMessage-ID: <m2@example.com>\r\n\r\nYour code is 123456',
  '2026-01-02T11:00:00.000Z'
);
// 邮件 3（12:00，GitHub → other，纯文本正文含屏蔽清单测试段 + code）
insMail.run(
  'demo@example.com', 'GitHub', 'noreply@github.com', 'other@example.com', 'Login alert',
  'code intro', '', 'code intro HEADER-MARK secret part FOOTER-MARK tail text to truncate eventually with more and more padding characters',
  'From: GitHub <noreply@github.com>\r\nMessage-ID: <m3@example.com>\r\n\r\nbody',
  '2026-01-02T12:00:00.000Z'
);

/* --- A. 未设置规则 → 默认显示：最新 15 封纯文本（text/plain），行格式无主题 --- */
let r = await withKey('GET', '/?key=' + KEY);
eq(r.status, 200, 'A1 默认显示 200');
ok(String(r.headers.get('content-type')).includes('text/plain'), 'A2 默认显示 text/plain 原样（字体不变）');
ok(!String(r.headers.get('content-type')).includes('html'), 'A2b 不是 HTML 样式页');
ok(r.text.includes('2026-01-02 12:00:00 | noreply@github.com -> other@example.com | '), 'A3 行格式=「日期时间 | 发件地址 -> 收件地址 | 正文」');
ok(!r.text.includes('Login alert') && !r.text.includes('[GitHub] Please verify'), 'A4 默认显示不含主题');
eq(r.text.split('\n\n').filter((s) => s.trim()).length, 3, 'A5 默认显示全部 3 封（上限 15）');

/* --- B. 鉴权 fail-closed（envelope：HTTP 200 + code 401） --- */
r = await call('/?key=wrongkey999');
eq(r.status, 200, 'B1 key 错误走 envelope');
ok(r.body && r.body.code === 401 && r.body.message === '暗号错误，无权访问', 'B2 401 信封文案');

/* --- C. CRUD：登录后台 → 创建收码规则 --- */
r = await call('/api/login', { method: 'POST', body: { username: 'admin', password: '123456' } });
eq(r.status, 200, 'C1 登录成功');
const cookie = r.headers.get('set-cookie') ? r.headers.get('set-cookie').split(';')[0] : r.body.cookie;

r = await call('/api/keyRules', { method: 'POST', headers: { cookie }, body: { name: '验证码', body: 'code|验证', match_type: 'contains' } });
eq(r.status, 200, 'C2 创建规则 成功');
r = await call('/api/keyRules', { method: 'POST', headers: { cookie }, body: { name: '验证码', body: 'x', match_type: 'contains' } });
eq(r.status, 400, 'C3 重名拒绝');
ok(r.body.error === '规则名称已存在', 'C4 重名文案');
r = await call('/api/keyRules', { method: 'POST', headers: { cookie }, body: { name: '空规则' } });
eq(r.status, 400, 'C5 发件人/收件人/正文至少一项');
r = await call('/api/keyRules', { method: 'POST', headers: { cookie }, body: { name: '', body: 'x' } });
eq(r.status, 400, 'C6 名称必填');

/* --- D. 设置规则后按规则显示（取代默认显示），纯文本 text/plain --- */
r = await withKey('GET', '/?key=' + KEY);
eq(r.status, 200, 'D1 规则显示 200');
ok(String(r.headers.get('content-type')).includes('text/plain'), 'D2 规则纯文本也是 text/plain 原样');
ok(r.text.includes('2026-01-02 12:00:00 | noreply@github.com -> other@example.com | '), 'D3 规则行格式=「日期时间 | 发件地址 -> 收件地址 | 正文」');
ok(!r.text.includes('Login alert'), 'D4 规则输出不含主题');
ok(r.text.includes('code intro'), 'D5 正文出现在规则输出');

/* --- E. 显示数量 / 搜索范围 --- */
r = await call('/api/keyRules', { method: 'POST', headers: { cookie }, body: { name: '两封', body: 'code', match_type: 'contains', show_count: 2, search_scope: 10 } });
eq(r.status, 200, 'E1 创建显示数量 2 的规则');
r = await withKey('GET', '/?key=' + KEY);
let t2 = r.text;
ok(t2.includes('2026-01-02 12:00:00 | noreply@github.com -> other@example.com | '), 'E2a 显示数量 2 → 命中里最新第 1 封');
ok(t2.includes('2026-01-02 11:00:00 | noreply@github.com -> demo@example.com | '), 'E2b 显示数量 2 → 命中里最新第 2 封');
ok(!t2.includes('2026-01-02 10:00:00'), 'E2c 显示数量 2 → 第 3 封不显示');
// 换一个 scope=1 的规则：只看最新 1 封 → 不应命中 11:00 的 code 邮件（若 scope 不限则会显示）
let d = await call('/api/keyRules', { headers: { cookie } });
let twoId = (d.body.items || []).find((x) => x.name === '两封').id;
await call('/api/keyRules', { method: 'DELETE', headers: { cookie }, body: { ids: [twoId] } });
r = await call('/api/keyRules', { method: 'POST', headers: { cookie }, body: { name: '仅最新', sender: 'github', body: 'code', match_type: 'contains', search_scope: 1, show_count: 5 } });
eq(r.status, 200, 'E3 创建搜索范围 1 的规则');
r = await withKey('GET', '/?key=' + KEY);
t2 = r.text;
ok(!t2.includes('2026-01-02 11:00:00 | noreply@github.com'), 'E4 搜索范围 1：更旧的命中邮件不参与显示');
d = await call('/api/keyRules', { headers: { cookie } });
for (const it of d.body.items) await call('/api/keyRules', { method: 'DELETE', headers: { cookie }, body: { ids: [it.id] } });

/* --- F. 匹配语义：等值全满足 / 包含任一满足 --- */
r = await call('/api/keyRules', { method: 'POST', headers: { cookie }, body: { name: '等值命中', sender: 'github', body: 'code', match_type: 'equal', search_scope: 10 } });
eq(r.status, 200, 'F1 创建等值规则');
r = await withKey('GET', '/?key=' + KEY);
ok(r.text.includes('2026-01-02 12:00:00'), 'F2 等值：发件人+正文都命中才通过');
d = await call('/api/keyRules', { headers: { cookie } });
for (const it of d.body.items) await call('/api/keyRules', { method: 'DELETE', headers: { cookie }, body: { ids: [it.id] } });
r = await call('/api/keyRules', { method: 'POST', headers: { cookie }, body: { name: '等值不中', sender: 'github', body: 'not-here', match_type: 'equal', search_scope: 10 } });
r = await withKey('GET', '/?key=' + KEY);
ok(!r.text.includes('12:00:00'), 'F3 等值：任一条件不满足即不通过');
d = await call('/api/keyRules', { headers: { cookie } });
for (const it of d.body.items) await call('/api/keyRules', { method: 'DELETE', headers: { cookie }, body: { ids: [it.id] } });
r = await call('/api/keyRules', { method: 'POST', headers: { cookie }, body: { name: '包含任一', sender: 'no-such-sender', body: 'code', match_type: 'contains', search_scope: 10 } });
r = await withKey('GET', '/?key=' + KEY);
ok(r.text.includes('12:00:00'), 'F4 包含：任一条件满足即通过');
d = await call('/api/keyRules', { headers: { cookie } });
for (const it of d.body.items) await call('/api/keyRules', { method: 'DELETE', headers: { cookie }, body: { ids: [it.id] } });

/* --- G. 屏蔽清单 + 显示字符数（仅纯文本） --- */
r = await call('/api/keyRules', {
  method: 'POST',
  headers: { cookie },
  body: {
    name: '屏蔽截断',
    body: 'code',
    match_type: 'contains',
    search_scope: 10,
    show_chars: 30,
    block_list: JSON.stringify([{ start: 'HEADER-MARK', end: 'FOOTER-MARK' }]),
  },
});
eq(r.status, 200, 'G1 创建屏蔽清单规则');
r = await withKey('GET', '/?key=' + KEY);
t2 = r.text;
ok(!t2.includes('HEADER-MARK') && !t2.includes('FOOTER-MARK') && !t2.includes('secret part'), 'G2 屏蔽清单删除 开始→结尾 整段（含标记）');
ok(t2.includes('code intro') && t2.includes('tail text'), 'G3 屏蔽清单保留段外正文');
ok(!t2.includes('padding characters'), 'G4 显示字符数截断生效');
d = await call('/api/keyRules', { headers: { cookie } });
for (const it of d.body.items) await call('/api/keyRules', { method: 'DELETE', headers: { cookie }, body: { ids: [it.id] } });

/* --- H. 单条规则语义：取最新一条规则；&rule=名称 指定单条；status 不影响显示 --- */
r = await call('/api/keyRules', { method: 'POST', headers: { cookie }, body: { name: '规则甲', body: 'code', match_type: 'contains', search_scope: 10 } });
eq(r.status, 200, 'H0a 创建规则甲');
r = await call('/api/keyRules', { method: 'POST', headers: { cookie }, body: { name: '规则乙', sender: 'shop', match_type: 'contains', search_scope: 10 } });
eq(r.status, 200, 'H0b 创建规则乙');
r = await withKey('GET', '/?key=' + KEY);
t2 = r.text;
ok(t2.includes('2026-01-02 10:00:00') && !t2.includes('2026-01-02 12:00:00'), 'H1 未带 rule 参数：只跑最新一条规则（规则乙）');
r = await withKey('GET', '/?key=' + KEY + '&rule=' + encodeURIComponent('规则甲'));
t2 = r.text;
ok(t2.includes('2026-01-02 12:00:00') && !t2.includes('2026-01-02 10:00:00'), 'H2 &rule=名称 指定单条（规则甲）');
r = await withKey('GET', '/?key=' + KEY + '&rule=' + encodeURIComponent('不存在'));
eq(r.status, 404, 'H3 未知规则 404');
ok(String(r.text).includes('规则不存在'), 'H4 未知规则文案');
d = await call('/api/keyRules', { headers: { cookie } });
let jiaId = (d.body.items || []).find((x) => x.name === '规则甲').id;
r = await call('/api/keyRules/' + jiaId, { method: 'PUT', headers: { cookie }, body: { status: 0 } });
eq(r.status, 200, 'H5 status 仍可存档（仅存档）');
r = await withKey('GET', '/?key=' + KEY + '&rule=' + encodeURIComponent('规则甲'));
eq(r.status, 200, 'H6 status 不影响显示（开关已移除）');
ok(r.text.includes('2026-01-02 12:00:00'), 'H7 停用存档后规则照常显示');

/* --- I. HTML 显示方式（沙箱 iframe 整页打印） --- */
d = await call('/api/keyRules', { headers: { cookie } });
for (const it of d.body.items) await call('/api/keyRules', { method: 'DELETE', headers: { cookie }, body: { ids: [it.id] } });
r = await call('/api/keyRules', { method: 'POST', headers: { cookie }, body: { name: 'HTML规则', sender: 'github', match_type: 'contains', show_mode: 'html', search_scope: 10 } });
r = await withKey('GET', '/?key=' + KEY);
eq(r.status, 200, 'I1 HTML 显示 200');
ok(String(r.headers.get('content-type')).includes('text/html'), 'I2 HTML 显示 text/html');
ok(r.text.includes('<iframe class="frame" sandbox='), 'I3 HTML 显示走沙箱 iframe 整页打印');
ok(r.text.includes('Login alert'), 'I4 HTML 显示含主题头');

/* --- J. 默认显示上限 15 封（未设置规则） --- */
d = await call('/api/keyRules', { headers: { cookie } });
for (const it of d.body.items) await call('/api/keyRules', { method: 'DELETE', headers: { cookie }, body: { ids: [it.id] } });
sqlite.prepare('DELETE FROM emails').run();
for (let i = 0; i < 20; i++) {
  const mm = String(i).padStart(2, '0');
  insMail.run('demo@example.com', 'S' + i, 's' + i + '@example.com', 'demo@example.com', 'subj' + i, 'body' + i, '', 'body text ' + i, 'raw', '2026-01-02T10:' + mm + ':00.000Z');
}
r = await withKey('GET', '/?key=' + KEY);
eq(r.status, 200, 'J1 默认显示 200');
ok(String(r.headers.get('content-type')).includes('text/plain'), 'J2 默认显示 text/plain');
eq(r.text.split('\n\n').filter((s) => s.trim()).length, 15, 'J3 默认显示上限 15 封');
ok(r.text.startsWith('2026-01-02 10:19:00 | s19@example.com -> demo@example.com | '), 'J4 最新一封在最前');
ok(!r.text.includes('2026-01-02 10:00:00'), 'J5 第 16 封起不显示');

/* --- K. 改名重名校验 --- */
r = await call('/api/keyRules', { method: 'POST', headers: { cookie }, body: { name: 'K规则1', body: 'x1', match_type: 'contains' } });
r = await call('/api/keyRules', { method: 'POST', headers: { cookie }, body: { name: 'K规则2', body: 'x2', match_type: 'contains' } });
d = await call('/api/keyRules', { headers: { cookie } });
const id1 = (d.body.items || []).find((x) => x.name === 'K规则1').id;
r = await call('/api/keyRules/' + id1, { method: 'PUT', headers: { cookie }, body: { name: 'K规则2', body: 'x' } });
eq(r.status, 400, 'K1 改名撞重名拒绝');
r = await call('/api/keyRules/' + id1, { method: 'PUT', headers: { cookie }, body: { name: '新名字', body: 'x', sender: '', recipient: '' } });
eq(r.status, 200, 'K2 正常改名');
r = await call('/api/keyRules', { headers: { cookie } });
ok((r.body.items || []).some((x) => x.name === '新名字'), 'K3 列表可见新名字');

/* --- L. GET /api/test/delete（mymail-api 兼容删除，用法保持不变） --- */
const reseedMails = () => {
  sqlite.prepare('DELETE FROM emails').run();
  insMail.run('demo@example.com', 'Shop', 'shop@example.com', 'demo@example.com', 'Your order', 'code 111111', '', 'Your code is 111111', 'raw1', '2026-01-02T10:00:00.000Z');
  insMail.run('demo@example.com', 'GitHub', 'noreply@github.com', 'demo@example.com', '[GitHub] Please verify', 'code 123456', '<p>Your code is <b>123456</b></p>', 'Your code is 123456', 'raw2', '2026-01-02T11:00:00.000Z');
  insMail.run('demo@example.com', 'GitHub', 'noreply@github.com', 'other@example.com', 'Login alert', 'code intro', '', 'code intro tail', 'raw3', '2026-01-02T12:00:00.000Z');
};
// 无任何条件 → 400（防误删全库）
r = await withKey('GET', '/api/test/delete');
eq(r.status, 200, 'L1 无条件走 envelope');
ok(r.body && r.body.code === 400, 'L2 无条件 400 信封');
// 删除多个发件人（逗号分隔）
reseedMails();
r = await withKey('GET', '/api/test/delete?sendEmail=' + encodeURIComponent('shop@example.com,noreply@github.com'));
eq(r.body.data.count, 3, 'L3 sendEmail 逗号分隔多发件人');
// 删除多个收件人（逗号分隔）
reseedMails();
r = await withKey('GET', '/api/test/delete?toEmail=' + encodeURIComponent('demo@example.com,other@example.com'));
eq(r.body.data.count, 3, 'L4 toEmail 逗号分隔多收件人');
reseedMails();
r = await withKey('GET', '/api/test/delete?toEmail=' + encodeURIComponent('other@example.com'));
eq(r.body.data.count, 1, 'L5 地址精确匹配只删命中的 1 封');
// 删除时间段内所有邮件（纯日期含当天）
reseedMails();
r = await withKey('GET', '/api/test/delete?startTime=2026-01-02&endTime=2026-01-02');
eq(r.body.data.count, 3, 'L6 startTime/endTime 纯日期含当天');
// 时间段 + 发件人组合
reseedMails();
r = await withKey('GET', '/api/test/delete?startTime=' + encodeURIComponent('2026-01-02T11:00:00') + '&sendEmail=noreply%40github.com');
eq(r.body.data.count, 2, 'L7 时间段 + 发件人组合（AND）');
// 鉴权 fail-closed
r = await call('/api/test/delete?toEmail=' + encodeURIComponent('other@example.com'), { headers: { 'x-admin-auth': 'wrong' } });
ok(r.body && r.body.code === 401, 'L8 key 错误 401 信封');

/* --- M. 发件人/收件人多关键词（| 分隔，条件内任一命中） --- */
reseedMails();
d = await call('/api/keyRules', { headers: { cookie } });
for (const it of d.body.items) await call('/api/keyRules', { method: 'DELETE', headers: { cookie }, body: { ids: [it.id] } });
r = await call('/api/keyRules', { method: 'POST', headers: { cookie }, body: { name: '多关键词', sender: 'shop|github', match_type: 'contains', search_scope: 10, show_count: 5 } });
eq(r.status, 200, 'M1 创建发件人多关键词规则');
r = await withKey('GET', '/?key=' + KEY);
t2 = r.text;
ok(t2.includes('2026-01-02 10:00:00 | shop@example.com -> demo@example.com | ') && t2.includes('2026-01-02 12:00:00 | noreply@github.com -> other@example.com | '), 'M2 发件人 | 多关键词任一命中');
d = await call('/api/keyRules', { headers: { cookie } });
for (const it of d.body.items) await call('/api/keyRules', { method: 'DELETE', headers: { cookie }, body: { ids: [it.id] } });
r = await call('/api/keyRules', { method: 'POST', headers: { cookie }, body: { name: '收件人多', recipient: 'demo|other', match_type: 'contains', search_scope: 10, show_count: 5 } });
r = await withKey('GET', '/?key=' + KEY);
t2 = r.text;
ok(t2.includes('2026-01-02 10:00:00') && t2.includes('2026-01-02 12:00:00'), 'M3 收件人 | 多关键词任一命中');
d = await call('/api/keyRules', { headers: { cookie } });
for (const it of d.body.items) await call('/api/keyRules', { method: 'DELETE', headers: { cookie }, body: { ids: [it.id] } });
r = await call('/api/keyRules', { method: 'POST', headers: { cookie }, body: { name: '等值多', sender: 'shop|zzz', body: 'code', match_type: 'equal', search_scope: 10, show_count: 5 } });
r = await withKey('GET', '/?key=' + KEY);
t2 = r.text;
ok(t2.includes('2026-01-02 10:00:00') && !t2.includes('2026-01-02 11:00:00') && !t2.includes('2026-01-02 12:00:00'), 'M4 等值 + 多关键词：命中 shop|zzz 且含 code 才通过');

/* ---------------- 汇总 ---------------- */
if (failures.length) {
  console.error('失败 ' + failures.length + ' 项：');
  for (const f of failures) console.error('  - ' + f);
  process.exit(1);
}
console.log('通过 ' + passed + ' 项断言，全部通过 ✅');
