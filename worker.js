/**
 * Meamil - 域名邮箱管理
 * Cloudflare Workers + D1（接口层）+ Static Assets（管理界面静态资源）
 *
 * 目录结构：
 *   worker.js   —— 本文件，只写接口：/api/*、收信处理、公开查询页（/<查询码>）
 *   src/        —— 管理界面源码（index.html 模板 + admin.css + admin.js + _headers）
 *   build.mjs   —— 构建脚本：esbuild 压缩 + 内容哈希文件名 → 输出到 public/
 *   public/     —— 构建产物，由 Cloudflare 边缘直接提供，不消耗 Worker 请求额度
 *
 * 部署（wrangler 命令行或 GitHub 仓库 xzek/meamil 集成自动部署）：
 *   1. npm install && npm run build   （wrangler deploy 时自动执行，无需手动）
 *   2. npx wrangler deploy
 *   3. D1 数据库 meamil 自动创建并绑定（wrangler.toml 已配置）
 *   4. Email Routing：把域名的收信路由（如 *@your-domain.com）指向该 Worker
 *   5. 访问 https://<worker域名>/ 进入管理后台（index.html 由静态资源直接输出）
 *
 * 数据表在首次请求时自动创建，无需手动执行 SQL。
 * 所有配置（用户名/密码/域名/时区等）均保存在 D1 中。
 * 默认管理账号：admin / 123456
 */

export default {
  async fetch(request, env, ctx) {
    if (!env.db) {
      return json({ error: '缺少 D1 绑定：请将数据库 meamil 绑定为变量名 db' }, 500);
    }
    const url = new URL(request.url);
    // 收码 API 兼容层（30 条公开路由）：命中即处理；
    // GET /api/settings 与后台设置接口同名，不带 key 凭据时回落给 handleApi；
    // 根路径 GET / 带收码凭据（?key=*** 全库接码入口，mymail-api 风格纯文本），不带凭据仍是管理页
    if (recvIsApiPath(url.pathname) || (url.pathname === '/' && recvExtractKey(request, url))) {
      await ensureDB(env.db);
      const recvResp = await recvFetch(request, env, url);
      if (recvResp) return recvResp;
    }
    if (url.pathname.startsWith('/api/')) {
      await ensureDB(env.db);
      return handleApi(request, env, url);
    }
    // 公开查询页：/<查询码> 免登录查看对应邮箱的邮件
    if (url.pathname.length > 1) {
      const code = decodeURIComponent(url.pathname.slice(1));
      if (/^[A-Za-z0-9_-]{4,32}$/.test(code)) {
        await ensureDB(env.db);
        return renderQueryPage(env.db, code);
      }
    }
    // 兜底：先按原样透传静态资源（/assets/*、favicon 等），未命中再回管理页壳
    // （旧链接/直达路径/SPA 路由）。这样无论 run_worker_first 命中范围多大都不会误吞资源。
    if (env.ASSETS) {
      const asset = await env.ASSETS.fetch(request);
      if (asset && asset.status !== 404) return asset;
      return env.ASSETS.fetch(new URL('/index.html', request.url));
    }
    return new Response('Not Found', { status: 404 });
  },

  async email(message, env, ctx) {
    if (!env.db) return;
    try {
      await ensureDB(env.db);
      const to = (message.to || '').toLowerCase().trim();
      const domain = to.split('@')[1] || '';
      const dom = await env.db
        .prepare('SELECT id FROM domains WHERE domain = ? AND status = 1')
        .bind(domain)
        .first();
      if (!dom) return; // 域名未登记，直接丢弃
      const mb = await env.db
        .prepare('SELECT id, status FROM mailboxes WHERE address = ?')
        .bind(to)
        .first();
      if (mb && mb.status === 0) return; // 邮箱已停用
      if (!mb) {
        // 通配开关关闭：仅全部邮箱中的地址可收信
        const wildcard = await getSetting(env.db, 'wildcard', '1');
        if (wildcard !== '1') return;
        // 通配自动建号：未登记地址自动加入全部邮箱并生成唯一查询码（双码同库，不出重码）
        const code = await genUniqueQueryCode(env.db);
        if (!code) return; // 极端情况生成不出唯一码：宁可不建号也不出重码
        await env.db
          .prepare('INSERT OR IGNORE INTO mailboxes (address, status, created_at, query_code) VALUES (?,?,?,?)')
          .bind(to, 1, nowISO(), code)
          .run();
        await logActivity(env.db, 'mailbox', '来信自动创建邮箱 ' + to + '（查询码 ' + code + '）');
        // 仅自动建号的邮箱：绑定「全接收」规则，查询码页直接显示全部来信（手动添加的邮箱不受影响）
        const created = await env.db.prepare('SELECT id FROM mailboxes WHERE address = ?').bind(to).first();
        if (created) await bindCatchAllRule(env.db, created.id);
      }

      const raw = await new Response(message.raw).text();
      const p = parseEmail(raw);
      const fromAddr = (p.from.address || message.from || '').toLowerCase();
      const receivedAt = new Date().toISOString();
      const mailRow = {
        from_name: p.from.name || '',
        from_addr: fromAddr,
        to_addr: to,
        subject: p.subject,
        body_html: p.html.slice(0, 100000),
        body_text: p.text.slice(0, 20000),
        raw_src: raw.slice(0, 200000),
        received_at: receivedAt,
      };
      await env.db
        .prepare(
          'INSERT INTO emails (mailbox, from_name, from_addr, to_addr, subject, preview, body_html, body_text, raw_src, received_at) VALUES (?,?,?,?,?,?,?,?,?,?)'
        )
        .bind(to, mailRow.from_name, mailRow.from_addr, to, p.subject, p.preview, mailRow.body_html, mailRow.body_text, mailRow.raw_src, receivedAt)
        .run();
      await logActivity(env.db, 'mail', '收到来自 ' + (fromAddr || '未知发件人') + ' 的邮件：' + p.subject);
      // 「转发设置」：按各条转发配置匹配后转发到邮箱 / Telegram（不阻塞收信）
      if (ctx && ctx.waitUntil) {
        ctx.waitUntil(processForwards(env, mailRow).catch(() => {}));
        // 顺手清理过期邮件，防止 D1 存储无限增长（不阻塞收信）
        ctx.waitUntil(cleanupExpired(env.db).catch(() => {}));
      }
    } catch (e) {
      console.error('email handler error:', e && e.message);
    }
  },
};

/* ---------------- 基础工具 ---------------- */

function json(data, status, extraHeaders) {
  const headers = { 'content-type': 'application/json; charset=utf-8' };
  if (extraHeaders) Object.assign(headers, extraHeaders);
  return new Response(JSON.stringify(data), { status: status || 200, headers });
}

function nowISO() {
  return new Date().toISOString();
}

async function sha256Hex(str) {
  const buf = new TextEncoder().encode(str);
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function hmacSign(secret, data) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function randomHex(bytes) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return [...arr].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const QUERY_CODE_LEN = 20; // 查询码固定 20 位
const CODE_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const RESERVED_CODES = new Set([
  // 与静态资源路径冲突的保留字，禁止作为查询码
  'index',
  'assets',
  // 与收码 API 兼容层单段路由冲突的保留字（/mails 等会被 API 接管，查信页需避开）
  'mails',
  'messages',
  'settings',
  'new_address',
  'parsed_mails',
  'parsed_mail',
  'search',
  'batchdelete',
]);

function randStr(len, chars) {
  chars = chars || CODE_CHARS;
  let out = '';
  const limit = 256 - (256 % chars.length); // 拒绝采样，避免取模偏置
  while (out.length < len) {
    const arr = new Uint8Array(len - out.length);
    crypto.getRandomValues(arr);
    for (const b of arr) {
      if (b < limit) out += chars[b % chars.length];
      if (out.length === len) break;
    }
  }
  return out;
}

function randCode(len) {
  // 查询码随机段：大写字母+数字（全局唯一由 genQueryCode 保证）
  return randStr(len == null ? QUERY_CODE_LEN : len);
}

function randDigits(len) {
  // 随机数字串（随机生成邮箱时的本地部分）
  return randStr(len, '0123456789');
}

function randInt(min, max) {
  // [min, max] 闭区间随机整数
  if (max <= min) return min;
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return min + (arr[0] % (max - min + 1));
}

const LOWER_CHARS = 'abcdefghijklmnopqrstuvwxyz';
const ALNUM_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'; // 收码 API key 自动生

/* 邮箱本地部分（前缀）随机生成：
   mixed          混合：字母+数字随机（默认）
   letters        纯字母（小写 a-z）
   digits         纯数字
   letters-digits 前字母+数字（对半拆，多的一位给字母）
   digits-letters 前数字+字母（对半拆，多的一位给数字） */
function randLocalPart(type, len) {
  const half = Math.ceil(len / 2);
  switch (type) {
    case 'letters':
      return randStr(len, LOWER_CHARS);
    case 'digits':
      return randDigits(len);
    case 'letters-digits':
      return randStr(half, LOWER_CHARS) + randDigits(len - half);
    case 'digits-letters':
      return randDigits(half) + randStr(len - half, LOWER_CHARS);
    default:
      return randStr(len, LOWER_CHARS + '0123456789'); // mixed
  }
}

/* 生成 20 位大写字母+数字查询码（全局唯一）。
   prefix 可选：前缀原样保留，随机段补齐到 20 位为止；
   seen 为本批次已用查询码集合（可选）。
   返回 null 表示无法生成唯一码（如前缀占满 20 位且已被占用） */
async function genQueryCode(db, prefix, seen) {
  const pre = String(prefix || '').trim().slice(0, QUERY_CODE_LEN);
  const fixed = pre.length >= QUERY_CODE_LEN;
  for (let attempt = 0; attempt < 30; attempt++) {
    const code = fixed ? pre : pre + randCode(QUERY_CODE_LEN - pre.length);
    if (seen && seen.has(code)) {
      if (fixed) return null;
      continue;
    }
    const dup = await db.prepare('SELECT id FROM mailboxes WHERE query_code = ?').bind(code).first();
    if (!dup) return code;
    if (fixed) return null;
  }
  return null;
}

/* 自动生成唯一查询码：genQueryCode 多次失败后用随机码兜底，
   但随机码也必须过全局唯一检查——绝不产出重码。失败返回 null */
async function genUniqueQueryCode(db) {
  for (let i = 0; i < 3; i++) {
    const code = await genQueryCode(db);
    if (code) return code;
  }
  for (let i = 0; i < 30; i++) {
    const code = randCode(QUERY_CODE_LEN);
    if (!(await codeConflict(db, code, 0))) return code;
  }
  return null;
}

/* 查询码全局唯一：code 不能与任何行的 query_code 重复。
   exceptId 排除自身正在改写的那行（其余一律算冲突） */
async function codeConflict(db, code, exceptId) {
  const row = await db.prepare('SELECT id FROM mailboxes WHERE query_code = ? AND id <> ?').bind(code, exceptId || 0).first();
  return !!row;
}

/* ---------------- 数据库初始化（自动建表 + 初始数据写入 D1） ---------------- */

async function initDB(db) {
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)'),
    db.prepare(
      'CREATE TABLE IF NOT EXISTS domains (id INTEGER PRIMARY KEY AUTOINCREMENT, domain TEXT UNIQUE NOT NULL, status INTEGER DEFAULT 1, created_at TEXT, nameservers TEXT, cf_zone_id TEXT, active INTEGER DEFAULT 0, route_status INTEGER DEFAULT 0, https_on INTEGER DEFAULT 0)'
    ),
    db.prepare(
      'CREATE TABLE IF NOT EXISTS mailboxes (id INTEGER PRIMARY KEY AUTOINCREMENT, address TEXT UNIQUE NOT NULL, status INTEGER DEFAULT 1, created_at TEXT, query_code TEXT)'
    ),
    db.prepare(
      'CREATE TABLE IF NOT EXISTS rules (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, sender TEXT DEFAULT \'\', recipient TEXT DEFAULT \'\', subject TEXT DEFAULT \'\', body TEXT DEFAULT \'\', match_type TEXT DEFAULT \'contains\', status INTEGER DEFAULT 1, created_at TEXT, search_scope INTEGER DEFAULT 5, show_count INTEGER DEFAULT 1, show_mode TEXT DEFAULT \'text\', block_list TEXT DEFAULT \'[]\', show_chars INTEGER DEFAULT 500)'
    ),
    db.prepare(
      'CREATE TABLE IF NOT EXISTS key_rules (id INTEGER PRIMARY KEY AUTOINCREMENT, sender TEXT DEFAULT \'\', recipient TEXT DEFAULT \'\', subject TEXT DEFAULT \'\', body TEXT DEFAULT \'\', match_type TEXT DEFAULT \'contains\', status INTEGER DEFAULT 1, created_at TEXT, search_scope INTEGER DEFAULT 5, show_count INTEGER DEFAULT 1, show_mode TEXT DEFAULT \'text\', block_list TEXT DEFAULT \'[]\', show_chars INTEGER DEFAULT 500)'
    ),
    db.prepare(
      'CREATE TABLE IF NOT EXISTS emails (id INTEGER PRIMARY KEY AUTOINCREMENT, mailbox TEXT, from_name TEXT, from_addr TEXT, to_addr TEXT, subject TEXT, preview TEXT, body_html TEXT, body_text TEXT, received_at TEXT, raw_src TEXT)'
    ),
    db.prepare(
      'CREATE TABLE IF NOT EXISTS activity (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT, detail TEXT, created_at TEXT)'
    ),
    db.prepare(
      'CREATE TABLE IF NOT EXISTS mailbox_rules (mailbox_id INTEGER NOT NULL, rule_id INTEGER NOT NULL, PRIMARY KEY (mailbox_id, rule_id))'
    ),
    // 「转发设置」：邮箱 / Telegram 统一转发配置（全新建表，无迁移）
    db.prepare(
      'CREATE TABLE IF NOT EXISTS forwards (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, target TEXT NOT NULL, tg_type TEXT DEFAULT \'\', bot_ids TEXT DEFAULT \'[]\', name TEXT NOT NULL, sender TEXT DEFAULT \'\', recipient TEXT DEFAULT \'\', subject TEXT DEFAULT \'\', body TEXT DEFAULT \'\', match_type TEXT DEFAULT \'contains\', block_list TEXT DEFAULT \'[]\', show_chars INTEGER DEFAULT 500, valid_days INTEGER DEFAULT 0, expires_at TEXT, status INTEGER DEFAULT 1, fwd_count INTEGER DEFAULT 0, last_error TEXT DEFAULT \'\', created_at TEXT)'
    ),
    db.prepare(
      'CREATE TABLE IF NOT EXISTS tg_bots (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, username TEXT DEFAULT \'\', token TEXT NOT NULL, status INTEGER DEFAULT 1, created_at TEXT)'
    ),
    // 邮箱验证状态（「验证」按钮复查 Cloudflare 目标地址，验证成功后才允许添加邮箱转发）
    db.prepare(
      'CREATE TABLE IF NOT EXISTS fwd_verify (email TEXT PRIMARY KEY, verified_at TEXT, cf_verified_at TEXT)'
    ),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_forwards_kind ON forwards (kind)'),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_mailbox_rules_rule ON mailbox_rules (rule_id)'),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_emails_to ON emails (to_addr)'),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_emails_time ON emails (received_at)'),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_emails_from ON emails (from_addr)'),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_emails_to_time ON emails (to_addr, received_at)'),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_mailboxes_code ON mailboxes (query_code)'),
    // 微软邮箱（Graph API）预留配置模块已整体移除：连带清掉旧库存放的凭据，确保无残留
    db.prepare("DELETE FROM settings WHERE key IN ('ms_client_id','ms_client_secret','ms_refresh_token')"),
  ]);
  const has = await db.prepare('SELECT value FROM settings WHERE key = ?').bind('username').first();
  if (!has) {
    await db.batch([
      db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').bind('username', 'admin'),
      db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').bind('password', await sha256Hex('123456')),
      db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').bind('secret', randomHex(32)),
      db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').bind('mailTime', 'original'),
    ]);
    await logActivity(db, 'system', '系统初始化完成，默认账号 admin / 123456');
  }
}

/* ---------------- 邮件保留期：自动清理旧邮件，防止撑爆 D1 ---------------- */
async function cleanupExpired(db) {
  const days = parseInt(await getSetting(db, 'retentionDays', '30'), 10) || 0;
  if (days > 0) {
    const cutoff = new Date(Date.now() - days * 86400000).toISOString();
    await db.prepare('DELETE FROM emails WHERE received_at < ?').bind(cutoff).run();
  }
  // 活动日志只保留最近 500 条，避免无限膨胀
  await db.prepare('DELETE FROM activity WHERE id NOT IN (SELECT id FROM activity ORDER BY id DESC LIMIT 500)').run();
}

/* ---------------- DB 懒初始化：每个 isolate 仅执行一次，并发请求共享 ---------------- */
let dbReady = null;
function ensureDB(db) {
  if (!dbReady) {
    dbReady = initDB(db).catch((e) => {
      dbReady = null; // 初始化失败时下次请求可重试
      throw e;
    });
  }
  return dbReady;
}

async function getSetting(db, key, def) {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first();
  return row ? row.value : def;
}

async function setSetting(db, key, value) {
  await db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').bind(key, value).run();
}

async function logActivity(db, type, detail) {
  await db.prepare('INSERT INTO activity (type, detail, created_at) VALUES (?,?,?)').bind(type, detail, nowISO()).run();
}

/* ---------------- 会话（HMAC 签名 Cookie，密钥存 D1） ---------------- */

async function createSession(db, username) {
  const secret = await getSetting(db, 'secret', '');
  const exp = Date.now() + 7 * 24 * 3600 * 1000;
  const payload = username + '|' + exp;
  const sig = await hmacSign(secret, payload);
  return btoa(payload + '|' + sig);
}

async function verifySession(db, cookieHeader) {
  if (!cookieHeader) return null;
  const m = cookieHeader.match(/(?:^|;\s*)meamil_session=([^;]+)/);
  if (!m) return null;
  try {
    const raw = atob(m[1]);
    const idx = raw.lastIndexOf('|');
    const sig = raw.slice(idx + 1);
    const payload = raw.slice(0, idx);
    const secret = await getSetting(db, 'secret', '');
    const expect = await hmacSign(secret, payload);
    if (sig !== expect) return null;
    const parts = payload.split('|');
    const exp = parseInt(parts[1], 10);
    if (!exp || exp < Date.now()) return null;
    return parts[0];
  } catch (e) {
    return null;
  }
}

function sessionCookie(token) {
  return 'meamil_session=' + token + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800';
}

/* ---------------- 登录图片验证码（无状态，HMAC 签名，无需建表） ---------------- */
const CAPTCHA_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // 去掉易混的 0/O/1/I/L
const CAPTCHA_TTL_MS = 5 * 60 * 1000; // 有效期 5 分钟

function captchaDataUrl(svg) {
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

// 生成验证码图片（SVG，含干扰线/干扰点/旋转字符）
function makeCaptchaSvg(code) {
  const w = 132, h = 44;
  let s = '<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h + '" viewBox="0 0 ' + w + ' ' + h + '">';
  s += '<rect width="100%" height="100%" fill="#eef2f8"/>';
  for (let i = 0; i < 5; i++) {
    s += '<line x1="' + randInt(0, w) + '" y1="' + randInt(0, h) + '" x2="' + randInt(0, w) + '" y2="' + randInt(0, h) + '" stroke="#9db2d6" stroke-width="1" opacity="0.55"/>';
  }
  for (let i = 0; i < 20; i++) {
    s += '<circle cx="' + randInt(0, w) + '" cy="' + randInt(0, h) + '" r="1.5" fill="#7c93c2" opacity="0.7"/>';
  }
  const colors = ['#2f54eb', '#f53f3f', '#00a854', '#d46b08', '#722ed1'];
  const step = w / (code.length + 1);
  for (let i = 0; i < code.length; i++) {
    const x = step * (i + 1);
    const y = h / 2 + randInt(-5, 5);
    const rot = randInt(-24, 24);
    const color = colors[randInt(0, colors.length - 1)];
    s += '<text x="' + x + '" y="' + y + '" font-family="Arial, sans-serif" font-size="' + randInt(26, 32) + '" font-weight="bold" fill="' + color + '" text-anchor="middle" dominant-baseline="central" transform="rotate(' + rot + ' ' + x + ' ' + y + ')">' + code[i] + '</text>';
  }
  s += '</svg>';
  return s;
}

// 把「答案哈希 + 过期时间」签名打包成 token，客户端只拿到哈希，无法反推答案
async function signCaptcha(secret, codeHash, exp) {
  const payload = codeHash + '|' + exp;
  const sig = await hmacSign(secret, payload);
  return btoa(payload + '|' + sig);
}

// 校验：签名有效 + 未过期 + 答案哈希匹配（大小写不敏感）
async function verifyCaptcha(secret, token, answer) {
  try {
    const raw = atob(String(token || ''));
    const i = raw.lastIndexOf('|');
    const sig = raw.slice(i + 1);
    const payload = raw.slice(0, i);
    const j = payload.lastIndexOf('|');
    const codeHash = payload.slice(0, j);
    const exp = parseInt(payload.slice(j + 1), 10);
    if (!exp || Date.now() > exp) return false;
    if ((await hmacSign(secret, payload)) !== sig) return false;
    return (await sha256Hex(String(answer || '').trim().toLowerCase())) === codeHash;
  } catch (e) {
    return false;
  }
}

/* ---------------- Cloudflare API 对接（托管域名 / 名称服务器 / 邮件路由） ---------------- */

const CF_API = 'https://api.cloudflare.com/client/v4';
// Cloudflare 免费计划（Free Website）ID，添加域名时自动选用
const CF_FREE_PLAN_ID = '0feeeeeeeeeeeeeeeeeeeeeeeeeeeeee';

function maskToken(token) {
  if (!token) return '';
  if (token.length <= 10) return token.slice(0, 2) + '******';
  return token.slice(0, 6) + '******' + token.slice(-4);
}

/* CF API Token 双槽位：用户令牌 / 账户令牌各存各的（cf_api_token_user / cf_api_token_account），
   cf_token_type 记录当前启用哪个（全新部署，无旧数据迁移） */
const CF_TOKEN_KEYS = { user: 'cf_api_token_user', account: 'cf_api_token_account' };

async function cfTokens(db) {
  const user = await getSetting(db, CF_TOKEN_KEYS.user, '');
  const account = await getSetting(db, CF_TOKEN_KEYS.account, '');
  let type = await getSetting(db, 'cf_token_type', '');
  if (type !== 'user' && type !== 'account') {
    type = account && !user ? 'account' : 'user';
    await setSetting(db, 'cf_token_type', type);
  }
  return { user, account, type };
}

/* 当前启用的 Token（所有 Cloudflare API 调用统一走这里） */
async function cfActiveToken(db) {
  const t = await cfTokens(db);
  return t.type === 'account' ? t.account : t.user;
}

/* CF 设置回显视图（系统设置 / 域名管理共用）：两个槽位各自回显 */
async function cfSettingsView(db) {
  const t = await cfTokens(db);
  const active = t.type === 'account' ? t.account : t.user;
  return {
    configured: !!active,
    type: t.type,
    user_token: t.user,
    user_masked: maskToken(t.user),
    user_configured: !!t.user,
    account_token: t.account,
    account_masked: maskToken(t.account),
    account_configured: !!t.account,
    account_id: await getSetting(db, 'cf_account_id', ''),
    worker_name: await getSetting(db, 'cf_worker_name', 'meamil'),
  };
}

/* 第三方账号登录：Telegram 登录配置（开启开关 + Bot 用户名/Token，用于登录签名校验）；
   密钥类字段仅返回掩码给后台回显 */
async function telegramLoginSettings(db) {
  return {
    enabled: (await getSetting(db, 'tg_login_enabled', '0')) === '1',
    bot: await getSetting(db, 'tg_login_bot', ''),
    token_masked: maskToken(await getSetting(db, 'tg_login_bot_token', '')),
    token_set: !!(await getSetting(db, 'tg_login_bot_token', '')),
  };
}

function cfErrorHint(msg) {
  const m = String(msg || '');
  if (/account\.zone\.create/i.test(m)) {
    return 'Token 缺少「区域创建」权限：请编辑 Token 权限，添加 区域（Zone）→ 创建（Create），区域范围选所有区域';
  }
  if (/permission|not allowed|authoriz/i.test(m) && /email|routing|rule/i.test(m)) {
    return 'Token 缺少「Email Routing Rules: Write」权限：请编辑 Token 权限，在 Email & Messaging 组勾上 Email Routing Rules → Write';
  }
  if (/permission|not allowed|authoriz/i.test(m) && /settings|https/i.test(m)) {
    return 'Token 缺少「Zone Settings: Edit」权限：请编辑 Token 权限，添加 区域（Zone）→ 区域设置（Zone Settings）→ 编辑（Edit），用于自动开启「始终使用 HTTPS」';
  }
  return m;
}

function nsText(list) {
  return (Array.isArray(list) ? list : []).map((x) => String(x || '').trim()).filter(Boolean).join('\n');
}

async function cfFetch(token, path, opts) {
  opts = opts || {};
  let res;
  try {
    res = await fetch(CF_API + path, {
      method: opts.method || 'GET',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
  } catch (e) {
    return { ok: false, status: 0, error: 'Cloudflare 接口网络错误：' + ((e && e.message) || '') };
  }
  let data = null;
  try {
    data = await res.json();
  } catch (e) {}
  if (!data || data.success !== true) {
    const msg =
      (data && data.errors && data.errors.length && data.errors.map((x) => x.message).join('; ')) ||
      'Cloudflare 接口返回异常（HTTP ' + res.status + '）';
    return { ok: false, status: res.status, error: msg, data };
  }
  return { ok: true, status: res.status, result: data.result, data };
}

async function cfVerifyToken(token) {
  // 用户 API 令牌：/user/tokens/verify
  const r = await cfFetch(token, '/user/tokens/verify');
  if (r.ok) return r;
  // 账户 API 令牌（cfat_ 开头）：/user 端点不认，改用账户端点校验
  const a = await cfFetch(token, '/accounts');
  if (a.ok && Array.isArray(a.result)) {
    if (a.result.length) {
      const v = await cfFetch(token, '/accounts/' + a.result[0].id + '/tokens/verify');
      if (v.ok) return v;
    }
    // 能正常读账户就说明 Token 有效
    return { ok: true, status: 200, result: { status: 'active' }, data: null };
  }
  // 最后用区域列表探测：仅 zone 权限的令牌也能通过
  const z = await cfFetch(token, '/zones?per_page=1');
  if (z.ok) return { ok: true, status: 200, result: { status: 'active' }, data: null };
  return r;
}

async function cfAccountId(db, token) {
  const cached = await getSetting(db, 'cf_account_id', '');
  if (cached) return cached;
  const r = await cfFetch(token, '/accounts');
  if (!r.ok || !Array.isArray(r.result) || !r.result.length) return '';
  const id = r.result[0].id || '';
  if (id) await setSetting(db, 'cf_account_id', id);
  return id;
}

async function cfFindZone(token, domain) {
  const r = await cfFetch(token, '/zones?name=' + encodeURIComponent(domain));
  if (!r.ok || !Array.isArray(r.result) || !r.result.length) return null;
  return r.result[0];
}

async function cfCreateZone(db, token, domain) {
  const accountId = await cfAccountId(db, token);
  const base = { name: domain, type: 'full' };
  if (accountId) base.account = { id: accountId };
  // 自动选择免费计划；接口不接受 plan 字段时自动降级（默认即免费计划）
  let r = await cfFetch(token, '/zones', {
    method: 'POST',
    body: Object.assign({ plan: { id: CF_FREE_PLAN_ID } }, base),
  });
  if (!r.ok) r = await cfFetch(token, '/zones', { method: 'POST', body: base });
  if (!r.ok) {
    const exist = await cfFindZone(token, domain);
    if (exist) return { ok: true, zone: exist, linked: true };
    return { ok: false, error: r.error };
  }
  return { ok: true, zone: r.result };
}

async function cfZoneStatus(token, zoneId, domain) {
  if (zoneId) {
    const r = await cfFetch(token, '/zones/' + zoneId);
    if (r.ok && r.result) return r.result;
  }
  return cfFindZone(token, domain);
}

async function cfGetEmailRouting(token, zoneId) {
  return cfFetch(token, '/zones/' + zoneId + '/email/routing');
}

async function cfSetEmailRouting(token, zoneId, enable) {
  const action = enable ? 'enable' : 'disable';
  let r = await cfFetch(token, '/zones/' + zoneId + '/email/routing/' + action, { method: 'POST' });
  if (!r.ok && (r.status === 404 || r.status === 405)) {
    // 旧端点不可用时退回 PATCH 设置
    r = await cfFetch(token, '/zones/' + zoneId + '/email/routing', {
      method: 'PATCH',
      body: { enabled: !!enable },
    });
  }
  return r;
}

// 开启「始终使用 HTTPS」（Always Use HTTPS）：http 请求全部 301 到 https
async function cfSetAlwaysHttps(token, zoneId) {
  return cfFetch(token, '/zones/' + zoneId + '/settings/always_use_https', {
    method: 'PATCH',
    body: { value: 'on' },
  });
}

// 域名活动成功后调用；成功打标 https_on=1，之后不再重复处理（用户在 CF 后台手动关闭不会被反复强制）
async function ensureAlwaysHttps(db, token, zoneId, rowId) {
  const r = await cfSetAlwaysHttps(token, zoneId);
  if (!r.ok) return false;
  await db.prepare('UPDATE domains SET https_on = 1 WHERE id = ?').bind(rowId).run();
  return true;
}

// 把 catch-all 规则改为「发送到 Worker」并启用（幂等，可重复执行修复）
async function cfUpdateCatchAllRule(token, zoneId, workerName) {
  const base = '/zones/' + zoneId + '/email/routing/rules';
  const list = await cfFetch(token, base);
  let ruleId = '';
  let priority = 0;
  let name = 'Catch-all';
  if (list.ok && Array.isArray(list.result)) {
    const hit =
      list.result.find((r) => (r.matchers || []).some((m) => m && m.type === 'all')) ||
      list.result.find((r) => /catch/i.test(String(r.id || '') + String(r.name || '')));
    if (hit) {
      ruleId = hit.id || '';
      if (typeof hit.priority === 'number') priority = hit.priority;
      if (hit.name) name = hit.name;
    }
  }
  const build = (value) => ({
    actions: [{ type: 'worker', value }],
    matchers: [{ type: 'all' }],
    enabled: true,
    priority,
    name,
  });
  let lastErr = '规则配置失败';
  // 先按查到的规则 ID 更新；查不到则用 catch_all 标识符；都不行再尝试新建
  const attempts = [];
  if (ruleId) attempts.push({ method: 'PUT', path: base + '/' + ruleId });
  attempts.push({ method: 'PUT', path: base + '/catch_all' });
  attempts.push({ method: 'POST', path: base });
  for (const at of attempts) {
    for (const value of [[workerName], workerName]) {
      const r = await cfFetch(token, at.path, { method: at.method, body: build(value) });
      if (r.ok) return r;
      lastErr = r.error;
    }
  }
  return { ok: false, error: lastErr };
}

/* ---------------- API 路由 ---------------- */

/* ---------------- 邮箱 ↔ 规则绑定（「全部邮箱」多选规则，用于查询码执行链） ---------------- */
/* rule_ids 归一化：数组 → 去重正整数数组；未传（null）= 不改动 */
/* 导入行的「添加时间」归一化：ISO / 'YYYY-MM-DD HH:MM[:SS]' / 纯日期 'YYYY-MM-DD'（仅日期按当天 00:00 UTC）→ UTC ISO；空/-/非法 → null（调用方回退导入时间） */
function normalizeCreatedAt(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s || s === '-') return null;
  const m = s.match(/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(:\d{2})?(\.\d{1,3})?(Z|[+-]\d{2}:?\d{2})?)?$/);
  if (!m) return null;
  const off = m[5] ? m[5].replace(/^([+-]\d{2})(\d{2})$/, '$1:$2') : 'Z'; // +0800 → +08:00
  const iso = m[1] + 'T' + (m[2] || '00:00') + (m[3] || ':00') + (m[4] || '.000') + off;
  const t = Date.parse(iso);
  return isNaN(t) ? null : new Date(t).toISOString();
}

function normalizeRuleIds(v) {
  if (!Array.isArray(v)) return null;
  const seen = new Set();
  const out = [];
  for (const x of v) {
    const id = parseInt(x, 10);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out.slice(0, 200);
}

/* 覆盖式写入绑定（只留真实存在的规则） */
/* 批量生成唯一查询码（语义同 genQueryCode：内存避重 + 对库查重，单码最多 30 次尝试；
   固定前缀（≥20 位）同旧语义——同一固定码只有第一个能拿到，其余返回 null）。
   seen：批次内已用码；deny：额外避让（如本批自定义查询码）。返回与 prefixes 等长的 code|null 数组。
   对库查重每 90 个一查，命中重号的（极少）重新生成后复验，最多 5 轮。 */
async function genCodesBatch(db, prefixes, seen, deny) {
  const taken = new Set();
  const dbTaken = new Set();
  const codes = new Array(prefixes.length).fill(null);
  const genOne = function (pre) {
    const p = String(pre || '').trim().slice(0, QUERY_CODE_LEN);
    const fixed = p.length >= QUERY_CODE_LEN;
    for (let attempt = 0; attempt < 30; attempt++) {
      const cand = fixed ? p : p + randCode(QUERY_CODE_LEN - p.length);
      if ((seen && seen.has(cand)) || taken.has(cand) || (deny && deny.has(cand)) || dbTaken.has(cand)) {
        if (fixed) return null;
        continue;
      }
      return cand;
    }
    return null;
  };
  for (let i = 0; i < prefixes.length; i++) {
    const c = genOne(prefixes[i]);
    codes[i] = c;
    if (c) taken.add(c);
  }
  for (let round = 0; round < 5; round++) {
    const vals = codes.filter(Boolean);
    if (!vals.length) break;
    const dup = new Set();
    await runInChunks(db, vals, (n) => 'SELECT query_code FROM mailboxes WHERE query_code IN (' + inPh(n) + ')', (row) => dup.add(row.query_code));
    if (!dup.size) break;
    for (const d of dup) dbTaken.add(d);
    for (let i = 0; i < codes.length; i++) {
      if (codes[i] && dup.has(codes[i])) {
        taken.delete(codes[i]);
        const c = genOne(prefixes[i]);
        codes[i] = c;
        if (c) taken.add(c);
      }
    }
  }
  return codes;
}

/* 批量绑定规则到多个新邮箱：规则 id 一次性校验 + 批量取回邮箱 id + db.batch 写入
   （原来是每个邮箱回查 id + 每条规则 2 次查询的 N+1） */
async function bindRulesBulk(db, addrs, ruleIds) {
  if (!ruleIds || !ruleIds.length || !addrs.length) return;
  const valid = new Set();
  await runInChunks(db, ruleIds, (n) => 'SELECT id FROM rules WHERE id IN (' + inPh(n) + ')', (row) => valid.add(row.id));
  const use = ruleIds.filter((rid) => valid.has(rid));
  if (!use.length) return;
  const idMap = new Map();
  await runInChunks(db, addrs, (n) => 'SELECT id, address FROM mailboxes WHERE address IN (' + inPh(n) + ')', (row) => idMap.set(row.address, row.id));
  const pairs = [];
  for (const a of addrs) {
    const id = idMap.get(a);
    if (!id) continue;
    for (const rid of use) pairs.push([id, rid]);
  }
  if (pairs.length) {
    await db.batch(pairs.map(([mid, rid]) => db.prepare('INSERT OR IGNORE INTO mailbox_rules (mailbox_id, rule_id) VALUES (?, ?)').bind(mid, rid)));
  }
}

/* 邮箱 ↔ 规则绑定（覆盖式）：规则 id 一次性校验 + 批量写入 */
async function setMailboxRules(db, mailboxId, ruleIds) {
  await db.prepare('DELETE FROM mailbox_rules WHERE mailbox_id = ?').bind(mailboxId).run();
  if (!ruleIds || !ruleIds.length) return;
  const valid = new Set();
  await runInChunks(db, ruleIds, (n) => 'SELECT id FROM rules WHERE id IN (' + inPh(n) + ')', (row) => valid.add(row.id));
  const rows = ruleIds.filter((rid) => valid.has(rid));
  if (rows.length) {
    await db.batch(rows.map((rid) => db.prepare('INSERT OR IGNORE INTO mailbox_rules (mailbox_id, rule_id) VALUES (?, ?)').bind(mailboxId, rid)));
  }
}

/* ---------------- D1 绑定参数上限防护 ----------------
 * D1 单条查询最多 100 个绑定参数，IN (...) 里的 id 必须分批执行，
 * 否则一次传超过 100 个就抛 "too many SQL variables"，整个请求直接 500。
 * 按 90 一批（留余量）；常见小批量仍只发一条查询。
 * makeSql(n) 按本批个数返回 SQL；onRow 可选，用于 SELECT 收集结果。 */
const IN_CHUNK = 90;
const inPh = (n) => Array(n).fill('?').join(',');

async function runInChunks(db, ids, makeSql, onRow) {
  for (let i = 0; i < ids.length; i += IN_CHUNK) {
    const part = ids.slice(i, i + IN_CHUNK);
    const stmt = db.prepare(makeSql(part.length)).bind(...part);
    if (onRow) {
      const rows = (await stmt.all()).results || [];
      for (const row of rows) onRow(row);
    } else {
      await stmt.run();
    }
  }
}

/* 给邮箱列表挂上 rules: [{id,name}]（按规则 id 升序，与查询码页执行顺序一致） */
async function attachMailboxRules(db, items) {
  if (!items.length) return;
  const map = {};
  // 同一个 mailbox_id 只会落在一个批次里，故每行的 rules 仍按 r.id 升序
  await runInChunks(
    db,
    items.map((x) => x.id),
    (n) =>
      'SELECT mr.mailbox_id AS mid, r.id AS rid, r.name AS name FROM mailbox_rules mr JOIN rules r ON r.id = mr.rule_id WHERE mr.mailbox_id IN (' +
      inPh(n) +
      ') ORDER BY r.id ASC',
    (row) => {
      if (!map[row.mid]) map[row.mid] = [];
      map[row.mid].push({ id: row.rid, name: row.name });
    }
  );
  for (const it of items) it.rules = map[it.id] || [];
}

/* 批量添加邮箱：items = [{address, query_code?, line?}]，逐条校验域名/重复/查询码。
   性能：域名/地址占用/自定义码占用一次性预取、查询码批量生成对库查重、写入走 db.batch，
   任意批量大小都只有常数次 D1 往返（原来每行 4-12 次串行查询，百行就要十几秒）。 */
async function addMailboxesBatch(db, body) {
  const items = Array.isArray(body.items) ? body.items.slice(0, 500) : [];
  if (!items.length) return json({ error: '没有可添加的邮箱' }, 400);
  const slots = []; // 按输入顺序占位：out=失败/跳过明细；否则待写入（code 回填后成 ok 明细）
  const seenAddr = new Set();
  const seenCode = new Set();
  let added = 0;
  let skipped = 0;
  const batchRuleIds = normalizeRuleIds(body.rule_ids);
  const fallbackStatus = body.status === 0 ? 0 : 1;
  // 每行可自带 status / rule_ids（「导出」文件回导时逐行恢复）；未传则用弹窗的全局默认值

  // 预取：域名存在性 / 地址占用 / 自定义查询码占用（每 90 个一查，替代逐行查询）
  const domNeed = new Set();
  const addrNeed = new Set();
  const customCodes = new Set();
  for (const it of items) {
    const address = String(it.address || '').toLowerCase().trim();
    if (/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(address)) {
      addrNeed.add(address);
      domNeed.add(address.split('@')[1]);
    }
    const wantCode = String(it.query_code || '').trim();
    if (wantCode && /^[A-Za-z0-9_-]{4,32}$/.test(wantCode) && !RESERVED_CODES.has(wantCode.toLowerCase())) customCodes.add(wantCode);
  }
  const domOk = new Set();
  await runInChunks(db, [...domNeed], (n) => 'SELECT domain FROM domains WHERE domain IN (' + inPh(n) + ')', (row) => domOk.add(row.domain));
  const addrExists = new Set();
  await runInChunks(db, [...addrNeed], (n) => 'SELECT address FROM mailboxes WHERE address IN (' + inPh(n) + ')', (row) => addrExists.add(row.address));
  const codeTaken = new Set();
  await runInChunks(db, [...customCodes], (n) => 'SELECT query_code FROM mailboxes WHERE query_code IN (' + inPh(n) + ')', (row) => codeTaken.add(row.query_code));

  // 逐行判定（与旧实现逐条语义、错误文案完全一致），需要自动配码的行先占位
  const genIdx = [];
  for (const it of items) {
    const line = String(it.line || it.address || '');
    const address = String(it.address || '').toLowerCase().trim();
    const wantCode = String(it.query_code || '').trim();
    const fail = (error) => slots.push({ line, address, out: { line, address, ok: false, error } });
    if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(address)) { fail('邮箱地址格式不正确'); continue; }
    const domain = address.split('@')[1];
    if (!domOk.has(domain)) { fail('域名 ' + domain + ' 尚未添加，请先在「域名管理」中添加'); continue; }
    if (seenAddr.has(address)) { fail('与本批次前面的行重复'); continue; }
    seenAddr.add(address);
    if (addrExists.has(address)) {
      skipped++;
      slots.push({ line, address, out: { line, address, ok: false, skipped: true, error: '邮箱已存在，跳过' } });
      continue;
    }
    // 自定义查询码（可选）：不填自动生成 20 位唯一码
    let code = '';
    if (wantCode) {
      if (!/^[A-Za-z0-9_-]{4,32}$/.test(wantCode)) { fail('查询码只能是字母/数字/_/-，4-32 位'); continue; }
      if (RESERVED_CODES.has(wantCode.toLowerCase())) { fail('查询码与系统保留路径冲突，请换一个'); continue; }
      if (seenCode.has(wantCode)) { fail('查询码与本批次前面的行重复'); continue; }
      if (codeTaken.has(wantCode)) { fail('查询码已被占用'); continue; }
      code = wantCode;
    }
    seenCode.add(wantCode || '');
    if (!code) genIdx.push(slots.length);
    seenCode.add(code);
    const st = it.status === 0 || it.status === 1 || it.status === '0' || it.status === '1' ? (Number(it.status) ? 1 : 0) : fallbackStatus;
    const rids = it.rule_ids !== undefined ? (normalizeRuleIds(it.rule_ids) || []) : (batchRuleIds || []);
    const createdAt = normalizeCreatedAt(it.created_at) || nowISO(); // 未填/非法 → 导入时间
    slots.push({ line, address, code: code || null, status: st, ruleIds: rids, createdAt });
  }

  // 自动码：批量生成并对库查重（避让本批全部自定义码，不出重码）
  if (genIdx.length) {
    const codes = await genCodesBatch(db, genIdx.map(() => ''), seenCode, customCodes);
    for (let k = 0; k < genIdx.length; k++) {
      const slot = slots[genIdx[k]];
      if (!codes[k]) {
        slot.out = { line: slot.line, address: slot.address, ok: false, error: '查询码生成失败，请重试' };
      } else {
        slot.code = codes[k];
        seenCode.add(codes[k]);
      }
    }
  }

  // 写入：INSERT 走 db.batch（1 次往返）；规则绑定批量校验 + 批量写入
  const pending = slots.filter((s) => !s.out && s.code);
  if (pending.length) {
    await db.batch(pending.map((s) => db.prepare('INSERT INTO mailboxes (address, status, created_at, query_code) VALUES (?,?,?,?)').bind(s.address, s.status, s.createdAt, s.code)));
    // 规则绑定：按每行 rule_ids 分组批量绑定（行内未指定时已回退为 body.rule_ids，旧调用行为不变）
    const byRules = new Map();
    for (const s of pending) {
      if (!s.ruleIds || !s.ruleIds.length) continue;
      const key = s.ruleIds.slice().sort((a, b) => a - b).join(',');
      let g = byRules.get(key);
      if (!g) { g = { ids: s.ruleIds, addrs: [] }; byRules.set(key, g); }
      g.addrs.push(s.address);
    }
    for (const g of byRules.values()) await bindRulesBulk(db, g.addrs, g.ids);
    added = pending.length;
  }
  const results = slots.map((s) => s.out || { line: s.line, address: s.address, ok: true, code: s.code });
  await logActivity(db, 'mailbox', '批量添加邮箱 ' + added + ' 个');
  return json({ ok: true, added, skipped, total: items.length, results });
}

/* 随机批量生成邮箱：
   body = { domains: ['a.com', ...], prefixLenMin: 8, prefixLenMax: 10,
            prefixType: 'mixed', domainMode: 'round', count: 10, codePrefix: '', status: 1 }
   - domains  必选，多选域名（必须已在域名管理中添加）
   - domainMode 域名分配方式：round 均匀轮流（默认）/ random 随机分配
   - prefixLenMin/prefixLenMax 邮箱前缀位数范围（1-64，默认 10）；
     prefixLenMax 留空或与最小相同则固定位数（兼容旧参数 prefixLen）
   - prefixType 前缀字符类型：mixed 混合字母数字（默认）/ letters 纯字母 /
     digits 纯数字 / letters-digits 前字母+数字 / digits-letters 前数字+字母
   - count    生成数量（1-500）
   - rule_ids 关联规则 id 数组（可选，多选）；勾选的规则绑定到本批生成的每一个邮箱
   - codePrefix 查询码前缀（可选，字母/数字/_/-，最长 20 位）；
     留空生成 20 位大写字母+数字唯一码，设置后随机补齐到 20 位 */
async function generateRandomMailboxes(db, body) {
  const domains = Array.isArray(body.domains)
    ? [...new Set(body.domains.map((d) => String(d || '').toLowerCase().trim()).filter(Boolean))]
    : [];
  if (!domains.length) return json({ error: '请至少选择一个域名' }, 400);
  if (domains.length > 50) return json({ error: '一次最多选择 50 个域名' }, 400);
  // 邮箱前缀位数范围：后框留空/与前框相同 = 固定位数
  const lenMin = Math.min(64, Math.max(1, parseInt(body.prefixLenMin != null ? body.prefixLenMin : body.prefixLen, 10) || 10));
  const rawMax = body.prefixLenMax;
  let lenMax = rawMax == null || rawMax === '' ? NaN : parseInt(rawMax, 10);
  lenMax = isNaN(lenMax) ? lenMin : Math.min(64, Math.max(1, lenMax));
  if (lenMax < lenMin) return json({ error: '邮箱前缀位数范围无效：最长位数不能小于最短位数' }, 400);
  const PREFIX_TYPES = ['mixed', 'letters', 'digits', 'letters-digits', 'digits-letters'];
  const prefixType = PREFIX_TYPES.indexOf(String(body.prefixType || '')) >= 0 ? String(body.prefixType) : 'mixed';
  const domainMode = String(body.domainMode || '') === 'random' ? 'random' : 'round';
  const count = parseInt(body.count, 10);
  if (!count || count < 1 || count > 500) return json({ error: '生成数量需在 1-500 之间' }, 400);
  const codePrefix = String(body.codePrefix || '').trim();
  if (codePrefix && !/^[A-Za-z0-9_-]{1,20}$/.test(codePrefix)) {
    return json({ error: '查询码前缀只能是字母/数字/_/-，最长 20 位' }, 400);
  }
  const status = body.status === 0 ? 0 : 1;
  // 域名校验：必须已在「域名管理」中添加（一次性预取）
  const domOk = new Set();
  await runInChunks(db, domains, (n) => 'SELECT domain FROM domains WHERE domain IN (' + inPh(n) + ')', (row) => domOk.add(row.domain));
  const domList = domains.filter((d) => domOk.has(d));
  if (!domList.length) return json({ error: '所选域名均未添加，请先在「域名管理」中添加' }, 400);

  const results = [];
  const seenAddr = new Set();
  const seenCode = new Set();
  const ruleIds = normalizeRuleIds(body.rule_ids);
  let added = 0;
  let skipped = 0;

  // 地址批量生成：内存避重 + 一次性对库查重；撞库的（极少）重新生成复验，最多 30 轮
  const addresses = new Array(count).fill(null);
  const dbKnown = new Set();
  const genAddrOne = (i) => {
    const domain = domainMode === 'random' ? domList[randInt(0, domList.length - 1)] : domList[i % domList.length]; // 均匀轮流 / 随机分配
    for (let a = 0; a < 30; a++) {
      const cand = randLocalPart(prefixType, randInt(lenMin, lenMax)) + '@' + domain;
      if (seenAddr.has(cand) || dbKnown.has(cand)) continue;
      return cand;
    }
    return null;
  };
  for (let i = 0; i < count; i++) {
    const cand = genAddrOne(i);
    addresses[i] = cand;
    if (cand) seenAddr.add(cand);
  }
  for (let round = 0; round < 30; round++) {
    const vals = addresses.filter(Boolean);
    if (!vals.length) break;
    const dup = new Set();
    await runInChunks(db, vals, (n) => 'SELECT address FROM mailboxes WHERE address IN (' + inPh(n) + ')', (row) => dup.add(row.address));
    if (!dup.size) break;
    for (const d of dup) dbKnown.add(d);
    for (let i = 0; i < count; i++) {
      if (addresses[i] && dup.has(addresses[i])) {
        seenAddr.delete(addresses[i]);
        const cand = genAddrOne(i);
        addresses[i] = cand;
        if (cand) seenAddr.add(cand);
      }
    }
  }

  // 查询码：带前缀则前缀保留、随机段补齐到 20 位；不填生成 20 位唯一码（批量生成对库查重）
  const codes = await genCodesBatch(db, new Array(count).fill(codePrefix), seenCode);

  const pending = [];
  for (let i = 0; i < count; i++) {
    const address = addresses[i];
    if (!address) {
      skipped++;
      results.push({ address: '', ok: false, skipped: true, error: '随机地址重号，跳过（可增大邮箱前缀位数）' });
      continue;
    }
    const code = codes[i];
    if (!code) {
      skipped++;
      results.push({
        address,
        ok: false,
        skipped: true,
        error: codePrefix.length >= QUERY_CODE_LEN ? '查询码 ' + codePrefix + ' 已被占用' : '查询码生成失败',
      });
      continue;
    }
    seenCode.add(code);
    pending.push({ address, code });
    results.push({ address, ok: true, code });
    added++;
  }
  if (pending.length) {
    await db.batch(pending.map((p) => db.prepare('INSERT INTO mailboxes (address, status, created_at, query_code) VALUES (?,?,?,?)').bind(p.address, status, nowISO(), p.code)));
    if (ruleIds) await bindRulesBulk(db, pending.map((p) => p.address), ruleIds);
  }
  await logActivity(
    db,
    'mailbox',
    '随机生成邮箱 ' + added + ' 个' + (codePrefix ? '（查询码前缀 ' + codePrefix + '）' : '') + (ruleIds ? '，每个绑定 ' + ruleIds.length + ' 条规则' : '')
  );
  return json({ ok: true, added, skipped, total: count, results });
}

/* 屏蔽清单归一化：[{start,end}] 数组或 JSON 字符串 → JSON 字符串；全空组合丢弃，最多 50 组 */
function normalizeBlockList(v) {
  let arr = v;
  if (typeof arr === 'string') {
    try { arr = JSON.parse(arr); } catch (e) { arr = []; }
  }
  if (!Array.isArray(arr)) arr = [];
  const out = [];
  for (const it of arr) {
    const start = String((it && it.start) || '').trim();
    const end = String((it && it.end) || '').trim();
    if (!start && !end) continue;
    out.push({ start, end });
    if (out.length >= 50) break;
  }
  return JSON.stringify(out);
}

/* 校验并规范化规则字段：sender/recipient/subject/body 至少一项，match_type 等值/包含；
   显示设置（search_scope/show_count/show_mode/block_list/show_chars）带默认值与范围钳制；
   opts.requireName === false 时名称可省（收码规则），默认必填（规则管理）。 */
function normalizeRule(input, base, opts) {
  // requireName：「规则管理」的规则要绑邮箱、要进导出，名称必填且唯一；
  // 「收码规则」只有一条、无任何名称消费方，故可省略（opts.requireName === false）。
  const requireName = !opts || opts.requireName !== false;
  const pick = (k, d) => (input[k] !== undefined ? String(input[k] ?? '') : base ? String(base[k] ?? '') : d);
  const name = pick('name', '').trim();
  const sender = pick('sender', '').trim();
  const recipient = pick('recipient', '').trim();
  const body = pick('body', '').trim();
  const subject = pick('subject', '').trim();
  let mt = pick('match_type', base ? base.match_type : 'contains').trim();
  mt = mt === 'equal' || mt === '等值' ? 'equal' : 'contains';
  const status = input.status !== undefined ? (input.status ? 1 : 0) : base ? (base.status ? 1 : 0) : 1;
  const pickInt = (k, d, lo, hi) => {
    let v = input[k] !== undefined ? parseInt(input[k], 10) : base ? parseInt(base[k], 10) : NaN;
    if (!Number.isFinite(v)) v = d;
    return Math.max(lo, Math.min(hi, v));
  };
  // 搜索范围：取最近 N 封收件参与匹配（默认前 5 封最新收件）
  const search_scope = pickInt('search_scope', 5, 1, 1000);
  // 显示数量：展示最近 N 封（默认最新一封），HTML/纯文本都适用
  const show_count = pickInt('show_count', 1, 1, 1000);
  // 显示方式：text（纯文本，默认）/ html
  let sm = pick('show_mode', base ? base.show_mode : 'text').trim().toLowerCase();
  const show_mode = sm === 'html' ? 'html' : 'text';
  // 屏蔽清单：开始/结尾文本组合（仅纯文本显示适用），未传则沿用原值
  const blockRaw = input.block_list !== undefined ? input.block_list : base ? base.block_list : undefined;
  const block_list = normalizeBlockList(blockRaw === undefined ? '[]' : blockRaw);
  // 显示字符数：纯文本截断上限（默认 500 个，仅纯文本显示适用）
  const show_chars = pickInt('show_chars', 500, 1, 100000);
  if (requireName && !name) return { error: '规则名称不能为空' };
  if (!sender && !recipient && !subject && !body) return { error: '发件人、收件人、主题、正文至少填写一项' };
  return { name, sender, recipient, subject, body, match_type: mt, status, search_scope, show_count, show_mode, block_list, show_chars };
}

/* 批量添加规则：逐行校验，重名跳过，失败行回传明细 */
async function addRulesBatch(db, items) {
  const results = [];
  let added = 0,
    skipped = 0;
  const seen = new Set();
  for (const raw of items) {
    const line = raw && raw.line ? String(raw.line) : '';
    const r = normalizeRule(raw || {});
    if (r.error) {
      results.push({ line, ok: false, error: r.error });
      continue;
    }
    if (seen.has(r.name)) {
      skipped++;
      results.push({ line, ok: false, skipped: true, error: '与本批次前面的规则重名' });
      continue;
    }
    const dup = await db.prepare('SELECT id FROM rules WHERE name = ?').bind(r.name).first();
    if (dup) {
      skipped++;
      results.push({ line, ok: false, skipped: true, error: '规则名称已存在' });
      continue;
    }
    seen.add(r.name);
    await db
      .prepare('INSERT INTO rules (name, sender, recipient, subject, body, match_type, status, created_at, search_scope, show_count, show_mode, block_list, show_chars) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .bind(r.name, r.sender, r.recipient, r.subject, r.body, r.match_type, r.status, nowISO(), r.search_scope, r.show_count, r.show_mode, r.block_list, r.show_chars)
      .run();
    added++;
    results.push({ line, ok: true });
  }
  await logActivity(db, 'rule', '批量添加规则 ' + added + ' 个');
  return json({ ok: true, added, skipped, total: items.length, results });
}

async function handleApi(request, env, url) {
  const db = env.db;
  const method = request.method;
  const path = url.pathname;

  if (path === '/api/captcha' && method === 'GET') {
    const tgLoginOn = (await getSetting(db, 'tg_login_enabled', '0')) === '1';
    const enabled = (await getSetting(db, 'captcha', '1')) !== '0';
    if (!enabled) return json({ enabled: false, telegramLogin: tgLoginOn });
    const code = randStr(4, CAPTCHA_CHARS);
    const secret = await getSetting(db, 'secret', '');
    const exp = Date.now() + CAPTCHA_TTL_MS;
    const codeHash = await sha256Hex(code.toLowerCase());
    const token = await signCaptcha(secret, codeHash, exp);
    return json({ enabled: true, token, image: captchaDataUrl(makeCaptchaSvg(code)), telegramLogin: tgLoginOn });
  }

  if (path === '/api/login' && method === 'POST') {
    const body = await readBody(request);
    const captchaOn = (await getSetting(db, 'captcha', '1')) !== '0';
    if (captchaOn) {
      const secret = await getSetting(db, 'secret', '');
      const okCaptcha = await verifyCaptcha(secret, String(body.captchaToken || ''), String(body.captcha || ''));
      if (!okCaptcha) {
        await logActivity(db, 'auth', '登录失败：验证码错误');
        return json({ error: '验证码错误或已过期，请点击图片刷新后重试' }, 400);
      }
    }
    const user = await getSetting(db, 'username', 'admin');
    const passHash = await getSetting(db, 'password', '');
    const inputHash = await sha256Hex(String(body.password || ''));
    if (String(body.username || '') !== user || inputHash !== passHash) {
      await logActivity(db, 'auth', '登录失败：账号 ' + String(body.username || '').slice(0, 32));
      return json({ error: '用户名或密码错误' }, 401);
    }
    const token = await createSession(db, user);
    await logActivity(db, 'auth', '管理员登录成功');
    return json({ ok: true, token, cookie: sessionCookie(token) }, 200, { 'set-cookie': sessionCookie(token) });
  }

  const sessionUser = await verifySession(db, request.headers.get('cookie') || '');

  if (path === '/api/me') {
    if (!sessionUser) return json({ error: '未登录' }, 401);
    return json({
      ok: true,
      user: sessionUser,
      cfg: {
        mailTime: await getSetting(db, 'mailTime', 'original'),
      },
    });
  }

  if (!sessionUser) return json({ error: '未登录' }, 401);

  if (path === '/api/logout' && method === 'POST') {
    await logActivity(db, 'auth', '管理员退出登录');
    return json({ ok: true }, 200, { 'set-cookie': 'meamil_session=; Path=/; Max-Age=0' });
  }

  /* 仪表盘 */
  if (path === '/api/dashboard' && method === 'GET') {
    const total = (await db.prepare('SELECT COUNT(*) AS c FROM emails').first()).c;
    const mbCount = (await db.prepare('SELECT COUNT(*) AS c FROM mailboxes').first()).c;
    const domCount = (await db.prepare('SELECT COUNT(*) AS c FROM domains').first()).c;
    const tz = await getSetting(db, 'mailTime', 'original');
    const todayStart = dayStartISO(0, tz);
    const yesterdayStart = dayStartISO(1, tz);
    const today = (await db.prepare('SELECT COUNT(*) AS c FROM emails WHERE received_at >= ?').bind(todayStart).first()).c;
    const yesterday = (
      await db.prepare('SELECT COUNT(*) AS c FROM emails WHERE received_at >= ? AND received_at < ?').bind(yesterdayStart, todayStart).first()
    ).c;
    const daily = [];
    for (let i = 6; i >= 0; i--) {
      const s = dayStartISO(i, tz);
      const e = dayStartISO(i - 1, tz);
      const c = (await db.prepare('SELECT COUNT(*) AS c FROM emails WHERE received_at >= ? AND received_at < ?').bind(s, e).first()).c;
      daily.push({ label: s.slice(5, 10), count: c });
    }
    const week = daily.reduce((a, b) => a + b.count, 0);
    const recent = (await db.prepare('SELECT type, detail, created_at FROM activity ORDER BY id DESC LIMIT 8').all()).results || [];
    return json({ total, mailboxes: mbCount, domains: domCount, today, yesterday, week, daily, recent });
  }

  /* 全部邮箱 */
  if (path === '/api/mailboxes' && method === 'GET') {
    const q = (url.searchParams.get('q') || '').toLowerCase().trim();
    const status = url.searchParams.get('status');
    let sql =
      'SELECT m.id, m.address, m.query_code, m.status, m.created_at, (SELECT COUNT(*) FROM emails e WHERE e.to_addr = m.address) AS cnt FROM mailboxes m WHERE 1=1';
    const binds = [];
    if (q) {
      // 搜索范围：邮箱地址、查询码、规则名称（关联规则名），服务端模糊匹配
      sql +=
        ' AND (LOWER(m.address) LIKE ? OR LOWER(m.query_code) LIKE ? OR EXISTS (SELECT 1 FROM mailbox_rules mr JOIN rules r ON r.id = mr.rule_id WHERE mr.mailbox_id = m.id AND LOWER(r.name) LIKE ?))';
      const like = '%' + q + '%';
      binds.push(like, like, like);
    }
    if (status === '1' || status === '0') {
      sql += ' AND m.status = ?';
      binds.push(parseInt(status, 10));
    }
    sql += ' ORDER BY m.id DESC';
    // 注意：D1 的 bind() 返回只带「本次参数」的新语句（不累积），必须一次性绑完
    const items = (await db.prepare(sql).bind(...binds).all()).results || [];
    await attachMailboxRules(db, items);
    return json({ items });
  }

  if (path === '/api/mailboxes' && method === 'POST') {
    const body = await readBody(request);
    if (Array.isArray(body.items)) return addMailboxesBatch(db, body);
    const address = String(body.address || '').toLowerCase().trim();
    if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(address)) return json({ error: '邮箱地址格式不正确' }, 400);
    const domain = address.split('@')[1];
    const dom = await db.prepare('SELECT id FROM domains WHERE domain = ?').bind(domain).first();
    if (!dom) return json({ error: '域名 ' + domain + ' 尚未添加，请先在「域名管理」中添加域名' }, 400);
    const exists = await db.prepare('SELECT id, query_code FROM mailboxes WHERE address = ?').bind(address).first();
    if (exists) return json({ error: '该邮箱已存在' }, 400);
    // 单查询码：不填自动生成 20 位唯一码，访问 /查询码 统一走规则执行链
    let code = String(body.query_code || '').trim();
    if (code && !/^[A-Za-z0-9_-]{4,32}$/.test(code)) return json({ error: '查询码只能是字母/数字/_/-，4-32 位' }, 400);
    if (code && RESERVED_CODES.has(code.toLowerCase())) return json({ error: '查询码与系统保留路径冲突，请换一个' }, 400);
    if (code) {
      if (await codeConflict(db, code, 0)) return json({ error: '查询码已被占用' }, 400);
    } else {
      code = await genQueryCode(db);
      if (!code) return json({ error: '查询码生成失败，请重试' }, 500);
    }
    await db
      .prepare('INSERT INTO mailboxes (address, status, created_at, query_code) VALUES (?,?,?,?)')
      .bind(address, body.status === 0 ? 0 : 1, nowISO(), code)
      .run();
    const newMb = await db.prepare('SELECT id FROM mailboxes WHERE address = ?').bind(address).first();
    const newRuleIds = normalizeRuleIds(body.rule_ids);
    if (newMb && newRuleIds) await setMailboxRules(db, newMb.id, newRuleIds);
    await logActivity(db, 'mailbox', '新增邮箱 ' + address + '（查询码 ' + code + '）');
    return json({ ok: true, code });
  }

  /* 随机生成邮箱（批量）：域名多选 + 随机数字前缀 + 自动生成 20 位查询码 */
  if (path === '/api/mailboxes/random-generate' && method === 'POST') {
    const body = await readBody(request);
    return generateRandomMailboxes(db, body);
  }

  if (path.startsWith('/api/mailboxes/') && method === 'PUT') {
    const id = parseInt(path.split('/')[3], 10);
    const body = await readBody(request);
    const mb = await db.prepare('SELECT * FROM mailboxes WHERE id = ?').bind(id).first();
    if (!mb) return json({ error: '邮箱不存在' }, 404);
    if (body.address !== undefined) {
      const address = String(body.address).toLowerCase().trim();
      if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(address)) return json({ error: '邮箱地址格式不正确' }, 400);
      const dup = await db.prepare('SELECT id FROM mailboxes WHERE address = ? AND id != ?').bind(address, id).first();
      if (dup) return json({ error: '该邮箱已存在' }, 400);
      await db.prepare('UPDATE mailboxes SET address = ? WHERE id = ?').bind(address, id).run();
      await logActivity(db, 'mailbox', '修改邮箱 ' + mb.address + ' → ' + address);
    }
    if (body.status !== undefined) {
      const st = body.status ? 1 : 0;
      await db.prepare('UPDATE mailboxes SET status = ? WHERE id = ?').bind(st, id).run();
      await logActivity(db, 'mailbox', (st ? '启用' : '停用') + '邮箱 ' + mb.address);
    }
    if (body.query_code !== undefined) {
      const code = String(body.query_code || '').trim();
      if (code && !/^[A-Za-z0-9_-]{4,32}$/.test(code)) return json({ error: '查询码只能是字母/数字/_/-，4-32 位' }, 400);
      if (code && RESERVED_CODES.has(code.toLowerCase())) return json({ error: '查询码与系统保留路径冲突，请换一个' }, 400);
      if (code && (await codeConflict(db, code, id))) return json({ error: '查询码已被占用' }, 400);
      await db.prepare('UPDATE mailboxes SET query_code = ? WHERE id = ?').bind(code || null, id).run();
      await logActivity(db, 'mailbox', '修改邮箱 ' + mb.address + ' 查询码 → ' + (code || '无'));
    }
    // 关联规则（可多选）：传 rule_ids 即覆盖式替换绑定；不传则不动
    const putRuleIds = normalizeRuleIds(body.rule_ids);
    if (putRuleIds) await setMailboxRules(db, id, putRuleIds);
    return json({ ok: true });
  }

  if (path === '/api/mailboxes' && method === 'DELETE') {
    const body = await readBody(request);
    const ids = Array.isArray(body.ids) ? body.ids.map((x) => parseInt(x, 10)).filter(Boolean) : [];
    if (!ids.length) return json({ error: '请选择要操作的邮箱' }, 400);
    for (const id of ids) {
      const mb = await db.prepare('SELECT address FROM mailboxes WHERE id = ?').bind(id).first();
      if (mb) await logActivity(db, 'mailbox', '删除邮箱 ' + mb.address);
    }
    await runInChunks(db, ids, (n) => 'DELETE FROM mailbox_rules WHERE mailbox_id IN (' + inPh(n) + ')');
    await runInChunks(db, ids, (n) => 'DELETE FROM mailboxes WHERE id IN (' + inPh(n) + ')');
    return json({ ok: true });
  }

  /* 规则管理 */
  if (path === '/api/rules' && method === 'GET') {
    const q = (url.searchParams.get('q') || '').toLowerCase().trim();
    let sql = 'SELECT id, name, sender, recipient, subject, body, match_type, status, created_at, search_scope, show_count, show_mode, block_list, show_chars FROM rules WHERE 1=1';
    const binds = [];
    if (q) {
      sql += ' AND (LOWER(name) LIKE ? OR LOWER(sender) LIKE ? OR LOWER(recipient) LIKE ? OR LOWER(body) LIKE ? OR LOWER(subject) LIKE ?)';
      const like = '%' + q + '%';
      binds.push(like, like, like, like, like);
    }
    sql += ' ORDER BY id DESC';
    // 注意：D1 的 bind() 返回只带「本次参数」的新语句（不累积），必须一次性绑完
    const items = (await db.prepare(sql).bind(...binds).all()).results || [];
    return json({ items });
  }

  if (path === '/api/rules' && method === 'POST') {
    const body = await readBody(request);
    if (Array.isArray(body.items)) return addRulesBatch(db, body.items);
    const r = normalizeRule(body);
    if (r.error) return json({ error: r.error }, 400);
    const dup = await db.prepare('SELECT id FROM rules WHERE name = ?').bind(r.name).first();
    if (dup) return json({ error: '规则名称已存在' }, 400);
    await db
      .prepare('INSERT INTO rules (name, sender, recipient, subject, body, match_type, status, created_at, search_scope, show_count, show_mode, block_list, show_chars) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .bind(r.name, r.sender, r.recipient, r.subject, r.body, r.match_type, r.status, nowISO(), r.search_scope, r.show_count, r.show_mode, r.block_list, r.show_chars)
      .run();
    await logActivity(db, 'rule', '新增规则 ' + r.name);
    return json({ ok: true });
  }

  if (path.startsWith('/api/rules/') && method === 'PUT') {
    const id = parseInt(path.split('/')[3], 10);
    const body = await readBody(request);
    const old = await db.prepare('SELECT * FROM rules WHERE id = ?').bind(id).first();
    if (!old) return json({ error: '规则不存在' }, 404);
    // 仅传 status（表格滑动开关）→ 只切状态，不校验/改写其它字段
    if (body.status !== undefined && body.name === undefined && body.sender === undefined && body.recipient === undefined && body.body === undefined && body.subject === undefined && body.match_type === undefined && body.search_scope === undefined && body.show_count === undefined && body.show_mode === undefined && body.block_list === undefined && body.show_chars === undefined) {
      const st = body.status ? 1 : 0;
      await db.prepare('UPDATE rules SET status = ? WHERE id = ?').bind(st, id).run();
      await logActivity(db, 'rule', (st ? '启用' : '停用') + '规则 ' + old.name);
      return json({ ok: true });
    }
    const r = normalizeRule(body, old);
    if (r.error) return json({ error: r.error }, 400);
    const dup = await db.prepare('SELECT id FROM rules WHERE name = ? AND id != ?').bind(r.name, id).first();
    if (dup) return json({ error: '规则名称已存在' }, 400);
    await db
      .prepare('UPDATE rules SET name = ?, sender = ?, recipient = ?, subject = ?, body = ?, match_type = ?, status = ?, search_scope = ?, show_count = ?, show_mode = ?, block_list = ?, show_chars = ? WHERE id = ?')
      .bind(r.name, r.sender, r.recipient, r.subject, r.body, r.match_type, r.status, r.search_scope, r.show_count, r.show_mode, r.block_list, r.show_chars, id)
      .run();
    await logActivity(db, 'rule', '修改规则 ' + r.name);
    return json({ ok: true });
  }

  if (path === '/api/rules' && method === 'DELETE') {
    const body = await readBody(request);
    const ids = Array.isArray(body.ids) ? body.ids.map((x) => parseInt(x, 10)).filter(Boolean) : [];
    if (!ids.length) return json({ error: '请选择要删除的规则' }, 400);
    for (const id of ids) {
      const r = await db.prepare('SELECT name FROM rules WHERE id = ?').bind(id).first();
      if (r) await logActivity(db, 'rule', '删除规则 ' + r.name);
    }
    await runInChunks(db, ids, (n) => 'DELETE FROM mailbox_rules WHERE rule_id IN (' + inPh(n) + ')');
    await runInChunks(db, ids, (n) => 'DELETE FROM rules WHERE id IN (' + inPh(n) + ')');
    return json({ ok: true });
  }

  /* 收码规则（/?key=xxx 显示规则；系统设置 → 收码规则 卡片管理，只设一条）。
     无名称：单条规则无需标识，名称只当过标签（含 ?rule=名称 深链）已整体移除。 */
  const KEY_RULE_COLS = 'id, sender, recipient, subject, body, match_type, status, created_at, search_scope, show_count, show_mode, block_list, show_chars';
  if (path === '/api/keyRules' && method === 'GET') {
    const q = (url.searchParams.get('q') || '').toLowerCase().trim();
    let sql = 'SELECT ' + KEY_RULE_COLS + ' FROM key_rules WHERE 1=1';
    const binds = [];
    if (q) {
      sql += ' AND (LOWER(sender) LIKE ? OR LOWER(recipient) LIKE ? OR LOWER(body) LIKE ? OR LOWER(subject) LIKE ?)';
      const like = '%' + q + '%';
      binds.push(like, like, like, like);
    }
    sql += ' ORDER BY id DESC';
    const items = (await db.prepare(sql).bind(...binds).all()).results || [];
    return json({ items });
  }

  if (path === '/api/keyRules' && method === 'POST') {
    const body = await readBody(request);
    const r = normalizeRule(body, null, { requireName: false });
    if (r.error) return json({ error: r.error }, 400);
    await db
      .prepare('INSERT INTO key_rules (sender, recipient, subject, body, match_type, status, created_at, search_scope, show_count, show_mode, block_list, show_chars) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
      .bind(r.sender, r.recipient, r.subject, r.body, r.match_type, r.status, nowISO(), r.search_scope, r.show_count, r.show_mode, r.block_list, r.show_chars)
      .run();
    await logActivity(db, 'keyrule', '新增收码规则');
    return json({ ok: true });
  }

  if (path.startsWith('/api/keyRules/') && method === 'PUT') {
    const id = parseInt(path.split('/')[3], 10);
    const body = await readBody(request);
    const old = await db.prepare('SELECT * FROM key_rules WHERE id = ?').bind(id).first();
    if (!old) return json({ error: '规则不存在' }, 404);
    // 仅传 status → 只切状态；只传显示设置（搜索范围/显示数量/显示方式/屏蔽清单/显示字符数）→ 部分更新，
    // 两者都不校验/不改写其余字段（normalizeRule 的 base 回填保证部分更新不丢字段）。
    if (Object.keys(body).every((k) => k === 'status')) {
      const st = body.status ? 1 : 0;
      await db.prepare('UPDATE key_rules SET status = ? WHERE id = ?').bind(st, id).run();
      await logActivity(db, 'keyrule', st ? '启用收码规则' : '停用收码规则');
      return json({ ok: true });
    }
    const r = normalizeRule(body, old, { requireName: false });
    if (r.error) return json({ error: r.error }, 400);
    await db
      .prepare('UPDATE key_rules SET sender = ?, recipient = ?, subject = ?, body = ?, match_type = ?, status = ?, search_scope = ?, show_count = ?, show_mode = ?, block_list = ?, show_chars = ? WHERE id = ?')
      .bind(r.sender, r.recipient, r.subject, r.body, r.match_type, r.status, r.search_scope, r.show_count, r.show_mode, r.block_list, r.show_chars, id)
      .run();
    await logActivity(db, 'keyrule', '修改收码规则');
    return json({ ok: true });
  }

  if (path === '/api/keyRules' && method === 'DELETE') {
    const body = await readBody(request);
    const ids = Array.isArray(body.ids) ? body.ids.map((x) => parseInt(x, 10)).filter(Boolean) : [];
    if (!ids.length) return json({ error: '请选择要删除的规则' }, 400);
    if (await db.prepare('SELECT id FROM key_rules WHERE id = ?').bind(ids[0]).first()) {
      await logActivity(db, 'keyrule', '删除收码规则');
    }
    await runInChunks(db, ids, (n) => 'DELETE FROM key_rules WHERE id IN (' + inPh(n) + ')');
    return json({ ok: true });
  }

  /* ================= 转发设置 ================= */

  /* TGBot 归一化（名称必填/唯一；Token 格式校验；getMe 自动带回 Bot 用户名，
     网络不可达时跳过在线校验不影响保存，但 API 明确拒绝则报错） */
  async function normalizeTgBot(input, base) {
    const pick = (k, d) => (input[k] !== undefined ? String(input[k] ?? '') : base ? String(base[k] ?? '') : d);
    const name = pick('name', '').trim();
    if (!name) return { error: 'Bot 名称不能为空' };
    if (name.length > 50) return { error: 'Bot 名称最长 50 个字符' };
    let token = pick('token', '').trim();
    if (!token && base) token = base.token;
    if (!token) return { error: '请填写 Bot Token' };
    if (!/^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(token)) return { error: 'Bot Token 格式不正确（应形如 123456789:AAF…）' };
    let username = pick('username', '').trim().replace(/^@/, '');
    const me = await tgApi(token, 'getMe', {});
    if (me.ok && me.result && me.result.username) username = me.result.username;
    else if (!me.network) return { error: 'Bot Token 无效：' + me.error };
    if (username && !/^[A-Za-z0-9_]{4,}$/.test(username)) return { error: 'Bot 用户名格式不正确' };
    const status = input.status !== undefined ? (input.status ? 1 : 0) : base ? (base.status ? 1 : 0) : 1;
    return { name, username, token, status };
  }

  if (path === '/api/forwards' && method === 'GET') {
    const q = (url.searchParams.get('q') || '').toLowerCase().trim();
    const filter = (url.searchParams.get('filter') || '').trim();
    const bots = (await db.prepare('SELECT * FROM tg_bots ORDER BY id ASC').all()).results || [];
    const botMap = {};
    for (const b of bots) botMap[b.id] = b;
    const rows = (await db.prepare('SELECT * FROM forwards ORDER BY id DESC').all()).results || [];
    const items = rows.map((r) => forwardRowOut(r, botMap));
    // 搜索范围：邮箱/TG 标识、规则名称、TGBot 名称（服务端模糊匹配）
    const out = items.filter((it) => {
      if (!forwardFilterMatch(it, filter)) return false;
      if (!q) return true;
      const hay = (it.target + ' ' + it.name + ' ' + it.bots.map((b) => b.name).join(' ')).toLowerCase();
      return hay.indexOf(q) >= 0;
    });
    return json({ items: out, total: rows.length });
  }

  if (path === '/api/forwards/verify' && method === 'POST') {
    const body = await readBody(request);
    const email = String(body.email || '').toLowerCase().trim();
    if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email)) return json({ error: '邮箱地址格式不正确' }, 400);
    // 「验证」按钮 = 触发验证邮件 + 复查 Cloudflare 目标地址状态（二合一，可反复点）
    const auth = await fwdCfAuth(db);
    if (!auth.token || !auth.account) {
      return json({
        ok: true,
        verified: false,
        message: '未配置 Cloudflare API Token（「域名管理 → CF设置」，需 Email Routing Addresses 权限），无法验证：请先配置 CF Token 后重试',
      });
    }
    const found = await fwdCfFindAddress(auth.token, auth.account, email);
    const cfAddr = found.addr || null;
    if (found.error) return json({ ok: true, verified: false, message: '回查 Cloudflare 失败：' + fwdCfErrHint(found.error) });
    if (cfAddr && cfAddr.verified) {
      await fwdMarkVerified(db, email);
      await logActivity(db, 'forward', '邮箱验证通过（Cloudflare 已验证）：' + email);
      return json({ ok: true, verified: true, message: 'Cloudflare 已验证，可直接添加' });
    }
    // 未验证：登记目标地址（Cloudflare 发验证邮件），用户点完链接回来再点「验证」复查
    if (!cfAddr) {
      await cfFetch(auth.token, '/accounts/' + auth.account + '/email/routing/addresses', { method: 'POST', body: { email } });
      return json({
        ok: true,
        verified: false,
        message: 'Cloudflare 验证邮件已发送到 ' + email + '：请在邮箱里点「Verify email address」链接完成验证后，回来再点一次「验证」检查',
      });
    }
    return json({
      ok: true,
      verified: false,
      message: '该邮箱在 Cloudflare 仍待验证：请点验证邮件里的链接完成验证后，回来再点一次「验证」检查（没收到邮件可稍后再点本按钮重发）',
    });
  }

  if (path === '/api/forwards' && method === 'POST') {
    const body = await readBody(request);
    if (Array.isArray(body.items)) return addForwardsBatch(db, body.items);
    const f = normalizeForward(body);
    if (f.error) return json({ error: f.error }, 400);
    const check = await fwdValidateRefs(db, f);
    if (check.error) return json({ error: check.error }, 400);
    if (f.kind === 'email') {
      const vs = await fwdVerifiedSet(db, [f.target]);
      if (!vs.has(f.target)) return json({ error: '该邮箱尚未验证，请先完成邮箱验证' }, 400);
    }
    if (await forwardDupExists(db, f, 0)) return json({ error: '已存在相同配置，不允许重复创建' }, 400);
    await insertForward(db, f);
    await logActivity(db, 'forward', '新增转发 ' + (f.kind === 'email' ? '邮箱 ' : 'TG ') + f.target + '（规则 ' + f.name + '）');
    return json({ ok: true });
  }

  if (path.startsWith('/api/forwards/') && method === 'PUT') {
    const id = parseInt(path.split('/')[3], 10);
    const body = await readBody(request);
    const old = await db.prepare('SELECT * FROM forwards WHERE id = ?').bind(id).first();
    if (!old) return json({ error: '转发不存在' }, 404);
    // 仅传 status（运行状态开关）→ 只切状态，不校验/改写其它字段
    if (body.status !== undefined && Object.keys(body).every((k) => k === 'status')) {
      const st = body.status ? 1 : 0;
      await db.prepare('UPDATE forwards SET status = ? WHERE id = ?').bind(st, id).run();
      await logActivity(db, 'forward', (st ? '启动' : '停止') + '转发 ' + old.target);
      return json({ ok: true });
    }
    const f = normalizeForward(body, old);
    if (f.error) return json({ error: f.error }, 400);
    const check = await fwdValidateRefs(db, f);
    if (check.error) return json({ error: check.error }, 400);
    const targetChanged = f.kind !== old.kind || f.target.toLowerCase() !== String(old.target).toLowerCase();
    if (f.kind === 'email' && targetChanged) {
      const vs = await fwdVerifiedSet(db, [f.target]);
      if (!vs.has(f.target)) return json({ error: '修改后的邮箱尚未验证，请先完成邮箱验证' }, 400);
    }
    if (await forwardDupExists(db, f, id)) return json({ error: '已存在相同配置，不允许重复保存' }, 400);
    await db
      .prepare('UPDATE forwards SET kind = ?, target = ?, tg_type = ?, bot_ids = ?, name = ?, sender = ?, recipient = ?, subject = ?, body = ?, match_type = ?, block_list = ?, show_chars = ?, valid_days = ?, expires_at = ?, status = ? WHERE id = ?')
      .bind(f.kind, f.target, f.tg_type, f.bot_ids, f.name, f.sender, f.recipient, f.subject, f.body, f.match_type, f.block_list, f.show_chars, f.valid_days, f.expires_at, f.status, id)
      .run();
    await logActivity(db, 'forward', '修改转发 ' + f.target + '（规则 ' + f.name + '）');
    return json({ ok: true });
  }

  if (path === '/api/forwards' && method === 'DELETE') {
    const body = await readBody(request);
    const ids = Array.isArray(body.ids) ? body.ids.map((x) => parseInt(x, 10)).filter(Boolean) : [];
    if (!ids.length) return json({ error: '请选择要删除的转发' }, 400);
    for (const id of ids) {
      const f = await db.prepare('SELECT target FROM forwards WHERE id = ?').bind(id).first();
      if (f) await logActivity(db, 'forward', '删除转发 ' + f.target);
    }
    await runInChunks(db, ids, (n) => 'DELETE FROM forwards WHERE id IN (' + inPh(n) + ')');
    return json({ ok: true });
  }

  /* TGBot 设置（支持配置多个 Bot；Token 仅返回给已登录管理员回显，列表同时回掩码） */
  if (path === '/api/tgbots' && method === 'GET') {
    const items = (await db.prepare('SELECT * FROM tg_bots ORDER BY id DESC').all()).results || [];
    return json({
      items: items.map((b) => ({
        id: b.id,
        name: b.name,
        username: b.username,
        status: b.status ? 1 : 0,
        created_at: b.created_at,
        token_masked: maskToken(b.token),
        token_set: !!b.token,
        token: b.token, // 回显用：仅返回给已登录的管理员会话
      })),
    });
  }

  if (path === '/api/tgbots' && method === 'POST') {
    const body = await readBody(request);
    const r = await normalizeTgBot(body);
    if (r.error) return json({ error: r.error }, 400);
    const dup = await db.prepare('SELECT id FROM tg_bots WHERE name = ?').bind(r.name).first();
    if (dup) return json({ error: 'Bot 名称已存在' }, 400);
    await db.prepare('INSERT INTO tg_bots (name, username, token, status, created_at) VALUES (?,?,?,?,?)').bind(r.name, r.username, r.token, r.status, nowISO()).run();
    await logActivity(db, 'forward', '新增 TGBot ' + r.name);
    return json({ ok: true });
  }

  if (path.startsWith('/api/tgbots/') && method === 'PUT') {
    const id = parseInt(path.split('/')[3], 10);
    const body = await readBody(request);
    const old = await db.prepare('SELECT * FROM tg_bots WHERE id = ?').bind(id).first();
    if (!old) return json({ error: 'Bot 不存在' }, 404);
    // 仅传 status → 只切状态
    if (body.status !== undefined && Object.keys(body).every((k) => k === 'status')) {
      const st = body.status ? 1 : 0;
      await db.prepare('UPDATE tg_bots SET status = ? WHERE id = ?').bind(st, id).run();
      await logActivity(db, 'forward', (st ? '启用' : '停用') + ' TGBot ' + old.name);
      return json({ ok: true });
    }
    const r = await normalizeTgBot(body, old);
    if (r.error) return json({ error: r.error }, 400);
    const dup = await db.prepare('SELECT id FROM tg_bots WHERE name = ? AND id != ?').bind(r.name, id).first();
    if (dup) return json({ error: 'Bot 名称已存在' }, 400);
    await db.prepare('UPDATE tg_bots SET name = ?, username = ?, token = ?, status = ? WHERE id = ?').bind(r.name, r.username, r.token, r.status, id).run();
    await logActivity(db, 'forward', '修改 TGBot ' + r.name);
    return json({ ok: true });
  }

  if (path === '/api/tgbots' && method === 'DELETE') {
    const body = await readBody(request);
    const ids = Array.isArray(body.ids) ? body.ids.map((x) => parseInt(x, 10)).filter(Boolean) : [];
    if (!ids.length) return json({ error: '请选择要删除的 Bot' }, 400);
    for (const id of ids) {
      const b = await db.prepare('SELECT name FROM tg_bots WHERE id = ?').bind(id).first();
      if (b) await logActivity(db, 'forward', '删除 TGBot ' + b.name);
    }
    await runInChunks(db, ids, (n) => 'DELETE FROM tg_bots WHERE id IN (' + inPh(n) + ')');
    // 同步清理转发配置里对这些 Bot 的引用，避免残留无效 id
    const rows = (await db.prepare('SELECT id, bot_ids FROM forwards').all()).results || [];
    for (const row of rows) {
      let arr = [];
      try { arr = JSON.parse(row.bot_ids || '[]'); } catch (e) {}
      const next = arr.map(Number).filter((x) => ids.indexOf(x) < 0);
      if (next.length !== arr.length) {
        await db.prepare('UPDATE forwards SET bot_ids = ? WHERE id = ?').bind(JSON.stringify(next), row.id).run();
      }
    }
    return json({ ok: true });
  }

  /* 全部邮件 */
  if (path === '/api/emails' && method === 'GET') {
    const q = (url.searchParams.get('q') || '').toLowerCase().trim();
    const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10));
    // 收件时间排序（白名单列名，避免拼接注入）；默认按时间倒序
    const sortCols = ['received_at', 'id', 'from_addr', 'from_name', 'subject'];
    const sortCol = sortCols.indexOf((url.searchParams.get('sort') || '').trim()) >= 0 ? url.searchParams.get('sort').trim() : 'received_at';
    const sortDir = (url.searchParams.get('order') || '').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    const pageSizeRaw = parseInt(url.searchParams.get('pageSize') || '20', 10);
    const pageSize = Math.min(100, Math.max(1, isNaN(pageSizeRaw) ? 20 : pageSizeRaw));
    let where = ' 1=1';
    const binds = [];
    if (q) {
      where += ' AND (LOWER(from_name) LIKE ? OR LOWER(from_addr) LIKE ? OR LOWER(subject) LIKE ? OR LOWER(to_addr) LIKE ?)';
      const like = '%' + q + '%';
      binds.push(like, like, like, like);
    }
    const total = (await db.prepare('SELECT COUNT(*) AS c FROM emails WHERE' + where).bind(...binds).first()).c;
    const items = (
      await db
        .prepare(
          'SELECT id, from_name, from_addr, to_addr, subject, preview, received_at, ' +
            '(SELECT query_code FROM mailboxes WHERE address = to_addr LIMIT 1) AS query_code FROM emails WHERE' +
            where +
            ' ORDER BY ' + sortCol + ' ' + sortDir + ', id ' + sortDir + ' LIMIT ? OFFSET ?'
        )
        .bind(...binds, pageSize, (page - 1) * pageSize)
        .all()
    ).results || [];
    return json({ items, total, page, pageSize });
  }

  if (path.startsWith('/api/emails/') && method === 'GET') {
    const id = parseInt(path.split('/')[3], 10);
    const mail = await db.prepare('SELECT * FROM emails WHERE id = ?').bind(id).first();
    if (!mail) return json({ error: '邮件不存在' }, 404);
    // body_clean：纯文本视图专用，与公开查询页同一条清洗链（HTML→纯文本，<a> 展开为「文字（URL）」、
    // 裸链接补中文（），与屏蔽清单/查询页看到的文本一致，便于照抄屏蔽标记）
    const out = { ...mail };
    out.body_clean = mail.body_html || mail.body_text ? wrapLinks(toCleanText(mail)) : '';
    return json(out);
  }

  if (path === '/api/emails' && method === 'DELETE') {
    const body = await readBody(request);
    const ids = Array.isArray(body.ids) ? body.ids.map((x) => parseInt(x, 10)).filter(Boolean) : [];
    if (!ids.length) return json({ error: '请选择要删除的邮件' }, 400);
    await runInChunks(db, ids, (n) => 'DELETE FROM emails WHERE id IN (' + inPh(n) + ')');
    await logActivity(db, 'mail', '批量删除邮件 ' + ids.length + ' 封');
    return json({ ok: true });
  }

  /* 邮件清除（批量条件清除） */
  if (path === '/api/emails/purge' && method === 'POST') {
    const body = await readBody(request);
    const contain = body.match === 'contain';
    const conds = [];
    const binds = [];
    const fields = [
      ['from_name', body.fromName],
      ['subject', body.subject],
      ['from_addr', body.fromEmail],
      ['to_addr', body.toEmail],
    ];
    for (const [col, val] of fields) {
      const v = String(val || '').trim();
      if (!v) continue;
      if (contain) {
        conds.push('LOWER(' + col + ') LIKE ?');
        binds.push('%' + v.toLowerCase() + '%');
      } else {
        conds.push('LOWER(' + col + ') = ?');
        binds.push(v.toLowerCase());
      }
    }
    if (body.dateFrom) {
      conds.push('received_at >= ?');
      binds.push(String(body.dateFrom) + 'T00:00:00.000Z');
    }
    if (body.dateTo) {
      conds.push('received_at < ?');
      binds.push(String(body.dateTo) + 'T23:59:59.999Z');
    }
    if (!conds.length) return json({ error: '请至少填写一个清除条件' }, 400);
    const where = conds.join(' AND ');
    const count = (await db.prepare('SELECT COUNT(*) AS c FROM emails WHERE ' + where).bind(...binds).first()).c;
    if (!count) return json({ ok: true, count: 0, message: '没有匹配的邮件' });
    await db.prepare('DELETE FROM emails WHERE ' + where).bind(...binds).run();
    await logActivity(db, 'mail', '邮件清除：删除 ' + count + ' 封匹配邮件');
    return json({ ok: true, count });
  }

  /* 系统设置 */
  if (path === '/api/settings' && method === 'GET') {
    return json({
      username: await getSetting(db, 'username', 'admin'),
      mailTime: await getSetting(db, 'mailTime', 'original'),
      retentionDays: await getSetting(db, 'retentionDays', '30'),
      wildcard: await getSetting(db, 'wildcard', '1'),
      captcha: await getSetting(db, 'captcha', '1'),
      cf: await cfSettingsView(db),
      recvApi: {
        enabled: (await getSetting(db, RECV_SWITCH_SETTING, '0')) === '1',
        key: await getSetting(db, RECV_KEY_SETTING, ''), // 回显用：仅返回给已登录的管理员会话
        masked: maskToken(await getSetting(db, RECV_KEY_SETTING, '')),
      },
      telegramLogin: await telegramLoginSettings(db),
    });
  }

  if (path === '/api/cf/test' && method === 'POST') {
    const body = await readBody(request);
    let token = String(body.token || '').trim();
    if (!token) {
      const ts = await cfTokens(db);
      token = body.type === 'account' ? ts.account : body.type === 'user' ? ts.user : (ts.type === 'account' ? ts.account : ts.user);
    }
    if (!token) return json({ error: '未配置 Cloudflare API Token' }, 400);
    const v = await cfVerifyToken(token);
    if (!v.ok) return json({ error: 'Token 校验失败：' + v.error }, 400);
    const r = await cfFetch(token, '/accounts');
    const names = (r.ok && Array.isArray(r.result) ? r.result.map((x) => x.name).filter(Boolean) : []) || [];
    return json({ ok: true, accounts: names });
  }

  if (path === '/api/settings' && method === 'POST') {
    const body = await readBody(request);
    // 版本不一致检测：旧版前端才会发 cfApiToken 字段（双槽位版本已拆分 cfApiTokenUser / cfApiTokenAccount），
    // 明确报错而不是静默忽略，避免“提示已保存实际没存”的假象
    if (body.cfApiToken !== undefined) {
      return json({ error: '管理页面资源版本过旧（与后端不匹配），请强制刷新页面（Ctrl+F5）后重试' }, 400);
    }
    const cfTouched =
      body.cfApiTokenUser !== undefined ||
      body.cfApiTokenAccount !== undefined ||
      body.cfTokenType !== undefined ||
      body.cfAccountId !== undefined ||
      body.cfWorkerName !== undefined;
    if (cfTouched) {
      /* 先整体校验，再落库，避免存一半 */
      const cur = await cfTokens(db);
      let wantType = cur.type;
      if (body.cfTokenType !== undefined) {
        if (body.cfTokenType !== 'user' && body.cfTokenType !== 'account') return json({ error: '令牌类型只能是 user 或 account' }, 400);
        wantType = body.cfTokenType;
      }
      const userTok = body.cfApiTokenUser !== undefined ? String(body.cfApiTokenUser || '').trim() : undefined;
      const accountTok = body.cfApiTokenAccount !== undefined ? String(body.cfApiTokenAccount || '').trim() : undefined;
      if (userTok && /^cfat_/i.test(userTok)) return json({ error: '这是账户令牌（cfat_ 开头），请切到「账户令牌」填写' }, 400);
      if (accountTok && !/^cfat_/i.test(accountTok)) return json({ error: '账户令牌应以 cfat_ 开头；用户令牌请切到「用户令牌」填写' }, 400);
      if (body.cfWorkerName !== undefined) {
        const w = String(body.cfWorkerName || '').trim() || 'meamil';
        if (!/^[a-z0-9_-]{1,64}$/i.test(w)) return json({ error: 'Worker 名称格式不正确' }, 400);
      }
      if (body.cfAccountId !== undefined) {
        const aid = String(body.cfAccountId || '').trim();
        if (aid && !/^[a-f0-9]{8,64}$/i.test(aid)) return json({ error: '账户 ID 格式不正确' }, 400);
      }
      // 切换到某类型时，该类型必须有 Token（本次提交的或已存的）才能启用；
      // 同类型下清除 Token 是允许的（清除后状态为未配置）
      const effectiveUser = userTok !== undefined ? userTok : cur.user;
      const effectiveAccount = accountTok !== undefined ? accountTok : cur.account;
      if (wantType !== cur.type) {
        if (wantType === 'user' && !effectiveUser) return json({ error: '「用户令牌」尚未填写 Token，请先填写后再启用该类型' }, 400);
        if (wantType === 'account' && !effectiveAccount) return json({ error: '「账户令牌」尚未填写 Token，请先填写后再启用该类型' }, 400);
      }
      // 校验新 Token 有效性（先验证后落库）
      if (userTok) {
        const v = await cfVerifyToken(userTok);
        if (!v.ok) return json({ error: '用户令牌无效：' + v.error }, 400);
      }
      if (accountTok) {
        const v = await cfVerifyToken(accountTok);
        if (!v.ok) return json({ error: '账户令牌无效：' + v.error }, 400);
      }
      /* ---- 校验通过，开始落库 ---- */
      if (body.cfWorkerName !== undefined) {
        const w = String(body.cfWorkerName || '').trim() || 'meamil';
        await setSetting(db, 'cf_worker_name', w);
      }
      if (body.cfAccountId !== undefined) {
        await setSetting(db, 'cf_account_id', String(body.cfAccountId || '').trim());
      }
      if (userTok !== undefined) {
        await setSetting(db, CF_TOKEN_KEYS.user, userTok);
        await logActivity(db, 'system', userTok ? '已保存 CF 用户令牌（' + maskToken(userTok) + '）' : '已清除 CF 用户令牌');
      }
      if (accountTok !== undefined) {
        await setSetting(db, CF_TOKEN_KEYS.account, accountTok);
        if (accountTok && body.cfAccountId === undefined) {
          // 账户 ID 留空则自动获取（账户令牌是服务主体，拉不到时需手动填写）
          await setSetting(db, 'cf_account_id', '');
          await cfAccountId(db, accountTok);
        }
        if (!accountTok) await setSetting(db, 'cf_account_id', '');
        await logActivity(db, 'system', accountTok ? '已保存 CF 账户令牌（' + maskToken(accountTok) + '）' : '已清除 CF 账户令牌');
      }
      await setSetting(db, 'cf_token_type', wantType);
      const view = await cfSettingsView(db);
      return json(Object.assign({ ok: true }, view));
    }
    if (body.recvApiEnabled !== undefined || body.apiKey !== undefined) {
      // 收码 API 设置模块：共用 key + 功能开关
      if (body.apiKey !== undefined) {
        const k = String(body.apiKey || '').trim();
        if (k && !/^[A-Za-z0-9]{1,128}$/.test(k)) return json({ error: 'api_key 只能是字母/数字（可混排），1-128 位，长度完全自定义（如 888）' }, 400);
        await setSetting(db, RECV_KEY_SETTING, k);
        await logActivity(db, 'system', k ? '收码 API key 已更新' : '收码 API key 已清除');
      }
      if (body.recvApiEnabled !== undefined) {
        const on = body.recvApiEnabled === '1' || body.recvApiEnabled === 1 || body.recvApiEnabled === true;
        if (on && !(await getSetting(db, RECV_KEY_SETTING, ''))) {
          await setSetting(db, RECV_KEY_SETTING, randStr(48, ALNUM_CHARS)); // 首次开启自动生成，避免空 key 全部 401
        }
        await setSetting(db, RECV_SWITCH_SETTING, on ? '1' : '0');
        await logActivity(db, 'system', on ? '收码 API 已开启' : '收码 API 已关闭');
      }
      return json({
        ok: true,
        recvApi: {
          enabled: (await getSetting(db, RECV_SWITCH_SETTING, '0')) === '1',
          key: await getSetting(db, RECV_KEY_SETTING, ''),
          masked: maskToken(await getSetting(db, RECV_KEY_SETTING, '')),
        },
      });
    }
    if (body.tgLoginEnabled !== undefined || body.tgLoginBot !== undefined || body.tgLoginBotToken !== undefined || body.tgLoginBotTokenClear !== undefined) {
      // 第三方账号登录：Telegram 登录配置（当前只保存开关与配置，登录对接后续实现）
      if (body.tgLoginEnabled !== undefined) {
        await setSetting(db, 'tg_login_enabled', body.tgLoginEnabled ? '1' : '0');
        await logActivity(db, 'system', (body.tgLoginEnabled ? '开启' : '关闭') + '第三方账号登录（Telegram）');
      }
      if (body.tgLoginBot !== undefined) {
        let v = String(body.tgLoginBot || '').trim().replace(/^@/, '');
        if (v && !/^[A-Za-z0-9_]{4,}$/.test(v)) return json({ error: 'Bot 用户名格式不正确（字母/数字/下划线，至少 4 位）' }, 400);
        await setSetting(db, 'tg_login_bot', v);
      }
      if (body.tgLoginBotToken !== undefined && String(body.tgLoginBotToken || '').trim() !== '') {
        const v = String(body.tgLoginBotToken || '').trim();
        if (!/^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(v)) return json({ error: 'Bot Token 格式不正确（应形如 123456789:AAF…）' }, 400);
        await setSetting(db, 'tg_login_bot_token', v);
        await logActivity(db, 'system', 'Telegram 登录 Bot Token 已更新（' + maskToken(v) + '）');
      }
      if (body.tgLoginBotTokenClear === '1') {
        await setSetting(db, 'tg_login_bot_token', '');
        await logActivity(db, 'system', 'Telegram 登录 Bot Token 已清除');
      }
      return json({ ok: true, telegramLogin: await telegramLoginSettings(db) });
    }
    if (body.username !== undefined) {
      const u = String(body.username).trim();
      if (u.length < 2) return json({ error: '用户名至少 2 个字符' }, 400);
      await setSetting(db, 'username', u);
    }
    if (body.password !== undefined && String(body.password) !== '') {
      const p = String(body.password);
      if (p.length < 5) return json({ error: '密码至少 5 个字符' }, 400);
      await setSetting(db, 'password', await sha256Hex(p));
    }
    if (body.mailTime !== undefined) {
      await setSetting(db, 'mailTime', body.mailTime === 'china' ? 'china' : 'original');
    }
    if (body.retentionDays !== undefined) {
      const d = Math.max(0, Math.min(3650, parseInt(body.retentionDays, 10) || 0));
      await setSetting(db, 'retentionDays', String(d));
    }
    if (body.wildcard !== undefined) {
      await setSetting(db, 'wildcard', body.wildcard === '0' || body.wildcard === 0 ? '0' : '1');
    }
    if (body.captcha !== undefined) {
      await setSetting(db, 'captcha', body.captcha === '0' || body.captcha === 0 ? '0' : '1');
    }
    await logActivity(db, 'system', '系统设置已更新');
    return json({ ok: true });
  }

  /* 域名管理 */
  if (path === '/api/domains' && method === 'GET') {
    const items = (await db.prepare('SELECT * FROM domains ORDER BY id DESC').all()).results || [];
    return json({
      items: items.map((it) => ({
        id: it.id,
        domain: it.domain,
        status: it.status ? 1 : 0,
        active: it.active ? 1 : 0,
        route_status: it.route_status ? 1 : 0,
        nameservers: String(it.nameservers || '').split('\n').filter(Boolean),
        cf_zone_id: it.cf_zone_id || '',
        created_at: it.created_at,
      })),
      cf: await cfSettingsView(db),
    });
  }

  if (path === '/api/domains' && method === 'POST') {
    const body = await readBody(request);
    let list = [];
    if (Array.isArray(body.domains)) list = body.domains.map((x) => String(x || ''));
    else if (body.domain !== undefined) list = [String(body.domain || '')];
    list = list.map((x) => x.toLowerCase().trim()).filter(Boolean);
    if (!list.length) return json({ error: '请输入要添加的域名' }, 400);
    if (list.length > 50) return json({ error: '单次最多添加 50 个域名' }, 400);
    const token = await cfActiveToken(db);
    const results = [];
    for (const domain of list) {
      if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(domain)) {
        results.push({ domain, ok: false, error: '域名格式不正确' });
        continue;
      }
      const exists = await db.prepare('SELECT id FROM domains WHERE domain = ?').bind(domain).first();
      if (exists) {
        results.push({ domain, ok: false, error: '该域名已存在' });
        continue;
      }
      if (!token) {
        await db
          .prepare('INSERT INTO domains (domain, status, created_at, active, route_status) VALUES (?,?,?,0,0)')
          .bind(domain, 1, nowISO())
          .run();
        await logActivity(db, 'domain', '添加域名 ' + domain + '（本地记录，未配置 CF Token）');
        results.push({ domain, ok: true, nameservers: [], note: '未配置 CF Token，仅本地记录' });
        continue;
      }
      const z = await cfCreateZone(db, token, domain);
      if (!z.ok) {
        results.push({ domain, ok: false, error: cfErrorHint(z.error) });
        continue;
      }
      const zone = z.zone || {};
      const ns = nsText(zone.name_servers);
      const active = zone.status === 'active' ? 1 : 0;
      await db
        .prepare('INSERT INTO domains (domain, status, created_at, nameservers, cf_zone_id, active, route_status) VALUES (?,?,?,?,?,?,0)')
        .bind(domain, 1, nowISO(), ns, zone.id || '', active)
        .run();
      // 关联/重加的 Zone 若已活动，顺手开启「始终使用 HTTPS」
      if (active && zone.id) {
        const nrow = await db.prepare('SELECT id FROM domains WHERE domain = ?').bind(domain).first();
        if (nrow) await ensureAlwaysHttps(db, token, zone.id, nrow.id);
      }
      await logActivity(
        db,
        'domain',
        '添加托管域名 ' +
          domain +
          (z.linked ? '（关联已有 Cloudflare Zone）' : '（已自动加入 Cloudflare 免费计划）') +
          (ns ? '，名称服务器 ' + ns.replace('\n', ' / ') : '')
      );
      results.push({
        domain,
        ok: true,
        nameservers: ns.split('\n').filter(Boolean),
        active: active ? 1 : 0,
        note: z.linked ? '已关联已有 Zone' : '已自动加入免费计划',
      });
    }
    return json({ ok: true, results });
  }

  if (path === '/api/domains/sync' && method === 'POST') {
    const token = await cfActiveToken(db);
    if (!token) return json({ error: '请先在 CF 设置中添加 API Token' }, 400);
    const rows = (await db.prepare('SELECT * FROM domains ORDER BY id DESC').all()).results || [];
    let updated = 0;
    let repaired = 0;
    let httpsOn = 0;
    for (const row of rows) {
      const zone = await cfZoneStatus(token, row.cf_zone_id || '', row.domain);
      if (!zone) continue;
      const ns = nsText(zone.name_servers);
      const active = zone.status === 'active' ? 1 : 0;
      await db
        .prepare('UPDATE domains SET cf_zone_id = ?, nameservers = ?, active = ? WHERE id = ?')
        .bind(zone.id || row.cf_zone_id || '', ns || row.nameservers || '', active, row.id)
        .run();
      updated++;
      if (zone.id) {
        const er = await cfGetEmailRouting(token, zone.id);
        if (er.ok && er.result && er.result.enabled !== undefined) {
          await db.prepare('UPDATE domains SET route_status = ? WHERE id = ?').bind(er.result.enabled ? 1 : 0, row.id).run();
          if (er.result.enabled) {
            // 顺手修复规则：catch-all → 发送到 Worker 并启用
            const workerName = await getSetting(db, 'cf_worker_name', 'meamil');
            const cu = await cfUpdateCatchAllRule(token, zone.id, workerName);
            if (cu.ok) repaired++;
          }
        }
      }
      // 域名活动成功后自动开启「始终使用 HTTPS」（仅首次处理，失败留待下次同步重试）
      if (active && zone.id && !row.https_on) {
        if (await ensureAlwaysHttps(db, token, zone.id, row.id)) httpsOn++;
      }
    }
    await logActivity(
      db,
      'domain',
      '域名状态已从 Cloudflare 同步（' +
        updated +
        ' 个' +
        (repaired ? '，修复路由规则 ' + repaired + ' 个' : '') +
        (httpsOn ? '，自动开启始终使用 HTTPS ' + httpsOn + ' 个' : '') +
        '）'
    );
    return json({ ok: true, updated, repaired, httpsOn });
  }

  if (path.startsWith('/api/domains/') && method === 'PUT') {
    const id = parseInt(path.split('/')[3], 10);
    const body = await readBody(request);
    const dom = await db.prepare('SELECT * FROM domains WHERE id = ?').bind(id).first();
    if (!dom) return json({ error: '域名不存在' }, 404);
    if (body.domain !== undefined) {
      const domain = String(body.domain || '').toLowerCase().trim();
      if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(domain)) {
        return json({ error: '域名格式不正确' }, 400);
      }
      const dup = await db.prepare('SELECT id FROM domains WHERE domain = ? AND id != ?').bind(domain, id).first();
      if (dup) return json({ error: '该域名已存在' }, 400);
      await db.prepare('UPDATE domains SET domain = ? WHERE id = ?').bind(domain, id).run();
      await logActivity(db, 'domain', '修改域名 ' + dom.domain + ' → ' + domain);
    }
    if (body.nameservers !== undefined) {
      const list = Array.isArray(body.nameservers) ? body.nameservers : String(body.nameservers || '').split(/[\n,]/);
      const ns = nsText(list.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 4));
      await db.prepare('UPDATE domains SET nameservers = ? WHERE id = ?').bind(ns, id).run();
      await logActivity(db, 'domain', '修改域名 ' + dom.domain + ' 的名称服务器');
    }
    if (body.status !== undefined) {
      const st = body.status ? 1 : 0;
      if (st && !dom.active) return json({ error: '域名尚未活动（未解析托管到 Cloudflare），暂不能启用' }, 400);
      await db.prepare('UPDATE domains SET status = ? WHERE id = ?').bind(st, id).run();
      await logActivity(db, 'domain', (st ? '启用' : '停用') + '域名 ' + dom.domain);
    }
    if (body.route_status !== undefined) {
      const on = body.route_status ? 1 : 0;
      const same = on === (dom.route_status ? 1 : 0);
      // 开启时总是执行（重复开启 = 重新配置/修复规则）
      if (!(same && !on)) {
        if (on && !dom.active) return json({ error: '域名尚未活动，暂不能启用邮件路由' }, 400);
        const token = await cfActiveToken(db);
        if (!token) return json({ error: '请先在 CF 设置中添加 API Token' }, 400);
        if (!dom.cf_zone_id) return json({ error: '该域名未托管于 Cloudflare，无法通过 API 启停邮件路由' }, 400);
        const r = await cfSetEmailRouting(token, dom.cf_zone_id, !!on);
        if (!r.ok) return json({ error: cfErrorHint((on ? '启用' : '停用') + '邮件路由失败：' + r.error) }, 400);
        const workerName = await getSetting(db, 'cf_worker_name', 'meamil');
        if (on) {
          const cu = await cfUpdateCatchAllRule(token, dom.cf_zone_id, workerName);
          if (!cu.ok) {
            return json({ error: '邮件路由已启用，但把规则改为「发送到 Worker」失败：' + cfErrorHint(cu.error) }, 400);
          }
        }
        await db.prepare('UPDATE domains SET route_status = ? WHERE id = ?').bind(on, id).run();
        await logActivity(
          db,
          'domain',
          (on ? '启用' : '停用') + '域名 ' + dom.domain + ' 的邮件路由' + (on ? '（规则：发送到 Worker ' + workerName + '）' : '')
        );
      }
    }
    return json({ ok: true });
  }

  if (path === '/api/domains' && method === 'DELETE') {
    const body = await readBody(request);
    let ids = [];
    if (Array.isArray(body.ids)) ids = body.ids.map((x) => parseInt(x, 10)).filter(Boolean);
    else if (body.id) ids = [parseInt(body.id, 10)].filter(Boolean);
    if (!ids.length) return json({ error: '请选择要删除的域名' }, 400);
    for (const id of ids) {
      const dom = await db.prepare('SELECT domain FROM domains WHERE id = ?').bind(id).first();
      if (dom) await logActivity(db, 'domain', '删除域名 ' + dom.domain);
    }
    await runInChunks(db, ids, (n) => 'DELETE FROM domains WHERE id IN (' + inPh(n) + ')');
    return json({ ok: true });
  }

  // 清除 CF 域名：彻底删除选中域名在 Cloudflare 上的 Zone（不可恢复），并移除本地记录
  if (path === '/api/domains/purge' && method === 'POST') {
    const body = await readBody(request);
    const ids = Array.isArray(body.ids) ? body.ids.map((x) => parseInt(x, 10)).filter(Boolean) : [];
    if (!ids.length) return json({ error: '没有要清除的域名' }, 400);
    const token = await cfActiveToken(db);
    if (!token) return json({ error: '未配置 Cloudflare API Token（请先在「CF设置」中添加，且需具备 Zone:Delete 权限）' }, 400);
    const results = [];
    let removed = 0;
    for (const id of ids) {
      const dom = await db.prepare('SELECT * FROM domains WHERE id = ?').bind(id).first();
      if (!dom) { results.push({ id, domain: '?', ok: false, error: '域名不存在' }); continue; }
      if (!dom.cf_zone_id) { results.push({ id, domain: dom.domain, ok: false, error: '缺少 Zone ID（未托管到 Cloudflare）' }); continue; }
      const r = await cfFetch(token, '/zones/' + dom.cf_zone_id, { method: 'DELETE' });
      if (!r.ok && r.status !== 404) { results.push({ id, domain: dom.domain, ok: false, error: r.error }); continue; }
      await db.prepare('DELETE FROM domains WHERE id = ?').bind(id).run();
      removed++;
      results.push({ id, domain: dom.domain, ok: true });
    }
    await logActivity(db, 'domain', '清除 CF 域名 ' + removed + ' 个');
    return json({ ok: true, removed, total: ids.length, results });
  }

  return json({ error: '接口不存在' }, 404);
}

async function readBody(request) {
  try {
    return (await request.json()) || {};
  } catch (e) {
    return {};
  }
}

function dayStartISO(offsetDays, tz) {
  const shift = tz === 'china' ? 8 * 3600 * 1000 : 0;
  const d = new Date(Date.now() - offsetDays * 24 * 3600 * 1000 + shift);
  const day = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  return new Date(day.getTime() - shift).toISOString();
}

/* ---------------- 邮件解析（轻量 MIME 解析） ---------------- */

function parseEmail(raw) {
  raw = raw.replace(/\r\n/g, '\n');
  const hi = raw.indexOf('\n\n');
  let headerText = hi >= 0 ? raw.slice(0, hi) : raw;
  let body = hi >= 0 ? raw.slice(hi + 2) : '';
  headerText = headerText.replace(/\n[ \t]+/g, ' ');
  const headers = {};
  for (const line of headerText.split('\n')) {
    const i = line.indexOf(':');
    if (i > 0) {
      const k = line.slice(0, i).trim().toLowerCase();
      const v = line.slice(i + 1).trim();
      if (!headers[k]) headers[k] = v;
    }
  }
  const subject = decodeWords(headers['subject'] || '(无主题)');
  const from = parseFrom(decodeWords(headers['from'] || ''));
  const parts = extractParts(headers['content-type'] || 'text/plain', headers['content-transfer-encoding'] || '', body, 0);
  const text = (parts.text || '').slice(0, 20000);
  const html = parts.html || (text ? '<pre>' + escapeHtml(text) + '</pre>' : '');
  const preview = (text || stripTags(parts.html || '')).replace(/\s+/g, ' ').trim().slice(0, 200);
  return { subject, from, text, html, preview };
}

function extractParts(contentType, encoding, body, depth) {
  if (depth > 4) return { text: '', html: '' };
  const ct = (contentType || '').toLowerCase();
  // 注意：boundary 大小写敏感，必须从原始 Content-Type 提取，不能先转小写
  const bm = (contentType || '').match(/boundary\s*=\s*"?([^";]+)"?/i);
  if (bm) {
    const boundary = bm[1].trim();
    let text = '';
    let html = '';
    for (const part of splitMime(body, boundary)) {
      const pheaders = part.headers;
      const pct = getHeader(pheaders, 'content-type') || 'text/plain';
      const penc = getHeader(pheaders, 'content-transfer-encoding') || '';
      const pcs = getCharset(pct);
      const pctLower = pct.toLowerCase();
      if (pctLower.startsWith('multipart/')) {
        const sub = extractParts(pct, penc, part.body, depth + 1);
        text = text || sub.text;
        html = html || sub.html;
      } else if (pctLower.startsWith('text/html')) {
        html = html || decodeBody(part.body, penc, pcs);
      } else if (pctLower.startsWith('text/plain')) {
        text = text || decodeBody(part.body, penc, pcs);
      }
    }
    return { text, html };
  }
  const decoded = decodeBody(body, encoding, getCharset(contentType));
  if (ct.startsWith('text/html')) return { text: stripTags(decoded), html: decoded };
  return { text: decoded, html: '' };
}

function getCharset(contentType) {
  const m = (contentType || '').match(/charset\s*=\s*"?([^";\s]+)"?/i);
  return m ? m[1].toLowerCase() : 'utf-8';
}

function splitMime(body, boundary) {
  const out = [];
  const parts = body.split('--' + boundary);
  for (let i = 1; i < parts.length; i++) {
    let p = parts[i];
    if (p.startsWith('--')) break;
    const j = p.indexOf('\n\n');
    if (j < 0) continue;
    out.push({ headers: p.slice(0, j).replace(/\n[ \t]+/g, ' '), body: p.slice(j + 2) });
  }
  return out;
}

function getHeader(headerText, name) {
  const re = new RegExp('^' + name + '\\s*:\\s*(.*)$', 'im');
  const m = headerText.match(re);
  return m ? m[1].trim() : '';
}

function decodeBody(body, encoding, charset) {
  const enc = (encoding || '').toLowerCase().trim();
  try {
    if (enc === 'base64') {
      const clean = body.replace(/[^A-Za-z0-9+/=]/g, '');
      const bin = atob(clean);
      const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
      return decodeBytes(bytes, charset);
    }
    if (enc === 'quoted-printable') return decodeQP(body, charset);
    return body;
  } catch (e) {
    return body;
  }
}

function decodeBytes(bytes, charset) {
  try {
    return new TextDecoder(charset || 'utf-8').decode(bytes);
  } catch (e) {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

function decodeQP(s, charset) {
  s = s.replace(/=\n/g, '');
  const bytes = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '=' && i + 2 < s.length) {
      const h = s.substr(i + 1, 2);
      if (/^[0-9A-Fa-f]{2}$/.test(h)) {
        bytes.push(parseInt(h, 16));
        i += 2;
        continue;
      }
    }
    bytes.push(s.charCodeAt(i) & 0xff);
  }
  return decodeBytes(new Uint8Array(bytes), charset);
}

function decodeWords(s) {
  if (!s) return '';
  return s.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, function (_all, cs, enc, txt) {
    try {
      const charset = (cs || 'utf-8').toLowerCase();
      if (enc === 'B' || enc === 'b') {
        const bin = atob(txt.replace(/\s/g, ''));
        const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
        return new TextDecoder(charset).decode(bytes);
      }
      return txt
        .replace(/_/g, ' ')
        .replace(/=([0-9A-Fa-f]{2})/g, function (_m2, h) {
          return String.fromCharCode(parseInt(h, 16));
        });
    } catch (e) {
      return txt;
    }
  });
}

function parseFrom(s) {
  const m = s.match(/^(.*?)<([^>]+)>/);
  if (m) return { name: m[1].trim().replace(/^"|"$/g, ''), address: m[2].trim() };
  return { name: '', address: s.trim() };
}

function stripTags(html) {
  return String(html || '').replace(/<[^>]*>/g, ' ');
}

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/* ---------------- 公开查询页（/<查询码> 免登录查看邮箱，走规则执行链） ---------------- */

function htmlResponse(body, status) {
  const page =
    '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>Meamil 邮箱查询</title><style>' +
    '*{box-sizing:border-box;margin:0;padding:0}' +
    'body{font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;background:#f5f6f8;color:#1f2329;font-size:14px}' +
    'html{overflow-y:scroll;scrollbar-gutter:stable}' +
    '.wrap{max-width:850px;margin:0 auto;padding:12px 16px 24px}' +
    'summary.head{cursor:pointer;list-style:none;position:relative;padding-right:20px}' +
    'summary.head::-webkit-details-marker{display:none}summary.head::marker{content:""}' +
    'summary.head::after{content:"";position:absolute;right:8px;top:50%;width:0;height:0;transform:translateY(-50%);border-left:5px solid transparent;border-right:5px solid transparent;border-top:8px solid #86909c;transition:transform .15s}' +
    '.mail:not([open])>summary.head::after{transform:translateY(-50%) rotate(-90deg)}' +
    '.mail[open]>summary.head{margin-bottom:6px}.head h1{font-size:18px;word-break:break-all}.sub{color:#86909c;font-size:12px;margin-top:6px}' +
    '.empty{padding:48px;text-align:center;color:#c9cdd4}' +
    '.frame{width:100%;height:80vh;border:1px solid #e5e6eb;border-radius:10px;background:#fff}' +
    'section+section{margin-top:12px}' +
    '.content-output{font-size:15px;font-weight:500;font-family:"Microsoft YaHei Bold","Microsoft YaHei",sans-serif;word-wrap:break-word;white-space:pre-wrap;margin:0}' +
    '@media (max-width:670px){.content-output{font-size:17px}}' +
    '</style></head><body>' + body + '</body></html>';
  return new Response(page, {
    status: status || 200,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });
}

const HTML_ENTITIES = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", euro: '\u20AC', copy: '\u00A9', reg: '\u00AE', trade: '\u2122', hellip: '\u2026', mdash: '\u2014', ndash: '\u2013', laquo: '\u00AB', raquo: '\u00BB', ldquo: '\u201C', rdquo: '\u201D', lsquo: '\u2018', rsquo: '\u2019', middot: '\u00B7', bull: '\u2022', deg: '\u00B0', plusmn: '\u00B1', times: '\u00D7', divide: '\u00F7', sup2: '\u00B2', sup3: '\u00B3', micro: '\u00B5', para: '\u00B6', sect: '\u00A7', pound: '\u00A3', yen: '\u00A5', cent: '\u00A2', curren: '\u00A4', iexcl: '\u00A1', iquest: '\u00BF' };

function decodeEntities(s) {
  return String(s || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, function (m, g) {
    if (g[0] === '#') {
      return String.fromCharCode(g[1].toLowerCase() === 'x' ? parseInt(g.slice(2), 16) : parseInt(g.slice(1), 10));
    }
    const v = HTML_ENTITIES[g.toLowerCase()];
    return v !== undefined ? v : m;
  });
}

// HTML → 干净纯文本：块级标签转行、去标签、解码实体、压掉多余空行（避免乱码/标签残留）
function htmlToText(html) {
  let s = String(html || '');
  // 删非正文内容：<head>（含 title/meta/style/link）、<script>、注释，避免 CSS/JS 源码当正文乱码
  s = s.replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, '');
  s = s.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
  s = s.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  s = s.replace(/<!--[\s\S]*?-->/g, '');
  // 图片直接清除（不占位）：纯文本不保留图片痕迹
  s = s.replace(/<img\b[^>]*>/gi, '');
  // 超链接：把 <a href> 的网址用中文（）包在链接文字后，避免纯文本丢失链接地址
  s = s.replace(/<a\b[^>]*?\shref\s*=\s*(["'])([\s\S]*?)\1[^>]*>([\s\S]*?)<\/a>/gi, function (m, q, href, inner) {
    const text = String(inner).replace(/<[^>]*>/g, '').trim();
    const url = String(href).trim();
    if (!url || url === '#') return text;
    if (!text) return ''; // 纯图片链接（图片已清除、无文字）：整条链接一并清除，避免正文只剩（网址）
    return text + '（' + url + '）';
  });
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/(p|div|tr|h[1-6]|li|table|section)>/gi, '\n');
  s = s.replace(/<[^>]*>/g, '');
  s = decodeEntities(s);
  s = s.replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return s;
}

/* 邮件正文里的 <a> 统一强制新标签打开：iframe 里点链接不会把整页顶掉；
   配合 sandbox="allow-popups allow-popups-to-escape-sandbox"（仍禁脚本/表单/下载）。
   页内锚点（#）与 javascript: 链接不动。 */
function forceBlankLinks(html) {
  return String(html || '').replace(/<a\b([^>]*)>/gi, function (m, attrs) {
    const hm = attrs.match(/\bhref\s*=\s*(["'])([\s\S]*?)\1/i);
    const href = hm ? hm[2].trim() : '';
    if (!href || href.charAt(0) === '#' || /^javascript:/i.test(href)) return m;
    const out = attrs.replace(/\s*\btarget\s*=\s*(["'])[\s\S]*?\1/i, '');
    return '<a' + out + ' target="_blank" rel="noopener noreferrer">';
  });
}

/* 邮件正文进 iframe 前的“响应式收窄”：桌面邮件多为 600px 写死宽度，窄屏 iframe 装不下，
   会在 iframe 底部拖出一条横向滚动条（长 URL/base64 更是能溢出八百多像素）。
   这里按 Gmail 手机端的做法压掉写死宽度 + 让不可断行内容折行：既不出现横向滚动条、
   不裁内容，也不缩小字号（实测等比缩小方案会让正文从 14px 掉到 9px，不可读）。
   纯 CSS，不加 allow-scripts，sandbox 不变。

   覆盖面是拿 15 条对抗性用例反打出来的，每条都是真实邮件里能撑出横向滚动条的写法：
   写死 width/height 的 table/td/img/svg/object、white-space:nowrap|pre 长行、
   min-width 写死、absolute 定位溢出、邮件自带 <style> 写死宽度、colgroup、嵌套表格。
   三个最容易漏的点：
   - white-space:nowrap|pre 不受 overflow-wrap 影响，必须单独用 white-space:normal 覆盖；
   - min-width 会压过 max-width（CSS 规定 min-width 胜出），必须一并归零；
   - <table> 在 table-layout:auto（默认）下 max-width 只是“建议”，压不过内容撑出的
     min-content 宽度（内联 width:600px 的嵌套 div/表格会把整条链顶到 600px），必须用
     table-layout:fixed 把表格宽度硬锁到 width:100%，单元格内容才会真正折行收窄
     （实测 Lazada 600px 营销邮件：不加 fixed 溢出 254px，加了归零且不裁内容）。 */
const MAIL_FRAME_STYLE =
  '<style>' +
  '*{max-width:100%!important;min-width:0!important}' +
  'img,svg,object,embed,canvas,video,iframe,input,textarea,select{max-width:100%!important}' +
  'img{height:auto!important}' +
  'table{max-width:100%!important;width:100%!important;border-spacing:0;table-layout:fixed!important}' +
  'td,th{max-width:100%!important;width:auto!important;min-width:0!important}' +
  'col{width:auto!important;min-width:0!important}' +
  'body,body *{overflow-wrap:anywhere;word-break:break-word;white-space:normal!important}' +
  'pre,code,textarea{white-space:pre-wrap!important}' +
  '</style>';

function mailFrameDoc(html) {
  const s = String(html == null ? '' : html);
  return /<head[^>]*>/i.test(s)
    ? s.replace(/<head[^>]*>/i, (m) => m + MAIL_FRAME_STYLE)
    : MAIL_FRAME_STYLE + s;
}

// 取干净正文：HTML 正文优先（htmlToText 能解实体、把 <a> 保留成「文本（URL）」），否则纯文本（解实体）
function toCleanText(mail) {
  if (mail.body_html) return htmlToText(mail.body_html);
  if (mail.body_text) return decodeEntities(String(mail.body_text)).replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return String(mail.raw_src || '(正文为空)').replace(/\r\n/g, '\n').trim();
}

// 把正文里的裸链接（http/https/mailto）用中文（）包起来（已在（）内的不重复包）
function wrapLinks(text) {
  return String(text || '').replace(/(?<!（)\b((?:https?:[/][/]|mailto:)[^\s（）<>]+)(?!）)/gi, '（$1）');
}

// 纯文本页时间戳：YYYY-MM-DD HH:MM:SS（尊重 mailTime 设置）
function fmtPubPlainTime(iso, tz) {
  if (!iso) return '';
  const p = function (n) { return (n < 10 ? '0' : '') + n; };
  const d = new Date(iso);
  if (tz === 'china') {
    const c = new Date(d.getTime() + 8 * 3600 * 1000);
    return c.getUTCFullYear() + '-' + p(c.getUTCMonth() + 1) + '-' + p(c.getUTCDate()) + ' ' + p(c.getUTCHours()) + ':' + p(c.getUTCMinutes()) + ':' + p(c.getUTCSeconds());
  }
  return iso.slice(0, 10) + ' ' + iso.slice(11, 19);
}

// 纯文本公开页（复刻 usms.eu.cc 样式：微软雅黑 15px、pre-wrap、时间戳 | 正文）
function plainTextResponse(content, status) {
  const page =
    '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1.0">' +
    '<title>Meamil 邮箱查询</title><style>' +
    'html{overflow-y:scroll;scrollbar-gutter:stable}' +
    '.content-output{font-size:15px;font-weight:500;font-family:"Microsoft YaHei Bold","Microsoft YaHei",sans-serif;word-wrap:break-word;white-space:pre-wrap;margin:0}' +
    '@media (max-width:670px){.content-output{font-size:17px}}' +
    '</style></head><body><pre class="content-output">' + escapeHtml(content) + '</pre></body></html>';
  return new Response(page, {
    status: status || 200,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });
}

/* ================= 查询码查看（规则执行链） =================
 *
 * 「全部邮箱」的添加/编辑里为邮箱多选绑定规则（按规则添加顺序），查询码页按该邮箱
 * 绑定的每条启用规则依次执行：
 *   启用状态（总开关，停用 = 整条链不跑）→ 搜索范围（只看最近 X 封收件）
 *   → 匹配判定（等值 = 填写的条件全部满足才通过 / 包含 = 任一条件满足即通过；
 *     条件内关键字包含匹配，正文多关键词 | 为或）
 *   → 显示数量（命中里取最新 Y 封）→ 显示方式（HTML / 纯文本）
 *   → 屏蔽清单（仅纯文本：删 开始文本→结尾文本 整段）→ 显示字符数（仅纯文本：最后截断）
 * 所有查询码页都只走这条链（旧查看方式已整体移除）；未绑定规则时提示「暂无关联规则」。
 * 渲染为老版显示样式（不显示规则名）：纯文本 = usms「时间戳 | 正文」纯文本页（body > pre，左上角起排）；
 * HTML = 主题头 + 80vh sandbox iframe 整页打印（全页第 1 封正文默认展开、其余默认折叠，点标题展开/收起）；
 * 纯文本结果整页就是 usms 页，含 HTML 块时才用居中打印页。
 */

/* 多关键词切分：| 分隔（发件人/收件人/正文通用），条件内为或 */
function ruleKws(str) {
  return String(str || '')
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean);
}

/* 单条件判定：关键字包含匹配（大小写不敏感），多关键词任一命中即该条件命中 */
function ruleFieldHit(value, keywords) {
  const v = String(value || '').toLowerCase();
  for (const kw of keywords) {
    if (kw && v.indexOf(String(kw).toLowerCase()) >= 0) return true;
  }
  return false;
}

/* 匹配判定（match_type 决定四个条件的组合方式）：
   等值（equal）：发件人/收件人/主题/正文 填了的条件全部命中才通过（“要一致才通过”）
   包含（contains）：填了的条件任一命中即通过（“只要一个是对的就通过”）
   每个条件都是关键字包含匹配（发件人/收件人 = 邮箱地址关键字）；多关键词都用 | 分隔、条件内为或
   四个条件全空 = 匹配所有邮件（catch-all）。规则管理/收码规则入库时强制至少一项，
   只有「转发配置」允许全空（“把所有来信都转发走”是最常见的诉求）。 */
/* 自动建号 → 绑定「全接收」规则（仅通配自动创建的邮箱，手动添加不受影响）：
   四项匹配条件全空 = 匹配所有邮件（ruleMatchMail），搜索范围/显示数量取上限 1000，
   使查询码页直接显示全部来信；规则不存在则自动创建（规则管理里可见可编辑）。 */
async function bindCatchAllRule(db, mailboxId) {
  try {
    let rule = await db.prepare("SELECT id FROM rules WHERE name = '全接收' ORDER BY id ASC LIMIT 1").first();
    if (!rule) {
      await db
        .prepare(
          "INSERT INTO rules (name, sender, recipient, subject, body, match_type, status, created_at, search_scope, show_count, show_mode, block_list, show_chars) VALUES ('全接收','','','','','contains',1,?,1000,1000,'text','[]',500)"
        )
        .bind(nowISO())
        .run();
      rule = await db.prepare("SELECT id FROM rules WHERE name = '全接收' ORDER BY id ASC LIMIT 1").first();
      await logActivity(db, 'rule', '自动创建「全接收」规则（通配自动建号默认绑定）');
    }
    if (rule && rule.id) {
      await db.prepare('INSERT OR IGNORE INTO mailbox_rules (mailbox_id, rule_id) VALUES (?, ?)').bind(mailboxId, rule.id).run();
    }
  } catch (e) {}
}

function ruleMatchMail(rule, mail, cleanOf) {
  const hits = [];
  const senderKws = ruleKws(rule.sender);
  if (senderKws.length) hits.push(ruleFieldHit(mail.from_addr, senderKws));
  const recipKws = ruleKws(rule.recipient);
  if (recipKws.length) hits.push(ruleFieldHit(mail.to_addr, recipKws));
  const subjKws = ruleKws(rule.subject);
  if (subjKws.length) hits.push(ruleFieldHit(mail.subject, subjKws));
  const kws = ruleKws(rule.body);
  if (kws.length) {
    const text = cleanOf ? cleanOf(mail).lower : toCleanText(mail).toLowerCase();
    hits.push(ruleFieldHit(text, kws));
  }
  if (!hits.length) return true; // 四项全空 = 转发所有邮件
  return rule.match_type === 'equal' ? hits.every(Boolean) : hits.some(Boolean);
}

function ruleParseBlockList(v) {
  try {
    const arr = JSON.parse(v || '[]');
    return Array.isArray(arr) ? arr : [];
  } catch (e) {
    return [];
  }
}

/* 屏蔽清单：删除 开始文本→结尾文本 整段（含标记），多组依次；
   start+end 都给 → 删全部出现；只给开始 → 删到文末（仅首次）；
   只给结尾 → 从文首删到结尾标记（仅首次，避免循环把后续正文全删掉）。
   匹配前对文本与标记统一做空白规整（连续空白→单空格），避免 htmlToText
   产出的换行/多空格导致 indexOf 精确匹配失败。屏蔽在截断之前执行，
   避免先截断导致开始/结尾标记对不上 */
function ruleApplyBlockList(text, blockList) {
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  let out = norm(text);
  for (const pair of blockList || []) {
    const start = norm(pair && pair.start);
    const end = norm(pair && pair.end);
    if (!start && !end) continue;
    for (;;) {
      if (start) {
        const i = out.indexOf(start);
        if (i < 0) break;
        if (!end) {
          out = out.slice(0, i);
          break;
        }
        const j = out.indexOf(end, i + start.length);
        if (j < 0) {
          out = out.slice(0, i); // 结尾标记找不到：删到文末
          break;
        }
        out = out.slice(0, i) + out.slice(j + end.length);
      } else {
        const j = out.indexOf(end);
        if (j < 0) break;
        out = out.slice(j + end.length);
        break; // 只删首次出现，避免 start=empty 时循环把后续正文全删掉
      }
    }
  }
  return out;
}

/* 显示字符数：按字符（码点）截断 */
function ruleTruncateChars(text, n) {
  const arr = Array.from(String(text || ''));
  return arr.length <= n ? String(text || '') : arr.slice(0, n).join('');
}

/* 「发件地址 -> 收件地址」取纯地址（<a@b> 取 a@b，去引号），与收码单行同一取法 */
function ruleAddrPure(s) {
  if (!s) return 'Unknown';
  const m = String(s).match(/<([^>]+)>/);
  return m ? m[1].trim() : String(s).replace(/["']/g, '').trim();
}

/* 规则链统一渲染（查询码页与 /?key=xxx 收码规则共用同一套样式）：
   lineStyle = 'plain' → 纯文本行「时间 | 正文」（查询码页老样式）；
   lineStyle = 'addr'  → 纯文本行「日期时间 | 发件地址 -> 收件地址 | 正文」（收码 API 入口，text/plain 原样）；
   lineStyle = 'addr8' → 同 addr 行格式，但纯文本结果经 recvPlainPage 输出（全接码根入口，上下 6px、左右 6px）。
   rules 须已过滤启用状态；allRows 须为「最大搜索范围」前缀（同一排序，新→旧）。 */
function renderRuleChain(rules, allRows, tz, lineStyle) {
  const parts = [];
  let htmlSeq = 0; // HTML 模式：全页第 1 封正文默认展开，其余默认折叠（点标题切换）
  // 按邮件缓存清洗结果：同一封在多条「正文」规则匹配 + 渲染里只清洗一次（htmlToText 约 12 次正则较贵），
  // 同时缓存小写正文供匹配复用。Map 随本次渲染回收，toCleanText 全局语义不变。
  const cleanCache = new Map();
  const cleanOf = (m) => {
    let e = cleanCache.get(m);
    if (!e) {
      const clean = toCleanText(m);
      e = { clean, lower: clean.toLowerCase() };
      cleanCache.set(m, e);
    }
    return e;
  };
  for (const rule of rules) {
    // ① 启用状态：status != 1 的规则不进链（SQL 已过滤）② 搜索范围：最近 X 封收件
    const scope = Math.max(1, Math.min(1000, parseInt(rule.search_scope, 10) || 5));
    // 前缀切片 == 逐条 LIMIT scope（排序确定且一致），省掉每条规则一次 DB 往返
    const rows = allRows.slice(0, scope);
    // ③ 匹配判定 → ④ 显示数量（命中里取最新 Y 封，新→旧）
    const matched = rows.filter((r) => ruleMatchMail(rule, r, cleanOf));
    const count = Math.max(1, Math.min(1000, parseInt(rule.show_count, 10) || 1));
    const shown = matched.slice(0, count);
    if (!shown.length) continue;
    // ⑤ 显示方式 → ⑥ 屏蔽清单（仅纯文本）→ ⑦ 显示字符数（仅纯文本）
    const chars = Math.max(1, Math.min(100000, parseInt(rule.show_chars, 10) || 500));
    const blocks = ruleParseBlockList(rule.block_list);
    if (rule.show_mode === 'html') {
      // HTML 打印显示样式（复刻旧查询码页）：主题 + 发件人/收件人/时间 头，正文原样进 80vh sandbox iframe 整页打印；
      // 全页第 1 封正文默认展开（details open），其余默认折叠，点标题展开/收起
      for (const mail of shown) {
        const html = recvRealHtml(mail) || '<pre>' + escapeHtml(mail.body_text || '') + '</pre>';
        const openAttr = htmlSeq++ === 0 ? ' open' : '';
        parts.push({
          type: 'html',
          html:
            '<details class="mail"' + openAttr + '>' +
            '<summary class="head"><h1>' + escapeHtml(mail.subject || '(无主题)') + '</h1>' +
            '<div class="sub">发件人：' + escapeHtml(mail.from_name ? mail.from_name + ' <' + mail.from_addr + '>' : mail.from_addr) +
            '　收件人：' + escapeHtml(mail.to_addr) + '　时间：' + fmtPubPlainTime(mail.received_at, tz) + '</div></summary>' +
            '<iframe class="frame" sandbox="allow-popups allow-popups-to-escape-sandbox" srcdoc="' + escapeHtml(forceBlankLinks(mailFrameDoc(html))) + '"></iframe>' +
            '</details>',
        });
      }
    } else {
      // 纯文本样式（复刻旧查询码页 usms.eu.cc 样式）：条目间空行分隔；行首格式随 lineStyle
      const lines = [];
      for (const mail of shown) {
        let text = ruleApplyBlockList(cleanOf(mail).clean, blocks);
        text = wrapLinks(text).replace(/\s+/g, ' ').trim();
        const bodyOut = ruleTruncateChars(text, chars);
        lines.push(
          lineStyle === 'addr' || lineStyle === 'addr8'
            ? fmtPubPlainTime(mail.received_at, tz) + ' | ' + ruleAddrPure(mail.from_addr) + ' -> ' + ruleAddrPure(mail.to_addr) + ' | ' + bodyOut
            : fmtPubPlainTime(mail.received_at, tz) + ' | ' + bodyOut
        );
      }
      parts.push({ type: 'text', lines: lines });
    }
  }
  // 整页渲染（老样式：不显示规则名）
  if (!parts.length) {
    // 无命中：含 HTML 规则 → HTML 空页；纯文本规则 → 空文案（收码入口 text/plain 原样，查询码页 usms 纯文本页）
    if (rules.some((r) => r.show_mode === 'html')) return htmlResponse('<div class="wrap"><div class="empty">暂无匹配内容</div></div>');
    if (lineStyle === 'addr8') return recvPlainPage('暂无匹配内容');
    return lineStyle === 'addr' ? recvPlainText('暂无匹配内容') : plainTextResponse('暂无匹配内容');
  }
  const textLines = [];
  let hasHtml = false;
  for (const p of parts) {
    if (p.type === 'html') hasHtml = true;
    else textLines.push(...p.lines);
  }
  if (!hasHtml) {
    // 纯文本结果：addr = 收码 API text/plain 原样输出；addr8 = 全接码根入口（上下 6px、左右 6px 边距页）；查询码页 = 老 usms 纯文本页
    if (lineStyle === 'addr8') return recvPlainPage(textLines.join('\n\n'));
    return lineStyle === 'addr' ? recvPlainText(textLines.join('\n\n')) : plainTextResponse(textLines.join('\n\n'));
  }
  // 含 HTML 打印块：老 HTML 打印页（居中 850 栏）；纯文本块仍以 usms 样式 pre 呈现
  let inner = '';
  for (const p of parts) {
    if (p.type === 'html') inner += '<section>' + p.html + '</section>';
    else if (p.lines.length) inner += '<section><pre class="content-output">' + escapeHtml(p.lines.join('\n\n')) + '</pre></section>';
  }
  return htmlResponse('<div class="wrap">' + inner + '</div>');
}

/* 查询码页规则链：取该邮箱绑定的启用规则 + 该邮箱「最大搜索范围」前缀邮件，统一渲染。
   搜索范围：每条规则各自「最近 X 封收件」（钳制到 1..1000）；所有规则查的是同一邮箱、
   同一排序的同一批邮件，只是 LIMIT 不同；故一次性取最大范围前缀，循环内按各自范围内存切片，
   把 N 条规则的 N 次 DB 往返合并为 1 次（排序确定且一致，结果与逐条 LIMIT 完全相同）。 */
async function renderRuleQuery(db, mb) {
  const tz = await getSetting(db, 'mailTime', 'original');
  const bound =
    (await db.prepare('SELECT r.* FROM mailbox_rules mr JOIN rules r ON r.id = mr.rule_id WHERE mr.mailbox_id = ? ORDER BY r.id ASC').bind(mb.id).all())
      .results || [];
  if (!bound.length) {
    return htmlResponse('<div class="wrap"><div class="empty">暂无关联规则（在「全部邮箱」的添加/编辑里为该邮箱选择规则）</div></div>');
  }
  const rules = bound.filter((r) => r.status);
  if (!rules.length) return htmlResponse('<div class="wrap"><div class="empty">暂无启用规则</div></div>');
  const maxScope = rules.reduce((m, r) => Math.max(m, Math.max(1, Math.min(1000, parseInt(r.search_scope, 10) || 5))), 1);
  const allRows =
    (await db
      .prepare(
        'SELECT id, from_name, from_addr, to_addr, subject, received_at, body_text, body_html FROM emails WHERE to_addr = ? ORDER BY received_at DESC, id DESC LIMIT ?'
      )
      .bind(mb.address, maxScope)
      .all()).results || [];
  return renderRuleChain(rules, allRows, tz, 'plain');
}

/* 公开查询页（/<查询码>）：唯一查询码 query_code，统一走规则执行链渲染。
   旧查看方式（历史列表 / ?m= 指定邮件 / 纯文本页）已整体移除。 */
async function renderQueryPage(db, code) {
  const mb = await db.prepare('SELECT id, address FROM mailboxes WHERE query_code = ?').bind(code).first();
  if (!mb) return htmlResponse('<div class="wrap"><div class="empty">查询码不存在或已失效</div></div>', 404);
  return renderRuleQuery(db, mb);
}

/* ================= 转发设置（邮箱 / Telegram 统一转发管理） =================
 *
 * 左侧菜单「规则管理」下方的「转发设置」：收信后按每条转发配置的规则
 * （发件人/收件人/主题/正文 + 匹配方式：全部匹配=等值 / 任意匹配=包含）判定命中，
 * 命中后把「主题 + 日期时间 | 纯文本正文」转发到目标邮箱或 Telegram。
 * 正文样式与「地址/查询码」纯文本页一致（时间戳 | 正文）；
 * 匹配方式 / 屏蔽清单组 / 截断用本菜单添加邮箱/添加 TG 时自己设置的（不看规则管理里的）。
 *
 * 数据表：
 *   forwards    转发配置（kind=email|tg；email 走 send_email 绑定，tg 走 Telegram Bot API）
 *   tg_bots     「TGBot 设置」的多个 Bot（名称/用户名/Token，Token 对后台只回传掩码）
 *   fwd_verify  邮箱验证状态（验证码哈希 + 通过时间；验证成功后才允许添加邮箱转发）
 *
 * 邮箱验证（添加邮箱第一步，「验证」按钮 = 触发验证邮件 + 复查状态二合一）：
 *   点「验证」→ 若 Cloudflare「Email Routing → 目标地址」已验证则直接通过；
 *   否则登记目标地址（Cloudflare 发验证邮件），用户在邮箱里点「Verify email address」
 *   完成验证后回来再点一次「验证」复查，通过才允许添加（免费版发信也要求目标地址已验证）。
 */

const FWD_TG_TYPES = { user: '个人账号', group: '群组', channel: '频道' };

/* TG 标识归一化：数字 chat id（可带负号）原样；用户名（可带 @）统一为 @用户名 */
function normalizeTgTarget(v) {
  let s = String(v || '').trim();
  if (!s) return '';
  if (/^-?\d{3,}$/.test(s)) return s;
  return '@' + s.replace(/^@/, '');
}
function isValidTgTarget(v) {
  return /^@?[A-Za-z][A-Za-z0-9_]{3,}$/.test(v) || /^-?\d{3,}$/.test(v);
}

/* 转发配置校验/归一化：与规则管理同一套字段语义（关键字包含匹配，| 分隔多关键词；
   block_list 开始/结尾组合）；发件人/收件人/主题/正文 四项全空 = 转发所有邮件；
   有效时长 0 = 永久 */
function normalizeForward(input, base) {
  const pick = (k, d) => (input[k] !== undefined ? String(input[k] ?? '') : base ? String(base[k] ?? '') : d);
  const kind = pick('kind', 'email').trim().toLowerCase() === 'tg' ? 'tg' : 'email';
  let target = pick('target', '').trim();
  let tg_type = '';
  let botIds = [];
  if (kind === 'email') {
    target = target.toLowerCase();
    if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(target)) return { error: '邮箱地址格式不正确' };
  } else {
    tg_type = pick('tg_type', '').trim().toLowerCase();
    if (!FWD_TG_TYPES[tg_type]) return { error: '请选择 TG 类型（个人账号/群组/频道）' };
    target = normalizeTgTarget(target);
    if (!isValidTgTarget(target)) return { error: 'TG 标识格式不正确（@用户名 或 数字 chat id）' };
    const raw = input.bot_ids !== undefined ? input.bot_ids : base ? base.bot_ids : [];
    let arr = raw;
    if (typeof arr === 'string') { try { arr = JSON.parse(arr); } catch (e) { arr = []; } }
    if (!Array.isArray(arr)) arr = [];
    botIds = [...new Set(arr.map((x) => parseInt(x, 10)).filter(Boolean))];
    if (!botIds.length) return { error: '请至少选择一个已在「TGBot 设置」配置的 Bot' };
  }
  const name = pick('name', '').trim();
  if (!name) return { error: '规则名称不能为空' };
  if (name.length > 100) return { error: '规则名称最长 100 个字符' };
  // 发件人/收件人/主题/正文 全部留空 = 转发所有邮件（catch-all），不再强制至少填一项
  const sender = pick('sender', '').trim();
  const recipient = pick('recipient', '').trim();
  const subject = pick('subject', '').trim();
  const body = pick('body', '').trim();
  let mt = pick('match_type', 'contains').trim();
  mt = mt === 'equal' || mt === '等值' || mt === '全部匹配' ? 'equal' : 'contains';
  const blockRaw = input.block_list !== undefined ? input.block_list : base ? base.block_list : undefined;
  const block_list = normalizeBlockList(blockRaw === undefined ? '[]' : blockRaw);
  let chars = parseInt(input.show_chars !== undefined ? input.show_chars : base ? base.show_chars : 500, 10);
  if (!Number.isFinite(chars)) chars = 500;
  const show_chars = Math.max(1, Math.min(100000, chars));
  let days = parseInt(input.valid_days !== undefined ? input.valid_days : base ? base.valid_days : 0, 10);
  if (!Number.isFinite(days) || days < 0) days = 0;
  const valid_days = Math.min(3650, days);
  let expires_at = null;
  if (valid_days > 0) {
    // 编辑时有效时长没变就沿用原到期时间（不重算），改了才从当下重新计时
    if (base && base.valid_days === valid_days && base.expires_at) expires_at = base.expires_at;
    else expires_at = new Date(Date.now() + valid_days * 86400000).toISOString();
  }
  const status = input.status !== undefined ? (input.status ? 1 : 0) : base ? (base.status ? 1 : 0) : 1;
  return { kind, target, tg_type, bot_ids: JSON.stringify(botIds), name, sender, recipient, subject, body, match_type: mt, block_list, show_chars, valid_days, expires_at, status };
}

/* 「相同配置」指纹：复制新建/重复创建校验（不含 id/状态/时间/计数，有效时长也算配置） */
function forwardFingerprint(f) {
  let bots = [];
  try { bots = JSON.parse(f.bot_ids || '[]'); } catch (e) {}
  return JSON.stringify([
    f.kind, String(f.target || '').toLowerCase(), f.tg_type || '',
    (bots || []).map(Number).sort((a, b) => a - b),
    f.name, f.sender, f.recipient, f.subject, f.body, f.match_type, f.block_list,
    String(f.show_chars), String(f.valid_days),
  ]);
}

async function forwardDupExists(db, f, exceptId) {
  const rows = (await db.prepare('SELECT * FROM forwards WHERE kind = ? AND LOWER(target) = ?').bind(f.kind, String(f.target).toLowerCase()).all()).results || [];
  const fp = forwardFingerprint(f);
  for (const r of rows) {
    if (exceptId && r.id === exceptId) continue;
    if (forwardFingerprint(r) === fp) return r.id;
  }
  return 0;
}

async function fwdValidateRefs(db, f) {
  if (f.kind !== 'tg') return {};
  let ids = [];
  try { ids = JSON.parse(f.bot_ids || '[]'); } catch (e) {}
  for (const id of ids) {
    const b = await db.prepare('SELECT id FROM tg_bots WHERE id = ?').bind(id).first();
    if (!b) return { error: '所选 TGBot 不存在（请先在「TGBot 设置」里配置）' };
  }
  return {};
}

async function insertForward(db, f) {
  await db
    .prepare('INSERT INTO forwards (kind, target, tg_type, bot_ids, name, sender, recipient, subject, body, match_type, block_list, show_chars, valid_days, expires_at, status, fwd_count, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?)')
    .bind(f.kind, f.target, f.tg_type, f.bot_ids, f.name, f.sender, f.recipient, f.subject, f.body, f.match_type, f.block_list, f.show_chars, f.valid_days, f.expires_at, f.status, nowISO())
    .run();
}

/* 列表行输出：拼上 Bot 名称、剩余时间、有效状态（permanent/valid/expired）与上次转发失败原因 */
function forwardRowOut(row, botMap) {
  let botIds = [];
  try { botIds = JSON.parse(row.bot_ids || '[]'); } catch (e) {}
  const bots = botIds.map((id) => botMap[id]).filter(Boolean).map((b) => ({ id: b.id, name: b.name, username: b.username }));
  let valid_state = 'permanent';
  let remain_days = null;
  if (row.expires_at) {
    const ms = Date.parse(row.expires_at) - Date.now();
    if (ms <= 0) { valid_state = 'expired'; remain_days = 0; }
    else { valid_state = 'valid'; remain_days = Math.ceil(ms / 86400000); }
  }
  return {
    id: row.id, kind: row.kind, target: row.target, tg_type: row.tg_type || '',
    bot_ids: botIds, bots, name: row.name, sender: row.sender, recipient: row.recipient,
    subject: row.subject, body: row.body, match_type: row.match_type,
    block_list: row.block_list || '[]', show_chars: row.show_chars, valid_days: row.valid_days,
    expires_at: row.expires_at || '', status: row.status ? 1 : 0, fwd_count: row.fwd_count || 0,
    last_error: row.last_error || '',
    created_at: row.created_at, valid_state, remain_days,
  };
}

/* 状态筛选（服务端）：全部 / 邮箱启动 / 邮箱未启动 / TG启动 / TG未启动 / 邮箱有效 / 邮箱已过期 / TG有效 / TG已过期 */
function forwardFilterMatch(it, filter) {
  switch (filter) {
    case 'email-on': return it.kind === 'email' && it.status === 1;
    case 'email-off': return it.kind === 'email' && it.status === 0;
    case 'tg-on': return it.kind === 'tg' && it.status === 1;
    case 'tg-off': return it.kind === 'tg' && it.status === 0;
    case 'email-valid': return it.kind === 'email' && it.valid_state !== 'expired';
    case 'email-expired': return it.kind === 'email' && it.valid_state === 'expired';
    case 'tg-valid': return it.kind === 'tg' && it.valid_state !== 'expired';
    case 'tg-expired': return it.kind === 'tg' && it.valid_state === 'expired';
    default: return true;
  }
}

/* ---------------- 邮箱验证（Cloudflare 目标地址 + 本站验证码双轨） ---------------- */

async function fwdCfAuth(db) {
  const token = await cfActiveToken(db);
  if (!token) return { token: '', account: '' };
  const account = await cfAccountId(db, token);
  return { token, account };
}

/* 查 Cloudflare 目标地址（Email Routing → 目标地址，账户级）。
   返回 { addr, error }：addr=该地址记录（verified 非空 = 已验证）；error=查询失败原因（权限/网络），供提示用 */
async function fwdCfFindAddress(token, account, email) {
  let found = null;
  let err = '';
  for (const v of ['true', 'false']) {
    const r = await cfFetch(token, '/accounts/' + account + '/email/routing/addresses?per_page=1000&verified=' + v);
    if (!r.ok) {
      if (!err) err = r.error || '查询失败';
      continue;
    }
    err = '';
    if (!Array.isArray(r.result)) continue;
    for (const it of r.result) {
      if (String(it.email || '').toLowerCase() !== email) continue;
      if (!found || it.verified) found = it;
      if (it.verified) return { addr: found, error: '' };
    }
  }
  return { addr: found, error: err };
}

/* CF 目标地址查询失败时的人话提示（Token 权限是高频坑） */
function fwdCfErrHint(err) {
  const m = String(err || '');
  if (/permission|not allowed|authoriz|forbidden|403/i.test(m)) {
    return 'CF API Token 缺少「Email Routing Addresses：Read」权限：请到「域名管理 → CF设置」编辑 Token 权限后重试';
  }
  return m || 'Cloudflare 接口查询失败';
}

async function fwdMarkVerified(db, email) {
  const now = nowISO();
  await db
    .prepare(
      'INSERT INTO fwd_verify (email, verified_at, cf_verified_at) VALUES (?,?,?) ON CONFLICT(email) DO UPDATE SET verified_at = excluded.verified_at, cf_verified_at = excluded.cf_verified_at'
    )
    .bind(email, now, now)
    .run();
}

/* 已验证邮箱集合（fwd_verify 落库的 + Cloudflare 已验证的，顺手回写）；批量导入用，D1/CF 往返常数次 */
async function fwdVerifiedSet(db, emails) {
  const set = new Set();
  const rows = (await db.prepare('SELECT email FROM fwd_verify WHERE verified_at IS NOT NULL').all()).results || [];
  for (const r of rows) set.add(String(r.email).toLowerCase());
  const missing = [...new Set((emails || []).map((x) => String(x).toLowerCase()))].filter((e) => e && !set.has(e));
  const auth = await fwdCfAuth(db);
  if (missing.length && auth.token && auth.account) {
    for (const v of ['true', 'false']) {
      const r = await cfFetch(auth.token, '/accounts/' + auth.account + '/email/routing/addresses?per_page=1000&verified=' + v);
      if (!r.ok || !Array.isArray(r.result)) continue;
      for (const it of r.result) {
        const e = String(it.email || '').toLowerCase();
        if (it.verified && missing.indexOf(e) >= 0 && !set.has(e)) {
          set.add(e);
          await fwdMarkVerified(db, e);
        }
      }
    }
  }
  return set;
}

/* 发件人：noreply@<优先带邮件路由的域名>（send_email 只能用已登记域名发信） */
async function fwdPickFrom(db) {
  const row = await db.prepare('SELECT domain FROM domains WHERE status = 1 ORDER BY route_status DESC, active DESC, id ASC LIMIT 1').first();
  return row && row.domain ? 'noreply@' + row.domain : '';
}

function b64utf8(str) {
  const bytes = new TextEncoder().encode(String(str == null ? '' : str));
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

/* RFC 2047：Subject / 发件人显示名含中文必须编码 */
function fwdEncodeHeader(s) {
  return '=?UTF-8?B?' + b64utf8(s) + '?=';
}

function fwdWrap76(s) {
  return String(s || '').replace(/(.{76})/g, '$1\r\n');
}

function fwdRawMime(fromAddr, fromName, to, subject, text) {
  const domain = fromAddr.split('@')[1] || 'localhost';
  const lines = [
    'From: ' + (fromName ? fwdEncodeHeader(fromName) + ' <' + fromAddr + '>' : fromAddr),
    'To: ' + to,
    'Subject: ' + fwdEncodeHeader(subject || '(无主题)'),
    'Date: ' + new Date().toUTCString(),
    'Message-ID: <' + randomHex(12) + '@' + domain + '>',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    fwdWrap76(b64utf8(text)),
    '',
  ];
  return lines.join('\r\n');
}

/* 构造出站邮件：Cloudflare 运行时用 cloudflare:email 的 EmailMessage，
   构造函数是 (from, to, raw) 三个位置参数，不是单个对象——传错会被当成 from 收到一个
   对象而直接抛错。模块导入失败（测试/本地 Node）才退化为同构对象；构造失败不兜底，
   直接抛给调用方以便把真实原因写进 last_error。 */
async function fwdEmailMessage(from, to, raw) {
  let mod = null;
  try {
    mod = await import('cloudflare:email');
  } catch (e) {
    mod = null;
  }
  if (!mod) return { from, to, raw };
  return new mod.EmailMessage(from, to, raw);
}

/* 通过 send_email 绑定发信；返回 '' = 成功，否则错误说明。fromName 为发件显示名（空则默认） */
async function fwdSendEmailRaw(env, from, to, subject, text, fromName) {
  try {
    const raw = fwdRawMime(from, fromName || 'Meamil 转发', to, subject, text);
    await env.SEND_EMAIL.send(await fwdEmailMessage(from, to, raw));
    return '';
  } catch (e) {
    return (e && e.message) || '发送失败';
  }
}

async function tgApi(token, method, params) {
  try {
    const res = await fetch('https://api.telegram.org/bot' + token + '/' + method, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params || {}),
    });
    let data = null;
    try { data = await res.json(); } catch (e) {}
    if (data && data.ok) return { ok: true, result: data.result };
    return { ok: false, error: (data && data.description) || 'HTTP ' + res.status };
  } catch (e) {
    return { ok: false, network: true, error: (e && e.message) || '网络错误' };
  }
}

function tgChunks(text) {
  const arr = Array.from(String(text == null ? '' : text));
  const out = [];
  for (let i = 0; i < arr.length; i += 4000) out.push(arr.slice(i, i + 4000).join(''));
  return out.length ? out : [''];
}

/* Telegram 转发：配置里勾选的每个 Bot 逐个发（超 4096 自动拆条），任一 Bot 成功即算成功。
   格式：📧主题：<b>主题</b> / 📤发件人：<b>发件地址</b> / 📥收件人：<b>收件邮箱</b>
   三行加粗头（HTML parse_mode），第四行起为「日期时间 | 正文」；
   正文转义后按 4000 字拆条，头只随第一条 */
async function fwdSendTg(db, row, mail, subj, line) {
  let botIds = [];
  try { botIds = JSON.parse(row.bot_ids || '[]'); } catch (e) {}
  const errors = [];
  let ok = false;
  if (!botIds.length) return { ok: false, error: '未选择任何 TGBot（请在「编辑」里勾选 Bot）' };
  let head = '📧主题：<b>' + escapeHtml(String(subj || '').slice(0, 300)) + '</b>\n';
  if (mail.from_addr) head += '📤发件人：<b>' + escapeHtml(mail.from_addr) + '</b>\n';
  if (mail.to_addr) head += '📥收件人：<b>' + escapeHtml(mail.to_addr) + '</b>\n';
  const parts = tgChunks(line);
  for (const id of botIds) {
    const bot = await db.prepare('SELECT * FROM tg_bots WHERE id = ?').bind(id).first();
    if (!bot) { errors.push('Bot #' + id + ' 不存在'); continue; }
    let sent = true;
    for (let ci = 0; ci < parts.length; ci++) {
      const chunkText = (ci === 0 ? head : '') + escapeHtml(parts[ci]);
      const r = await tgApi(bot.token, 'sendMessage', { chat_id: row.target, text: chunkText, parse_mode: 'HTML' });
      if (!r.ok) { sent = false; errors.push(bot.name + '：' + r.error); break; }
    }
    if (sent) ok = true;
  }
  return { ok, error: errors.join('；') };
}

/* 转发文案：主题 + 「日期时间 | 纯文本正文」（正文按本条转发自己的屏蔽清单组/截断处理，
   与「地址/查询码」纯文本页同一套清洗链） */
function fwdBuildLine(row, mail, tz) {
  const blocks = ruleParseBlockList(row.block_list);
  let text = ruleApplyBlockList(toCleanText(mail), blocks);
  text = wrapLinks(text).replace(/\s+/g, ' ').trim();
  text = ruleTruncateChars(text, Math.max(1, Math.min(100000, parseInt(row.show_chars, 10) || 500)));
  return fmtPubPlainTime(mail.received_at, tz) + ' | ' + text;
}

/* 收信后转发主流程：逐条配置匹配 → 格式化 → 发送（邮件/TG）→ 记账。
   过期/未启动的配置直接跳过；**每条独立 try/catch，单条出错不影响其它配置**；
   成功/失败原因写回 last_error，列表里直接可见。
   注意：建表语句即最终 schema，不做自动迁移。旧库若缺 last_error 列，
   记账会单独报错（不影响本次转发结果，更不中断后面的配置），
   手工补列：ALTER TABLE forwards ADD COLUMN last_error TEXT DEFAULT ''; */
async function processForwards(env, mail) {
  const db = env.db;
  const rows = (await db.prepare('SELECT * FROM forwards WHERE status = 1 ORDER BY id ASC').all()).results || [];
  if (!rows.length) return;
  const tz = await getSetting(db, 'mailTime', 'original');
  const now = Date.now();
  const subj = mail.subject || '(无主题)';
  for (const row of rows) {
    try {
      if (row.expires_at && Date.parse(row.expires_at) <= now) continue;
      if (!ruleMatchMail(row, mail)) continue;
      const line = fwdBuildLine(row, mail, tz);
      let ok = false;
      let err = '';
      if (row.kind === 'email') {
        // 发件地址 = 收件邮箱本身（就在已登记域名上，CF 允许），缺失时回退 noreply@已登记域名；
        // 发件显示名 = 原发件人；主题 = 原主题、正文 = 日期时间 | 正文（均保持原样）
        const from = mail.to_addr || (await fwdPickFrom(db));
        const origSender = mail.from_name || mail.from_addr || '';
        if (!env.SEND_EMAIL) err = '未配置 send_email 发信绑定（wrangler.toml）';
        else if (!from) err = '未登记可用发件域名（请先在「域名管理」添加域名）';
        else err = await fwdSendEmailRaw(env, from, row.target, subj, line, origSender);
        ok = !err;
      } else {
        // TG：图标+主题 / 图标+发件人 / 图标+收件人（三行加粗头，HTML）+ 日期时间 | 正文
        const r = await fwdSendTg(db, row, mail, subj, line);
        ok = r.ok;
        err = r.error;
      }
      const reason = ok ? '' : String(err || '未知原因').slice(0, 200);
      // 先落事实（活动日志），再记账；两者分开容错，记账失败不能把已发生的事实也抹掉
      await logActivity(
        db,
        'forward',
        ok
          ? '转发成功 → ' + (row.kind === 'email' ? '邮箱 ' : 'TG ') + row.target + '（' + subj + '）'
          : '转发失败 → ' + (row.kind === 'email' ? '邮箱 ' : 'TG ') + row.target + '：' + reason.slice(0, 120)
      );
      try {
        if (ok) await db.prepare('UPDATE forwards SET fwd_count = fwd_count + 1, last_error = \'\' WHERE id = ?').bind(row.id).run();
        else await db.prepare('UPDATE forwards SET last_error = ? WHERE id = ?').bind(reason, row.id).run();
      } catch (e) {
        await logActivity(db, 'forward', '记账失败（forwards 表缺 last_error 列？）：' + String((e && e.message) || e).slice(0, 120));
      }
    } catch (e) {
      // 发信/匹配链路异常也只影响本条：写日志后继续处理下一条
      try {
        await logActivity(db, 'forward', '转发异常 → ' + (row.kind === 'email' ? '邮箱 ' : 'TG ') + row.target + '：' + String((e && e.message) || e).slice(0, 120));
      } catch (e2) {}
    }
  }
}

/* 批量导入：逐行校验，相同配置跳过，失败行回传明细；邮箱验证状态一次性预取 */
async function addForwardsBatch(db, items) {
  const list = Array.isArray(items) ? items.slice(0, 500) : [];
  if (!list.length) return json({ error: '没有可导入的转发配置' }, 400);
  const emails = [];
  for (const raw of list) {
    const f = normalizeForward(raw || {});
    if (!f.error && f.kind === 'email' && emails.indexOf(f.target) < 0) emails.push(f.target);
  }
  const verified = await fwdVerifiedSet(db, emails);
  const results = [];
  const seen = new Set();
  let added = 0;
  let skipped = 0;
  for (const raw of list) {
    const line = raw && raw.line ? String(raw.line) : '';
    const f = normalizeForward(raw || {});
    if (f.error) { results.push({ line, ok: false, error: f.error }); continue; }
    const check = await fwdValidateRefs(db, f);
    if (check.error) { results.push({ line, ok: false, error: check.error }); continue; }
    if (f.kind === 'email' && !verified.has(f.target)) {
      results.push({ line, ok: false, error: '该邮箱尚未验证，请先在「添加转发 → 添加邮箱」里完成邮箱验证' });
      continue;
    }
    const fp = forwardFingerprint(f);
    if (seen.has(fp) || (await forwardDupExists(db, f, 0))) {
      skipped++;
      results.push({ line, ok: false, skipped: true, error: '已存在相同配置，不允许重复创建' });
      continue;
    }
    seen.add(fp);
    await insertForward(db, f);
    added++;
    results.push({ line, ok: true });
  }
  await logActivity(db, 'forward', '批量导入转发配置 ' + added + ' 条');
  return json({ ok: true, added, skipped, total: list.length, results });
}

/* ================= 收码 API 兼容层（注册机 / 自动化对接） =================
 *
 * 与 mymail-api、dreamhunter2333/cloudflare_temp_email 等收码后端同构的公开 API，
 * 让 any-auto-register、turb-gpt-free-register、Tavily 注册机等脚本可以直接把本服务
 * 当收码后端。共 30 条路由绑定、4 种收码方言、5 种 api_key 传法，单点最深 5 重
 * 路径别名（/mails 列表与 /mails/:id 详情）。全部路由共用一把 key（后台
 * 「收码 API」设置模块配置）+ 功能开关，鉴权一律 fail-closed。
 *
 * 方言 1 · cloudflare_temp_email 兼容（15 条，无前缀 / /api / /admin 三套路径别名）：
 *   POST /new_address             建地址 → {address, email, jwt, token, address_id}
 *   GET  /mails?address=&limit=&offset=   → {results:[toCfMail], count}
 *   GET  /mails/:id               单封 → toCfMail
 *   GET  /settings                → {address, send_balance}
 *   GET  /parsed_mails            = /mails 别名（不同注册机叫法不同，都认）
 *   GET  /parsed_mail/:id         = /mails/:id 别名
 * 方言 2 · messages（4 条，mail.tm / Tavily 注册机风格）：
 *   GET|DELETE /messages?address=（+ /api 别名）；带 Authorization 头时响应包一层
 *   {messages:[...]}，否则裸数组（内容协商）；DELETE 清空该地址全部邮件
 * 方言 3 · public 令牌（3 条，{code,message,data} 信封）：
 *   POST /public/genToken   管理员账号密码 → 动态令牌（存 settings，单活）
 *   POST /public/emailList  条件明文检索（动态令牌或共用 key）
 *   POST /public/addUser    批量建邮箱（域名须已在「域名管理」登记）
 * 方言 4 · 直取（1 条）：
 *   GET /telegram/getEmail/:token   邮件深链令牌（标准 HS256 JWT，claims：emailId）渲染 HTML/纯文本；
 *                                   或邮箱查询码（20 位）→ JSON 直取最近 20 封
 * key 全库明文检索与批量删除通道（7 条）：
 *   GET    /search（+ /api、/admin 别名）  q 或 toEmail/sendEmail/sendName/subject/content
 *                                          + startTime/endTime，明文模糊检索全库
 *   DELETE /batchDelete（+ /api、/admin 别名）  ids 或同款检索条件批量删除
 *   GET    /api/test/delete               mymail-api 兼容删除（用法保持不变）：
 *                                          sendEmail/toEmail（逗号分隔多个，精确匹配）
 *                                          + startTime/endTime（纯日期含当天），可组合；无条件 400
 *
 * 5 种 api_key 传法（全部路由一致）：
 *   Authorization: Bearer <key> / x-admin-auth: <key> / x-api-key: <key>
 *   / ?key=<key> / ?api_key=<key>
 * 鉴权 fail-closed：开关未开 / key 未配置 / 不匹配 → 401（常数时间比较，防时序侧信道）。
 */

const RECV_SWITCH_SETTING = 'recvApi'; // 功能开关（'0' 关 / '1' 开）
const RECV_KEY_SETTING = 'apiKey'; // 共用 key
const RECV_PUBLIC_TOKEN_SETTING = 'publicToken'; // /public/genToken 签发的动态令牌（单活）
// 地址令牌 / 邮件深链令牌均为标准 HS256 JWT（见 recvJwtSign / recvJwtVerify）

/* 常数时间字符串比较（防时序侧信道）；长度不等先短路（长度非机密） */
function timingSafeEqualStr(a, b) {
  const enc = new TextEncoder();
  const ab = enc.encode(String(a == null ? '' : a));
  const bb = enc.encode(String(b == null ? '' : b));
  let diff = ab.length ^ bb.length;
  const n = Math.max(ab.length, bb.length);
  for (let i = 0; i < n; i++) diff |= (ab[i] || 0) ^ (bb[i] || 0);
  return diff === 0;
}

function b64urlEncode(str) {
  const bytes = new TextEncoder().encode(String(str));
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(s) {
  const t = String(s || '').replace(/-/g, '+').replace(/_/g, '/');
  return atob(t + '='.repeat((4 - (t.length % 4)) % 4));
}

function recvDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch (e) {
    return s;
  }
}

/* 标准 HS256 JWT（与 mymail-api jwt-utils 同构）：header {alg:'HS256',typ:'JWT'}，
   payload 带 iat/exp（秒），签名 = base64url(HMAC-SHA256 原始字节)；
   任何标准 JWT 库（jsrsasign、pyjwt 等）都能解码校验 */
async function recvHmacB64url(secret, data) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const buf = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function recvJwtSign(db, payload, expiresInSeconds) {
  const secret = await getSetting(db, 'secret', '');
  const now = Math.floor(Date.now() / 1000);
  const full = Object.assign({}, payload, { iat: now });
  if (expiresInSeconds) full.exp = now + expiresInSeconds;
  const data =
    b64urlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })) + '.' + b64urlEncode(JSON.stringify(full));
  return data + '.' + (await recvHmacB64url(secret, data));
}

async function recvJwtVerify(db, token) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return null;
    const secret = await getSetting(db, 'secret', '');
    const sig = await recvHmacB64url(secret, parts[0] + '.' + parts[1]);
    if (!timingSafeEqualStr(sig, parts[2])) return null;
    const payload = JSON.parse(b64urlDecode(parts[1]));
    const now = Math.floor(Date.now() / 1000);
    if (payload.exp && payload.exp < now) return null;
    return payload;
  } catch (e) {
    return null;
  }
}

/* 5 种 api_key 传法：Authorization: Bearer / x-admin-auth / x-api-key / ?key= / ?api_key= */
function recvExtractKey(request, url) {
  const auth = request.headers.get('authorization') || '';
  if (/^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, '').trim();
  return (
    request.headers.get('x-admin-auth') ||
    request.headers.get('x-api-key') ||
    url.searchParams.get('key') ||
    url.searchParams.get('api_key') ||
    ''
  );
}

async function recvKeyOk(request, env, url) {
  const configured = await getSetting(env.db, RECV_KEY_SETTING, '');
  if (!configured) return false; // fail-closed：key 未配置一律拒绝
  const key = recvExtractKey(request, url);
  return !!key && timingSafeEqualStr(key, configured);
}

function recvUnauthorized(shape) {
  if (shape === 'cf') return json({ message: 'Unauthorized' }, 401);
  if (shape === 'envelope') return recvFail(401, 'Unauthorized');
  return json({ error: 'Unauthorized' }, 401);
}

async function recvGuard(ctx, shape) {
  if (!ctx.enabled) return recvUnauthorized(shape); // 功能开关未开
  if (!(await recvKeyOk(ctx.request, ctx.env, ctx.url))) return recvUnauthorized(shape);
  return null;
}

/* public 方言鉴权：共用 key（5 种传法）或 genToken 签发的动态令牌（Authorization / ?api_key=） */
async function recvPublicTokenOk(ctx) {
  if (!ctx.enabled) return false;
  const db = ctx.env.db;
  const auth = ctx.request.headers.get('authorization') || '';
  const provided =
    (auth && !/^bearer\s+/i.test(auth) ? auth.trim() : '') ||
    ctx.url.searchParams.get('api_key') ||
    recvExtractKey(ctx.request, ctx.url);
  if (!provided) return false;
  const dyn = await getSetting(db, RECV_PUBLIC_TOKEN_SETTING, '');
  const configured = await getSetting(db, RECV_KEY_SETTING, '');
  return (
    (!!dyn && timingSafeEqualStr(provided, dyn)) ||
    (!!configured && timingSafeEqualStr(provided, configured))
  );
}

/* 地址解析：Bearer 地址令牌（必须与 ?address= 一致）或 共用 key + ?address= */
async function recvResolveAddress(ctx) {
  const db = ctx.env.db;
  const auth = ctx.request.headers.get('authorization') || '';
  const configured = await getSetting(db, RECV_KEY_SETTING, '');
  if (/^bearer\s+/i.test(auth)) {
    const token = auth.replace(/^bearer\s+/i, '').trim();
    if (configured && timingSafeEqualStr(token, configured)) {
      return ctx.url.searchParams.get('address') || null;
    }
    const payload = await recvJwtVerify(db, token);
    const rawAddr = payload && (payload.address || payload.email);
    const address = rawAddr ? String(rawAddr) : '';
    if (!address) return null;
    const requested = ctx.url.searchParams.get('address');
    if (requested && requested.toLowerCase() !== address.toLowerCase()) return null;
    return address;
  }
  if (await recvKeyOk(ctx.request, ctx.env, ctx.url)) {
    return ctx.url.searchParams.get('address') || null;
  }
  return null;
}

function recvOk(data) {
  return json({ code: 200, message: 'success', data: data === undefined ? null : data }, 200);
}

function recvFail(code, message) {
  return json({ code: code, message: message }, 200);
}

function recvStripHtml(html) {
  return String(html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function recvMessageId(row) {
  const m = String(row.raw_src || '').match(/^Message-ID:\s*(.+)$/im);
  return m ? m[1].trim() : '';
}

/* 合成 RFC822 风格 raw：注册机会剥头部后做 quoted-printable 解码，
   因此正文里的 '=' 必须转义成 '=3D'，防止被当作 QP 转义序列破坏 */
function recvBuildRaw(row, text) {
  const body = String(text || '').replace(/=/g, '=3D');
  const from = row.from_name
    ? row.from_name + ' <' + (row.from_addr || '') + '>'
    : '<' + (row.from_addr || '') + '>';
  return [
    'From: ' + from,
    'To: <' + (row.to_addr || '') + '>',
    'Subject: ' + (row.subject || ''),
    'Content-Type: text/plain; charset=utf-8',
    '',
    body,
  ].join('\r\n');
}

/* cloudflare_temp_email 行映射（raw/text/html[] 三件套） */
/* 收码兼容层时间格式：'YYYY-MM-DD HH:mm:ss'（UTC，与 mymail-api formatDetailDate 输出一致） */
function recvFmtApiTime(iso) {
  const s = String(iso == null ? '' : iso);
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(s) ? s.slice(0, 10) + ' ' + s.slice(11, 19) : s;
}

/* 收信时的无主题占位符（入库值）；收码兼容层按 mymail-api 语义还原为空 */
const NO_SUBJECT = '(无主题)';

/* 收信时纯文本邮件会合成 <pre> 正文存进 body_html，不算真实 HTML 部分 */
function recvRealHtml(row) {
  const html = row.body_html || '';
  if (!html) return '';
  return html === '<pre>' + escapeHtml(row.body_text || '') + '</pre>' ? '' : html;
}

function recvToCfMail(row) {
  const html = recvRealHtml(row);
  const text = row.body_text || recvStripHtml(html);
  return {
    id: row.id,
    message_id: recvMessageId(row),
    created_at: recvFmtApiTime(row.received_at),
    subject: row.subject === NO_SUBJECT ? '' : row.subject || '',
    raw: recvBuildRaw(row, text),
    text: text,
    html: html ? [html] : [],
    from: row.from_addr || '',
    source: row.from_addr || '',
    to: row.to_addr || '',
    address: row.to_addr || '',
  };
}

/* messages 方言行映射（与源 messageHandler 同构：text 回退原始 content，html 恒取 content） */
function recvMapMessage(row) {
  return {
    id: row.id,
    message_id: recvMessageId(row),
    source: row.from_addr || '',
    to: row.to_addr || '',
    sender: row.from_name ? row.from_name + ' <' + row.from_addr + '>' : row.from_addr || '',
    subject: row.subject === NO_SUBJECT ? null : row.subject || null,
    text: row.body_text || recvRealHtml(row) || '',
    html: recvRealHtml(row) || null,
    created_at: recvFmtApiTime(row.received_at),
    attachments: [],
  };
}

/* public 方言行映射（与 mymail-api /public/emailList 同字段名） */
function recvMapPublicRow(row) {
  return {
    emailId: row.id,
    sendEmail: row.from_addr || '',
    sendName: row.from_name || '',
    subject: row.subject || '',
    toEmail: row.to_addr || '',
    toName: '',
    type: 0,
    createTime: row.received_at,
    content: row.body_html || '',
    text: row.body_text || '',
    isDel: 0,
  };
}

/* LIKE 匹配：值里带 % 按原样（调用方可自带通配符），否则自动前后模糊 */
function recvLike(v) {
  const s = String(v == null ? '' : v);
  return s.indexOf('%') >= 0 ? s : '%' + s + '%';
}

/* 检索条件构造：q 全字段明文模糊，toEmail/sendEmail/sendName/subject/content 定向匹配 */
function recvBuildConditions(params) {
  const conds = [];
  const binds = [];
  const add = function (col, val) {
    if (val !== undefined && val !== null && String(val) !== '') {
      conds.push(col + ' LIKE ?');
      binds.push(recvLike(val));
    }
  };
  add('to_addr', params.toEmail);
  add('from_addr', params.sendEmail);
  add('from_name', params.sendName);
  add('subject', params.subject);
  if (params.content !== undefined && params.content !== null && String(params.content) !== '') {
    conds.push('(body_text LIKE ? OR body_html LIKE ? OR preview LIKE ?)');
    const v = recvLike(params.content);
    binds.push(v, v, v);
  }
  if (params.q !== undefined && params.q !== null && String(params.q) !== '') {
    conds.push(
      '(to_addr LIKE ? OR from_addr LIKE ? OR from_name LIKE ? OR subject LIKE ? OR preview LIKE ? OR body_text LIKE ? OR body_html LIKE ?)'
    );
    const v = recvLike(params.q);
    binds.push(v, v, v, v, v, v, v);
  }
  if (params.startTime) {
    conds.push('received_at >= ?');
    binds.push(String(params.startTime));
  }
  if (params.endTime) {
    conds.push('received_at <= ?');
    binds.push(String(params.endTime));
  }
  return { conds: conds, binds: binds };
}

/* ---------------- 方言 1：cloudflare_temp_email 兼容 ---------------- */

async function recvDefaultDomain(db) {
  const row = await db.prepare('SELECT domain FROM domains WHERE status = 1 ORDER BY id ASC LIMIT 1').first();
  return row ? row.domain : '';
}

function recvSanitizeLocalPart(name) {
  const cleaned = String(name || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '')
    .slice(0, 64)
    .toLowerCase();
  return cleaned || randStr(6, LOWER_CHARS) + randDigits(4);
}

async function recvNewAddress(ctx) {
  const deny = await recvGuard(ctx, 'cf');
  if (deny) return deny;
  const db = ctx.env.db;
  const body = await readBody(ctx.request);
  // 兼容注册机把完整邮箱当 name 传的情况（如 name: "AAA@xxx.xxx"）：
  // 拆出 local-part 与域名，避免 @ 被清洗掉导致地址错乱。
  // 域名优先级：显式 domain 参数 > name 里的域名 > 默认域名（首个启用域名）。
  const rawName = String(body.name || '').trim();
  const atIdx = rawName.lastIndexOf('@');
  const nameLocal = atIdx > -1 ? rawName.slice(0, atIdx) : rawName;
  const nameDomain = atIdx > -1 ? rawName.slice(atIdx + 1) : '';
  let domain = String(body.domain || nameDomain || '')
    .trim()
    .replace(/^@/, '')
    .toLowerCase();
  if (!domain) domain = await recvDefaultDomain(db);
  if (!domain) return json({ message: 'domain is required' }, 400);
  const dom = await db.prepare('SELECT id, status FROM domains WHERE domain = ?').bind(domain).first();
  if (!dom || dom.status !== 1) return json({ message: 'domain not found: ' + domain }, 400);
  const address = (recvSanitizeLocalPart(nameLocal) + '@' + domain).toLowerCase();
  let mb = await db.prepare('SELECT id FROM mailboxes WHERE address = ?').bind(address).first();
  if (!mb) {
    const code = await genUniqueQueryCode(db);
    if (!code) return json({ message: 'query code generate failed' }, 500);
    await db
      .prepare('INSERT OR IGNORE INTO mailboxes (address, status, created_at, query_code) VALUES (?,?,?,?)')
      .bind(address, 1, nowISO(), code)
      .run();
    mb = await db.prepare('SELECT id FROM mailboxes WHERE address = ?').bind(address).first();
    await logActivity(db, 'mailbox', '收码 API 建地址 ' + address);
  }
  // 标准 HS256 JWT（claims：address/email，30 天），与 mymail-api 签发格式一致
  const jwt = await recvJwtSign(db, { address: address, email: address }, 30 * 24 * 3600);
  // 字段带全别名：不同注册机读 email/address、token/jwt 的习惯不一样
  return json({
    address: address,
    email: address,
    jwt: jwt,
    token: jwt,
    address_id: 0,
  });
}

async function recvMailList(ctx) {
  // 鉴权二选一（与 mymail-api 一致）：Bearer 地址令牌 / 共用 key + ?address=
  if (!ctx.enabled) return recvUnauthorized('cf');
  const address = await recvResolveAddress(ctx);
  if (!address) return recvUnauthorized('cf');
  let limit = Number(ctx.url.searchParams.get('limit'));
  if (!Number.isInteger(limit) || limit < 1) limit = 20;
  if (limit > RECV_MAX_LIMIT) limit = RECV_MAX_LIMIT;
  let offset = Number(ctx.url.searchParams.get('offset'));
  if (!Number.isInteger(offset) || offset < 0) offset = 0;
  const db = ctx.env.db;
  const rows =
    (await db
      .prepare('SELECT * FROM emails WHERE to_addr = ? ORDER BY id DESC LIMIT ? OFFSET ?')
      .bind(address.toLowerCase(), limit, offset)
      .all()).results || [];
  const total = (await db.prepare('SELECT COUNT(*) AS c FROM emails WHERE to_addr = ?').bind(address.toLowerCase()).first()).c;
  return json({ results: rows.map(recvToCfMail), count: total });
}

async function recvMailDetail(ctx) {
  if (!ctx.enabled) return recvUnauthorized('cf');
  const address = await recvResolveAddress(ctx);
  if (!address) return recvUnauthorized('cf');
  const id = Number(ctx.params.id);
  if (!Number.isInteger(id) || id < 1) return json({ message: 'bad id' }, 400);
  const row = await ctx.env.db
    .prepare('SELECT * FROM emails WHERE id = ? AND to_addr = ?')
    .bind(id, address.toLowerCase())
    .first();
  if (!row) return json({ message: 'not found' }, 404);
  return json(recvToCfMail(row));
}

async function recvSettings(ctx) {
  if (!ctx.enabled) return recvUnauthorized('cf');
  const address = await recvResolveAddress(ctx);
  if (!address) return recvUnauthorized('cf');
  return json({ address: address, send_balance: 9999 });
}

/* ---------------- 方言 2：messages（mail.tm / Tavily 风格） ---------------- */

async function recvMessagesGet(ctx) {
  const deny = await recvGuard(ctx, 'plain');
  if (deny) return deny;
  const address = ctx.url.searchParams.get('address');
  if (!address) return json({ error: 'Address is required' }, 400);
  // 返回条数：默认最新 3 封，?limit=1~10 可调（与注册机契约一致）
  let limit = Number(ctx.url.searchParams.get('limit'));
  if (!Number.isInteger(limit) || limit < 1) limit = 3;
  if (limit > 10) limit = 10;
  const rows =
    (await ctx.env.db
      .prepare('SELECT * FROM emails WHERE to_addr = ? ORDER BY id DESC LIMIT ?')
      .bind(address.toLowerCase(), limit)
      .all()).results || [];
  const mapped = rows.map(recvMapMessage);
  // 返回格式兼容（带 Authorization → messages 包装）
  if (ctx.request.headers.get('authorization')) return json({ messages: mapped });
  return json(mapped);
}

async function recvMessagesDelete(ctx) {
  const deny = await recvGuard(ctx, 'plain');
  if (deny) return deny;
  const address = ctx.url.searchParams.get('address');
  if (address) {
    const r = await ctx.env.db.prepare('DELETE FROM emails WHERE to_addr = ?').bind(address.toLowerCase()).run();
    await logActivity(ctx.env.db, 'mail', '收码 API 清空 ' + address + ' 的邮件');
  }
  return json({ success: true });
}

/* ---------------- 方言 3：public 令牌（{code,message,data} 信封） ---------------- */

async function recvGenToken(ctx) {
  if (!ctx.enabled) return recvFail(401, 'Unauthorized');
  const body = await readBody(ctx.request);
  const db = ctx.env.db;
  const user = await getSetting(db, 'username', 'admin');
  const passHash = await getSetting(db, 'password', '');
  const name = String(body.email || body.username || '');
  const pass = String(body.password || '');
  if (!name || !pass || name !== user || (await sha256Hex(pass)) !== passHash) {
    await logActivity(db, 'auth', '收码 API 签发令牌失败：账号或密码错误');
    return recvFail(401, 'Unauthorized');
  }
  const token = randomHex(32);
  await setSetting(db, RECV_PUBLIC_TOKEN_SETTING, token); // 单活：新令牌使旧令牌失效
  await logActivity(db, 'system', '收码 API 已签发动态令牌');
  return recvOk({ token: token });
}

async function recvEmailList(ctx) {
  if (!(await recvPublicTokenOk(ctx))) return recvFail(401, 'Unauthorized');
  const params = (await readBody(ctx.request)) || {};
  // 至少一个筛选条件，杜绝无条件全库扫描
  const hasFilter = !!(
    params.toEmail ||
    params.sendEmail ||
    params.sendName ||
    params.subject ||
    params.content ||
    params.q ||
    params.startTime ||
    params.endTime
  );
  if (!hasFilter) {
    return recvFail(400, '缺少筛选条件：toEmail/sendEmail/sendName/subject/content/q 至少填一个');
  }
  let size = parseInt(params.size, 10) || 20;
  if (size > 100) size = 100;
  if (size < 1) size = 1;
  let num = parseInt(params.num, 10) || 1;
  if (num < 1) num = 1;
  const offset = (num - 1) * size;
  const built = recvBuildConditions(params);
  const where = built.conds.length ? ' WHERE ' + built.conds.join(' AND ') : '';
  const order = params.timeSort === 'asc' ? 'ASC' : 'DESC';
  const rows =
    (await ctx.env.db
      .prepare('SELECT * FROM emails' + where + ' ORDER BY received_at ' + order + ', id ' + order + ' LIMIT ? OFFSET ?')
      .bind(...built.binds, size, offset)
      .all()).results || [];
  return recvOk(rows.map(recvMapPublicRow));
}

async function recvAddUser(ctx) {
  if (!(await recvPublicTokenOk(ctx))) return recvFail(401, 'Unauthorized');
  const body = await readBody(ctx.request);
  const list = Array.isArray(body.list) ? body.list : [];
  const db = ctx.env.db;
  // 域名状态 / 地址占用一次性预取；报错顺序仍按列表顺序 fail-fast（与旧实现逐条语义一致）
  const domNeed = new Set();
  const addrNeed = new Set();
  for (const item of list) {
    const address = String(item && item.email ? item.email : '').toLowerCase().trim();
    if (/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(address)) {
      domNeed.add(address.split('@')[1]);
      addrNeed.add(address);
    }
  }
  const domStatus = new Map();
  await runInChunks(db, [...domNeed], (n) => 'SELECT domain, status FROM domains WHERE domain IN (' + inPh(n) + ')', (row) => domStatus.set(row.domain, row.status));
  const addrExists = new Set();
  await runInChunks(db, [...addrNeed], (n) => 'SELECT address FROM mailboxes WHERE address IN (' + inPh(n) + ')', (row) => addrExists.add(row.address));

  const seen = new Set();
  const pending = [];
  for (const item of list) {
    const address = String(item && item.email ? item.email : '')
      .toLowerCase()
      .trim();
    if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(address)) {
      return recvFail(400, '邮箱地址格式不正确：' + address.slice(0, 64));
    }
    const domain = address.split('@')[1];
    if (domStatus.get(domain) !== 1) return recvFail(400, '域名 ' + domain + ' 尚未添加或未启用');
    if (addrExists.has(address) || seen.has(address)) continue;
    seen.add(address);
    pending.push(address);
  }
  // 查询码批量生成（同 genUniqueQueryCode 语义：生成不出唯一码的行跳过，不出重码）
  const codes = await genCodesBatch(db, pending.map(() => ''), null);
  const inserts = [];
  let created = 0;
  for (let i = 0; i < pending.length; i++) {
    const code = codes[i];
    if (!code) continue;
    inserts.push(db.prepare('INSERT OR IGNORE INTO mailboxes (address, status, created_at, query_code) VALUES (?,?,?,?)').bind(pending[i], 1, nowISO(), code));
    created++;
  }
  if (inserts.length) await db.batch(inserts);
  if (created) await logActivity(db, 'mailbox', '收码 API 批量建邮箱 ' + created + ' 个');
  return recvOk({ created: created });
}

/* ---------------- key 全库明文检索与批量删除通道 ---------------- */

/* 检索核心：requireFilter=false 时允许无条件全库拉取（根路径全库接码入口用） */
async function recvQueryRows(ctx, params, requireFilter) {
  const built = recvBuildConditions(params);
  if (requireFilter && !built.conds.length) {
    return { error: recvFail(400, '缺少检索条件：q 或 toEmail/sendEmail/sendName/subject/content/startTime/endTime 至少填一个') };
  }
  let size = parseInt(params.size || params.limit, 10) || 20;
  if (size > 100) size = 100;
  if (size < 1) size = 1;
  let num = parseInt(params.num, 10) || 1;
  if (num < 1) num = 1;
  const offset = (num - 1) * size;
  const where = built.conds.length ? ' WHERE ' + built.conds.join(' AND ') : '';
  const order = params.timeSort === 'asc' ? 'ASC' : 'DESC';
  const rows =
    (await ctx.env.db
      .prepare('SELECT * FROM emails' + where + ' ORDER BY received_at ' + order + ', id ' + order + ' LIMIT ? OFFSET ?')
      .bind(...built.binds, size, offset)
      .all()).results || [];
  const total = (await ctx.env.db.prepare('SELECT COUNT(*) AS c FROM emails' + where).bind(...built.binds).first()).c;
  return { total: total, rows: rows, filtered: built.conds.length > 0 };
}

async function recvSearchRows(ctx, params, requireFilter) {
  const q = await recvQueryRows(ctx, params, requireFilter);
  if (q.error) return q.error;
  const base = ctx.url.origin;
  const out = [];
  for (const row of q.rows) {
    // 每封附带深链（标准 JWT，claims：emailId，长期有效，与 mymail-api telegram 深链一致；邮件删除即失效）
    const token = await recvJwtSign(ctx.env.db, { emailId: row.id });
    out.push(Object.assign({}, recvMapPublicRow(row), { preview: row.preview || '', link: base + '/telegram/getEmail/' + token }));
  }
  return recvOk({ count: q.total, results: out });
}

function recvQueryParams(ctx) {
  const params = {};
  for (const [k, v] of ctx.url.searchParams) params[k] = v;
  return params;
}

async function recvSearch(ctx) {
  const deny = await recvGuard(ctx, 'envelope');
  if (deny) return deny;
  return recvSearchRows(ctx, recvQueryParams(ctx), true);
}

/* 纯文本响应（根路径全收件等纯文本出口） */
function recvPlainText(text, status) {
  return new Response(text, {
    status: status || 200,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}

/* 全接码根路径（/?key=***）纯文本查看页专用：HTML 包装，四周边距固定 8px。
   text/plain 的边距由浏览器默认样式决定、代码无法控制，故用等宽字体 <pre> 复刻纯文本观感并定死边距；
   仅全接码根入口的纯文本输出使用，其余收码 API 仍走 recvPlainText 原样输出不变。 */
function recvPlainPage(text, status) {
  const page =
    '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1.0">' +
    '<title>Meamil 邮箱查询</title><style>' +
    'html,body{margin:0;padding:0}' +
    'pre{margin:0;padding:6px 6px;white-space:pre-wrap;word-wrap:break-word}' +
    '</style></head><body><pre>' + escapeHtml(String(text == null ? '' : text)) + '</pre></body></html>';
  return new Response(page, {
    status: status || 200,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });
}

/* mymail-api 全收件风格单行：时间 | 发件人 -> 收件人 | 主题 | 正文（HTML 清理后压成单行） */
function recvPlainLine(row, tz) {
  const extractPure = function (s) {
    if (!s) return 'Unknown';
    const m = String(s).match(/<([^>]+)>/);
    return m ? m[1].trim() : String(s).replace(/["']/g, '').trim();
  };
  const sender = extractPure(row.from_addr || '');
  const recipient = extractPure(row.to_addr || '');
  const plain = String(row.body_text || '');
  const html = String(row.body_html || '')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/p>/gi, ' ')
    .replace(/<\/?[^>]+(>|$)/g, ' ')
    .replace(/&nbsp;/g, ' ');
  const subj = String(row.subject || '').trim();
  // 纯文本与 HTML 清理结果重复时只留一份，避免正文翻倍
  const finalBody = plain.replace(/\s+/g, '') === html.replace(/\s+/g, '') ? plain : plain + ' ' + html;
  const singleLine = (subj + ' | ' + finalBody).replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  return fmtPubPlainTime(row.received_at, tz) + ' | ' + sender + ' -> ' + recipient + ' | ' + singleLine;
}

/* 收码显示规则（key_rules，系统设置 → 收码规则 卡片，只设一条）：与查询码页同一套规则链（renderRuleChain），
   区别：搜索范围取全库最近 X 封收件（不限邮箱）；纯文本行格式「日期时间 | 发件地址 -> 收件地址 | 正文」，
   纯文本结果经 recvPlainPage 输出（等宽纯文本观感，上下边距 6px、左右 6px）。 */
async function recvKeyRulePage(db, rules) {
  const tz = await getSetting(db, 'mailTime', 'original');
  const maxScope = rules.reduce((m, r) => Math.max(m, Math.max(1, Math.min(1000, parseInt(r.search_scope, 10) || 5))), 1);
  const allRows =
    (await db
      .prepare('SELECT id, from_name, from_addr, to_addr, subject, received_at, body_text, body_html FROM emails ORDER BY received_at DESC, id DESC LIMIT ?')
      .bind(maxScope)
      .all()).results || [];
  return renderRuleChain(rules, allRows, tz, 'addr8');
}

/* 查看页默认显示（未设置规则）：最新 15 封纯文本，每封一行「日期时间 | 发件地址 -> 收件地址 | 正文」，
   条目间空行分隔，经 recvPlainPage 输出（等宽纯文本观感，上下边距 6px、左右 6px）。 */
async function recvDefaultView(db) {
  const tz = await getSetting(db, 'mailTime', 'original');
  const rows =
    (await db
      .prepare('SELECT id, from_name, from_addr, to_addr, subject, received_at, body_text, body_html FROM emails ORDER BY received_at DESC, id DESC LIMIT 15')
      .all()).results || [];
  if (!rows.length) return recvPlainPage('没有匹配邮件');
  let out = '';
  for (const mail of rows) {
    const text = wrapLinks(toCleanText(mail)).replace(/\s+/g, ' ').trim();
    out += fmtPubPlainTime(mail.received_at, tz) + ' | ' + ruleAddrPure(mail.from_addr) + ' -> ' + ruleAddrPure(mail.to_addr) + ' | ' + text + '\n\n';
  }
  return recvPlainPage(out);
}

/* 根路径查看页（原「全部接码」mymail-api 风格显示已整体移除）：
   设置了收码规则 → 按那条规则显示（收码规则只设一条，原 ?rule=名称 深链已随「名称」字段一并下线）；
   未设置规则 → 默认显示最新 15 封纯文本（同一行格式，字体不变）。 */
async function recvCatchAll(ctx) {
  if (!ctx.enabled || !(await recvKeyOk(ctx.request, ctx.env, ctx.url))) {
    return recvFail(401, '暗号错误，无权访问');
  }
  const db = ctx.env.db;
  const rule = await db.prepare('SELECT * FROM key_rules ORDER BY id DESC LIMIT 1').first();
  if (rule) return recvKeyRulePage(db, [rule]);
  return recvDefaultView(db);
}

async function recvBatchDelete(ctx) {
  const deny = await recvGuard(ctx, 'envelope');
  if (deny) return deny;
  const db = ctx.env.db;
  const params = {};
  for (const [k, v] of ctx.url.searchParams) params[k] = v;
  const body = await readBody(ctx.request);
  for (const k in body) params[k] = body[k];
  // ids：数组或逗号分隔
  let ids = [];
  const rawIds = params.ids;
  if (Array.isArray(rawIds)) {
    ids = rawIds.map((x) => parseInt(x, 10)).filter((x) => Number.isInteger(x) && x > 0);
  } else if (rawIds) {
    ids = String(rawIds)
      .split(',')
      .map((s) => parseInt(s.trim(), 10))
      .filter((x) => Number.isInteger(x) && x > 0);
  }
  let count = 0;
  if (ids.length) {
    await runInChunks(db, ids, (n) => 'SELECT COUNT(*) AS c FROM emails WHERE id IN (' + inPh(n) + ')', (row) => { count += row.c; });
    await runInChunks(db, ids, (n) => 'DELETE FROM emails WHERE id IN (' + inPh(n) + ')');
  } else {
    const built = recvBuildConditions(params);
    if (!built.conds.length) {
      return recvFail(
        400,
        '缺少删除条件：ids 或检索条件（toEmail/sendEmail/sendName/subject/content/q/startTime/endTime）至少填一个'
      );
    }
    const where = ' WHERE ' + built.conds.join(' AND ');
    count = (await db.prepare('SELECT COUNT(*) AS c FROM emails' + where).bind(...built.binds).first()).c;
    await db.prepare('DELETE FROM emails' + where).bind(...built.binds).run();
  }
  if (count) await logActivity(db, 'mail', '收码 API 批量删除邮件 ' + count + ' 封');
  return recvOk({ count: count });
}

/* mymail-api 兼容删除接口（用法保持不变）：GET /api/test/delete?key=*** 多个，逗号分隔）、toEmail（收件人多个，逗号分隔）、
   startTime/endTime（纯日期含当天 / 带时间原样），条件可任意组合（AND）；地址精确匹配（大小写不敏感）。
   无任何条件直接 400（防误删全库）。返回 {code,message,data:{count}} 信封。 */
function recvTimeBound(v, end) {
  const s = String(v || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return end ? s + 'T23:59:59.999Z' : s + 'T00:00:00.000Z';
  return s;
}

async function recvTestDelete(ctx) {
  const deny = await recvGuard(ctx, 'envelope');
  if (deny) return deny;
  const p = recvQueryParams(ctx);
  const conds = [];
  const binds = [];
  const addrList = (v) =>
    String(v || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
  const senders = addrList(p.sendEmail);
  const recips = addrList(p.toEmail);
  if (senders.length) {
    conds.push('LOWER(from_addr) IN (' + senders.map(() => '?').join(',') + ')');
    for (const a of senders) binds.push(a);
  }
  if (recips.length) {
    conds.push('LOWER(to_addr) IN (' + recips.map(() => '?').join(',') + ')');
    for (const a of recips) binds.push(a);
  }
  if (p.startTime) {
    conds.push('received_at >= ?');
    binds.push(recvTimeBound(p.startTime, false));
  }
  if (p.endTime) {
    conds.push('received_at <= ?');
    binds.push(recvTimeBound(p.endTime, true));
  }
  if (!conds.length) {
    return recvFail(400, '缺少删除条件：sendEmail / toEmail / startTime / endTime 至少填一个');
  }
  const where = ' WHERE ' + conds.join(' AND ');
  const count = (await ctx.env.db.prepare('SELECT COUNT(*) AS c FROM emails' + where).bind(...binds).first()).c;
  await ctx.env.db.prepare('DELETE FROM emails' + where).bind(...binds).run();
  if (count) await logActivity(ctx.env.db, 'mail', '收码 API 删除邮件 ' + count + ' 封');
  return recvOk({ count: count });
}

/* ---------------- 方言 4：直取（邮件深链令牌 / 邮箱查询码） ---------------- */

function recvSetCache(resp) {
  resp.headers.set('cache-control', 'public, max-age=604800, immutable');
  return resp;
}

async function recvTelegramGetEmail(ctx) {
  if (!ctx.enabled) return recvFail(401, 'Unauthorized');
  const db = ctx.env.db;
  const token = String(ctx.params.token || '');
  // 邮件深链令牌（标准 JWT，claims：emailId）：渲染 HTML / 纯文本，与注册机深链语义一致
  if (token.indexOf('.') > 0) {
    const payload = await recvJwtVerify(db, token);
    if (!payload || !payload.emailId) return recvSetCache(plainTextResponse('Access denied'));
    const row = await db.prepare('SELECT * FROM emails WHERE id = ?').bind(Number(payload.emailId)).first();
    if (!row) return recvSetCache(plainTextResponse('The email does not exist'));
    if (row.body_html) {
      // 与公开查信页同款沙箱 iframe 渲染，禁止邮件内脚本执行（防 XSS）；允许新标签打开链接
      return recvSetCache(
        htmlResponse('<iframe class="frame" sandbox="allow-popups allow-popups-to-escape-sandbox" srcdoc="' + escapeHtml(forceBlankLinks(mailFrameDoc(row.body_html))) + '"></iframe>')
      );
    }
    return recvSetCache(plainTextResponse(row.body_text || ''));
  }
  // 邮箱查询码（20 位）：JSON 直取最近 20 封
  const mb = await db.prepare('SELECT id, address FROM mailboxes WHERE query_code = ?').bind(token).first();
  if (!mb) return recvFail(404, 'The email does not exist');
  const rows =
    (await db.prepare('SELECT * FROM emails WHERE to_addr = ? ORDER BY id DESC LIMIT 20').bind(mb.address).all()).results || [];
  return recvOk({ address: mb.address, count: rows.length, results: rows.map(recvMapMessage) });
}

/* ---------------- 路由表：30 条绑定（单点最深 5 重路径别名） ---------------- */

const RECV_MAX_LIMIT = 50;

const RECV_ROUTES = [
  // 方言 1：cloudflare_temp_email 兼容（15 条）
  ['POST', '/new_address', recvNewAddress],
  ['POST', '/api/new_address', recvNewAddress],
  ['POST', '/admin/new_address', recvNewAddress],
  ['GET', '/mails', recvMailList],
  ['GET', '/api/mails', recvMailList],
  ['GET', '/admin/mails', recvMailList],
  ['GET', '/parsed_mails', recvMailList],
  ['GET', '/api/parsed_mails', recvMailList],
  ['GET', '/mails/:id', recvMailDetail],
  ['GET', '/api/mails/:id', recvMailDetail],
  ['GET', '/admin/mails/:id', recvMailDetail],
  ['GET', '/parsed_mail/:id', recvMailDetail],
  ['GET', '/api/parsed_mail/:id', recvMailDetail],
  ['GET', '/settings', recvSettings],
  ['GET', '/api/settings', recvSettings],
  // 方言 2：messages（4 条）
  ['GET', '/messages', recvMessagesGet],
  ['GET', '/api/messages', recvMessagesGet],
  ['DELETE', '/messages', recvMessagesDelete],
  ['DELETE', '/api/messages', recvMessagesDelete],
  // 方言 3：public 令牌（3 条）
  ['POST', '/public/genToken', recvGenToken],
  ['POST', '/public/emailList', recvEmailList],
  ['POST', '/public/addUser', recvAddUser],
  // key 全库明文检索与批量删除通道（7 条）
  ['GET', '/search', recvSearch],
  ['GET', '/api/search', recvSearch],
  ['GET', '/admin/search', recvSearch],
  ['DELETE', '/batchDelete', recvBatchDelete],
  ['DELETE', '/api/batchDelete', recvBatchDelete],
  ['DELETE', '/admin/batchDelete', recvBatchDelete],
  // mymail-api 兼容删除（1 条，用法与 mymail-api 保持不变）
  ['GET', '/api/test/delete', recvTestDelete],
  // 方言 4：直取（1 条）
  ['GET', '/telegram/getEmail/:token', recvTelegramGetEmail],
];

function recvMatchPattern(pattern, path) {
  const ps = pattern.split('/');
  const pp = path.split('/');
  if (ps.length !== pp.length) return null;
  const params = {};
  for (let i = 0; i < ps.length; i++) {
    if (ps[i].charAt(0) === ':') {
      params[ps[i].slice(1)] = recvDecode(pp[i]);
    } else if (ps[i] !== pp[i]) {
      return null;
    }
  }
  return params;
}

function recvMatchRoute(method, path) {
  for (const route of RECV_ROUTES) {
    if (route[0] !== method) continue;
    const params = recvMatchPattern(route[1], path);
    if (params) return { handler: route[2], params: params };
  }
  return null;
}

function recvIsApiPath(path) {
  for (const route of RECV_ROUTES) {
    if (recvMatchPattern(route[1], path)) return true;
  }
  return false;
}

const RECV_CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, HEAD, POST, PUT, DELETE, OPTIONS',
  'access-control-allow-headers': 'Authorization, Content-Type, x-admin-auth, x-api-key, api_key, key',
  'access-control-max-age': '86400',
};

function recvCors(resp) {
  for (const k in RECV_CORS_HEADERS) resp.headers.set(k, RECV_CORS_HEADERS[k]);
  return resp;
}

async function recvFetch(request, env, url) {
  const path = url.pathname;
  // 根路径全库接码入口（GET /?key=*** =「全部接码」，mymail-api 风格纯文本单行流，
  // 等价 /search 支持全部过滤参数；仅带收码凭据时进入，不带凭据的 / 照常给管理页静态资源）
  if (path === '/' && request.method === 'GET' && recvExtractKey(request, url)) {
    const rootEnabled = (await getSetting(env.db, RECV_SWITCH_SETTING, '0')) === '1';
    return recvCors(await recvCatchAll({ request: request, env: env, url: url, params: {}, enabled: rootEnabled }));
  }
  const matched = recvMatchRoute(request.method, path);
  if (!matched) {
    if (request.method !== 'OPTIONS' || !recvIsApiPath(path)) return null;
    return recvCors(new Response(null, { status: 204 }));
  }
  // GET /api/settings 与后台设置接口同名：不带收码 key 凭据的请求交回 handleApi
  if (path === '/api/settings' && request.method === 'GET' && !recvExtractKey(request, url)) return null;
  const enabled = (await getSetting(env.db, RECV_SWITCH_SETTING, '0')) === '1';
  const resp = await matched.handler({ request: request, env: env, url: url, params: matched.params, enabled: enabled });
  return recvCors(resp);
}



