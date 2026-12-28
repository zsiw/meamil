var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// worker.js
var worker_default = {
  async fetch(request, env, ctx) {
    if (!env.db) {
      return json({ error: "\u7F3A\u5C11 D1 \u7ED1\u5B9A\uFF1A\u8BF7\u5C06\u6570\u636E\u5E93 meamil \u7ED1\u5B9A\u4E3A\u53D8\u91CF\u540D db" }, 500);
    }
    const url = new URL(request.url);
    if (recvIsApiPath(url.pathname) || url.pathname === "/" && recvExtractKey(request, url)) {
      await ensureDB(env.db);
      const recvResp = await recvFetch(request, env, url);
      if (recvResp) return recvResp;
    }
    if (url.pathname.startsWith("/api/")) {
      await ensureDB(env.db);
      return handleApi(request, env, url);
    }
    if (url.pathname.length > 1) {
      const code = decodeURIComponent(url.pathname.slice(1));
      if (/^[A-Za-z0-9_-]{4,32}$/.test(code)) {
        await ensureDB(env.db);
        return renderQueryPage(env.db, code);
      }
    }
    if (env.ASSETS) {
      const asset = await env.ASSETS.fetch(request);
      if (asset && asset.status !== 404) return asset;
      return env.ASSETS.fetch(new URL("/index.html", request.url));
    }
    return new Response("Not Found", { status: 404 });
  },
  async email(message, env, ctx) {
    if (!env.db) return;
    try {
      await ensureDB(env.db);
      const to = (message.to || "").toLowerCase().trim();
      const domain = to.split("@")[1] || "";
      const dom = await env.db.prepare("SELECT id FROM domains WHERE domain = ? AND status = 1").bind(domain).first();
      if (!dom) return;
      const mb = await env.db.prepare("SELECT id, status FROM mailboxes WHERE address = ?").bind(to).first();
      if (mb && mb.status === 0) return;
      if (!mb) {
        const wildcard = await getSetting(env.db, "wildcard", "1");
        if (wildcard !== "1") return;
        const code = await genUniqueQueryCode(env.db);
        if (!code) return;
        await env.db.prepare("INSERT OR IGNORE INTO mailboxes (address, status, created_at, query_code) VALUES (?,?,?,?)").bind(to, 1, nowISO(), code).run();
        await logActivity(env.db, "mailbox", "\u6765\u4FE1\u81EA\u52A8\u521B\u5EFA\u90AE\u7BB1 " + to + "\uFF08\u67E5\u8BE2\u7801 " + code + "\uFF09");
      }
      const raw = await new Response(message.raw).text();
      const p = parseEmail(raw);
      const fromAddr = (p.from.address || message.from || "").toLowerCase();
      const receivedAt = (/* @__PURE__ */ new Date()).toISOString();
      const mailRow = {
        from_name: p.from.name || "",
        from_addr: fromAddr,
        to_addr: to,
        subject: p.subject,
        body_html: p.html.slice(0, 1e5),
        body_text: p.text.slice(0, 2e4),
        raw_src: raw.slice(0, 2e5),
        received_at: receivedAt
      };
      await env.db.prepare(
        "INSERT INTO emails (mailbox, from_name, from_addr, to_addr, subject, preview, body_html, body_text, raw_src, received_at) VALUES (?,?,?,?,?,?,?,?,?,?)"
      ).bind(to, mailRow.from_name, mailRow.from_addr, to, p.subject, p.preview, mailRow.body_html, mailRow.body_text, mailRow.raw_src, receivedAt).run();
      await logActivity(env.db, "mail", "\u6536\u5230\u6765\u81EA " + (fromAddr || "\u672A\u77E5\u53D1\u4EF6\u4EBA") + " \u7684\u90AE\u4EF6\uFF1A" + p.subject);
      if (ctx && ctx.waitUntil) {
        ctx.waitUntil(processForwards(env, mailRow).catch(() => {
        }));
        ctx.waitUntil(cleanupExpired(env.db).catch(() => {
        }));
      }
    } catch (e) {
      console.error("email handler error:", e && e.message);
    }
  }
};
function json(data, status, extraHeaders) {
  const headers = { "content-type": "application/json; charset=utf-8" };
  if (extraHeaders) Object.assign(headers, extraHeaders);
  return new Response(JSON.stringify(data), { status: status || 200, headers });
}
__name(json, "json");
function nowISO() {
  return (/* @__PURE__ */ new Date()).toISOString();
}
__name(nowISO, "nowISO");
async function sha256Hex(str) {
  const buf = new TextEncoder().encode(str);
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
__name(sha256Hex, "sha256Hex");
async function hmacSign(secret, data) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
__name(hmacSign, "hmacSign");
function randomHex(bytes) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return [...arr].map((b) => b.toString(16).padStart(2, "0")).join("");
}
__name(randomHex, "randomHex");
var QUERY_CODE_LEN = 20;
var CODE_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
var RESERVED_CODES = /* @__PURE__ */ new Set([
  // 与静态资源路径冲突的保留字，禁止作为查询码
  "index",
  "assets",
  // 与收码 API 兼容层单段路由冲突的保留字（/mails 等会被 API 接管，查信页需避开）
  "mails",
  "messages",
  "settings",
  "new_address",
  "parsed_mails",
  "parsed_mail",
  "search",
  "batchdelete"
]);
function randStr(len, chars) {
  chars = chars || CODE_CHARS;
  let out = "";
  const limit = 256 - 256 % chars.length;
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
__name(randStr, "randStr");
function randCode(len) {
  return randStr(len == null ? QUERY_CODE_LEN : len);
}
__name(randCode, "randCode");
function randDigits(len) {
  return randStr(len, "0123456789");
}
__name(randDigits, "randDigits");
function randInt(min, max) {
  if (max <= min) return min;
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return min + arr[0] % (max - min + 1);
}
__name(randInt, "randInt");
var LOWER_CHARS = "abcdefghijklmnopqrstuvwxyz";
var ALNUM_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
function randLocalPart(type, len) {
  const half = Math.ceil(len / 2);
  switch (type) {
    case "letters":
      return randStr(len, LOWER_CHARS);
    case "digits":
      return randDigits(len);
    case "letters-digits":
      return randStr(half, LOWER_CHARS) + randDigits(len - half);
    case "digits-letters":
      return randDigits(half) + randStr(len - half, LOWER_CHARS);
    default:
      return randStr(len, LOWER_CHARS + "0123456789");
  }
}
__name(randLocalPart, "randLocalPart");
async function genQueryCode(db, prefix, seen) {
  const pre = String(prefix || "").trim().slice(0, QUERY_CODE_LEN);
  const fixed = pre.length >= QUERY_CODE_LEN;
  for (let attempt = 0; attempt < 30; attempt++) {
    const code = fixed ? pre : pre + randCode(QUERY_CODE_LEN - pre.length);
    if (seen && seen.has(code)) {
      if (fixed) return null;
      continue;
    }
    const dup = await db.prepare("SELECT id FROM mailboxes WHERE query_code = ?").bind(code).first();
    if (!dup) return code;
    if (fixed) return null;
  }
  return null;
}
__name(genQueryCode, "genQueryCode");
async function genUniqueQueryCode(db) {
  for (let i = 0; i < 3; i++) {
    const code = await genQueryCode(db);
    if (code) return code;
  }
  for (let i = 0; i < 30; i++) {
    const code = randCode(QUERY_CODE_LEN);
    if (!await codeConflict(db, code, 0)) return code;
  }
  return null;
}
__name(genUniqueQueryCode, "genUniqueQueryCode");
async function codeConflict(db, code, exceptId) {
  const row = await db.prepare("SELECT id FROM mailboxes WHERE query_code = ? AND id <> ?").bind(code, exceptId || 0).first();
  return !!row;
}
__name(codeConflict, "codeConflict");
async function initDB(db) {
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)"),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS domains (id INTEGER PRIMARY KEY AUTOINCREMENT, domain TEXT UNIQUE NOT NULL, status INTEGER DEFAULT 1, created_at TEXT, nameservers TEXT, cf_zone_id TEXT, active INTEGER DEFAULT 0, route_status INTEGER DEFAULT 0, https_on INTEGER DEFAULT 0)"
    ),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS mailboxes (id INTEGER PRIMARY KEY AUTOINCREMENT, address TEXT UNIQUE NOT NULL, status INTEGER DEFAULT 1, created_at TEXT, query_code TEXT)"
    ),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS rules (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, sender TEXT DEFAULT '', recipient TEXT DEFAULT '', subject TEXT DEFAULT '', body TEXT DEFAULT '', match_type TEXT DEFAULT 'contains', status INTEGER DEFAULT 1, created_at TEXT, search_scope INTEGER DEFAULT 5, show_count INTEGER DEFAULT 1, show_mode TEXT DEFAULT 'text', block_list TEXT DEFAULT '[]', show_chars INTEGER DEFAULT 500)"
    ),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS key_rules (id INTEGER PRIMARY KEY AUTOINCREMENT, sender TEXT DEFAULT '', recipient TEXT DEFAULT '', subject TEXT DEFAULT '', body TEXT DEFAULT '', match_type TEXT DEFAULT 'contains', status INTEGER DEFAULT 1, created_at TEXT, search_scope INTEGER DEFAULT 5, show_count INTEGER DEFAULT 1, show_mode TEXT DEFAULT 'text', block_list TEXT DEFAULT '[]', show_chars INTEGER DEFAULT 500)"
    ),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS emails (id INTEGER PRIMARY KEY AUTOINCREMENT, mailbox TEXT, from_name TEXT, from_addr TEXT, to_addr TEXT, subject TEXT, preview TEXT, body_html TEXT, body_text TEXT, received_at TEXT, raw_src TEXT)"
    ),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS activity (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT, detail TEXT, created_at TEXT)"
    ),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS mailbox_rules (mailbox_id INTEGER NOT NULL, rule_id INTEGER NOT NULL, PRIMARY KEY (mailbox_id, rule_id))"
    ),
    // 「转发设置」：邮箱 / Telegram 统一转发配置（全新建表，无迁移）
    db.prepare(
      "CREATE TABLE IF NOT EXISTS forwards (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, target TEXT NOT NULL, tg_type TEXT DEFAULT '', bot_ids TEXT DEFAULT '[]', name TEXT NOT NULL, sender TEXT DEFAULT '', recipient TEXT DEFAULT '', subject TEXT DEFAULT '', body TEXT DEFAULT '', match_type TEXT DEFAULT 'contains', block_list TEXT DEFAULT '[]', show_chars INTEGER DEFAULT 500, valid_days INTEGER DEFAULT 0, expires_at TEXT, status INTEGER DEFAULT 1, fwd_count INTEGER DEFAULT 0, created_at TEXT)"
    ),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS tg_bots (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, username TEXT DEFAULT '', token TEXT NOT NULL, status INTEGER DEFAULT 1, created_at TEXT)"
    ),
    // 邮箱验证状态（验证码哈希 + 通过时间；验证成功后才允许添加邮箱转发）
    db.prepare(
      "CREATE TABLE IF NOT EXISTS fwd_verify (email TEXT PRIMARY KEY, code_hash TEXT DEFAULT '', code_expires TEXT, tries INTEGER DEFAULT 0, verified_at TEXT, cf_verified_at TEXT)"
    ),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_forwards_kind ON forwards (kind)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_mailbox_rules_rule ON mailbox_rules (rule_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_emails_to ON emails (to_addr)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_emails_time ON emails (received_at)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_emails_from ON emails (from_addr)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_emails_to_time ON emails (to_addr, received_at)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_mailboxes_code ON mailboxes (query_code)"),
    // 微软邮箱（Graph API）预留配置模块已整体移除：连带清掉旧库存放的凭据，确保无残留
    db.prepare("DELETE FROM settings WHERE key IN ('ms_client_id','ms_client_secret','ms_refresh_token')")
  ]);
  const has = await db.prepare("SELECT value FROM settings WHERE key = ?").bind("username").first();
  if (!has) {
    await db.batch([
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").bind("username", "admin"),
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").bind("password", await sha256Hex("123456")),
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").bind("secret", randomHex(32)),
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").bind("mailTime", "original")
    ]);
    await logActivity(db, "system", "\u7CFB\u7EDF\u521D\u59CB\u5316\u5B8C\u6210\uFF0C\u9ED8\u8BA4\u8D26\u53F7 admin / 123456");
  }
}
__name(initDB, "initDB");
async function cleanupExpired(db) {
  const days = parseInt(await getSetting(db, "retentionDays", "30"), 10) || 0;
  if (days > 0) {
    const cutoff = new Date(Date.now() - days * 864e5).toISOString();
    await db.prepare("DELETE FROM emails WHERE received_at < ?").bind(cutoff).run();
  }
  await db.prepare("DELETE FROM activity WHERE id NOT IN (SELECT id FROM activity ORDER BY id DESC LIMIT 500)").run();
}
__name(cleanupExpired, "cleanupExpired");
var dbReady = null;
function ensureDB(db) {
  if (!dbReady) {
    dbReady = initDB(db).catch((e) => {
      dbReady = null;
      throw e;
    });
  }
  return dbReady;
}
__name(ensureDB, "ensureDB");
async function getSetting(db, key, def) {
  const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first();
  return row ? row.value : def;
}
__name(getSetting, "getSetting");
async function setSetting(db, key, value) {
  await db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").bind(key, value).run();
}
__name(setSetting, "setSetting");
async function logActivity(db, type, detail) {
  await db.prepare("INSERT INTO activity (type, detail, created_at) VALUES (?,?,?)").bind(type, detail, nowISO()).run();
}
__name(logActivity, "logActivity");
async function createSession(db, username) {
  const secret = await getSetting(db, "secret", "");
  const exp = Date.now() + 7 * 24 * 3600 * 1e3;
  const payload = username + "|" + exp;
  const sig = await hmacSign(secret, payload);
  return btoa(payload + "|" + sig);
}
__name(createSession, "createSession");
async function verifySession(db, cookieHeader) {
  if (!cookieHeader) return null;
  const m = cookieHeader.match(/(?:^|;\s*)meamil_session=([^;]+)/);
  if (!m) return null;
  try {
    const raw = atob(m[1]);
    const idx = raw.lastIndexOf("|");
    const sig = raw.slice(idx + 1);
    const payload = raw.slice(0, idx);
    const secret = await getSetting(db, "secret", "");
    const expect = await hmacSign(secret, payload);
    if (sig !== expect) return null;
    const parts = payload.split("|");
    const exp = parseInt(parts[1], 10);
    if (!exp || exp < Date.now()) return null;
    return parts[0];
  } catch (e) {
    return null;
  }
}
__name(verifySession, "verifySession");
function sessionCookie(token) {
  return "meamil_session=" + token + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800";
}
__name(sessionCookie, "sessionCookie");
var CAPTCHA_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
var CAPTCHA_TTL_MS = 5 * 60 * 1e3;
function captchaDataUrl(svg) {
  return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
}
__name(captchaDataUrl, "captchaDataUrl");
function makeCaptchaSvg(code) {
  const w = 132, h = 44;
  let s = '<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h + '" viewBox="0 0 ' + w + " " + h + '">';
  s += '<rect width="100%" height="100%" fill="#eef2f8"/>';
  for (let i = 0; i < 5; i++) {
    s += '<line x1="' + randInt(0, w) + '" y1="' + randInt(0, h) + '" x2="' + randInt(0, w) + '" y2="' + randInt(0, h) + '" stroke="#9db2d6" stroke-width="1" opacity="0.55"/>';
  }
  for (let i = 0; i < 20; i++) {
    s += '<circle cx="' + randInt(0, w) + '" cy="' + randInt(0, h) + '" r="1.5" fill="#7c93c2" opacity="0.7"/>';
  }
  const colors = ["#2f54eb", "#f53f3f", "#00a854", "#d46b08", "#722ed1"];
  const step = w / (code.length + 1);
  for (let i = 0; i < code.length; i++) {
    const x = step * (i + 1);
    const y = h / 2 + randInt(-5, 5);
    const rot = randInt(-24, 24);
    const color = colors[randInt(0, colors.length - 1)];
    s += '<text x="' + x + '" y="' + y + '" font-family="Arial, sans-serif" font-size="' + randInt(26, 32) + '" font-weight="bold" fill="' + color + '" text-anchor="middle" dominant-baseline="central" transform="rotate(' + rot + " " + x + " " + y + ')">' + code[i] + "</text>";
  }
  s += "</svg>";
  return s;
}
__name(makeCaptchaSvg, "makeCaptchaSvg");
async function signCaptcha(secret, codeHash, exp) {
  const payload = codeHash + "|" + exp;
  const sig = await hmacSign(secret, payload);
  return btoa(payload + "|" + sig);
}
__name(signCaptcha, "signCaptcha");
async function verifyCaptcha(secret, token, answer) {
  try {
    const raw = atob(String(token || ""));
    const i = raw.lastIndexOf("|");
    const sig = raw.slice(i + 1);
    const payload = raw.slice(0, i);
    const j = payload.lastIndexOf("|");
    const codeHash = payload.slice(0, j);
    const exp = parseInt(payload.slice(j + 1), 10);
    if (!exp || Date.now() > exp) return false;
    if (await hmacSign(secret, payload) !== sig) return false;
    return await sha256Hex(String(answer || "").trim().toLowerCase()) === codeHash;
  } catch (e) {
    return false;
  }
}
__name(verifyCaptcha, "verifyCaptcha");
var CF_API = "https://api.cloudflare.com/client/v4";
var CF_FREE_PLAN_ID = "0feeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
function maskToken(token) {
  if (!token) return "";
  if (token.length <= 10) return token.slice(0, 2) + "******";
  return token.slice(0, 6) + "******" + token.slice(-4);
}
__name(maskToken, "maskToken");
async function telegramLoginSettings(db) {
  return {
    enabled: await getSetting(db, "tg_login_enabled", "0") === "1",
    bot: await getSetting(db, "tg_login_bot", ""),
    token_masked: maskToken(await getSetting(db, "tg_login_bot_token", "")),
    token_set: !!await getSetting(db, "tg_login_bot_token", "")
  };
}
__name(telegramLoginSettings, "telegramLoginSettings");
function cfErrorHint(msg) {
  const m = String(msg || "");
  if (/account\.zone\.create/i.test(m)) {
    return "Token \u7F3A\u5C11\u300C\u533A\u57DF\u521B\u5EFA\u300D\u6743\u9650\uFF1A\u8BF7\u7F16\u8F91 Token \u6743\u9650\uFF0C\u6DFB\u52A0 \u533A\u57DF\uFF08Zone\uFF09\u2192 \u521B\u5EFA\uFF08Create\uFF09\uFF0C\u533A\u57DF\u8303\u56F4\u9009\u6240\u6709\u533A\u57DF";
  }
  if (/permission|not allowed|authoriz/i.test(m) && /email|routing|rule/i.test(m)) {
    return "Token \u7F3A\u5C11\u300CEmail Routing Rules: Write\u300D\u6743\u9650\uFF1A\u8BF7\u7F16\u8F91 Token \u6743\u9650\uFF0C\u5728 Email & Messaging \u7EC4\u52FE\u4E0A Email Routing Rules \u2192 Write";
  }
  if (/permission|not allowed|authoriz/i.test(m) && /settings|https/i.test(m)) {
    return "Token \u7F3A\u5C11\u300CZone Settings: Edit\u300D\u6743\u9650\uFF1A\u8BF7\u7F16\u8F91 Token \u6743\u9650\uFF0C\u6DFB\u52A0 \u533A\u57DF\uFF08Zone\uFF09\u2192 \u533A\u57DF\u8BBE\u7F6E\uFF08Zone Settings\uFF09\u2192 \u7F16\u8F91\uFF08Edit\uFF09\uFF0C\u7528\u4E8E\u81EA\u52A8\u5F00\u542F\u300C\u59CB\u7EC8\u4F7F\u7528 HTTPS\u300D";
  }
  return m;
}
__name(cfErrorHint, "cfErrorHint");
function nsText(list) {
  return (Array.isArray(list) ? list : []).map((x) => String(x || "").trim()).filter(Boolean).join("\n");
}
__name(nsText, "nsText");
async function cfFetch(token, path, opts) {
  opts = opts || {};
  let res;
  try {
    res = await fetch(CF_API + path, {
      method: opts.method || "GET",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json"
      },
      body: opts.body ? JSON.stringify(opts.body) : void 0
    });
  } catch (e) {
    return { ok: false, status: 0, error: "Cloudflare \u63A5\u53E3\u7F51\u7EDC\u9519\u8BEF\uFF1A" + (e && e.message || "") };
  }
  let data = null;
  try {
    data = await res.json();
  } catch (e) {
  }
  if (!data || data.success !== true) {
    const msg = data && data.errors && data.errors.length && data.errors.map((x) => x.message).join("; ") || "Cloudflare \u63A5\u53E3\u8FD4\u56DE\u5F02\u5E38\uFF08HTTP " + res.status + "\uFF09";
    return { ok: false, status: res.status, error: msg, data };
  }
  return { ok: true, status: res.status, result: data.result, data };
}
__name(cfFetch, "cfFetch");
async function cfVerifyToken(token) {
  const r = await cfFetch(token, "/user/tokens/verify");
  if (r.ok) return r;
  const a = await cfFetch(token, "/accounts");
  if (a.ok && Array.isArray(a.result)) {
    if (a.result.length) {
      const v = await cfFetch(token, "/accounts/" + a.result[0].id + "/tokens/verify");
      if (v.ok) return v;
    }
    return { ok: true, status: 200, result: { status: "active" }, data: null };
  }
  const z = await cfFetch(token, "/zones?per_page=1");
  if (z.ok) return { ok: true, status: 200, result: { status: "active" }, data: null };
  return r;
}
__name(cfVerifyToken, "cfVerifyToken");
async function cfAccountId(db, token) {
  const cached = await getSetting(db, "cf_account_id", "");
  if (cached) return cached;
  const r = await cfFetch(token, "/accounts");
  if (!r.ok || !Array.isArray(r.result) || !r.result.length) return "";
  const id = r.result[0].id || "";
  if (id) await setSetting(db, "cf_account_id", id);
  return id;
}
__name(cfAccountId, "cfAccountId");
async function cfFindZone(token, domain) {
  const r = await cfFetch(token, "/zones?name=" + encodeURIComponent(domain));
  if (!r.ok || !Array.isArray(r.result) || !r.result.length) return null;
  return r.result[0];
}
__name(cfFindZone, "cfFindZone");
async function cfCreateZone(db, token, domain) {
  const accountId = await cfAccountId(db, token);
  const base = { name: domain, type: "full" };
  if (accountId) base.account = { id: accountId };
  let r = await cfFetch(token, "/zones", {
    method: "POST",
    body: Object.assign({ plan: { id: CF_FREE_PLAN_ID } }, base)
  });
  if (!r.ok) r = await cfFetch(token, "/zones", { method: "POST", body: base });
  if (!r.ok) {
    const exist = await cfFindZone(token, domain);
    if (exist) return { ok: true, zone: exist, linked: true };
    return { ok: false, error: r.error };
  }
  return { ok: true, zone: r.result };
}
__name(cfCreateZone, "cfCreateZone");
async function cfZoneStatus(token, zoneId, domain) {
  if (zoneId) {
    const r = await cfFetch(token, "/zones/" + zoneId);
    if (r.ok && r.result) return r.result;
  }
  return cfFindZone(token, domain);
}
__name(cfZoneStatus, "cfZoneStatus");
async function cfGetEmailRouting(token, zoneId) {
  return cfFetch(token, "/zones/" + zoneId + "/email/routing");
}
__name(cfGetEmailRouting, "cfGetEmailRouting");
async function cfSetEmailRouting(token, zoneId, enable) {
  const action = enable ? "enable" : "disable";
  let r = await cfFetch(token, "/zones/" + zoneId + "/email/routing/" + action, { method: "POST" });
  if (!r.ok && (r.status === 404 || r.status === 405)) {
    r = await cfFetch(token, "/zones/" + zoneId + "/email/routing", {
      method: "PATCH",
      body: { enabled: !!enable }
    });
  }
  return r;
}
__name(cfSetEmailRouting, "cfSetEmailRouting");
async function cfSetAlwaysHttps(token, zoneId) {
  return cfFetch(token, "/zones/" + zoneId + "/settings/always_use_https", {
    method: "PATCH",
    body: { value: "on" }
  });
}
__name(cfSetAlwaysHttps, "cfSetAlwaysHttps");
async function ensureAlwaysHttps(db, token, zoneId, rowId) {
  const r = await cfSetAlwaysHttps(token, zoneId);
  if (!r.ok) return false;
  await db.prepare("UPDATE domains SET https_on = 1 WHERE id = ?").bind(rowId).run();
  return true;
}
__name(ensureAlwaysHttps, "ensureAlwaysHttps");
async function cfUpdateCatchAllRule(token, zoneId, workerName) {
  const base = "/zones/" + zoneId + "/email/routing/rules";
  const list = await cfFetch(token, base);
  let ruleId = "";
  let priority = 0;
  let name = "Catch-all";
  if (list.ok && Array.isArray(list.result)) {
    const hit = list.result.find((r) => (r.matchers || []).some((m) => m && m.type === "all")) || list.result.find((r) => /catch/i.test(String(r.id || "") + String(r.name || "")));
    if (hit) {
      ruleId = hit.id || "";
      if (typeof hit.priority === "number") priority = hit.priority;
      if (hit.name) name = hit.name;
    }
  }
  const build = /* @__PURE__ */ __name((value) => ({
    actions: [{ type: "worker", value }],
    matchers: [{ type: "all" }],
    enabled: true,
    priority,
    name
  }), "build");
  let lastErr = "\u89C4\u5219\u914D\u7F6E\u5931\u8D25";
  const attempts = [];
  if (ruleId) attempts.push({ method: "PUT", path: base + "/" + ruleId });
  attempts.push({ method: "PUT", path: base + "/catch_all" });
  attempts.push({ method: "POST", path: base });
  for (const at of attempts) {
    for (const value of [[workerName], workerName]) {
      const r = await cfFetch(token, at.path, { method: at.method, body: build(value) });
      if (r.ok) return r;
      lastErr = r.error;
    }
  }
  return { ok: false, error: lastErr };
}
__name(cfUpdateCatchAllRule, "cfUpdateCatchAllRule");
function normalizeCreatedAt(v) {
  const s = String(v == null ? "" : v).trim();
  if (!s || s === "-") return null;
  const m = s.match(/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(:\d{2})?(\.\d{1,3})?(Z|[+-]\d{2}:?\d{2})?)?$/);
  if (!m) return null;
  const off = m[5] ? m[5].replace(/^([+-]\d{2})(\d{2})$/, "$1:$2") : "Z";
  const iso = m[1] + "T" + (m[2] || "00:00") + (m[3] || ":00") + (m[4] || ".000") + off;
  const t = Date.parse(iso);
  return isNaN(t) ? null : new Date(t).toISOString();
}
__name(normalizeCreatedAt, "normalizeCreatedAt");
function normalizeRuleIds(v) {
  if (!Array.isArray(v)) return null;
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const x of v) {
    const id = parseInt(x, 10);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out.slice(0, 200);
}
__name(normalizeRuleIds, "normalizeRuleIds");
async function genCodesBatch(db, prefixes, seen, deny) {
  const taken = /* @__PURE__ */ new Set();
  const dbTaken = /* @__PURE__ */ new Set();
  const codes = new Array(prefixes.length).fill(null);
  const genOne = /* @__PURE__ */ __name(function(pre) {
    const p = String(pre || "").trim().slice(0, QUERY_CODE_LEN);
    const fixed = p.length >= QUERY_CODE_LEN;
    for (let attempt = 0; attempt < 30; attempt++) {
      const cand = fixed ? p : p + randCode(QUERY_CODE_LEN - p.length);
      if (seen && seen.has(cand) || taken.has(cand) || deny && deny.has(cand) || dbTaken.has(cand)) {
        if (fixed) return null;
        continue;
      }
      return cand;
    }
    return null;
  }, "genOne");
  for (let i = 0; i < prefixes.length; i++) {
    const c = genOne(prefixes[i]);
    codes[i] = c;
    if (c) taken.add(c);
  }
  for (let round = 0; round < 5; round++) {
    const vals = codes.filter(Boolean);
    if (!vals.length) break;
    const dup = /* @__PURE__ */ new Set();
    await runInChunks(db, vals, (n) => "SELECT query_code FROM mailboxes WHERE query_code IN (" + inPh(n) + ")", (row) => dup.add(row.query_code));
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
__name(genCodesBatch, "genCodesBatch");
async function bindRulesBulk(db, addrs, ruleIds) {
  if (!ruleIds || !ruleIds.length || !addrs.length) return;
  const valid = /* @__PURE__ */ new Set();
  await runInChunks(db, ruleIds, (n) => "SELECT id FROM rules WHERE id IN (" + inPh(n) + ")", (row) => valid.add(row.id));
  const use = ruleIds.filter((rid) => valid.has(rid));
  if (!use.length) return;
  const idMap = /* @__PURE__ */ new Map();
  await runInChunks(db, addrs, (n) => "SELECT id, address FROM mailboxes WHERE address IN (" + inPh(n) + ")", (row) => idMap.set(row.address, row.id));
  const pairs = [];
  for (const a of addrs) {
    const id = idMap.get(a);
    if (!id) continue;
    for (const rid of use) pairs.push([id, rid]);
  }
  if (pairs.length) {
    await db.batch(pairs.map(([mid, rid]) => db.prepare("INSERT OR IGNORE INTO mailbox_rules (mailbox_id, rule_id) VALUES (?, ?)").bind(mid, rid)));
  }
}
__name(bindRulesBulk, "bindRulesBulk");
async function setMailboxRules(db, mailboxId, ruleIds) {
  await db.prepare("DELETE FROM mailbox_rules WHERE mailbox_id = ?").bind(mailboxId).run();
  if (!ruleIds || !ruleIds.length) return;
  const valid = /* @__PURE__ */ new Set();
  await runInChunks(db, ruleIds, (n) => "SELECT id FROM rules WHERE id IN (" + inPh(n) + ")", (row) => valid.add(row.id));
  const rows = ruleIds.filter((rid) => valid.has(rid));
  if (rows.length) {
    await db.batch(rows.map((rid) => db.prepare("INSERT OR IGNORE INTO mailbox_rules (mailbox_id, rule_id) VALUES (?, ?)").bind(mailboxId, rid)));
  }
}
__name(setMailboxRules, "setMailboxRules");
var IN_CHUNK = 90;
var inPh = /* @__PURE__ */ __name((n) => Array(n).fill("?").join(","), "inPh");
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
__name(runInChunks, "runInChunks");
async function attachMailboxRules(db, items) {
  if (!items.length) return;
  const map = {};
  await runInChunks(
    db,
    items.map((x) => x.id),
    (n) => "SELECT mr.mailbox_id AS mid, r.id AS rid, r.name AS name FROM mailbox_rules mr JOIN rules r ON r.id = mr.rule_id WHERE mr.mailbox_id IN (" + inPh(n) + ") ORDER BY r.id ASC",
    (row) => {
      if (!map[row.mid]) map[row.mid] = [];
      map[row.mid].push({ id: row.rid, name: row.name });
    }
  );
  for (const it of items) it.rules = map[it.id] || [];
}
__name(attachMailboxRules, "attachMailboxRules");
async function addMailboxesBatch(db, body) {
  const items = Array.isArray(body.items) ? body.items.slice(0, 500) : [];
  if (!items.length) return json({ error: "\u6CA1\u6709\u53EF\u6DFB\u52A0\u7684\u90AE\u7BB1" }, 400);
  const slots = [];
  const seenAddr = /* @__PURE__ */ new Set();
  const seenCode = /* @__PURE__ */ new Set();
  let added = 0;
  let skipped = 0;
  const batchRuleIds = normalizeRuleIds(body.rule_ids);
  const fallbackStatus = body.status === 0 ? 0 : 1;
  const domNeed = /* @__PURE__ */ new Set();
  const addrNeed = /* @__PURE__ */ new Set();
  const customCodes = /* @__PURE__ */ new Set();
  for (const it of items) {
    const address = String(it.address || "").toLowerCase().trim();
    if (/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(address)) {
      addrNeed.add(address);
      domNeed.add(address.split("@")[1]);
    }
    const wantCode = String(it.query_code || "").trim();
    if (wantCode && /^[A-Za-z0-9_-]{4,32}$/.test(wantCode) && !RESERVED_CODES.has(wantCode.toLowerCase())) customCodes.add(wantCode);
  }
  const domOk = /* @__PURE__ */ new Set();
  await runInChunks(db, [...domNeed], (n) => "SELECT domain FROM domains WHERE domain IN (" + inPh(n) + ")", (row) => domOk.add(row.domain));
  const addrExists = /* @__PURE__ */ new Set();
  await runInChunks(db, [...addrNeed], (n) => "SELECT address FROM mailboxes WHERE address IN (" + inPh(n) + ")", (row) => addrExists.add(row.address));
  const codeTaken = /* @__PURE__ */ new Set();
  await runInChunks(db, [...customCodes], (n) => "SELECT query_code FROM mailboxes WHERE query_code IN (" + inPh(n) + ")", (row) => codeTaken.add(row.query_code));
  const genIdx = [];
  for (const it of items) {
    const line = String(it.line || it.address || "");
    const address = String(it.address || "").toLowerCase().trim();
    const wantCode = String(it.query_code || "").trim();
    const fail = /* @__PURE__ */ __name((error) => slots.push({ line, address, out: { line, address, ok: false, error } }), "fail");
    if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(address)) {
      fail("\u90AE\u7BB1\u5730\u5740\u683C\u5F0F\u4E0D\u6B63\u786E");
      continue;
    }
    const domain = address.split("@")[1];
    if (!domOk.has(domain)) {
      fail("\u57DF\u540D " + domain + " \u5C1A\u672A\u6DFB\u52A0\uFF0C\u8BF7\u5148\u5728\u300C\u57DF\u540D\u7BA1\u7406\u300D\u4E2D\u6DFB\u52A0");
      continue;
    }
    if (seenAddr.has(address)) {
      fail("\u4E0E\u672C\u6279\u6B21\u524D\u9762\u7684\u884C\u91CD\u590D");
      continue;
    }
    seenAddr.add(address);
    if (addrExists.has(address)) {
      skipped++;
      slots.push({ line, address, out: { line, address, ok: false, skipped: true, error: "\u90AE\u7BB1\u5DF2\u5B58\u5728\uFF0C\u8DF3\u8FC7" } });
      continue;
    }
    let code = "";
    if (wantCode) {
      if (!/^[A-Za-z0-9_-]{4,32}$/.test(wantCode)) {
        fail("\u67E5\u8BE2\u7801\u53EA\u80FD\u662F\u5B57\u6BCD/\u6570\u5B57/_/-\uFF0C4-32 \u4F4D");
        continue;
      }
      if (RESERVED_CODES.has(wantCode.toLowerCase())) {
        fail("\u67E5\u8BE2\u7801\u4E0E\u7CFB\u7EDF\u4FDD\u7559\u8DEF\u5F84\u51B2\u7A81\uFF0C\u8BF7\u6362\u4E00\u4E2A");
        continue;
      }
      if (seenCode.has(wantCode)) {
        fail("\u67E5\u8BE2\u7801\u4E0E\u672C\u6279\u6B21\u524D\u9762\u7684\u884C\u91CD\u590D");
        continue;
      }
      if (codeTaken.has(wantCode)) {
        fail("\u67E5\u8BE2\u7801\u5DF2\u88AB\u5360\u7528");
        continue;
      }
      code = wantCode;
    }
    seenCode.add(wantCode || "");
    if (!code) genIdx.push(slots.length);
    seenCode.add(code);
    const st = it.status === 0 || it.status === 1 || it.status === "0" || it.status === "1" ? Number(it.status) ? 1 : 0 : fallbackStatus;
    const rids = it.rule_ids !== void 0 ? normalizeRuleIds(it.rule_ids) || [] : batchRuleIds || [];
    const createdAt = normalizeCreatedAt(it.created_at) || nowISO();
    slots.push({ line, address, code: code || null, status: st, ruleIds: rids, createdAt });
  }
  if (genIdx.length) {
    const codes = await genCodesBatch(db, genIdx.map(() => ""), seenCode, customCodes);
    for (let k = 0; k < genIdx.length; k++) {
      const slot = slots[genIdx[k]];
      if (!codes[k]) {
        slot.out = { line: slot.line, address: slot.address, ok: false, error: "\u67E5\u8BE2\u7801\u751F\u6210\u5931\u8D25\uFF0C\u8BF7\u91CD\u8BD5" };
      } else {
        slot.code = codes[k];
        seenCode.add(codes[k]);
      }
    }
  }
  const pending = slots.filter((s) => !s.out && s.code);
  if (pending.length) {
    await db.batch(pending.map((s) => db.prepare("INSERT INTO mailboxes (address, status, created_at, query_code) VALUES (?,?,?,?)").bind(s.address, s.status, s.createdAt, s.code)));
    const byRules = /* @__PURE__ */ new Map();
    for (const s of pending) {
      if (!s.ruleIds || !s.ruleIds.length) continue;
      const key = s.ruleIds.slice().sort((a, b) => a - b).join(",");
      let g = byRules.get(key);
      if (!g) {
        g = { ids: s.ruleIds, addrs: [] };
        byRules.set(key, g);
      }
      g.addrs.push(s.address);
    }
    for (const g of byRules.values()) await bindRulesBulk(db, g.addrs, g.ids);
    added = pending.length;
  }
  const results = slots.map((s) => s.out || { line: s.line, address: s.address, ok: true, code: s.code });
  await logActivity(db, "mailbox", "\u6279\u91CF\u6DFB\u52A0\u90AE\u7BB1 " + added + " \u4E2A");
  return json({ ok: true, added, skipped, total: items.length, results });
}
__name(addMailboxesBatch, "addMailboxesBatch");
async function generateRandomMailboxes(db, body) {
  const domains = Array.isArray(body.domains) ? [...new Set(body.domains.map((d) => String(d || "").toLowerCase().trim()).filter(Boolean))] : [];
  if (!domains.length) return json({ error: "\u8BF7\u81F3\u5C11\u9009\u62E9\u4E00\u4E2A\u57DF\u540D" }, 400);
  if (domains.length > 50) return json({ error: "\u4E00\u6B21\u6700\u591A\u9009\u62E9 50 \u4E2A\u57DF\u540D" }, 400);
  const lenMin = Math.min(64, Math.max(1, parseInt(body.prefixLenMin != null ? body.prefixLenMin : body.prefixLen, 10) || 10));
  const rawMax = body.prefixLenMax;
  let lenMax = rawMax == null || rawMax === "" ? NaN : parseInt(rawMax, 10);
  lenMax = isNaN(lenMax) ? lenMin : Math.min(64, Math.max(1, lenMax));
  if (lenMax < lenMin) return json({ error: "\u90AE\u7BB1\u524D\u7F00\u4F4D\u6570\u8303\u56F4\u65E0\u6548\uFF1A\u6700\u957F\u4F4D\u6570\u4E0D\u80FD\u5C0F\u4E8E\u6700\u77ED\u4F4D\u6570" }, 400);
  const PREFIX_TYPES = ["mixed", "letters", "digits", "letters-digits", "digits-letters"];
  const prefixType = PREFIX_TYPES.indexOf(String(body.prefixType || "")) >= 0 ? String(body.prefixType) : "mixed";
  const domainMode = String(body.domainMode || "") === "random" ? "random" : "round";
  const count = parseInt(body.count, 10);
  if (!count || count < 1 || count > 500) return json({ error: "\u751F\u6210\u6570\u91CF\u9700\u5728 1-500 \u4E4B\u95F4" }, 400);
  const codePrefix = String(body.codePrefix || "").trim();
  if (codePrefix && !/^[A-Za-z0-9_-]{1,20}$/.test(codePrefix)) {
    return json({ error: "\u67E5\u8BE2\u7801\u524D\u7F00\u53EA\u80FD\u662F\u5B57\u6BCD/\u6570\u5B57/_/-\uFF0C\u6700\u957F 20 \u4F4D" }, 400);
  }
  const status = body.status === 0 ? 0 : 1;
  const domOk = /* @__PURE__ */ new Set();
  await runInChunks(db, domains, (n) => "SELECT domain FROM domains WHERE domain IN (" + inPh(n) + ")", (row) => domOk.add(row.domain));
  const domList = domains.filter((d) => domOk.has(d));
  if (!domList.length) return json({ error: "\u6240\u9009\u57DF\u540D\u5747\u672A\u6DFB\u52A0\uFF0C\u8BF7\u5148\u5728\u300C\u57DF\u540D\u7BA1\u7406\u300D\u4E2D\u6DFB\u52A0" }, 400);
  const results = [];
  const seenAddr = /* @__PURE__ */ new Set();
  const seenCode = /* @__PURE__ */ new Set();
  const ruleIds = normalizeRuleIds(body.rule_ids);
  let added = 0;
  let skipped = 0;
  const addresses = new Array(count).fill(null);
  const dbKnown = /* @__PURE__ */ new Set();
  const genAddrOne = /* @__PURE__ */ __name((i) => {
    const domain = domainMode === "random" ? domList[randInt(0, domList.length - 1)] : domList[i % domList.length];
    for (let a = 0; a < 30; a++) {
      const cand = randLocalPart(prefixType, randInt(lenMin, lenMax)) + "@" + domain;
      if (seenAddr.has(cand) || dbKnown.has(cand)) continue;
      return cand;
    }
    return null;
  }, "genAddrOne");
  for (let i = 0; i < count; i++) {
    const cand = genAddrOne(i);
    addresses[i] = cand;
    if (cand) seenAddr.add(cand);
  }
  for (let round = 0; round < 30; round++) {
    const vals = addresses.filter(Boolean);
    if (!vals.length) break;
    const dup = /* @__PURE__ */ new Set();
    await runInChunks(db, vals, (n) => "SELECT address FROM mailboxes WHERE address IN (" + inPh(n) + ")", (row) => dup.add(row.address));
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
  const codes = await genCodesBatch(db, new Array(count).fill(codePrefix), seenCode);
  const pending = [];
  for (let i = 0; i < count; i++) {
    const address = addresses[i];
    if (!address) {
      skipped++;
      results.push({ address: "", ok: false, skipped: true, error: "\u968F\u673A\u5730\u5740\u91CD\u53F7\uFF0C\u8DF3\u8FC7\uFF08\u53EF\u589E\u5927\u90AE\u7BB1\u524D\u7F00\u4F4D\u6570\uFF09" });
      continue;
    }
    const code = codes[i];
    if (!code) {
      skipped++;
      results.push({
        address,
        ok: false,
        skipped: true,
        error: codePrefix.length >= QUERY_CODE_LEN ? "\u67E5\u8BE2\u7801 " + codePrefix + " \u5DF2\u88AB\u5360\u7528" : "\u67E5\u8BE2\u7801\u751F\u6210\u5931\u8D25"
      });
      continue;
    }
    seenCode.add(code);
    pending.push({ address, code });
    results.push({ address, ok: true, code });
    added++;
  }
  if (pending.length) {
    await db.batch(pending.map((p) => db.prepare("INSERT INTO mailboxes (address, status, created_at, query_code) VALUES (?,?,?,?)").bind(p.address, status, nowISO(), p.code)));
    if (ruleIds) await bindRulesBulk(db, pending.map((p) => p.address), ruleIds);
  }
  await logActivity(
    db,
    "mailbox",
    "\u968F\u673A\u751F\u6210\u90AE\u7BB1 " + added + " \u4E2A" + (codePrefix ? "\uFF08\u67E5\u8BE2\u7801\u524D\u7F00 " + codePrefix + "\uFF09" : "") + (ruleIds ? "\uFF0C\u6BCF\u4E2A\u7ED1\u5B9A " + ruleIds.length + " \u6761\u89C4\u5219" : "")
  );
  return json({ ok: true, added, skipped, total: count, results });
}
__name(generateRandomMailboxes, "generateRandomMailboxes");
function normalizeBlockList(v) {
  let arr = v;
  if (typeof arr === "string") {
    try {
      arr = JSON.parse(arr);
    } catch (e) {
      arr = [];
    }
  }
  if (!Array.isArray(arr)) arr = [];
  const out = [];
  for (const it of arr) {
    const start = String(it && it.start || "").trim();
    const end = String(it && it.end || "").trim();
    if (!start && !end) continue;
    out.push({ start, end });
    if (out.length >= 50) break;
  }
  return JSON.stringify(out);
}
__name(normalizeBlockList, "normalizeBlockList");
function normalizeRule(input, base, opts) {
  const requireName = !opts || opts.requireName !== false;
  const pick = /* @__PURE__ */ __name((k, d) => input[k] !== void 0 ? String(input[k] ?? "") : base ? String(base[k] ?? "") : d, "pick");
  const name = pick("name", "").trim();
  const sender = pick("sender", "").trim();
  const recipient = pick("recipient", "").trim();
  const body = pick("body", "").trim();
  const subject = pick("subject", "").trim();
  let mt = pick("match_type", base ? base.match_type : "contains").trim();
  mt = mt === "equal" || mt === "\u7B49\u503C" ? "equal" : "contains";
  const status = input.status !== void 0 ? input.status ? 1 : 0 : base ? base.status ? 1 : 0 : 1;
  const pickInt = /* @__PURE__ */ __name((k, d, lo, hi) => {
    let v = input[k] !== void 0 ? parseInt(input[k], 10) : base ? parseInt(base[k], 10) : NaN;
    if (!Number.isFinite(v)) v = d;
    return Math.max(lo, Math.min(hi, v));
  }, "pickInt");
  const search_scope = pickInt("search_scope", 5, 1, 1e3);
  const show_count = pickInt("show_count", 1, 1, 1e3);
  let sm = pick("show_mode", base ? base.show_mode : "text").trim().toLowerCase();
  const show_mode = sm === "html" ? "html" : "text";
  const blockRaw = input.block_list !== void 0 ? input.block_list : base ? base.block_list : void 0;
  const block_list = normalizeBlockList(blockRaw === void 0 ? "[]" : blockRaw);
  const show_chars = pickInt("show_chars", 500, 1, 1e5);
  if (requireName && !name) return { error: "\u89C4\u5219\u540D\u79F0\u4E0D\u80FD\u4E3A\u7A7A" };
  if (!sender && !recipient && !subject && !body) return { error: "\u53D1\u4EF6\u4EBA\u3001\u6536\u4EF6\u4EBA\u3001\u4E3B\u9898\u3001\u6B63\u6587\u81F3\u5C11\u586B\u5199\u4E00\u9879" };
  return { name, sender, recipient, subject, body, match_type: mt, status, search_scope, show_count, show_mode, block_list, show_chars };
}
__name(normalizeRule, "normalizeRule");
async function addRulesBatch(db, items) {
  const results = [];
  let added = 0, skipped = 0;
  const seen = /* @__PURE__ */ new Set();
  for (const raw of items) {
    const line = raw && raw.line ? String(raw.line) : "";
    const r = normalizeRule(raw || {});
    if (r.error) {
      results.push({ line, ok: false, error: r.error });
      continue;
    }
    if (seen.has(r.name)) {
      skipped++;
      results.push({ line, ok: false, skipped: true, error: "\u4E0E\u672C\u6279\u6B21\u524D\u9762\u7684\u89C4\u5219\u91CD\u540D" });
      continue;
    }
    const dup = await db.prepare("SELECT id FROM rules WHERE name = ?").bind(r.name).first();
    if (dup) {
      skipped++;
      results.push({ line, ok: false, skipped: true, error: "\u89C4\u5219\u540D\u79F0\u5DF2\u5B58\u5728" });
      continue;
    }
    seen.add(r.name);
    await db.prepare("INSERT INTO rules (name, sender, recipient, subject, body, match_type, status, created_at, search_scope, show_count, show_mode, block_list, show_chars) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)").bind(r.name, r.sender, r.recipient, r.subject, r.body, r.match_type, r.status, nowISO(), r.search_scope, r.show_count, r.show_mode, r.block_list, r.show_chars).run();
    added++;
    results.push({ line, ok: true });
  }
  await logActivity(db, "rule", "\u6279\u91CF\u6DFB\u52A0\u89C4\u5219 " + added + " \u4E2A");
  return json({ ok: true, added, skipped, total: items.length, results });
}
__name(addRulesBatch, "addRulesBatch");
async function handleApi(request, env, url) {
  const db = env.db;
  const method = request.method;
  const path = url.pathname;
  if (path === "/api/captcha" && method === "GET") {
    const tgLoginOn = await getSetting(db, "tg_login_enabled", "0") === "1";
    const enabled = await getSetting(db, "captcha", "1") !== "0";
    if (!enabled) return json({ enabled: false, telegramLogin: tgLoginOn });
    const code = randStr(4, CAPTCHA_CHARS);
    const secret = await getSetting(db, "secret", "");
    const exp = Date.now() + CAPTCHA_TTL_MS;
    const codeHash = await sha256Hex(code.toLowerCase());
    const token = await signCaptcha(secret, codeHash, exp);
    return json({ enabled: true, token, image: captchaDataUrl(makeCaptchaSvg(code)), telegramLogin: tgLoginOn });
  }
  if (path === "/api/login" && method === "POST") {
    const body = await readBody(request);
    const captchaOn = await getSetting(db, "captcha", "1") !== "0";
    if (captchaOn) {
      const secret = await getSetting(db, "secret", "");
      const okCaptcha = await verifyCaptcha(secret, String(body.captchaToken || ""), String(body.captcha || ""));
      if (!okCaptcha) {
        await logActivity(db, "auth", "\u767B\u5F55\u5931\u8D25\uFF1A\u9A8C\u8BC1\u7801\u9519\u8BEF");
        return json({ error: "\u9A8C\u8BC1\u7801\u9519\u8BEF\u6216\u5DF2\u8FC7\u671F\uFF0C\u8BF7\u70B9\u51FB\u56FE\u7247\u5237\u65B0\u540E\u91CD\u8BD5" }, 400);
      }
    }
    const user = await getSetting(db, "username", "admin");
    const passHash = await getSetting(db, "password", "");
    const inputHash = await sha256Hex(String(body.password || ""));
    if (String(body.username || "") !== user || inputHash !== passHash) {
      await logActivity(db, "auth", "\u767B\u5F55\u5931\u8D25\uFF1A\u8D26\u53F7 " + String(body.username || "").slice(0, 32));
      return json({ error: "\u7528\u6237\u540D\u6216\u5BC6\u7801\u9519\u8BEF" }, 401);
    }
    const token = await createSession(db, user);
    await logActivity(db, "auth", "\u7BA1\u7406\u5458\u767B\u5F55\u6210\u529F");
    return json({ ok: true, token, cookie: sessionCookie(token) }, 200, { "set-cookie": sessionCookie(token) });
  }
  const sessionUser = await verifySession(db, request.headers.get("cookie") || "");
  if (path === "/api/me") {
    if (!sessionUser) return json({ error: "\u672A\u767B\u5F55" }, 401);
    return json({
      ok: true,
      user: sessionUser,
      cfg: {
        mailTime: await getSetting(db, "mailTime", "original")
      }
    });
  }
  if (!sessionUser) return json({ error: "\u672A\u767B\u5F55" }, 401);
  if (path === "/api/logout" && method === "POST") {
    await logActivity(db, "auth", "\u7BA1\u7406\u5458\u9000\u51FA\u767B\u5F55");
    return json({ ok: true }, 200, { "set-cookie": "meamil_session=; Path=/; Max-Age=0" });
  }
  if (path === "/api/dashboard" && method === "GET") {
    const total = (await db.prepare("SELECT COUNT(*) AS c FROM emails").first()).c;
    const mbCount = (await db.prepare("SELECT COUNT(*) AS c FROM mailboxes").first()).c;
    const domCount = (await db.prepare("SELECT COUNT(*) AS c FROM domains").first()).c;
    const tz = await getSetting(db, "mailTime", "original");
    const todayStart = dayStartISO(0, tz);
    const yesterdayStart = dayStartISO(1, tz);
    const today = (await db.prepare("SELECT COUNT(*) AS c FROM emails WHERE received_at >= ?").bind(todayStart).first()).c;
    const yesterday = (await db.prepare("SELECT COUNT(*) AS c FROM emails WHERE received_at >= ? AND received_at < ?").bind(yesterdayStart, todayStart).first()).c;
    const daily = [];
    for (let i = 6; i >= 0; i--) {
      const s = dayStartISO(i, tz);
      const e = dayStartISO(i - 1, tz);
      const c = (await db.prepare("SELECT COUNT(*) AS c FROM emails WHERE received_at >= ? AND received_at < ?").bind(s, e).first()).c;
      daily.push({ label: s.slice(5, 10), count: c });
    }
    const week = daily.reduce((a, b) => a + b.count, 0);
    const recent = (await db.prepare("SELECT type, detail, created_at FROM activity ORDER BY id DESC LIMIT 8").all()).results || [];
    return json({ total, mailboxes: mbCount, domains: domCount, today, yesterday, week, daily, recent });
  }
  if (path === "/api/mailboxes" && method === "GET") {
    const q = (url.searchParams.get("q") || "").toLowerCase().trim();
    const status = url.searchParams.get("status");
    let sql = "SELECT m.id, m.address, m.query_code, m.status, m.created_at, (SELECT COUNT(*) FROM emails e WHERE e.to_addr = m.address) AS cnt FROM mailboxes m WHERE 1=1";
    const binds = [];
    if (q) {
      sql += " AND (LOWER(m.address) LIKE ? OR LOWER(m.query_code) LIKE ? OR EXISTS (SELECT 1 FROM mailbox_rules mr JOIN rules r ON r.id = mr.rule_id WHERE mr.mailbox_id = m.id AND LOWER(r.name) LIKE ?))";
      const like = "%" + q + "%";
      binds.push(like, like, like);
    }
    if (status === "1" || status === "0") {
      sql += " AND m.status = ?";
      binds.push(parseInt(status, 10));
    }
    sql += " ORDER BY m.id DESC";
    const items = (await db.prepare(sql).bind(...binds).all()).results || [];
    await attachMailboxRules(db, items);
    return json({ items });
  }
  if (path === "/api/mailboxes" && method === "POST") {
    const body = await readBody(request);
    if (Array.isArray(body.items)) return addMailboxesBatch(db, body);
    const address = String(body.address || "").toLowerCase().trim();
    if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(address)) return json({ error: "\u90AE\u7BB1\u5730\u5740\u683C\u5F0F\u4E0D\u6B63\u786E" }, 400);
    const domain = address.split("@")[1];
    const dom = await db.prepare("SELECT id FROM domains WHERE domain = ?").bind(domain).first();
    if (!dom) return json({ error: "\u57DF\u540D " + domain + " \u5C1A\u672A\u6DFB\u52A0\uFF0C\u8BF7\u5148\u5728\u300C\u57DF\u540D\u7BA1\u7406\u300D\u4E2D\u6DFB\u52A0\u57DF\u540D" }, 400);
    const exists = await db.prepare("SELECT id, query_code FROM mailboxes WHERE address = ?").bind(address).first();
    if (exists) return json({ error: "\u8BE5\u90AE\u7BB1\u5DF2\u5B58\u5728" }, 400);
    let code = String(body.query_code || "").trim();
    if (code && !/^[A-Za-z0-9_-]{4,32}$/.test(code)) return json({ error: "\u67E5\u8BE2\u7801\u53EA\u80FD\u662F\u5B57\u6BCD/\u6570\u5B57/_/-\uFF0C4-32 \u4F4D" }, 400);
    if (code && RESERVED_CODES.has(code.toLowerCase())) return json({ error: "\u67E5\u8BE2\u7801\u4E0E\u7CFB\u7EDF\u4FDD\u7559\u8DEF\u5F84\u51B2\u7A81\uFF0C\u8BF7\u6362\u4E00\u4E2A" }, 400);
    if (code) {
      if (await codeConflict(db, code, 0)) return json({ error: "\u67E5\u8BE2\u7801\u5DF2\u88AB\u5360\u7528" }, 400);
    } else {
      code = await genQueryCode(db);
      if (!code) return json({ error: "\u67E5\u8BE2\u7801\u751F\u6210\u5931\u8D25\uFF0C\u8BF7\u91CD\u8BD5" }, 500);
    }
    await db.prepare("INSERT INTO mailboxes (address, status, created_at, query_code) VALUES (?,?,?,?)").bind(address, body.status === 0 ? 0 : 1, nowISO(), code).run();
    const newMb = await db.prepare("SELECT id FROM mailboxes WHERE address = ?").bind(address).first();
    const newRuleIds = normalizeRuleIds(body.rule_ids);
    if (newMb && newRuleIds) await setMailboxRules(db, newMb.id, newRuleIds);
    await logActivity(db, "mailbox", "\u65B0\u589E\u90AE\u7BB1 " + address + "\uFF08\u67E5\u8BE2\u7801 " + code + "\uFF09");
    return json({ ok: true, code });
  }
  if (path === "/api/mailboxes/random-generate" && method === "POST") {
    const body = await readBody(request);
    return generateRandomMailboxes(db, body);
  }
  if (path.startsWith("/api/mailboxes/") && method === "PUT") {
    const id = parseInt(path.split("/")[3], 10);
    const body = await readBody(request);
    const mb = await db.prepare("SELECT * FROM mailboxes WHERE id = ?").bind(id).first();
    if (!mb) return json({ error: "\u90AE\u7BB1\u4E0D\u5B58\u5728" }, 404);
    if (body.address !== void 0) {
      const address = String(body.address).toLowerCase().trim();
      if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(address)) return json({ error: "\u90AE\u7BB1\u5730\u5740\u683C\u5F0F\u4E0D\u6B63\u786E" }, 400);
      const dup = await db.prepare("SELECT id FROM mailboxes WHERE address = ? AND id != ?").bind(address, id).first();
      if (dup) return json({ error: "\u8BE5\u90AE\u7BB1\u5DF2\u5B58\u5728" }, 400);
      await db.prepare("UPDATE mailboxes SET address = ? WHERE id = ?").bind(address, id).run();
      await logActivity(db, "mailbox", "\u4FEE\u6539\u90AE\u7BB1 " + mb.address + " \u2192 " + address);
    }
    if (body.status !== void 0) {
      const st = body.status ? 1 : 0;
      await db.prepare("UPDATE mailboxes SET status = ? WHERE id = ?").bind(st, id).run();
      await logActivity(db, "mailbox", (st ? "\u542F\u7528" : "\u505C\u7528") + "\u90AE\u7BB1 " + mb.address);
    }
    if (body.query_code !== void 0) {
      const code = String(body.query_code || "").trim();
      if (code && !/^[A-Za-z0-9_-]{4,32}$/.test(code)) return json({ error: "\u67E5\u8BE2\u7801\u53EA\u80FD\u662F\u5B57\u6BCD/\u6570\u5B57/_/-\uFF0C4-32 \u4F4D" }, 400);
      if (code && RESERVED_CODES.has(code.toLowerCase())) return json({ error: "\u67E5\u8BE2\u7801\u4E0E\u7CFB\u7EDF\u4FDD\u7559\u8DEF\u5F84\u51B2\u7A81\uFF0C\u8BF7\u6362\u4E00\u4E2A" }, 400);
      if (code && await codeConflict(db, code, id)) return json({ error: "\u67E5\u8BE2\u7801\u5DF2\u88AB\u5360\u7528" }, 400);
      await db.prepare("UPDATE mailboxes SET query_code = ? WHERE id = ?").bind(code || null, id).run();
      await logActivity(db, "mailbox", "\u4FEE\u6539\u90AE\u7BB1 " + mb.address + " \u67E5\u8BE2\u7801 \u2192 " + (code || "\u65E0"));
    }
    const putRuleIds = normalizeRuleIds(body.rule_ids);
    if (putRuleIds) await setMailboxRules(db, id, putRuleIds);
    return json({ ok: true });
  }
  if (path === "/api/mailboxes" && method === "DELETE") {
    const body = await readBody(request);
    const ids = Array.isArray(body.ids) ? body.ids.map((x) => parseInt(x, 10)).filter(Boolean) : [];
    if (!ids.length) return json({ error: "\u8BF7\u9009\u62E9\u8981\u64CD\u4F5C\u7684\u90AE\u7BB1" }, 400);
    for (const id of ids) {
      const mb = await db.prepare("SELECT address FROM mailboxes WHERE id = ?").bind(id).first();
      if (mb) await logActivity(db, "mailbox", "\u5220\u9664\u90AE\u7BB1 " + mb.address);
    }
    await runInChunks(db, ids, (n) => "DELETE FROM mailbox_rules WHERE mailbox_id IN (" + inPh(n) + ")");
    await runInChunks(db, ids, (n) => "DELETE FROM mailboxes WHERE id IN (" + inPh(n) + ")");
    return json({ ok: true });
  }
  if (path === "/api/rules" && method === "GET") {
    const q = (url.searchParams.get("q") || "").toLowerCase().trim();
    let sql = "SELECT id, name, sender, recipient, subject, body, match_type, status, created_at, search_scope, show_count, show_mode, block_list, show_chars FROM rules WHERE 1=1";
    const binds = [];
    if (q) {
      sql += " AND (LOWER(name) LIKE ? OR LOWER(sender) LIKE ? OR LOWER(recipient) LIKE ? OR LOWER(body) LIKE ? OR LOWER(subject) LIKE ?)";
      const like = "%" + q + "%";
      binds.push(like, like, like, like, like);
    }
    sql += " ORDER BY id DESC";
    const items = (await db.prepare(sql).bind(...binds).all()).results || [];
    return json({ items });
  }
  if (path === "/api/rules" && method === "POST") {
    const body = await readBody(request);
    if (Array.isArray(body.items)) return addRulesBatch(db, body.items);
    const r = normalizeRule(body);
    if (r.error) return json({ error: r.error }, 400);
    const dup = await db.prepare("SELECT id FROM rules WHERE name = ?").bind(r.name).first();
    if (dup) return json({ error: "\u89C4\u5219\u540D\u79F0\u5DF2\u5B58\u5728" }, 400);
    await db.prepare("INSERT INTO rules (name, sender, recipient, subject, body, match_type, status, created_at, search_scope, show_count, show_mode, block_list, show_chars) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)").bind(r.name, r.sender, r.recipient, r.subject, r.body, r.match_type, r.status, nowISO(), r.search_scope, r.show_count, r.show_mode, r.block_list, r.show_chars).run();
    await logActivity(db, "rule", "\u65B0\u589E\u89C4\u5219 " + r.name);
    return json({ ok: true });
  }
  if (path.startsWith("/api/rules/") && method === "PUT") {
    const id = parseInt(path.split("/")[3], 10);
    const body = await readBody(request);
    const old = await db.prepare("SELECT * FROM rules WHERE id = ?").bind(id).first();
    if (!old) return json({ error: "\u89C4\u5219\u4E0D\u5B58\u5728" }, 404);
    if (body.status !== void 0 && body.name === void 0 && body.sender === void 0 && body.recipient === void 0 && body.body === void 0 && body.subject === void 0 && body.match_type === void 0 && body.search_scope === void 0 && body.show_count === void 0 && body.show_mode === void 0 && body.block_list === void 0 && body.show_chars === void 0) {
      const st = body.status ? 1 : 0;
      await db.prepare("UPDATE rules SET status = ? WHERE id = ?").bind(st, id).run();
      await logActivity(db, "rule", (st ? "\u542F\u7528" : "\u505C\u7528") + "\u89C4\u5219 " + old.name);
      return json({ ok: true });
    }
    const r = normalizeRule(body, old);
    if (r.error) return json({ error: r.error }, 400);
    const dup = await db.prepare("SELECT id FROM rules WHERE name = ? AND id != ?").bind(r.name, id).first();
    if (dup) return json({ error: "\u89C4\u5219\u540D\u79F0\u5DF2\u5B58\u5728" }, 400);
    await db.prepare("UPDATE rules SET name = ?, sender = ?, recipient = ?, subject = ?, body = ?, match_type = ?, status = ?, search_scope = ?, show_count = ?, show_mode = ?, block_list = ?, show_chars = ? WHERE id = ?").bind(r.name, r.sender, r.recipient, r.subject, r.body, r.match_type, r.status, r.search_scope, r.show_count, r.show_mode, r.block_list, r.show_chars, id).run();
    await logActivity(db, "rule", "\u4FEE\u6539\u89C4\u5219 " + r.name);
    return json({ ok: true });
  }
  if (path === "/api/rules" && method === "DELETE") {
    const body = await readBody(request);
    const ids = Array.isArray(body.ids) ? body.ids.map((x) => parseInt(x, 10)).filter(Boolean) : [];
    if (!ids.length) return json({ error: "\u8BF7\u9009\u62E9\u8981\u5220\u9664\u7684\u89C4\u5219" }, 400);
    for (const id of ids) {
      const r = await db.prepare("SELECT name FROM rules WHERE id = ?").bind(id).first();
      if (r) await logActivity(db, "rule", "\u5220\u9664\u89C4\u5219 " + r.name);
    }
    await runInChunks(db, ids, (n) => "DELETE FROM mailbox_rules WHERE rule_id IN (" + inPh(n) + ")");
    await runInChunks(db, ids, (n) => "DELETE FROM rules WHERE id IN (" + inPh(n) + ")");
    return json({ ok: true });
  }
  const KEY_RULE_COLS = "id, sender, recipient, subject, body, match_type, status, created_at, search_scope, show_count, show_mode, block_list, show_chars";
  if (path === "/api/keyRules" && method === "GET") {
    const q = (url.searchParams.get("q") || "").toLowerCase().trim();
    let sql = "SELECT " + KEY_RULE_COLS + " FROM key_rules WHERE 1=1";
    const binds = [];
    if (q) {
      sql += " AND (LOWER(sender) LIKE ? OR LOWER(recipient) LIKE ? OR LOWER(body) LIKE ? OR LOWER(subject) LIKE ?)";
      const like = "%" + q + "%";
      binds.push(like, like, like, like);
    }
    sql += " ORDER BY id DESC";
    const items = (await db.prepare(sql).bind(...binds).all()).results || [];
    return json({ items });
  }
  if (path === "/api/keyRules" && method === "POST") {
    const body = await readBody(request);
    const r = normalizeRule(body, null, { requireName: false });
    if (r.error) return json({ error: r.error }, 400);
    await db.prepare("INSERT INTO key_rules (sender, recipient, subject, body, match_type, status, created_at, search_scope, show_count, show_mode, block_list, show_chars) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)").bind(r.sender, r.recipient, r.subject, r.body, r.match_type, r.status, nowISO(), r.search_scope, r.show_count, r.show_mode, r.block_list, r.show_chars).run();
    await logActivity(db, "keyrule", "\u65B0\u589E\u6536\u7801\u89C4\u5219");
    return json({ ok: true });
  }
  if (path.startsWith("/api/keyRules/") && method === "PUT") {
    const id = parseInt(path.split("/")[3], 10);
    const body = await readBody(request);
    const old = await db.prepare("SELECT * FROM key_rules WHERE id = ?").bind(id).first();
    if (!old) return json({ error: "\u89C4\u5219\u4E0D\u5B58\u5728" }, 404);
    if (Object.keys(body).every((k) => k === "status")) {
      const st = body.status ? 1 : 0;
      await db.prepare("UPDATE key_rules SET status = ? WHERE id = ?").bind(st, id).run();
      await logActivity(db, "keyrule", st ? "\u542F\u7528\u6536\u7801\u89C4\u5219" : "\u505C\u7528\u6536\u7801\u89C4\u5219");
      return json({ ok: true });
    }
    const r = normalizeRule(body, old, { requireName: false });
    if (r.error) return json({ error: r.error }, 400);
    await db.prepare("UPDATE key_rules SET sender = ?, recipient = ?, subject = ?, body = ?, match_type = ?, status = ?, search_scope = ?, show_count = ?, show_mode = ?, block_list = ?, show_chars = ? WHERE id = ?").bind(r.sender, r.recipient, r.subject, r.body, r.match_type, r.status, r.search_scope, r.show_count, r.show_mode, r.block_list, r.show_chars, id).run();
    await logActivity(db, "keyrule", "\u4FEE\u6539\u6536\u7801\u89C4\u5219");
    return json({ ok: true });
  }
  if (path === "/api/keyRules" && method === "DELETE") {
    const body = await readBody(request);
    const ids = Array.isArray(body.ids) ? body.ids.map((x) => parseInt(x, 10)).filter(Boolean) : [];
    if (!ids.length) return json({ error: "\u8BF7\u9009\u62E9\u8981\u5220\u9664\u7684\u89C4\u5219" }, 400);
    if (await db.prepare("SELECT id FROM key_rules WHERE id = ?").bind(ids[0]).first()) {
      await logActivity(db, "keyrule", "\u5220\u9664\u6536\u7801\u89C4\u5219");
    }
    await runInChunks(db, ids, (n) => "DELETE FROM key_rules WHERE id IN (" + inPh(n) + ")");
    return json({ ok: true });
  }
  async function normalizeTgBot(input, base) {
    const pick = /* @__PURE__ */ __name((k, d) => input[k] !== void 0 ? String(input[k] ?? "") : base ? String(base[k] ?? "") : d, "pick");
    const name = pick("name", "").trim();
    if (!name) return { error: "Bot \u540D\u79F0\u4E0D\u80FD\u4E3A\u7A7A" };
    if (name.length > 50) return { error: "Bot \u540D\u79F0\u6700\u957F 50 \u4E2A\u5B57\u7B26" };
    let token = pick("token", "").trim();
    if (!token && base) token = base.token;
    if (!token) return { error: "\u8BF7\u586B\u5199 Bot Token" };
    if (!/^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(token)) return { error: "Bot Token \u683C\u5F0F\u4E0D\u6B63\u786E\uFF08\u5E94\u5F62\u5982 123456789:AAF\u2026\uFF09" };
    let username = pick("username", "").trim().replace(/^@/, "");
    const me = await tgApi(token, "getMe", {});
    if (me.ok && me.result && me.result.username) username = me.result.username;
    else if (!me.network) return { error: "Bot Token \u65E0\u6548\uFF1A" + me.error };
    if (username && !/^[A-Za-z0-9_]{4,}$/.test(username)) return { error: "Bot \u7528\u6237\u540D\u683C\u5F0F\u4E0D\u6B63\u786E" };
    const status = input.status !== void 0 ? input.status ? 1 : 0 : base ? base.status ? 1 : 0 : 1;
    return { name, username, token, status };
  }
  __name(normalizeTgBot, "normalizeTgBot");
  if (path === "/api/forwards" && method === "GET") {
    const q = (url.searchParams.get("q") || "").toLowerCase().trim();
    const filter = (url.searchParams.get("filter") || "").trim();
    const bots = (await db.prepare("SELECT * FROM tg_bots ORDER BY id ASC").all()).results || [];
    const botMap = {};
    for (const b of bots) botMap[b.id] = b;
    const rows = (await db.prepare("SELECT * FROM forwards ORDER BY id DESC").all()).results || [];
    const items = rows.map((r) => forwardRowOut(r, botMap));
    const out = items.filter((it) => {
      if (!forwardFilterMatch(it, filter)) return false;
      if (!q) return true;
      const hay = (it.target + " " + it.name + " " + it.bots.map((b) => b.name).join(" ")).toLowerCase();
      return hay.indexOf(q) >= 0;
    });
    return json({ items: out, total: rows.length });
  }
  if (path === "/api/forwards/verify" && method === "POST") {
    const body = await readBody(request);
    const email = String(body.email || "").toLowerCase().trim();
    if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email)) return json({ error: "\u90AE\u7BB1\u5730\u5740\u683C\u5F0F\u4E0D\u6B63\u786E" }, 400);
    const auth = await fwdCfAuth(db);
    let cfAddr = null;
    if (auth.token && auth.account) {
      cfAddr = await fwdCfFindAddress(auth.token, auth.account, email);
      if (cfAddr && cfAddr.verified) {
        await fwdMarkVerified(db, email, "cf");
        await logActivity(db, "forward", "\u90AE\u7BB1\u9A8C\u8BC1\u901A\u8FC7\uFF08Cloudflare \u5DF2\u9A8C\u8BC1\uFF09\uFF1A" + email);
        return json({ ok: true, verified: true, message: "Cloudflare \u5DF2\u9A8C\u8BC1\uFF0C\u53EF\u76F4\u63A5\u6DFB\u52A0" });
      }
    }
    if (auth.token && auth.account && !cfAddr) {
      await cfFetch(auth.token, "/accounts/" + auth.account + "/email/routing/addresses", { method: "POST", body: { email } });
    }
    const code = randDigits(6);
    await db.prepare(
      "INSERT INTO fwd_verify (email, code_hash, code_expires, tries, verified_at) VALUES (?,?,?,0,NULL) ON CONFLICT(email) DO UPDATE SET code_hash = excluded.code_hash, code_expires = excluded.code_expires, tries = 0"
    ).bind(email, await sha256Hex(code), new Date(Date.now() + FWD_VERIFY_TTL_MS).toISOString()).run();
    let codeSent = false;
    let sendErr = "";
    const from = await fwdPickFrom(db);
    if (env.SEND_EMAIL && from) {
      sendErr = await fwdSendEmailRaw(env, from, email, "Meamil \u8F6C\u53D1\u90AE\u7BB1\u9A8C\u8BC1", "\u60A8\u7684\u90AE\u7BB1\u9A8C\u8BC1\u7801\u662F " + code + "\uFF0C10 \u5206\u949F\u5185\u6709\u6548\u3002");
      codeSent = !sendErr;
    } else {
      sendErr = env.SEND_EMAIL ? "\u672A\u767B\u8BB0\u53EF\u7528\u53D1\u4EF6\u57DF\u540D\uFF08\u8BF7\u5148\u5728\u300C\u57DF\u540D\u7BA1\u7406\u300D\u6DFB\u52A0\u57DF\u540D\uFF09" : "\u672A\u914D\u7F6E send_email \u53D1\u4FE1\u7ED1\u5B9A";
    }
    let msg;
    if (codeSent) {
      msg = "\u9A8C\u8BC1\u7801\u5DF2\u53D1\u9001\u5230 " + email + "\uFF0C\u8BF7\u67E5\u6536\u540E\u586B\u5165\u9A8C\u8BC1\u7801\u5E76\u70B9\u300C\u786E\u8BA4\u300D";
    } else if (auth.token && auth.account && !cfAddr) {
      msg = "\u9A8C\u8BC1\u7801\u76F4\u53D1\u5931\u8D25\uFF08" + sendErr + "\uFF09\u3002\u5DF2\u5411 Cloudflare \u767B\u8BB0\u76EE\u6807\u5730\u5740\uFF0C\u9A8C\u8BC1\u90AE\u4EF6\u5DF2\u53D1\u9001\u5230\u8BE5\u90AE\u7BB1\uFF1A\u8BF7\u70B9\u90AE\u4EF6\u91CC\u7684\u300CVerify email address\u300D\u94FE\u63A5\u540E\u56DE\u5230\u6B64\u5904\u70B9\u300C\u786E\u8BA4\u300D\uFF0C\u4E5F\u53EF\u628A\u90AE\u4EF6\u91CC\u7684\u9A8C\u8BC1\u94FE\u63A5/\u4EE4\u724C\u7C98\u8D34\u5230\u9A8C\u8BC1\u7801\u6846\u91CC\u786E\u8BA4";
    } else if (auth.token && auth.account) {
      msg = "\u9A8C\u8BC1\u7801\u76F4\u53D1\u5931\u8D25\uFF08" + sendErr + "\uFF09\u3002\u8BE5\u90AE\u7BB1\u5728 Cloudflare \u5904\u4E8E\u5F85\u9A8C\u8BC1\u72B6\u6001\uFF1A\u8BF7\u70B9 Cloudflare \u9A8C\u8BC1\u90AE\u4EF6\u91CC\u7684\u94FE\u63A5\uFF0C\u6216\u628A\u90AE\u4EF6\u91CC\u7684\u9A8C\u8BC1\u94FE\u63A5/\u4EE4\u724C\u7C98\u8D34\u5230\u9A8C\u8BC1\u7801\u6846\u91CC\u70B9\u300C\u786E\u8BA4\u300D";
    } else {
      msg = "\u9A8C\u8BC1\u7801\u76F4\u53D1\u5931\u8D25\uFF08" + sendErr + "\uFF09\u3002\u4E5F\u672A\u914D\u7F6E Cloudflare API Token\uFF08\u300C\u57DF\u540D\u7BA1\u7406 \u2192 CF\u8BBE\u7F6E\u300D\uFF09\uFF0C\u65E0\u6CD5\u8D70 Cloudflare \u9A8C\u8BC1\uFF1A\u8BF7\u5148\u914D\u7F6E CF Token\uFF08\u9700 Email Routing Addresses \u6743\u9650\uFF09\u5E76\u91CD\u8BD5";
    }
    return json({ ok: true, needCode: true, codeSent, message: msg });
  }
  if (path === "/api/forwards/verify-confirm" && method === "POST") {
    const body = await readBody(request);
    const email = String(body.email || "").toLowerCase().trim();
    if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email)) return json({ error: "\u90AE\u7BB1\u5730\u5740\u683C\u5F0F\u4E0D\u6B63\u786E" }, 400);
    const input = String(body.code || "").trim();
    const row = await db.prepare("SELECT * FROM fwd_verify WHERE email = ?").bind(email).first();
    if (row && /^\d{6}$/.test(input) && row.code_hash && row.code_expires) {
      const tries = row.tries || 0;
      await db.prepare("UPDATE fwd_verify SET tries = tries + 1 WHERE email = ?").bind(email).run();
      const notExpired = Date.parse(row.code_expires) > Date.now();
      if (notExpired && tries < 5 && await sha256Hex(input) === row.code_hash) {
        await fwdMarkVerified(db, email, "code");
        await logActivity(db, "forward", "\u90AE\u7BB1\u9A8C\u8BC1\u901A\u8FC7\uFF08\u9A8C\u8BC1\u7801\uFF09\uFF1A" + email);
        return json({ ok: true, verified: true, message: "\u9A8C\u8BC1\u6210\u529F\uFF0C\u53EF\u6DFB\u52A0\u8BE5\u90AE\u7BB1" });
      }
      return json({ error: "\u9A8C\u8BC1\u7801\u9519\u8BEF\u6216\u5DF2\u8FC7\u671F\uFF08\u7B2C " + (tries + 1) + " \u6B21\u5C1D\u8BD5\uFF09" }, 400);
    }
    const cfTok = (function(s) {
      const m = String(s || "").match(/token=([A-Za-z0-9_-]{8,})/);
      if (m) return m[1];
      const t = String(s || "").trim();
      return /^[A-Za-z0-9_-]{20,}$/.test(t) ? t : "";
    })(input);
    if (cfTok) {
      try {
        await fetch("https://dash.cloudflare.com/email_fwdr/verify?token=" + encodeURIComponent(cfTok), { redirect: "follow" });
      } catch (e) {
      }
    }
    const auth2 = await fwdCfAuth(db);
    if (auth2.token && auth2.account) {
      const addr = await fwdCfFindAddress(auth2.token, auth2.account, email);
      if (addr && addr.verified) {
        await fwdMarkVerified(db, email, "cf");
        await logActivity(db, "forward", "\u90AE\u7BB1\u9A8C\u8BC1\u901A\u8FC7\uFF08Cloudflare\uFF09\uFF1A" + email);
        return json({ ok: true, verified: true, message: "\u9A8C\u8BC1\u6210\u529F\uFF0C\u53EF\u6DFB\u52A0\u8BE5\u90AE\u7BB1" });
      }
    }
    return json({ error: "\u9A8C\u8BC1\u5931\u8D25\uFF1A\u9A8C\u8BC1\u7801\u9519\u8BEF\u6216\u5DF2\u8FC7\u671F\uFF1B\u4E5F\u53EF\u70B9\u51FB Cloudflare \u9A8C\u8BC1\u90AE\u4EF6\u91CC\u7684\u94FE\u63A5\u540E\u91CD\u8BD5" }, 400);
  }
  if (path === "/api/forwards" && method === "POST") {
    const body = await readBody(request);
    if (Array.isArray(body.items)) return addForwardsBatch(db, body.items);
    const f = normalizeForward(body);
    if (f.error) return json({ error: f.error }, 400);
    const check = await fwdValidateRefs(db, f);
    if (check.error) return json({ error: check.error }, 400);
    if (f.kind === "email") {
      const vs = await fwdVerifiedSet(db, [f.target]);
      if (!vs.has(f.target)) return json({ error: "\u8BE5\u90AE\u7BB1\u5C1A\u672A\u9A8C\u8BC1\uFF0C\u8BF7\u5148\u5B8C\u6210\u90AE\u7BB1\u9A8C\u8BC1" }, 400);
    }
    if (await forwardDupExists(db, f, 0)) return json({ error: "\u5DF2\u5B58\u5728\u76F8\u540C\u914D\u7F6E\uFF0C\u4E0D\u5141\u8BB8\u91CD\u590D\u521B\u5EFA" }, 400);
    await insertForward(db, f);
    await logActivity(db, "forward", "\u65B0\u589E\u8F6C\u53D1 " + (f.kind === "email" ? "\u90AE\u7BB1 " : "TG ") + f.target + "\uFF08\u89C4\u5219 " + f.name + "\uFF09");
    return json({ ok: true });
  }
  if (path.startsWith("/api/forwards/") && method === "PUT") {
    const id = parseInt(path.split("/")[3], 10);
    const body = await readBody(request);
    const old = await db.prepare("SELECT * FROM forwards WHERE id = ?").bind(id).first();
    if (!old) return json({ error: "\u8F6C\u53D1\u4E0D\u5B58\u5728" }, 404);
    if (body.status !== void 0 && Object.keys(body).every((k) => k === "status")) {
      const st = body.status ? 1 : 0;
      await db.prepare("UPDATE forwards SET status = ? WHERE id = ?").bind(st, id).run();
      await logActivity(db, "forward", (st ? "\u542F\u52A8" : "\u505C\u6B62") + "\u8F6C\u53D1 " + old.target);
      return json({ ok: true });
    }
    const f = normalizeForward(body, old);
    if (f.error) return json({ error: f.error }, 400);
    const check = await fwdValidateRefs(db, f);
    if (check.error) return json({ error: check.error }, 400);
    const targetChanged = f.kind !== old.kind || f.target.toLowerCase() !== String(old.target).toLowerCase();
    if (f.kind === "email" && targetChanged) {
      const vs = await fwdVerifiedSet(db, [f.target]);
      if (!vs.has(f.target)) return json({ error: "\u4FEE\u6539\u540E\u7684\u90AE\u7BB1\u5C1A\u672A\u9A8C\u8BC1\uFF0C\u8BF7\u5148\u5B8C\u6210\u90AE\u7BB1\u9A8C\u8BC1" }, 400);
    }
    if (await forwardDupExists(db, f, id)) return json({ error: "\u5DF2\u5B58\u5728\u76F8\u540C\u914D\u7F6E\uFF0C\u4E0D\u5141\u8BB8\u91CD\u590D\u4FDD\u5B58" }, 400);
    await db.prepare("UPDATE forwards SET kind = ?, target = ?, tg_type = ?, bot_ids = ?, name = ?, sender = ?, recipient = ?, subject = ?, body = ?, match_type = ?, block_list = ?, show_chars = ?, valid_days = ?, expires_at = ?, status = ? WHERE id = ?").bind(f.kind, f.target, f.tg_type, f.bot_ids, f.name, f.sender, f.recipient, f.subject, f.body, f.match_type, f.block_list, f.show_chars, f.valid_days, f.expires_at, f.status, id).run();
    await logActivity(db, "forward", "\u4FEE\u6539\u8F6C\u53D1 " + f.target + "\uFF08\u89C4\u5219 " + f.name + "\uFF09");
    return json({ ok: true });
  }
  if (path === "/api/forwards" && method === "DELETE") {
    const body = await readBody(request);
    const ids = Array.isArray(body.ids) ? body.ids.map((x) => parseInt(x, 10)).filter(Boolean) : [];
    if (!ids.length) return json({ error: "\u8BF7\u9009\u62E9\u8981\u5220\u9664\u7684\u8F6C\u53D1" }, 400);
    for (const id of ids) {
      const f = await db.prepare("SELECT target FROM forwards WHERE id = ?").bind(id).first();
      if (f) await logActivity(db, "forward", "\u5220\u9664\u8F6C\u53D1 " + f.target);
    }
    await runInChunks(db, ids, (n) => "DELETE FROM forwards WHERE id IN (" + inPh(n) + ")");
    return json({ ok: true });
  }
  if (path === "/api/tgbots" && method === "GET") {
    const items = (await db.prepare("SELECT * FROM tg_bots ORDER BY id DESC").all()).results || [];
    return json({
      items: items.map((b) => ({
        id: b.id,
        name: b.name,
        username: b.username,
        status: b.status ? 1 : 0,
        created_at: b.created_at,
        token_masked: maskToken(b.token),
        token_set: !!b.token,
        token: b.token
        // 回显用：仅返回给已登录的管理员会话
      }))
    });
  }
  if (path === "/api/tgbots" && method === "POST") {
    const body = await readBody(request);
    const r = await normalizeTgBot(body);
    if (r.error) return json({ error: r.error }, 400);
    const dup = await db.prepare("SELECT id FROM tg_bots WHERE name = ?").bind(r.name).first();
    if (dup) return json({ error: "Bot \u540D\u79F0\u5DF2\u5B58\u5728" }, 400);
    await db.prepare("INSERT INTO tg_bots (name, username, token, status, created_at) VALUES (?,?,?,?,?)").bind(r.name, r.username, r.token, r.status, nowISO()).run();
    await logActivity(db, "forward", "\u65B0\u589E TGBot " + r.name);
    return json({ ok: true });
  }
  if (path.startsWith("/api/tgbots/") && method === "PUT") {
    const id = parseInt(path.split("/")[3], 10);
    const body = await readBody(request);
    const old = await db.prepare("SELECT * FROM tg_bots WHERE id = ?").bind(id).first();
    if (!old) return json({ error: "Bot \u4E0D\u5B58\u5728" }, 404);
    if (body.status !== void 0 && Object.keys(body).every((k) => k === "status")) {
      const st = body.status ? 1 : 0;
      await db.prepare("UPDATE tg_bots SET status = ? WHERE id = ?").bind(st, id).run();
      await logActivity(db, "forward", (st ? "\u542F\u7528" : "\u505C\u7528") + " TGBot " + old.name);
      return json({ ok: true });
    }
    const r = await normalizeTgBot(body, old);
    if (r.error) return json({ error: r.error }, 400);
    const dup = await db.prepare("SELECT id FROM tg_bots WHERE name = ? AND id != ?").bind(r.name, id).first();
    if (dup) return json({ error: "Bot \u540D\u79F0\u5DF2\u5B58\u5728" }, 400);
    await db.prepare("UPDATE tg_bots SET name = ?, username = ?, token = ?, status = ? WHERE id = ?").bind(r.name, r.username, r.token, r.status, id).run();
    await logActivity(db, "forward", "\u4FEE\u6539 TGBot " + r.name);
    return json({ ok: true });
  }
  if (path === "/api/tgbots" && method === "DELETE") {
    const body = await readBody(request);
    const ids = Array.isArray(body.ids) ? body.ids.map((x) => parseInt(x, 10)).filter(Boolean) : [];
    if (!ids.length) return json({ error: "\u8BF7\u9009\u62E9\u8981\u5220\u9664\u7684 Bot" }, 400);
    for (const id of ids) {
      const b = await db.prepare("SELECT name FROM tg_bots WHERE id = ?").bind(id).first();
      if (b) await logActivity(db, "forward", "\u5220\u9664 TGBot " + b.name);
    }
    await runInChunks(db, ids, (n) => "DELETE FROM tg_bots WHERE id IN (" + inPh(n) + ")");
    const rows = (await db.prepare("SELECT id, bot_ids FROM forwards").all()).results || [];
    for (const row of rows) {
      let arr = [];
      try {
        arr = JSON.parse(row.bot_ids || "[]");
      } catch (e) {
      }
      const next = arr.map(Number).filter((x) => ids.indexOf(x) < 0);
      if (next.length !== arr.length) {
        await db.prepare("UPDATE forwards SET bot_ids = ? WHERE id = ?").bind(JSON.stringify(next), row.id).run();
      }
    }
    return json({ ok: true });
  }
  if (path === "/api/emails" && method === "GET") {
    const q = (url.searchParams.get("q") || "").toLowerCase().trim();
    const page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10));
    const sortCols = ["received_at", "id", "from_addr", "from_name", "subject"];
    const sortCol = sortCols.indexOf((url.searchParams.get("sort") || "").trim()) >= 0 ? url.searchParams.get("sort").trim() : "received_at";
    const sortDir = (url.searchParams.get("order") || "").toLowerCase() === "asc" ? "ASC" : "DESC";
    const pageSizeRaw = parseInt(url.searchParams.get("pageSize") || "20", 10);
    const pageSize = Math.min(100, Math.max(1, isNaN(pageSizeRaw) ? 20 : pageSizeRaw));
    let where = " 1=1";
    const binds = [];
    if (q) {
      where += " AND (LOWER(from_name) LIKE ? OR LOWER(from_addr) LIKE ? OR LOWER(subject) LIKE ? OR LOWER(to_addr) LIKE ?)";
      const like = "%" + q + "%";
      binds.push(like, like, like, like);
    }
    const total = (await db.prepare("SELECT COUNT(*) AS c FROM emails WHERE" + where).bind(...binds).first()).c;
    const items = (await db.prepare(
      "SELECT id, from_name, from_addr, to_addr, subject, preview, received_at, (SELECT query_code FROM mailboxes WHERE address = to_addr LIMIT 1) AS query_code FROM emails WHERE" + where + " ORDER BY " + sortCol + " " + sortDir + ", id " + sortDir + " LIMIT ? OFFSET ?"
    ).bind(...binds, pageSize, (page - 1) * pageSize).all()).results || [];
    return json({ items, total, page, pageSize });
  }
  if (path.startsWith("/api/emails/") && method === "GET") {
    const id = parseInt(path.split("/")[3], 10);
    const mail = await db.prepare("SELECT * FROM emails WHERE id = ?").bind(id).first();
    if (!mail) return json({ error: "\u90AE\u4EF6\u4E0D\u5B58\u5728" }, 404);
    const out = { ...mail };
    out.body_clean = mail.body_html || mail.body_text ? wrapLinks(toCleanText(mail)) : "";
    return json(out);
  }
  if (path === "/api/emails" && method === "DELETE") {
    const body = await readBody(request);
    const ids = Array.isArray(body.ids) ? body.ids.map((x) => parseInt(x, 10)).filter(Boolean) : [];
    if (!ids.length) return json({ error: "\u8BF7\u9009\u62E9\u8981\u5220\u9664\u7684\u90AE\u4EF6" }, 400);
    await runInChunks(db, ids, (n) => "DELETE FROM emails WHERE id IN (" + inPh(n) + ")");
    await logActivity(db, "mail", "\u6279\u91CF\u5220\u9664\u90AE\u4EF6 " + ids.length + " \u5C01");
    return json({ ok: true });
  }
  if (path === "/api/emails/purge" && method === "POST") {
    const body = await readBody(request);
    const contain = body.match === "contain";
    const conds = [];
    const binds = [];
    const fields = [
      ["from_name", body.fromName],
      ["subject", body.subject],
      ["from_addr", body.fromEmail],
      ["to_addr", body.toEmail]
    ];
    for (const [col, val] of fields) {
      const v = String(val || "").trim();
      if (!v) continue;
      if (contain) {
        conds.push("LOWER(" + col + ") LIKE ?");
        binds.push("%" + v.toLowerCase() + "%");
      } else {
        conds.push("LOWER(" + col + ") = ?");
        binds.push(v.toLowerCase());
      }
    }
    if (body.dateFrom) {
      conds.push("received_at >= ?");
      binds.push(String(body.dateFrom) + "T00:00:00.000Z");
    }
    if (body.dateTo) {
      conds.push("received_at < ?");
      binds.push(String(body.dateTo) + "T23:59:59.999Z");
    }
    if (!conds.length) return json({ error: "\u8BF7\u81F3\u5C11\u586B\u5199\u4E00\u4E2A\u6E05\u9664\u6761\u4EF6" }, 400);
    const where = conds.join(" AND ");
    const count = (await db.prepare("SELECT COUNT(*) AS c FROM emails WHERE " + where).bind(...binds).first()).c;
    if (!count) return json({ ok: true, count: 0, message: "\u6CA1\u6709\u5339\u914D\u7684\u90AE\u4EF6" });
    await db.prepare("DELETE FROM emails WHERE " + where).bind(...binds).run();
    await logActivity(db, "mail", "\u90AE\u4EF6\u6E05\u9664\uFF1A\u5220\u9664 " + count + " \u5C01\u5339\u914D\u90AE\u4EF6");
    return json({ ok: true, count });
  }
  if (path === "/api/settings" && method === "GET") {
    const token = await getSetting(db, "cf_api_token", "");
    return json({
      username: await getSetting(db, "username", "admin"),
      mailTime: await getSetting(db, "mailTime", "original"),
      retentionDays: await getSetting(db, "retentionDays", "30"),
      wildcard: await getSetting(db, "wildcard", "1"),
      captcha: await getSetting(db, "captcha", "1"),
      cf: {
        configured: !!token,
        token,
        // 回显用：仅返回给已登录的管理员会话
        masked: maskToken(token),
        account_id: await getSetting(db, "cf_account_id", ""),
        worker_name: await getSetting(db, "cf_worker_name", "meamil")
      },
      recvApi: {
        enabled: await getSetting(db, RECV_SWITCH_SETTING, "0") === "1",
        key: await getSetting(db, RECV_KEY_SETTING, ""),
        // 回显用：仅返回给已登录的管理员会话
        masked: maskToken(await getSetting(db, RECV_KEY_SETTING, ""))
      },
      telegramLogin: await telegramLoginSettings(db)
    });
  }
  if (path === "/api/cf/test" && method === "POST") {
    const body = await readBody(request);
    let token = String(body.token || "").trim();
    if (!token) token = await getSetting(db, "cf_api_token", "");
    if (!token) return json({ error: "\u672A\u914D\u7F6E Cloudflare API Token" }, 400);
    const v = await cfVerifyToken(token);
    if (!v.ok) return json({ error: "Token \u6821\u9A8C\u5931\u8D25\uFF1A" + v.error }, 400);
    const r = await cfFetch(token, "/accounts");
    const names = (r.ok && Array.isArray(r.result) ? r.result.map((x) => x.name).filter(Boolean) : []) || [];
    return json({ ok: true, accounts: names });
  }
  if (path === "/api/settings" && method === "POST") {
    const body = await readBody(request);
    if (body.cfApiToken !== void 0 || body.cfAccountId !== void 0 || body.cfWorkerName !== void 0) {
      if (body.cfWorkerName !== void 0) {
        const w = String(body.cfWorkerName || "").trim() || "meamil";
        if (!/^[a-z0-9_-]{1,64}$/i.test(w)) return json({ error: "Worker \u540D\u79F0\u683C\u5F0F\u4E0D\u6B63\u786E" }, 400);
        await setSetting(db, "cf_worker_name", w);
      }
      if (body.cfAccountId !== void 0) {
        const aid = String(body.cfAccountId || "").trim();
        if (aid && !/^[a-f0-9]{8,64}$/i.test(aid)) return json({ error: "\u8D26\u6237 ID \u683C\u5F0F\u4E0D\u6B63\u786E" }, 400);
        await setSetting(db, "cf_account_id", aid);
      }
      if (body.cfApiToken !== void 0) {
        const t = String(body.cfApiToken || "").trim();
        if (t === "") {
          await setSetting(db, "cf_api_token", "");
          await setSetting(db, "cf_account_id", "");
          await logActivity(db, "system", "\u5DF2\u6E05\u9664 Cloudflare API Token");
          return json({ ok: true, masked: "", account_id: "", worker_name: await getSetting(db, "cf_worker_name", "meamil") });
        }
        const v = await cfVerifyToken(t);
        if (!v.ok) return json({ error: "API Token \u65E0\u6548\uFF1A" + v.error }, 400);
        await setSetting(db, "cf_api_token", t);
        if (body.cfAccountId === void 0) {
          await setSetting(db, "cf_account_id", "");
          await cfAccountId(db, t);
        }
        await logActivity(db, "system", "\u5DF2\u4FDD\u5B58 Cloudflare API Token\uFF08" + maskToken(t) + "\uFF09");
      }
      return json({
        ok: true,
        masked: maskToken(await getSetting(db, "cf_api_token", "")),
        account_id: await getSetting(db, "cf_account_id", ""),
        worker_name: await getSetting(db, "cf_worker_name", "meamil")
      });
    }
    if (body.recvApiEnabled !== void 0 || body.apiKey !== void 0) {
      if (body.apiKey !== void 0) {
        const k = String(body.apiKey || "").trim();
        if (k && !/^[A-Za-z0-9]{1,128}$/.test(k)) return json({ error: "api_key \u53EA\u80FD\u662F\u5B57\u6BCD/\u6570\u5B57\uFF08\u53EF\u6DF7\u6392\uFF09\uFF0C1-128 \u4F4D\uFF0C\u957F\u5EA6\u5B8C\u5168\u81EA\u5B9A\u4E49\uFF08\u5982 888\uFF09" }, 400);
        await setSetting(db, RECV_KEY_SETTING, k);
        await logActivity(db, "system", k ? "\u6536\u7801 API key \u5DF2\u66F4\u65B0" : "\u6536\u7801 API key \u5DF2\u6E05\u9664");
      }
      if (body.recvApiEnabled !== void 0) {
        const on = body.recvApiEnabled === "1" || body.recvApiEnabled === 1 || body.recvApiEnabled === true;
        if (on && !await getSetting(db, RECV_KEY_SETTING, "")) {
          await setSetting(db, RECV_KEY_SETTING, randStr(48, ALNUM_CHARS));
        }
        await setSetting(db, RECV_SWITCH_SETTING, on ? "1" : "0");
        await logActivity(db, "system", on ? "\u6536\u7801 API \u5DF2\u5F00\u542F" : "\u6536\u7801 API \u5DF2\u5173\u95ED");
      }
      return json({
        ok: true,
        recvApi: {
          enabled: await getSetting(db, RECV_SWITCH_SETTING, "0") === "1",
          key: await getSetting(db, RECV_KEY_SETTING, ""),
          masked: maskToken(await getSetting(db, RECV_KEY_SETTING, ""))
        }
      });
    }
    if (body.tgLoginEnabled !== void 0 || body.tgLoginBot !== void 0 || body.tgLoginBotToken !== void 0 || body.tgLoginBotTokenClear !== void 0) {
      if (body.tgLoginEnabled !== void 0) {
        await setSetting(db, "tg_login_enabled", body.tgLoginEnabled ? "1" : "0");
        await logActivity(db, "system", (body.tgLoginEnabled ? "\u5F00\u542F" : "\u5173\u95ED") + "\u7B2C\u4E09\u65B9\u8D26\u53F7\u767B\u5F55\uFF08Telegram\uFF09");
      }
      if (body.tgLoginBot !== void 0) {
        let v = String(body.tgLoginBot || "").trim().replace(/^@/, "");
        if (v && !/^[A-Za-z0-9_]{4,}$/.test(v)) return json({ error: "Bot \u7528\u6237\u540D\u683C\u5F0F\u4E0D\u6B63\u786E\uFF08\u5B57\u6BCD/\u6570\u5B57/\u4E0B\u5212\u7EBF\uFF0C\u81F3\u5C11 4 \u4F4D\uFF09" }, 400);
        await setSetting(db, "tg_login_bot", v);
      }
      if (body.tgLoginBotToken !== void 0 && String(body.tgLoginBotToken || "").trim() !== "") {
        const v = String(body.tgLoginBotToken || "").trim();
        if (!/^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(v)) return json({ error: "Bot Token \u683C\u5F0F\u4E0D\u6B63\u786E\uFF08\u5E94\u5F62\u5982 123456789:AAF\u2026\uFF09" }, 400);
        await setSetting(db, "tg_login_bot_token", v);
        await logActivity(db, "system", "Telegram \u767B\u5F55 Bot Token \u5DF2\u66F4\u65B0\uFF08" + maskToken(v) + "\uFF09");
      }
      if (body.tgLoginBotTokenClear === "1") {
        await setSetting(db, "tg_login_bot_token", "");
        await logActivity(db, "system", "Telegram \u767B\u5F55 Bot Token \u5DF2\u6E05\u9664");
      }
      return json({ ok: true, telegramLogin: await telegramLoginSettings(db) });
    }
    if (body.username !== void 0) {
      const u = String(body.username).trim();
      if (u.length < 2) return json({ error: "\u7528\u6237\u540D\u81F3\u5C11 2 \u4E2A\u5B57\u7B26" }, 400);
      await setSetting(db, "username", u);
    }
    if (body.password !== void 0 && String(body.password) !== "") {
      const p = String(body.password);
      if (p.length < 5) return json({ error: "\u5BC6\u7801\u81F3\u5C11 5 \u4E2A\u5B57\u7B26" }, 400);
      await setSetting(db, "password", await sha256Hex(p));
    }
    if (body.mailTime !== void 0) {
      await setSetting(db, "mailTime", body.mailTime === "china" ? "china" : "original");
    }
    if (body.retentionDays !== void 0) {
      const d = Math.max(0, Math.min(3650, parseInt(body.retentionDays, 10) || 0));
      await setSetting(db, "retentionDays", String(d));
    }
    if (body.wildcard !== void 0) {
      await setSetting(db, "wildcard", body.wildcard === "0" || body.wildcard === 0 ? "0" : "1");
    }
    if (body.captcha !== void 0) {
      await setSetting(db, "captcha", body.captcha === "0" || body.captcha === 0 ? "0" : "1");
    }
    await logActivity(db, "system", "\u7CFB\u7EDF\u8BBE\u7F6E\u5DF2\u66F4\u65B0");
    return json({ ok: true });
  }
  if (path === "/api/domains" && method === "GET") {
    const items = (await db.prepare("SELECT * FROM domains ORDER BY id DESC").all()).results || [];
    return json({
      items: items.map((it) => ({
        id: it.id,
        domain: it.domain,
        status: it.status ? 1 : 0,
        active: it.active ? 1 : 0,
        route_status: it.route_status ? 1 : 0,
        nameservers: String(it.nameservers || "").split("\n").filter(Boolean),
        cf_zone_id: it.cf_zone_id || "",
        created_at: it.created_at
      })),
      cf: {
        configured: !!await getSetting(db, "cf_api_token", ""),
        token: await getSetting(db, "cf_api_token", ""),
        // 回显用：仅返回给已登录的管理员会话
        masked: maskToken(await getSetting(db, "cf_api_token", "")),
        account_id: await getSetting(db, "cf_account_id", ""),
        worker_name: await getSetting(db, "cf_worker_name", "meamil")
      }
    });
  }
  if (path === "/api/domains" && method === "POST") {
    const body = await readBody(request);
    let list = [];
    if (Array.isArray(body.domains)) list = body.domains.map((x) => String(x || ""));
    else if (body.domain !== void 0) list = [String(body.domain || "")];
    list = list.map((x) => x.toLowerCase().trim()).filter(Boolean);
    if (!list.length) return json({ error: "\u8BF7\u8F93\u5165\u8981\u6DFB\u52A0\u7684\u57DF\u540D" }, 400);
    if (list.length > 50) return json({ error: "\u5355\u6B21\u6700\u591A\u6DFB\u52A0 50 \u4E2A\u57DF\u540D" }, 400);
    const token = await getSetting(db, "cf_api_token", "");
    const results = [];
    for (const domain of list) {
      if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(domain)) {
        results.push({ domain, ok: false, error: "\u57DF\u540D\u683C\u5F0F\u4E0D\u6B63\u786E" });
        continue;
      }
      const exists = await db.prepare("SELECT id FROM domains WHERE domain = ?").bind(domain).first();
      if (exists) {
        results.push({ domain, ok: false, error: "\u8BE5\u57DF\u540D\u5DF2\u5B58\u5728" });
        continue;
      }
      if (!token) {
        await db.prepare("INSERT INTO domains (domain, status, created_at, active, route_status) VALUES (?,?,?,0,0)").bind(domain, 1, nowISO()).run();
        await logActivity(db, "domain", "\u6DFB\u52A0\u57DF\u540D " + domain + "\uFF08\u672C\u5730\u8BB0\u5F55\uFF0C\u672A\u914D\u7F6E CF Token\uFF09");
        results.push({ domain, ok: true, nameservers: [], note: "\u672A\u914D\u7F6E CF Token\uFF0C\u4EC5\u672C\u5730\u8BB0\u5F55" });
        continue;
      }
      const z = await cfCreateZone(db, token, domain);
      if (!z.ok) {
        results.push({ domain, ok: false, error: cfErrorHint(z.error) });
        continue;
      }
      const zone = z.zone || {};
      const ns = nsText(zone.name_servers);
      const active = zone.status === "active" ? 1 : 0;
      await db.prepare("INSERT INTO domains (domain, status, created_at, nameservers, cf_zone_id, active, route_status) VALUES (?,?,?,?,?,?,0)").bind(domain, 1, nowISO(), ns, zone.id || "", active).run();
      if (active && zone.id) {
        const nrow = await db.prepare("SELECT id FROM domains WHERE domain = ?").bind(domain).first();
        if (nrow) await ensureAlwaysHttps(db, token, zone.id, nrow.id);
      }
      await logActivity(
        db,
        "domain",
        "\u6DFB\u52A0\u6258\u7BA1\u57DF\u540D " + domain + (z.linked ? "\uFF08\u5173\u8054\u5DF2\u6709 Cloudflare Zone\uFF09" : "\uFF08\u5DF2\u81EA\u52A8\u52A0\u5165 Cloudflare \u514D\u8D39\u8BA1\u5212\uFF09") + (ns ? "\uFF0C\u540D\u79F0\u670D\u52A1\u5668 " + ns.replace("\n", " / ") : "")
      );
      results.push({
        domain,
        ok: true,
        nameservers: ns.split("\n").filter(Boolean),
        active: active ? 1 : 0,
        note: z.linked ? "\u5DF2\u5173\u8054\u5DF2\u6709 Zone" : "\u5DF2\u81EA\u52A8\u52A0\u5165\u514D\u8D39\u8BA1\u5212"
      });
    }
    return json({ ok: true, results });
  }
  if (path === "/api/domains/sync" && method === "POST") {
    const token = await getSetting(db, "cf_api_token", "");
    if (!token) return json({ error: "\u8BF7\u5148\u5728 CF \u8BBE\u7F6E\u4E2D\u6DFB\u52A0 API Token" }, 400);
    const rows = (await db.prepare("SELECT * FROM domains ORDER BY id DESC").all()).results || [];
    let updated = 0;
    let repaired = 0;
    let httpsOn = 0;
    for (const row of rows) {
      const zone = await cfZoneStatus(token, row.cf_zone_id || "", row.domain);
      if (!zone) continue;
      const ns = nsText(zone.name_servers);
      const active = zone.status === "active" ? 1 : 0;
      await db.prepare("UPDATE domains SET cf_zone_id = ?, nameservers = ?, active = ? WHERE id = ?").bind(zone.id || row.cf_zone_id || "", ns || row.nameservers || "", active, row.id).run();
      updated++;
      if (zone.id) {
        const er = await cfGetEmailRouting(token, zone.id);
        if (er.ok && er.result && er.result.enabled !== void 0) {
          await db.prepare("UPDATE domains SET route_status = ? WHERE id = ?").bind(er.result.enabled ? 1 : 0, row.id).run();
          if (er.result.enabled) {
            const workerName = await getSetting(db, "cf_worker_name", "meamil");
            const cu = await cfUpdateCatchAllRule(token, zone.id, workerName);
            if (cu.ok) repaired++;
          }
        }
      }
      if (active && zone.id && !row.https_on) {
        if (await ensureAlwaysHttps(db, token, zone.id, row.id)) httpsOn++;
      }
    }
    await logActivity(
      db,
      "domain",
      "\u57DF\u540D\u72B6\u6001\u5DF2\u4ECE Cloudflare \u540C\u6B65\uFF08" + updated + " \u4E2A" + (repaired ? "\uFF0C\u4FEE\u590D\u8DEF\u7531\u89C4\u5219 " + repaired + " \u4E2A" : "") + (httpsOn ? "\uFF0C\u81EA\u52A8\u5F00\u542F\u59CB\u7EC8\u4F7F\u7528 HTTPS " + httpsOn + " \u4E2A" : "") + "\uFF09"
    );
    return json({ ok: true, updated, repaired, httpsOn });
  }
  if (path.startsWith("/api/domains/") && method === "PUT") {
    const id = parseInt(path.split("/")[3], 10);
    const body = await readBody(request);
    const dom = await db.prepare("SELECT * FROM domains WHERE id = ?").bind(id).first();
    if (!dom) return json({ error: "\u57DF\u540D\u4E0D\u5B58\u5728" }, 404);
    if (body.domain !== void 0) {
      const domain = String(body.domain || "").toLowerCase().trim();
      if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(domain)) {
        return json({ error: "\u57DF\u540D\u683C\u5F0F\u4E0D\u6B63\u786E" }, 400);
      }
      const dup = await db.prepare("SELECT id FROM domains WHERE domain = ? AND id != ?").bind(domain, id).first();
      if (dup) return json({ error: "\u8BE5\u57DF\u540D\u5DF2\u5B58\u5728" }, 400);
      await db.prepare("UPDATE domains SET domain = ? WHERE id = ?").bind(domain, id).run();
      await logActivity(db, "domain", "\u4FEE\u6539\u57DF\u540D " + dom.domain + " \u2192 " + domain);
    }
    if (body.nameservers !== void 0) {
      const list = Array.isArray(body.nameservers) ? body.nameservers : String(body.nameservers || "").split(/[\n,]/);
      const ns = nsText(list.map((x) => String(x || "").trim()).filter(Boolean).slice(0, 4));
      await db.prepare("UPDATE domains SET nameservers = ? WHERE id = ?").bind(ns, id).run();
      await logActivity(db, "domain", "\u4FEE\u6539\u57DF\u540D " + dom.domain + " \u7684\u540D\u79F0\u670D\u52A1\u5668");
    }
    if (body.status !== void 0) {
      const st = body.status ? 1 : 0;
      if (st && !dom.active) return json({ error: "\u57DF\u540D\u5C1A\u672A\u6D3B\u52A8\uFF08\u672A\u89E3\u6790\u6258\u7BA1\u5230 Cloudflare\uFF09\uFF0C\u6682\u4E0D\u80FD\u542F\u7528" }, 400);
      await db.prepare("UPDATE domains SET status = ? WHERE id = ?").bind(st, id).run();
      await logActivity(db, "domain", (st ? "\u542F\u7528" : "\u505C\u7528") + "\u57DF\u540D " + dom.domain);
    }
    if (body.route_status !== void 0) {
      const on = body.route_status ? 1 : 0;
      const same = on === (dom.route_status ? 1 : 0);
      if (!(same && !on)) {
        if (on && !dom.active) return json({ error: "\u57DF\u540D\u5C1A\u672A\u6D3B\u52A8\uFF0C\u6682\u4E0D\u80FD\u542F\u7528\u90AE\u4EF6\u8DEF\u7531" }, 400);
        const token = await getSetting(db, "cf_api_token", "");
        if (!token) return json({ error: "\u8BF7\u5148\u5728 CF \u8BBE\u7F6E\u4E2D\u6DFB\u52A0 API Token" }, 400);
        if (!dom.cf_zone_id) return json({ error: "\u8BE5\u57DF\u540D\u672A\u6258\u7BA1\u4E8E Cloudflare\uFF0C\u65E0\u6CD5\u901A\u8FC7 API \u542F\u505C\u90AE\u4EF6\u8DEF\u7531" }, 400);
        const r = await cfSetEmailRouting(token, dom.cf_zone_id, !!on);
        if (!r.ok) return json({ error: cfErrorHint((on ? "\u542F\u7528" : "\u505C\u7528") + "\u90AE\u4EF6\u8DEF\u7531\u5931\u8D25\uFF1A" + r.error) }, 400);
        const workerName = await getSetting(db, "cf_worker_name", "meamil");
        if (on) {
          const cu = await cfUpdateCatchAllRule(token, dom.cf_zone_id, workerName);
          if (!cu.ok) {
            return json({ error: "\u90AE\u4EF6\u8DEF\u7531\u5DF2\u542F\u7528\uFF0C\u4F46\u628A\u89C4\u5219\u6539\u4E3A\u300C\u53D1\u9001\u5230 Worker\u300D\u5931\u8D25\uFF1A" + cfErrorHint(cu.error) }, 400);
          }
        }
        await db.prepare("UPDATE domains SET route_status = ? WHERE id = ?").bind(on, id).run();
        await logActivity(
          db,
          "domain",
          (on ? "\u542F\u7528" : "\u505C\u7528") + "\u57DF\u540D " + dom.domain + " \u7684\u90AE\u4EF6\u8DEF\u7531" + (on ? "\uFF08\u89C4\u5219\uFF1A\u53D1\u9001\u5230 Worker " + workerName + "\uFF09" : "")
        );
      }
    }
    return json({ ok: true });
  }
  if (path === "/api/domains" && method === "DELETE") {
    const body = await readBody(request);
    let ids = [];
    if (Array.isArray(body.ids)) ids = body.ids.map((x) => parseInt(x, 10)).filter(Boolean);
    else if (body.id) ids = [parseInt(body.id, 10)].filter(Boolean);
    if (!ids.length) return json({ error: "\u8BF7\u9009\u62E9\u8981\u5220\u9664\u7684\u57DF\u540D" }, 400);
    for (const id of ids) {
      const dom = await db.prepare("SELECT domain FROM domains WHERE id = ?").bind(id).first();
      if (dom) await logActivity(db, "domain", "\u5220\u9664\u57DF\u540D " + dom.domain);
    }
    await runInChunks(db, ids, (n) => "DELETE FROM domains WHERE id IN (" + inPh(n) + ")");
    return json({ ok: true });
  }
  if (path === "/api/domains/purge" && method === "POST") {
    const body = await readBody(request);
    const ids = Array.isArray(body.ids) ? body.ids.map((x) => parseInt(x, 10)).filter(Boolean) : [];
    if (!ids.length) return json({ error: "\u6CA1\u6709\u8981\u6E05\u9664\u7684\u57DF\u540D" }, 400);
    const token = await getSetting(db, "cf_api_token", "");
    if (!token) return json({ error: "\u672A\u914D\u7F6E Cloudflare API Token\uFF08\u8BF7\u5148\u5728\u300CCF\u8BBE\u7F6E\u300D\u4E2D\u6DFB\u52A0\uFF0C\u4E14\u9700\u5177\u5907 Zone:Delete \u6743\u9650\uFF09" }, 400);
    const results = [];
    let removed = 0;
    for (const id of ids) {
      const dom = await db.prepare("SELECT * FROM domains WHERE id = ?").bind(id).first();
      if (!dom) {
        results.push({ id, domain: "?", ok: false, error: "\u57DF\u540D\u4E0D\u5B58\u5728" });
        continue;
      }
      if (!dom.cf_zone_id) {
        results.push({ id, domain: dom.domain, ok: false, error: "\u7F3A\u5C11 Zone ID\uFF08\u672A\u6258\u7BA1\u5230 Cloudflare\uFF09" });
        continue;
      }
      const r = await cfFetch(token, "/zones/" + dom.cf_zone_id, { method: "DELETE" });
      if (!r.ok && r.status !== 404) {
        results.push({ id, domain: dom.domain, ok: false, error: r.error });
        continue;
      }
      await db.prepare("DELETE FROM domains WHERE id = ?").bind(id).run();
      removed++;
      results.push({ id, domain: dom.domain, ok: true });
    }
    await logActivity(db, "domain", "\u6E05\u9664 CF \u57DF\u540D " + removed + " \u4E2A");
    return json({ ok: true, removed, total: ids.length, results });
  }
  return json({ error: "\u63A5\u53E3\u4E0D\u5B58\u5728" }, 404);
}
__name(handleApi, "handleApi");
async function readBody(request) {
  try {
    return await request.json() || {};
  } catch (e) {
    return {};
  }
}
__name(readBody, "readBody");
function dayStartISO(offsetDays, tz) {
  const shift = tz === "china" ? 8 * 3600 * 1e3 : 0;
  const d = new Date(Date.now() - offsetDays * 24 * 3600 * 1e3 + shift);
  const day = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  return new Date(day.getTime() - shift).toISOString();
}
__name(dayStartISO, "dayStartISO");
function parseEmail(raw) {
  raw = raw.replace(/\r\n/g, "\n");
  const hi = raw.indexOf("\n\n");
  let headerText = hi >= 0 ? raw.slice(0, hi) : raw;
  let body = hi >= 0 ? raw.slice(hi + 2) : "";
  headerText = headerText.replace(/\n[ \t]+/g, " ");
  const headers = {};
  for (const line of headerText.split("\n")) {
    const i = line.indexOf(":");
    if (i > 0) {
      const k = line.slice(0, i).trim().toLowerCase();
      const v = line.slice(i + 1).trim();
      if (!headers[k]) headers[k] = v;
    }
  }
  const subject = decodeWords(headers["subject"] || "(\u65E0\u4E3B\u9898)");
  const from = parseFrom(decodeWords(headers["from"] || ""));
  const parts = extractParts(headers["content-type"] || "text/plain", headers["content-transfer-encoding"] || "", body, 0);
  const text = (parts.text || "").slice(0, 2e4);
  const html = parts.html || (text ? "<pre>" + escapeHtml(text) + "</pre>" : "");
  const preview = (text || stripTags(parts.html || "")).replace(/\s+/g, " ").trim().slice(0, 200);
  return { subject, from, text, html, preview };
}
__name(parseEmail, "parseEmail");
function extractParts(contentType, encoding, body, depth) {
  if (depth > 4) return { text: "", html: "" };
  const ct = (contentType || "").toLowerCase();
  const bm = (contentType || "").match(/boundary\s*=\s*"?([^";]+)"?/i);
  if (bm) {
    const boundary = bm[1].trim();
    let text = "";
    let html = "";
    for (const part of splitMime(body, boundary)) {
      const pheaders = part.headers;
      const pct = getHeader(pheaders, "content-type") || "text/plain";
      const penc = getHeader(pheaders, "content-transfer-encoding") || "";
      const pcs = getCharset(pct);
      const pctLower = pct.toLowerCase();
      if (pctLower.startsWith("multipart/")) {
        const sub = extractParts(pct, penc, part.body, depth + 1);
        text = text || sub.text;
        html = html || sub.html;
      } else if (pctLower.startsWith("text/html")) {
        html = html || decodeBody(part.body, penc, pcs);
      } else if (pctLower.startsWith("text/plain")) {
        text = text || decodeBody(part.body, penc, pcs);
      }
    }
    return { text, html };
  }
  const decoded = decodeBody(body, encoding, getCharset(contentType));
  if (ct.startsWith("text/html")) return { text: stripTags(decoded), html: decoded };
  return { text: decoded, html: "" };
}
__name(extractParts, "extractParts");
function getCharset(contentType) {
  const m = (contentType || "").match(/charset\s*=\s*"?([^";\s]+)"?/i);
  return m ? m[1].toLowerCase() : "utf-8";
}
__name(getCharset, "getCharset");
function splitMime(body, boundary) {
  const out = [];
  const parts = body.split("--" + boundary);
  for (let i = 1; i < parts.length; i++) {
    let p = parts[i];
    if (p.startsWith("--")) break;
    const j = p.indexOf("\n\n");
    if (j < 0) continue;
    out.push({ headers: p.slice(0, j).replace(/\n[ \t]+/g, " "), body: p.slice(j + 2) });
  }
  return out;
}
__name(splitMime, "splitMime");
function getHeader(headerText, name) {
  const re = new RegExp("^" + name + "\\s*:\\s*(.*)$", "im");
  const m = headerText.match(re);
  return m ? m[1].trim() : "";
}
__name(getHeader, "getHeader");
function decodeBody(body, encoding, charset) {
  const enc = (encoding || "").toLowerCase().trim();
  try {
    if (enc === "base64") {
      const clean = body.replace(/[^A-Za-z0-9+/=]/g, "");
      const bin = atob(clean);
      const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
      return decodeBytes(bytes, charset);
    }
    if (enc === "quoted-printable") return decodeQP(body, charset);
    return body;
  } catch (e) {
    return body;
  }
}
__name(decodeBody, "decodeBody");
function decodeBytes(bytes, charset) {
  try {
    return new TextDecoder(charset || "utf-8").decode(bytes);
  } catch (e) {
    return new TextDecoder("utf-8").decode(bytes);
  }
}
__name(decodeBytes, "decodeBytes");
function decodeQP(s, charset) {
  s = s.replace(/=\n/g, "");
  const bytes = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "=" && i + 2 < s.length) {
      const h = s.substr(i + 1, 2);
      if (/^[0-9A-Fa-f]{2}$/.test(h)) {
        bytes.push(parseInt(h, 16));
        i += 2;
        continue;
      }
    }
    bytes.push(s.charCodeAt(i) & 255);
  }
  return decodeBytes(new Uint8Array(bytes), charset);
}
__name(decodeQP, "decodeQP");
function decodeWords(s) {
  if (!s) return "";
  return s.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, function(_all, cs, enc, txt) {
    try {
      const charset = (cs || "utf-8").toLowerCase();
      if (enc === "B" || enc === "b") {
        const bin = atob(txt.replace(/\s/g, ""));
        const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
        return new TextDecoder(charset).decode(bytes);
      }
      return txt.replace(/_/g, " ").replace(/=([0-9A-Fa-f]{2})/g, function(_m2, h) {
        return String.fromCharCode(parseInt(h, 16));
      });
    } catch (e) {
      return txt;
    }
  });
}
__name(decodeWords, "decodeWords");
function parseFrom(s) {
  const m = s.match(/^(.*?)<([^>]+)>/);
  if (m) return { name: m[1].trim().replace(/^"|"$/g, ""), address: m[2].trim() };
  return { name: "", address: s.trim() };
}
__name(parseFrom, "parseFrom");
function stripTags(html) {
  return String(html || "").replace(/<[^>]*>/g, " ");
}
__name(stripTags, "stripTags");
function escapeHtml(s) {
  return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
__name(escapeHtml, "escapeHtml");
function htmlResponse(body, status) {
  const page = '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Meamil \u90AE\u7BB1\u67E5\u8BE2</title><style>*{box-sizing:border-box;margin:0;padding:0}body{font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;background:#f5f6f8;color:#1f2329;font-size:14px}html{overflow-y:scroll;scrollbar-gutter:stable}.wrap{max-width:850px;margin:0 auto;padding:12px 16px 24px}summary.head{cursor:pointer;list-style:none;position:relative;padding-right:20px}summary.head::-webkit-details-marker{display:none}summary.head::marker{content:""}summary.head::after{content:"";position:absolute;right:8px;top:50%;width:0;height:0;transform:translateY(-50%);border-left:5px solid transparent;border-right:5px solid transparent;border-top:8px solid #86909c;transition:transform .15s}.mail:not([open])>summary.head::after{transform:translateY(-50%) rotate(-90deg)}.mail[open]>summary.head{margin-bottom:6px}.head h1{font-size:18px;word-break:break-all}.sub{color:#86909c;font-size:12px;margin-top:6px}.empty{padding:48px;text-align:center;color:#c9cdd4}.frame{width:100%;height:80vh;border:1px solid #e5e6eb;border-radius:10px;background:#fff}section+section{margin-top:12px}.content-output{font-size:15px;font-weight:500;font-family:"Microsoft YaHei Bold","Microsoft YaHei",sans-serif;word-wrap:break-word;white-space:pre-wrap;margin:0}@media (max-width:670px){.content-output{font-size:17px}}</style></head><body>' + body + "</body></html>";
  return new Response(page, {
    status: status || 200,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }
  });
}
__name(htmlResponse, "htmlResponse");
var HTML_ENTITIES = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", euro: "\u20AC", copy: "\xA9", reg: "\xAE", trade: "\u2122", hellip: "\u2026", mdash: "\u2014", ndash: "\u2013", laquo: "\xAB", raquo: "\xBB", ldquo: "\u201C", rdquo: "\u201D", lsquo: "\u2018", rsquo: "\u2019", middot: "\xB7", bull: "\u2022", deg: "\xB0", plusmn: "\xB1", times: "\xD7", divide: "\xF7", sup2: "\xB2", sup3: "\xB3", micro: "\xB5", para: "\xB6", sect: "\xA7", pound: "\xA3", yen: "\xA5", cent: "\xA2", curren: "\xA4", iexcl: "\xA1", iquest: "\xBF" };
function decodeEntities(s) {
  return String(s || "").replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, function(m, g) {
    if (g[0] === "#") {
      return String.fromCharCode(g[1].toLowerCase() === "x" ? parseInt(g.slice(2), 16) : parseInt(g.slice(1), 10));
    }
    const v = HTML_ENTITIES[g.toLowerCase()];
    return v !== void 0 ? v : m;
  });
}
__name(decodeEntities, "decodeEntities");
function htmlToText(html) {
  let s = String(html || "");
  s = s.replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, "");
  s = s.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");
  s = s.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
  s = s.replace(/<!--[\s\S]*?-->/g, "");
  s = s.replace(/<img\b[^>]*>/gi, "");
  s = s.replace(/<a\b[^>]*?\shref\s*=\s*(["'])([\s\S]*?)\1[^>]*>([\s\S]*?)<\/a>/gi, function(m, q, href, inner) {
    const text = String(inner).replace(/<[^>]*>/g, "").trim();
    const url = String(href).trim();
    if (!url || url === "#") return text;
    if (!text) return "";
    return text + "\uFF08" + url + "\uFF09";
  });
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<\/(p|div|tr|h[1-6]|li|table|section)>/gi, "\n");
  s = s.replace(/<[^>]*>/g, "");
  s = decodeEntities(s);
  s = s.replace(/\r\n/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return s;
}
__name(htmlToText, "htmlToText");
function forceBlankLinks(html) {
  return String(html || "").replace(/<a\b([^>]*)>/gi, function(m, attrs) {
    const hm = attrs.match(/\bhref\s*=\s*(["'])([\s\S]*?)\1/i);
    const href = hm ? hm[2].trim() : "";
    if (!href || href.charAt(0) === "#" || /^javascript:/i.test(href)) return m;
    const out = attrs.replace(/\s*\btarget\s*=\s*(["'])[\s\S]*?\1/i, "");
    return "<a" + out + ' target="_blank" rel="noopener noreferrer">';
  });
}
__name(forceBlankLinks, "forceBlankLinks");
var MAIL_FRAME_STYLE = "<style>*{max-width:100%!important;min-width:0!important}img,svg,object,embed,canvas,video,iframe,input,textarea,select{max-width:100%!important}img{height:auto!important}table{max-width:100%!important;width:100%!important;border-spacing:0;table-layout:fixed!important}td,th{max-width:100%!important;width:auto!important;min-width:0!important}col{width:auto!important;min-width:0!important}body,body *{overflow-wrap:anywhere;word-break:break-word;white-space:normal!important}pre,code,textarea{white-space:pre-wrap!important}</style>";
function mailFrameDoc(html) {
  const s = String(html == null ? "" : html);
  return /<head[^>]*>/i.test(s) ? s.replace(/<head[^>]*>/i, (m) => m + MAIL_FRAME_STYLE) : MAIL_FRAME_STYLE + s;
}
__name(mailFrameDoc, "mailFrameDoc");
function toCleanText(mail) {
  if (mail.body_html) return htmlToText(mail.body_html);
  if (mail.body_text) return decodeEntities(String(mail.body_text)).replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return String(mail.raw_src || "(\u6B63\u6587\u4E3A\u7A7A)").replace(/\r\n/g, "\n").trim();
}
__name(toCleanText, "toCleanText");
function wrapLinks(text) {
  return String(text || "").replace(/(?<!（)\b((?:https?:[/][/]|mailto:)[^\s（）<>]+)(?!）)/gi, "\uFF08$1\uFF09");
}
__name(wrapLinks, "wrapLinks");
function fmtPubPlainTime(iso, tz) {
  if (!iso) return "";
  const p = /* @__PURE__ */ __name(function(n) {
    return (n < 10 ? "0" : "") + n;
  }, "p");
  const d = new Date(iso);
  if (tz === "china") {
    const c = new Date(d.getTime() + 8 * 3600 * 1e3);
    return c.getUTCFullYear() + "-" + p(c.getUTCMonth() + 1) + "-" + p(c.getUTCDate()) + " " + p(c.getUTCHours()) + ":" + p(c.getUTCMinutes()) + ":" + p(c.getUTCSeconds());
  }
  return iso.slice(0, 10) + " " + iso.slice(11, 19);
}
__name(fmtPubPlainTime, "fmtPubPlainTime");
function plainTextResponse(content, status) {
  const page = '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Meamil \u90AE\u7BB1\u67E5\u8BE2</title><style>html{overflow-y:scroll;scrollbar-gutter:stable}.content-output{font-size:15px;font-weight:500;font-family:"Microsoft YaHei Bold","Microsoft YaHei",sans-serif;word-wrap:break-word;white-space:pre-wrap;margin:0}@media (max-width:670px){.content-output{font-size:17px}}</style></head><body><pre class="content-output">' + escapeHtml(content) + "</pre></body></html>";
  return new Response(page, {
    status: status || 200,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }
  });
}
__name(plainTextResponse, "plainTextResponse");
function ruleKws(str) {
  return String(str || "").split("|").map((s) => s.trim()).filter(Boolean);
}
__name(ruleKws, "ruleKws");
function ruleFieldHit(value, keywords) {
  const v = String(value || "").toLowerCase();
  for (const kw of keywords) {
    if (kw && v.indexOf(String(kw).toLowerCase()) >= 0) return true;
  }
  return false;
}
__name(ruleFieldHit, "ruleFieldHit");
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
  if (!hits.length) return false;
  return rule.match_type === "equal" ? hits.every(Boolean) : hits.some(Boolean);
}
__name(ruleMatchMail, "ruleMatchMail");
function ruleParseBlockList(v) {
  try {
    const arr = JSON.parse(v || "[]");
    return Array.isArray(arr) ? arr : [];
  } catch (e) {
    return [];
  }
}
__name(ruleParseBlockList, "ruleParseBlockList");
function ruleApplyBlockList(text, blockList) {
  const norm = /* @__PURE__ */ __name((s) => String(s || "").replace(/\s+/g, " ").trim(), "norm");
  let out = norm(text);
  for (const pair of blockList || []) {
    const start = norm(pair && pair.start);
    const end = norm(pair && pair.end);
    if (!start && !end) continue;
    for (; ; ) {
      if (start) {
        const i = out.indexOf(start);
        if (i < 0) break;
        if (!end) {
          out = out.slice(0, i);
          break;
        }
        const j = out.indexOf(end, i + start.length);
        if (j < 0) {
          out = out.slice(0, i);
          break;
        }
        out = out.slice(0, i) + out.slice(j + end.length);
      } else {
        const j = out.indexOf(end);
        if (j < 0) break;
        out = out.slice(j + end.length);
        break;
      }
    }
  }
  return out;
}
__name(ruleApplyBlockList, "ruleApplyBlockList");
function ruleTruncateChars(text, n) {
  const arr = Array.from(String(text || ""));
  return arr.length <= n ? String(text || "") : arr.slice(0, n).join("");
}
__name(ruleTruncateChars, "ruleTruncateChars");
function ruleAddrPure(s) {
  if (!s) return "Unknown";
  const m = String(s).match(/<([^>]+)>/);
  return m ? m[1].trim() : String(s).replace(/["']/g, "").trim();
}
__name(ruleAddrPure, "ruleAddrPure");
function renderRuleChain(rules, allRows, tz, lineStyle) {
  const parts = [];
  let htmlSeq = 0;
  const cleanCache = /* @__PURE__ */ new Map();
  const cleanOf = /* @__PURE__ */ __name((m) => {
    let e = cleanCache.get(m);
    if (!e) {
      const clean = toCleanText(m);
      e = { clean, lower: clean.toLowerCase() };
      cleanCache.set(m, e);
    }
    return e;
  }, "cleanOf");
  for (const rule of rules) {
    const scope = Math.max(1, Math.min(1e3, parseInt(rule.search_scope, 10) || 5));
    const rows = allRows.slice(0, scope);
    const matched = rows.filter((r) => ruleMatchMail(rule, r, cleanOf));
    const count = Math.max(1, Math.min(1e3, parseInt(rule.show_count, 10) || 1));
    const shown = matched.slice(0, count);
    if (!shown.length) continue;
    const chars = Math.max(1, Math.min(1e5, parseInt(rule.show_chars, 10) || 500));
    const blocks = ruleParseBlockList(rule.block_list);
    if (rule.show_mode === "html") {
      for (const mail of shown) {
        const html = recvRealHtml(mail) || "<pre>" + escapeHtml(mail.body_text || "") + "</pre>";
        const openAttr = htmlSeq++ === 0 ? " open" : "";
        parts.push({
          type: "html",
          html: '<details class="mail"' + openAttr + '><summary class="head"><h1>' + escapeHtml(mail.subject || "(\u65E0\u4E3B\u9898)") + '</h1><div class="sub">\u53D1\u4EF6\u4EBA\uFF1A' + escapeHtml(mail.from_name ? mail.from_name + " <" + mail.from_addr + ">" : mail.from_addr) + "\u3000\u6536\u4EF6\u4EBA\uFF1A" + escapeHtml(mail.to_addr) + "\u3000\u65F6\u95F4\uFF1A" + fmtPubPlainTime(mail.received_at, tz) + '</div></summary><iframe class="frame" sandbox="allow-popups allow-popups-to-escape-sandbox" srcdoc="' + escapeHtml(forceBlankLinks(mailFrameDoc(html))) + '"></iframe></details>'
        });
      }
    } else {
      const lines = [];
      for (const mail of shown) {
        let text = ruleApplyBlockList(cleanOf(mail).clean, blocks);
        text = wrapLinks(text).replace(/\s+/g, " ").trim();
        const bodyOut = ruleTruncateChars(text, chars);
        lines.push(
          lineStyle === "addr" ? fmtPubPlainTime(mail.received_at, tz) + " | " + ruleAddrPure(mail.from_addr) + " -> " + ruleAddrPure(mail.to_addr) + " | " + bodyOut : fmtPubPlainTime(mail.received_at, tz) + " | " + bodyOut
        );
      }
      parts.push({ type: "text", lines });
    }
  }
  if (!parts.length) {
    if (rules.some((r) => r.show_mode === "html")) return htmlResponse('<div class="wrap"><div class="empty">\u6682\u65E0\u5339\u914D\u5185\u5BB9</div></div>');
    return lineStyle === "addr" ? recvPlainText("\u6682\u65E0\u5339\u914D\u5185\u5BB9") : plainTextResponse("\u6682\u65E0\u5339\u914D\u5185\u5BB9");
  }
  const textLines = [];
  let hasHtml = false;
  for (const p of parts) {
    if (p.type === "html") hasHtml = true;
    else textLines.push(...p.lines);
  }
  if (!hasHtml) {
    return lineStyle === "addr" ? recvPlainText(textLines.join("\n\n")) : plainTextResponse(textLines.join("\n\n"));
  }
  let inner = "";
  for (const p of parts) {
    if (p.type === "html") inner += "<section>" + p.html + "</section>";
    else if (p.lines.length) inner += '<section><pre class="content-output">' + escapeHtml(p.lines.join("\n\n")) + "</pre></section>";
  }
  return htmlResponse('<div class="wrap">' + inner + "</div>");
}
__name(renderRuleChain, "renderRuleChain");
async function renderRuleQuery(db, mb) {
  const tz = await getSetting(db, "mailTime", "original");
  const bound = (await db.prepare("SELECT r.* FROM mailbox_rules mr JOIN rules r ON r.id = mr.rule_id WHERE mr.mailbox_id = ? ORDER BY r.id ASC").bind(mb.id).all()).results || [];
  if (!bound.length) {
    return htmlResponse('<div class="wrap"><div class="empty">\u6682\u65E0\u5173\u8054\u89C4\u5219\uFF08\u5728\u300C\u5168\u90E8\u90AE\u7BB1\u300D\u7684\u6DFB\u52A0/\u7F16\u8F91\u91CC\u4E3A\u8BE5\u90AE\u7BB1\u9009\u62E9\u89C4\u5219\uFF09</div></div>');
  }
  const rules = bound.filter((r) => r.status);
  if (!rules.length) return htmlResponse('<div class="wrap"><div class="empty">\u6682\u65E0\u542F\u7528\u89C4\u5219</div></div>');
  const maxScope = rules.reduce((m, r) => Math.max(m, Math.max(1, Math.min(1e3, parseInt(r.search_scope, 10) || 5))), 1);
  const allRows = (await db.prepare(
    "SELECT id, from_name, from_addr, to_addr, subject, received_at, body_text, body_html FROM emails WHERE to_addr = ? ORDER BY received_at DESC, id DESC LIMIT ?"
  ).bind(mb.address, maxScope).all()).results || [];
  return renderRuleChain(rules, allRows, tz, "plain");
}
__name(renderRuleQuery, "renderRuleQuery");
async function renderQueryPage(db, code) {
  const mb = await db.prepare("SELECT id, address FROM mailboxes WHERE query_code = ?").bind(code).first();
  if (!mb) return htmlResponse('<div class="wrap"><div class="empty">\u67E5\u8BE2\u7801\u4E0D\u5B58\u5728\u6216\u5DF2\u5931\u6548</div></div>', 404);
  return renderRuleQuery(db, mb);
}
__name(renderQueryPage, "renderQueryPage");
var FWD_TG_TYPES = { user: "\u4E2A\u4EBA\u8D26\u53F7", group: "\u7FA4\u7EC4", channel: "\u9891\u9053" };
var FWD_VERIFY_TTL_MS = 10 * 60 * 1e3;
function normalizeTgTarget(v) {
  let s = String(v || "").trim();
  if (!s) return "";
  if (/^-?\d{3,}$/.test(s)) return s;
  return "@" + s.replace(/^@/, "");
}
__name(normalizeTgTarget, "normalizeTgTarget");
function isValidTgTarget(v) {
  return /^@?[A-Za-z][A-Za-z0-9_]{3,}$/.test(v) || /^-?\d{3,}$/.test(v);
}
__name(isValidTgTarget, "isValidTgTarget");
function normalizeForward(input, base) {
  const pick = /* @__PURE__ */ __name((k, d) => input[k] !== void 0 ? String(input[k] ?? "") : base ? String(base[k] ?? "") : d, "pick");
  const kind = pick("kind", "email").trim().toLowerCase() === "tg" ? "tg" : "email";
  let target = pick("target", "").trim();
  let tg_type = "";
  let botIds = [];
  if (kind === "email") {
    target = target.toLowerCase();
    if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(target)) return { error: "\u90AE\u7BB1\u5730\u5740\u683C\u5F0F\u4E0D\u6B63\u786E" };
  } else {
    tg_type = pick("tg_type", "").trim().toLowerCase();
    if (!FWD_TG_TYPES[tg_type]) return { error: "\u8BF7\u9009\u62E9 TG \u7C7B\u578B\uFF08\u4E2A\u4EBA\u8D26\u53F7/\u7FA4\u7EC4/\u9891\u9053\uFF09" };
    target = normalizeTgTarget(target);
    if (!isValidTgTarget(target)) return { error: "TG \u6807\u8BC6\u683C\u5F0F\u4E0D\u6B63\u786E\uFF08@\u7528\u6237\u540D \u6216 \u6570\u5B57 chat id\uFF09" };
    const raw = input.bot_ids !== void 0 ? input.bot_ids : base ? base.bot_ids : [];
    let arr = raw;
    if (typeof arr === "string") {
      try {
        arr = JSON.parse(arr);
      } catch (e) {
        arr = [];
      }
    }
    if (!Array.isArray(arr)) arr = [];
    botIds = [...new Set(arr.map((x) => parseInt(x, 10)).filter(Boolean))];
    if (!botIds.length) return { error: "\u8BF7\u81F3\u5C11\u9009\u62E9\u4E00\u4E2A\u5DF2\u5728\u300CTGBot \u8BBE\u7F6E\u300D\u914D\u7F6E\u7684 Bot" };
  }
  const name = pick("name", "").trim();
  if (!name) return { error: "\u89C4\u5219\u540D\u79F0\u4E0D\u80FD\u4E3A\u7A7A" };
  if (name.length > 100) return { error: "\u89C4\u5219\u540D\u79F0\u6700\u957F 100 \u4E2A\u5B57\u7B26" };
  const sender = pick("sender", "").trim();
  const recipient = pick("recipient", "").trim();
  const subject = pick("subject", "").trim();
  const body = pick("body", "").trim();
  if (!sender && !recipient && !subject && !body) return { error: "\u53D1\u4EF6\u4EBA\u3001\u6536\u4EF6\u4EBA\u3001\u4E3B\u9898\u3001\u6B63\u6587\u81F3\u5C11\u586B\u5199\u4E00\u9879" };
  let mt = pick("match_type", "contains").trim();
  mt = mt === "equal" || mt === "\u7B49\u503C" || mt === "\u5168\u90E8\u5339\u914D" ? "equal" : "contains";
  const blockRaw = input.block_list !== void 0 ? input.block_list : base ? base.block_list : void 0;
  const block_list = normalizeBlockList(blockRaw === void 0 ? "[]" : blockRaw);
  let chars = parseInt(input.show_chars !== void 0 ? input.show_chars : base ? base.show_chars : 500, 10);
  if (!Number.isFinite(chars)) chars = 500;
  const show_chars = Math.max(1, Math.min(1e5, chars));
  let days = parseInt(input.valid_days !== void 0 ? input.valid_days : base ? base.valid_days : 0, 10);
  if (!Number.isFinite(days) || days < 0) days = 0;
  const valid_days = Math.min(3650, days);
  let expires_at = null;
  if (valid_days > 0) {
    if (base && base.valid_days === valid_days && base.expires_at) expires_at = base.expires_at;
    else expires_at = new Date(Date.now() + valid_days * 864e5).toISOString();
  }
  const status = input.status !== void 0 ? input.status ? 1 : 0 : base ? base.status ? 1 : 0 : 1;
  return { kind, target, tg_type, bot_ids: JSON.stringify(botIds), name, sender, recipient, subject, body, match_type: mt, block_list, show_chars, valid_days, expires_at, status };
}
__name(normalizeForward, "normalizeForward");
function forwardFingerprint(f) {
  let bots = [];
  try {
    bots = JSON.parse(f.bot_ids || "[]");
  } catch (e) {
  }
  return JSON.stringify([
    f.kind,
    String(f.target || "").toLowerCase(),
    f.tg_type || "",
    (bots || []).map(Number).sort((a, b) => a - b),
    f.name,
    f.sender,
    f.recipient,
    f.subject,
    f.body,
    f.match_type,
    f.block_list,
    String(f.show_chars),
    String(f.valid_days)
  ]);
}
__name(forwardFingerprint, "forwardFingerprint");
async function forwardDupExists(db, f, exceptId) {
  const rows = (await db.prepare("SELECT * FROM forwards WHERE kind = ? AND LOWER(target) = ?").bind(f.kind, String(f.target).toLowerCase()).all()).results || [];
  const fp = forwardFingerprint(f);
  for (const r of rows) {
    if (exceptId && r.id === exceptId) continue;
    if (forwardFingerprint(r) === fp) return r.id;
  }
  return 0;
}
__name(forwardDupExists, "forwardDupExists");
async function fwdValidateRefs(db, f) {
  if (f.kind !== "tg") return {};
  let ids = [];
  try {
    ids = JSON.parse(f.bot_ids || "[]");
  } catch (e) {
  }
  for (const id of ids) {
    const b = await db.prepare("SELECT id FROM tg_bots WHERE id = ?").bind(id).first();
    if (!b) return { error: "\u6240\u9009 TGBot \u4E0D\u5B58\u5728\uFF08\u8BF7\u5148\u5728\u300CTGBot \u8BBE\u7F6E\u300D\u91CC\u914D\u7F6E\uFF09" };
  }
  return {};
}
__name(fwdValidateRefs, "fwdValidateRefs");
async function insertForward(db, f) {
  await db.prepare("INSERT INTO forwards (kind, target, tg_type, bot_ids, name, sender, recipient, subject, body, match_type, block_list, show_chars, valid_days, expires_at, status, fwd_count, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?)").bind(f.kind, f.target, f.tg_type, f.bot_ids, f.name, f.sender, f.recipient, f.subject, f.body, f.match_type, f.block_list, f.show_chars, f.valid_days, f.expires_at, f.status, nowISO()).run();
}
__name(insertForward, "insertForward");
function forwardRowOut(row, botMap) {
  let botIds = [];
  try {
    botIds = JSON.parse(row.bot_ids || "[]");
  } catch (e) {
  }
  const bots = botIds.map((id) => botMap[id]).filter(Boolean).map((b) => ({ id: b.id, name: b.name, username: b.username }));
  let valid_state = "permanent";
  let remain_days = null;
  if (row.expires_at) {
    const ms = Date.parse(row.expires_at) - Date.now();
    if (ms <= 0) {
      valid_state = "expired";
      remain_days = 0;
    } else {
      valid_state = "valid";
      remain_days = Math.ceil(ms / 864e5);
    }
  }
  return {
    id: row.id,
    kind: row.kind,
    target: row.target,
    tg_type: row.tg_type || "",
    bot_ids: botIds,
    bots,
    name: row.name,
    sender: row.sender,
    recipient: row.recipient,
    subject: row.subject,
    body: row.body,
    match_type: row.match_type,
    block_list: row.block_list || "[]",
    show_chars: row.show_chars,
    valid_days: row.valid_days,
    expires_at: row.expires_at || "",
    status: row.status ? 1 : 0,
    fwd_count: row.fwd_count || 0,
    created_at: row.created_at,
    valid_state,
    remain_days
  };
}
__name(forwardRowOut, "forwardRowOut");
function forwardFilterMatch(it, filter) {
  switch (filter) {
    case "email-on":
      return it.kind === "email" && it.status === 1;
    case "email-off":
      return it.kind === "email" && it.status === 0;
    case "tg-on":
      return it.kind === "tg" && it.status === 1;
    case "tg-off":
      return it.kind === "tg" && it.status === 0;
    case "email-valid":
      return it.kind === "email" && it.valid_state !== "expired";
    case "email-expired":
      return it.kind === "email" && it.valid_state === "expired";
    case "tg-valid":
      return it.kind === "tg" && it.valid_state !== "expired";
    case "tg-expired":
      return it.kind === "tg" && it.valid_state === "expired";
    default:
      return true;
  }
}
__name(forwardFilterMatch, "forwardFilterMatch");
async function fwdCfAuth(db) {
  const token = await getSetting(db, "cf_api_token", "");
  if (!token) return { token: "", account: "" };
  const account = await cfAccountId(db, token);
  return { token, account };
}
__name(fwdCfAuth, "fwdCfAuth");
async function fwdCfFindAddress(token, account, email) {
  let found = null;
  for (const v of ["true", "false"]) {
    const r = await cfFetch(token, "/accounts/" + account + "/email/routing/addresses?per_page=1000&verified=" + v);
    if (!r.ok || !Array.isArray(r.result)) continue;
    for (const it of r.result) {
      if (String(it.email || "").toLowerCase() !== email) continue;
      if (!found || it.verified) found = it;
      if (it.verified) return it;
    }
  }
  return found;
}
__name(fwdCfFindAddress, "fwdCfFindAddress");
async function fwdMarkVerified(db, email, source) {
  const now = nowISO();
  await db.prepare(
    "INSERT INTO fwd_verify (email, code_hash, code_expires, tries, verified_at, cf_verified_at) VALUES (?, '', '', 0, ?, ?) ON CONFLICT(email) DO UPDATE SET verified_at = excluded.verified_at, cf_verified_at = COALESCE(excluded.cf_verified_at, fwd_verify.cf_verified_at)"
  ).bind(email, now, source === "cf" ? now : null).run();
}
__name(fwdMarkVerified, "fwdMarkVerified");
async function fwdVerifiedSet(db, emails) {
  const set = /* @__PURE__ */ new Set();
  const rows = (await db.prepare("SELECT email FROM fwd_verify WHERE verified_at IS NOT NULL").all()).results || [];
  for (const r of rows) set.add(String(r.email).toLowerCase());
  const missing = [...new Set((emails || []).map((x) => String(x).toLowerCase()))].filter((e) => e && !set.has(e));
  const auth = await fwdCfAuth(db);
  if (missing.length && auth.token && auth.account) {
    for (const v of ["true", "false"]) {
      const r = await cfFetch(auth.token, "/accounts/" + auth.account + "/email/routing/addresses?per_page=1000&verified=" + v);
      if (!r.ok || !Array.isArray(r.result)) continue;
      for (const it of r.result) {
        const e = String(it.email || "").toLowerCase();
        if (it.verified && missing.indexOf(e) >= 0 && !set.has(e)) {
          set.add(e);
          await fwdMarkVerified(db, e, "cf");
        }
      }
    }
  }
  return set;
}
__name(fwdVerifiedSet, "fwdVerifiedSet");
async function fwdPickFrom(db) {
  const row = await db.prepare("SELECT domain FROM domains WHERE status = 1 ORDER BY route_status DESC, active DESC, id ASC LIMIT 1").first();
  return row && row.domain ? "noreply@" + row.domain : "";
}
__name(fwdPickFrom, "fwdPickFrom");
function b64utf8(str) {
  const bytes = new TextEncoder().encode(String(str == null ? "" : str));
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}
__name(b64utf8, "b64utf8");
function fwdEncodeHeader(s) {
  return "=?UTF-8?B?" + b64utf8(s) + "?=";
}
__name(fwdEncodeHeader, "fwdEncodeHeader");
function fwdWrap76(s) {
  return String(s || "").replace(/(.{76})/g, "$1\r\n");
}
__name(fwdWrap76, "fwdWrap76");
function fwdRawMime(fromAddr, fromName, to, subject, text) {
  const domain = fromAddr.split("@")[1] || "localhost";
  const lines = [
    "From: " + (fromName ? fwdEncodeHeader(fromName) + " <" + fromAddr + ">" : fromAddr),
    "To: " + to,
    "Subject: " + fwdEncodeHeader(subject || "(\u65E0\u4E3B\u9898)"),
    "Date: " + (/* @__PURE__ */ new Date()).toUTCString(),
    "Message-ID: <" + randomHex(12) + "@" + domain + ">",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    fwdWrap76(b64utf8(text)),
    ""
  ];
  return lines.join("\r\n");
}
__name(fwdRawMime, "fwdRawMime");
async function fwdSendEmailRaw(env, from, to, subject, text) {
  try {
    const raw = fwdRawMime(from, "Meamil \u8F6C\u53D1", to, subject, text);
    let msg;
    try {
      const mod = await import("cloudflare:email");
      msg = new mod.EmailMessage({ from, to, raw });
    } catch (e) {
      msg = { from, to, raw };
    }
    await env.SEND_EMAIL.send(msg);
    return "";
  } catch (e) {
    return e && e.message || "\u53D1\u9001\u5931\u8D25";
  }
}
__name(fwdSendEmailRaw, "fwdSendEmailRaw");
async function tgApi(token, method, params) {
  try {
    const res = await fetch("https://api.telegram.org/bot" + token + "/" + method, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(params || {})
    });
    let data = null;
    try {
      data = await res.json();
    } catch (e) {
    }
    if (data && data.ok) return { ok: true, result: data.result };
    return { ok: false, error: data && data.description || "HTTP " + res.status };
  } catch (e) {
    return { ok: false, network: true, error: e && e.message || "\u7F51\u7EDC\u9519\u8BEF" };
  }
}
__name(tgApi, "tgApi");
function tgChunks(text) {
  const arr = Array.from(String(text == null ? "" : text));
  const out = [];
  for (let i = 0; i < arr.length; i += 4e3) out.push(arr.slice(i, i + 4e3).join(""));
  return out.length ? out : [""];
}
__name(tgChunks, "tgChunks");
async function fwdSendTg(db, row, text) {
  let botIds = [];
  try {
    botIds = JSON.parse(row.bot_ids || "[]");
  } catch (e) {
  }
  const errors = [];
  let ok = false;
  for (const id of botIds) {
    const bot = await db.prepare("SELECT * FROM tg_bots WHERE id = ?").bind(id).first();
    if (!bot) {
      errors.push("Bot #" + id + " \u4E0D\u5B58\u5728");
      continue;
    }
    let sent = true;
    for (const chunk of tgChunks(text)) {
      const r = await tgApi(bot.token, "sendMessage", { chat_id: row.target, text: chunk });
      if (!r.ok) {
        sent = false;
        errors.push(bot.name + "\uFF1A" + r.error);
        break;
      }
    }
    if (sent) ok = true;
  }
  return { ok, error: errors.join("\uFF1B") };
}
__name(fwdSendTg, "fwdSendTg");
function fwdBuildLine(row, mail, tz) {
  const blocks = ruleParseBlockList(row.block_list);
  let text = ruleApplyBlockList(toCleanText(mail), blocks);
  text = wrapLinks(text).replace(/\s+/g, " ").trim();
  text = ruleTruncateChars(text, Math.max(1, Math.min(1e5, parseInt(row.show_chars, 10) || 500)));
  return fmtPubPlainTime(mail.received_at, tz) + " | " + text;
}
__name(fwdBuildLine, "fwdBuildLine");
async function processForwards(env, mail) {
  const db = env.db;
  const rows = (await db.prepare("SELECT * FROM forwards WHERE status = 1").all()).results || [];
  if (!rows.length) return;
  const tz = await getSetting(db, "mailTime", "original");
  const now = Date.now();
  const subj = mail.subject || "(\u65E0\u4E3B\u9898)";
  for (const row of rows) {
    if (row.expires_at && Date.parse(row.expires_at) <= now) continue;
    if (!ruleMatchMail(row, mail)) continue;
    const line = fwdBuildLine(row, mail, tz);
    let ok = false;
    let err = "";
    if (row.kind === "email") {
      const from = await fwdPickFrom(db);
      if (!env.SEND_EMAIL) err = "\u672A\u914D\u7F6E send_email \u53D1\u4FE1\u7ED1\u5B9A\uFF08wrangler.toml\uFF09";
      else if (!from) err = "\u672A\u767B\u8BB0\u53EF\u7528\u53D1\u4EF6\u57DF\u540D\uFF08\u8BF7\u5148\u5728\u300C\u57DF\u540D\u7BA1\u7406\u300D\u6DFB\u52A0\u57DF\u540D\uFF09";
      else err = await fwdSendEmailRaw(env, from, row.target, subj, line);
      ok = !err;
    } else {
      const r = await fwdSendTg(db, row, subj + "\n" + line);
      ok = r.ok;
      err = r.error;
    }
    if (ok) {
      await db.prepare("UPDATE forwards SET fwd_count = fwd_count + 1 WHERE id = ?").bind(row.id).run();
      await logActivity(db, "forward", "\u8F6C\u53D1\u6210\u529F \u2192 " + (row.kind === "email" ? "\u90AE\u7BB1 " : "TG ") + row.target + "\uFF08" + subj + "\uFF09");
    } else {
      await logActivity(db, "forward", "\u8F6C\u53D1\u5931\u8D25 \u2192 " + (row.kind === "email" ? "\u90AE\u7BB1 " : "TG ") + row.target + "\uFF1A" + String(err).slice(0, 120));
    }
  }
}
__name(processForwards, "processForwards");
async function addForwardsBatch(db, items) {
  const list = Array.isArray(items) ? items.slice(0, 500) : [];
  if (!list.length) return json({ error: "\u6CA1\u6709\u53EF\u5BFC\u5165\u7684\u8F6C\u53D1\u914D\u7F6E" }, 400);
  const emails = [];
  for (const raw of list) {
    const f = normalizeForward(raw || {});
    if (!f.error && f.kind === "email" && emails.indexOf(f.target) < 0) emails.push(f.target);
  }
  const verified = await fwdVerifiedSet(db, emails);
  const results = [];
  const seen = /* @__PURE__ */ new Set();
  let added = 0;
  let skipped = 0;
  for (const raw of list) {
    const line = raw && raw.line ? String(raw.line) : "";
    const f = normalizeForward(raw || {});
    if (f.error) {
      results.push({ line, ok: false, error: f.error });
      continue;
    }
    const check = await fwdValidateRefs(db, f);
    if (check.error) {
      results.push({ line, ok: false, error: check.error });
      continue;
    }
    if (f.kind === "email" && !verified.has(f.target)) {
      results.push({ line, ok: false, error: "\u8BE5\u90AE\u7BB1\u5C1A\u672A\u9A8C\u8BC1\uFF0C\u8BF7\u5148\u5728\u300C\u6DFB\u52A0\u8F6C\u53D1 \u2192 \u6DFB\u52A0\u90AE\u7BB1\u300D\u91CC\u5B8C\u6210\u90AE\u7BB1\u9A8C\u8BC1" });
      continue;
    }
    const fp = forwardFingerprint(f);
    if (seen.has(fp) || await forwardDupExists(db, f, 0)) {
      skipped++;
      results.push({ line, ok: false, skipped: true, error: "\u5DF2\u5B58\u5728\u76F8\u540C\u914D\u7F6E\uFF0C\u4E0D\u5141\u8BB8\u91CD\u590D\u521B\u5EFA" });
      continue;
    }
    seen.add(fp);
    await insertForward(db, f);
    added++;
    results.push({ line, ok: true });
  }
  await logActivity(db, "forward", "\u6279\u91CF\u5BFC\u5165\u8F6C\u53D1\u914D\u7F6E " + added + " \u6761");
  return json({ ok: true, added, skipped, total: list.length, results });
}
__name(addForwardsBatch, "addForwardsBatch");
var RECV_SWITCH_SETTING = "recvApi";
var RECV_KEY_SETTING = "apiKey";
var RECV_PUBLIC_TOKEN_SETTING = "publicToken";
function timingSafeEqualStr(a, b) {
  const enc = new TextEncoder();
  const ab = enc.encode(String(a == null ? "" : a));
  const bb = enc.encode(String(b == null ? "" : b));
  let diff = ab.length ^ bb.length;
  const n = Math.max(ab.length, bb.length);
  for (let i = 0; i < n; i++) diff |= (ab[i] || 0) ^ (bb[i] || 0);
  return diff === 0;
}
__name(timingSafeEqualStr, "timingSafeEqualStr");
function b64urlEncode(str) {
  const bytes = new TextEncoder().encode(String(str));
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
__name(b64urlEncode, "b64urlEncode");
function b64urlDecode(s) {
  const t = String(s || "").replace(/-/g, "+").replace(/_/g, "/");
  return atob(t + "=".repeat((4 - t.length % 4) % 4));
}
__name(b64urlDecode, "b64urlDecode");
function recvDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch (e) {
    return s;
  }
}
__name(recvDecode, "recvDecode");
async function recvHmacB64url(secret, data) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const buf = await crypto.subtle.sign("HMAC", key, enc.encode(data));
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
__name(recvHmacB64url, "recvHmacB64url");
async function recvJwtSign(db, payload, expiresInSeconds) {
  const secret = await getSetting(db, "secret", "");
  const now = Math.floor(Date.now() / 1e3);
  const full = Object.assign({}, payload, { iat: now });
  if (expiresInSeconds) full.exp = now + expiresInSeconds;
  const data = b64urlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" })) + "." + b64urlEncode(JSON.stringify(full));
  return data + "." + await recvHmacB64url(secret, data);
}
__name(recvJwtSign, "recvJwtSign");
async function recvJwtVerify(db, token) {
  try {
    const parts = String(token || "").split(".");
    if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return null;
    const secret = await getSetting(db, "secret", "");
    const sig = await recvHmacB64url(secret, parts[0] + "." + parts[1]);
    if (!timingSafeEqualStr(sig, parts[2])) return null;
    const payload = JSON.parse(b64urlDecode(parts[1]));
    const now = Math.floor(Date.now() / 1e3);
    if (payload.exp && payload.exp < now) return null;
    return payload;
  } catch (e) {
    return null;
  }
}
__name(recvJwtVerify, "recvJwtVerify");
function recvExtractKey(request, url) {
  const auth = request.headers.get("authorization") || "";
  if (/^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, "").trim();
  return request.headers.get("x-admin-auth") || request.headers.get("x-api-key") || url.searchParams.get("key") || url.searchParams.get("api_key") || "";
}
__name(recvExtractKey, "recvExtractKey");
async function recvKeyOk(request, env, url) {
  const configured = await getSetting(env.db, RECV_KEY_SETTING, "");
  if (!configured) return false;
  const key = recvExtractKey(request, url);
  return !!key && timingSafeEqualStr(key, configured);
}
__name(recvKeyOk, "recvKeyOk");
function recvUnauthorized(shape) {
  if (shape === "cf") return json({ message: "Unauthorized" }, 401);
  if (shape === "envelope") return recvFail(401, "Unauthorized");
  return json({ error: "Unauthorized" }, 401);
}
__name(recvUnauthorized, "recvUnauthorized");
async function recvGuard(ctx, shape) {
  if (!ctx.enabled) return recvUnauthorized(shape);
  if (!await recvKeyOk(ctx.request, ctx.env, ctx.url)) return recvUnauthorized(shape);
  return null;
}
__name(recvGuard, "recvGuard");
async function recvPublicTokenOk(ctx) {
  if (!ctx.enabled) return false;
  const db = ctx.env.db;
  const auth = ctx.request.headers.get("authorization") || "";
  const provided = (auth && !/^bearer\s+/i.test(auth) ? auth.trim() : "") || ctx.url.searchParams.get("api_key") || recvExtractKey(ctx.request, ctx.url);
  if (!provided) return false;
  const dyn = await getSetting(db, RECV_PUBLIC_TOKEN_SETTING, "");
  const configured = await getSetting(db, RECV_KEY_SETTING, "");
  return !!dyn && timingSafeEqualStr(provided, dyn) || !!configured && timingSafeEqualStr(provided, configured);
}
__name(recvPublicTokenOk, "recvPublicTokenOk");
async function recvResolveAddress(ctx) {
  const db = ctx.env.db;
  const auth = ctx.request.headers.get("authorization") || "";
  const configured = await getSetting(db, RECV_KEY_SETTING, "");
  if (/^bearer\s+/i.test(auth)) {
    const token = auth.replace(/^bearer\s+/i, "").trim();
    if (configured && timingSafeEqualStr(token, configured)) {
      return ctx.url.searchParams.get("address") || null;
    }
    const payload = await recvJwtVerify(db, token);
    const rawAddr = payload && (payload.address || payload.email);
    const address = rawAddr ? String(rawAddr) : "";
    if (!address) return null;
    const requested = ctx.url.searchParams.get("address");
    if (requested && requested.toLowerCase() !== address.toLowerCase()) return null;
    return address;
  }
  if (await recvKeyOk(ctx.request, ctx.env, ctx.url)) {
    return ctx.url.searchParams.get("address") || null;
  }
  return null;
}
__name(recvResolveAddress, "recvResolveAddress");
function recvOk(data) {
  return json({ code: 200, message: "success", data: data === void 0 ? null : data }, 200);
}
__name(recvOk, "recvOk");
function recvFail(code, message) {
  return json({ code, message }, 200);
}
__name(recvFail, "recvFail");
function recvStripHtml(html) {
  return String(html || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}
__name(recvStripHtml, "recvStripHtml");
function recvMessageId(row) {
  const m = String(row.raw_src || "").match(/^Message-ID:\s*(.+)$/im);
  return m ? m[1].trim() : "";
}
__name(recvMessageId, "recvMessageId");
function recvBuildRaw(row, text) {
  const body = String(text || "").replace(/=/g, "=3D");
  const from = row.from_name ? row.from_name + " <" + (row.from_addr || "") + ">" : "<" + (row.from_addr || "") + ">";
  return [
    "From: " + from,
    "To: <" + (row.to_addr || "") + ">",
    "Subject: " + (row.subject || ""),
    "Content-Type: text/plain; charset=utf-8",
    "",
    body
  ].join("\r\n");
}
__name(recvBuildRaw, "recvBuildRaw");
function recvFmtApiTime(iso) {
  const s = String(iso == null ? "" : iso);
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(s) ? s.slice(0, 10) + " " + s.slice(11, 19) : s;
}
__name(recvFmtApiTime, "recvFmtApiTime");
var NO_SUBJECT = "(\u65E0\u4E3B\u9898)";
function recvRealHtml(row) {
  const html = row.body_html || "";
  if (!html) return "";
  return html === "<pre>" + escapeHtml(row.body_text || "") + "</pre>" ? "" : html;
}
__name(recvRealHtml, "recvRealHtml");
function recvToCfMail(row) {
  const html = recvRealHtml(row);
  const text = row.body_text || recvStripHtml(html);
  return {
    id: row.id,
    message_id: recvMessageId(row),
    created_at: recvFmtApiTime(row.received_at),
    subject: row.subject === NO_SUBJECT ? "" : row.subject || "",
    raw: recvBuildRaw(row, text),
    text,
    html: html ? [html] : [],
    from: row.from_addr || "",
    source: row.from_addr || "",
    to: row.to_addr || "",
    address: row.to_addr || ""
  };
}
__name(recvToCfMail, "recvToCfMail");
function recvMapMessage(row) {
  return {
    id: row.id,
    message_id: recvMessageId(row),
    source: row.from_addr || "",
    to: row.to_addr || "",
    sender: row.from_name ? row.from_name + " <" + row.from_addr + ">" : row.from_addr || "",
    subject: row.subject === NO_SUBJECT ? null : row.subject || null,
    text: row.body_text || recvRealHtml(row) || "",
    html: recvRealHtml(row) || null,
    created_at: recvFmtApiTime(row.received_at),
    attachments: []
  };
}
__name(recvMapMessage, "recvMapMessage");
function recvMapPublicRow(row) {
  return {
    emailId: row.id,
    sendEmail: row.from_addr || "",
    sendName: row.from_name || "",
    subject: row.subject || "",
    toEmail: row.to_addr || "",
    toName: "",
    type: 0,
    createTime: row.received_at,
    content: row.body_html || "",
    text: row.body_text || "",
    isDel: 0
  };
}
__name(recvMapPublicRow, "recvMapPublicRow");
function recvLike(v) {
  const s = String(v == null ? "" : v);
  return s.indexOf("%") >= 0 ? s : "%" + s + "%";
}
__name(recvLike, "recvLike");
function recvBuildConditions(params) {
  const conds = [];
  const binds = [];
  const add = /* @__PURE__ */ __name(function(col, val) {
    if (val !== void 0 && val !== null && String(val) !== "") {
      conds.push(col + " LIKE ?");
      binds.push(recvLike(val));
    }
  }, "add");
  add("to_addr", params.toEmail);
  add("from_addr", params.sendEmail);
  add("from_name", params.sendName);
  add("subject", params.subject);
  if (params.content !== void 0 && params.content !== null && String(params.content) !== "") {
    conds.push("(body_text LIKE ? OR body_html LIKE ? OR preview LIKE ?)");
    const v = recvLike(params.content);
    binds.push(v, v, v);
  }
  if (params.q !== void 0 && params.q !== null && String(params.q) !== "") {
    conds.push(
      "(to_addr LIKE ? OR from_addr LIKE ? OR from_name LIKE ? OR subject LIKE ? OR preview LIKE ? OR body_text LIKE ? OR body_html LIKE ?)"
    );
    const v = recvLike(params.q);
    binds.push(v, v, v, v, v, v, v);
  }
  if (params.startTime) {
    conds.push("received_at >= ?");
    binds.push(String(params.startTime));
  }
  if (params.endTime) {
    conds.push("received_at <= ?");
    binds.push(String(params.endTime));
  }
  return { conds, binds };
}
__name(recvBuildConditions, "recvBuildConditions");
async function recvDefaultDomain(db) {
  const row = await db.prepare("SELECT domain FROM domains WHERE status = 1 ORDER BY id ASC LIMIT 1").first();
  return row ? row.domain : "";
}
__name(recvDefaultDomain, "recvDefaultDomain");
function recvSanitizeLocalPart(name) {
  const cleaned = String(name || "").trim().replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 64).toLowerCase();
  return cleaned || randStr(6, LOWER_CHARS) + randDigits(4);
}
__name(recvSanitizeLocalPart, "recvSanitizeLocalPart");
async function recvNewAddress(ctx) {
  const deny = await recvGuard(ctx, "cf");
  if (deny) return deny;
  const db = ctx.env.db;
  const body = await readBody(ctx.request);
  const rawName = String(body.name || "").trim();
  const atIdx = rawName.lastIndexOf("@");
  const nameLocal = atIdx > -1 ? rawName.slice(0, atIdx) : rawName;
  const nameDomain = atIdx > -1 ? rawName.slice(atIdx + 1) : "";
  let domain = String(body.domain || nameDomain || "").trim().replace(/^@/, "").toLowerCase();
  if (!domain) domain = await recvDefaultDomain(db);
  if (!domain) return json({ message: "domain is required" }, 400);
  const dom = await db.prepare("SELECT id, status FROM domains WHERE domain = ?").bind(domain).first();
  if (!dom || dom.status !== 1) return json({ message: "domain not found: " + domain }, 400);
  const address = (recvSanitizeLocalPart(nameLocal) + "@" + domain).toLowerCase();
  let mb = await db.prepare("SELECT id FROM mailboxes WHERE address = ?").bind(address).first();
  if (!mb) {
    const code = await genUniqueQueryCode(db);
    if (!code) return json({ message: "query code generate failed" }, 500);
    await db.prepare("INSERT OR IGNORE INTO mailboxes (address, status, created_at, query_code) VALUES (?,?,?,?)").bind(address, 1, nowISO(), code).run();
    mb = await db.prepare("SELECT id FROM mailboxes WHERE address = ?").bind(address).first();
    await logActivity(db, "mailbox", "\u6536\u7801 API \u5EFA\u5730\u5740 " + address);
  }
  const jwt = await recvJwtSign(db, { address, email: address }, 30 * 24 * 3600);
  return json({
    address,
    email: address,
    jwt,
    token: jwt,
    address_id: 0
  });
}
__name(recvNewAddress, "recvNewAddress");
async function recvMailList(ctx) {
  if (!ctx.enabled) return recvUnauthorized("cf");
  const address = await recvResolveAddress(ctx);
  if (!address) return recvUnauthorized("cf");
  let limit = Number(ctx.url.searchParams.get("limit"));
  if (!Number.isInteger(limit) || limit < 1) limit = 20;
  if (limit > RECV_MAX_LIMIT) limit = RECV_MAX_LIMIT;
  let offset = Number(ctx.url.searchParams.get("offset"));
  if (!Number.isInteger(offset) || offset < 0) offset = 0;
  const db = ctx.env.db;
  const rows = (await db.prepare("SELECT * FROM emails WHERE to_addr = ? ORDER BY id DESC LIMIT ? OFFSET ?").bind(address.toLowerCase(), limit, offset).all()).results || [];
  const total = (await db.prepare("SELECT COUNT(*) AS c FROM emails WHERE to_addr = ?").bind(address.toLowerCase()).first()).c;
  return json({ results: rows.map(recvToCfMail), count: total });
}
__name(recvMailList, "recvMailList");
async function recvMailDetail(ctx) {
  if (!ctx.enabled) return recvUnauthorized("cf");
  const address = await recvResolveAddress(ctx);
  if (!address) return recvUnauthorized("cf");
  const id = Number(ctx.params.id);
  if (!Number.isInteger(id) || id < 1) return json({ message: "bad id" }, 400);
  const row = await ctx.env.db.prepare("SELECT * FROM emails WHERE id = ? AND to_addr = ?").bind(id, address.toLowerCase()).first();
  if (!row) return json({ message: "not found" }, 404);
  return json(recvToCfMail(row));
}
__name(recvMailDetail, "recvMailDetail");
async function recvSettings(ctx) {
  if (!ctx.enabled) return recvUnauthorized("cf");
  const address = await recvResolveAddress(ctx);
  if (!address) return recvUnauthorized("cf");
  return json({ address, send_balance: 9999 });
}
__name(recvSettings, "recvSettings");
async function recvMessagesGet(ctx) {
  const deny = await recvGuard(ctx, "plain");
  if (deny) return deny;
  const address = ctx.url.searchParams.get("address");
  if (!address) return json({ error: "Address is required" }, 400);
  let limit = Number(ctx.url.searchParams.get("limit"));
  if (!Number.isInteger(limit) || limit < 1) limit = 3;
  if (limit > 10) limit = 10;
  const rows = (await ctx.env.db.prepare("SELECT * FROM emails WHERE to_addr = ? ORDER BY id DESC LIMIT ?").bind(address.toLowerCase(), limit).all()).results || [];
  const mapped = rows.map(recvMapMessage);
  if (ctx.request.headers.get("authorization")) return json({ messages: mapped });
  return json(mapped);
}
__name(recvMessagesGet, "recvMessagesGet");
async function recvMessagesDelete(ctx) {
  const deny = await recvGuard(ctx, "plain");
  if (deny) return deny;
  const address = ctx.url.searchParams.get("address");
  if (address) {
    const r = await ctx.env.db.prepare("DELETE FROM emails WHERE to_addr = ?").bind(address.toLowerCase()).run();
    await logActivity(ctx.env.db, "mail", "\u6536\u7801 API \u6E05\u7A7A " + address + " \u7684\u90AE\u4EF6");
  }
  return json({ success: true });
}
__name(recvMessagesDelete, "recvMessagesDelete");
async function recvGenToken(ctx) {
  if (!ctx.enabled) return recvFail(401, "Unauthorized");
  const body = await readBody(ctx.request);
  const db = ctx.env.db;
  const user = await getSetting(db, "username", "admin");
  const passHash = await getSetting(db, "password", "");
  const name = String(body.email || body.username || "");
  const pass = String(body.password || "");
  if (!name || !pass || name !== user || await sha256Hex(pass) !== passHash) {
    await logActivity(db, "auth", "\u6536\u7801 API \u7B7E\u53D1\u4EE4\u724C\u5931\u8D25\uFF1A\u8D26\u53F7\u6216\u5BC6\u7801\u9519\u8BEF");
    return recvFail(401, "Unauthorized");
  }
  const token = randomHex(32);
  await setSetting(db, RECV_PUBLIC_TOKEN_SETTING, token);
  await logActivity(db, "system", "\u6536\u7801 API \u5DF2\u7B7E\u53D1\u52A8\u6001\u4EE4\u724C");
  return recvOk({ token });
}
__name(recvGenToken, "recvGenToken");
async function recvEmailList(ctx) {
  if (!await recvPublicTokenOk(ctx)) return recvFail(401, "Unauthorized");
  const params = await readBody(ctx.request) || {};
  const hasFilter = !!(params.toEmail || params.sendEmail || params.sendName || params.subject || params.content || params.q || params.startTime || params.endTime);
  if (!hasFilter) {
    return recvFail(400, "\u7F3A\u5C11\u7B5B\u9009\u6761\u4EF6\uFF1AtoEmail/sendEmail/sendName/subject/content/q \u81F3\u5C11\u586B\u4E00\u4E2A");
  }
  let size = parseInt(params.size, 10) || 20;
  if (size > 100) size = 100;
  if (size < 1) size = 1;
  let num = parseInt(params.num, 10) || 1;
  if (num < 1) num = 1;
  const offset = (num - 1) * size;
  const built = recvBuildConditions(params);
  const where = built.conds.length ? " WHERE " + built.conds.join(" AND ") : "";
  const order = params.timeSort === "asc" ? "ASC" : "DESC";
  const rows = (await ctx.env.db.prepare("SELECT * FROM emails" + where + " ORDER BY received_at " + order + ", id " + order + " LIMIT ? OFFSET ?").bind(...built.binds, size, offset).all()).results || [];
  return recvOk(rows.map(recvMapPublicRow));
}
__name(recvEmailList, "recvEmailList");
async function recvAddUser(ctx) {
  if (!await recvPublicTokenOk(ctx)) return recvFail(401, "Unauthorized");
  const body = await readBody(ctx.request);
  const list = Array.isArray(body.list) ? body.list : [];
  const db = ctx.env.db;
  const domNeed = /* @__PURE__ */ new Set();
  const addrNeed = /* @__PURE__ */ new Set();
  for (const item of list) {
    const address = String(item && item.email ? item.email : "").toLowerCase().trim();
    if (/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(address)) {
      domNeed.add(address.split("@")[1]);
      addrNeed.add(address);
    }
  }
  const domStatus = /* @__PURE__ */ new Map();
  await runInChunks(db, [...domNeed], (n) => "SELECT domain, status FROM domains WHERE domain IN (" + inPh(n) + ")", (row) => domStatus.set(row.domain, row.status));
  const addrExists = /* @__PURE__ */ new Set();
  await runInChunks(db, [...addrNeed], (n) => "SELECT address FROM mailboxes WHERE address IN (" + inPh(n) + ")", (row) => addrExists.add(row.address));
  const seen = /* @__PURE__ */ new Set();
  const pending = [];
  for (const item of list) {
    const address = String(item && item.email ? item.email : "").toLowerCase().trim();
    if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(address)) {
      return recvFail(400, "\u90AE\u7BB1\u5730\u5740\u683C\u5F0F\u4E0D\u6B63\u786E\uFF1A" + address.slice(0, 64));
    }
    const domain = address.split("@")[1];
    if (domStatus.get(domain) !== 1) return recvFail(400, "\u57DF\u540D " + domain + " \u5C1A\u672A\u6DFB\u52A0\u6216\u672A\u542F\u7528");
    if (addrExists.has(address) || seen.has(address)) continue;
    seen.add(address);
    pending.push(address);
  }
  const codes = await genCodesBatch(db, pending.map(() => ""), null);
  const inserts = [];
  let created = 0;
  for (let i = 0; i < pending.length; i++) {
    const code = codes[i];
    if (!code) continue;
    inserts.push(db.prepare("INSERT OR IGNORE INTO mailboxes (address, status, created_at, query_code) VALUES (?,?,?,?)").bind(pending[i], 1, nowISO(), code));
    created++;
  }
  if (inserts.length) await db.batch(inserts);
  if (created) await logActivity(db, "mailbox", "\u6536\u7801 API \u6279\u91CF\u5EFA\u90AE\u7BB1 " + created + " \u4E2A");
  return recvOk({ created });
}
__name(recvAddUser, "recvAddUser");
async function recvQueryRows(ctx, params, requireFilter) {
  const built = recvBuildConditions(params);
  if (requireFilter && !built.conds.length) {
    return { error: recvFail(400, "\u7F3A\u5C11\u68C0\u7D22\u6761\u4EF6\uFF1Aq \u6216 toEmail/sendEmail/sendName/subject/content/startTime/endTime \u81F3\u5C11\u586B\u4E00\u4E2A") };
  }
  let size = parseInt(params.size || params.limit, 10) || 20;
  if (size > 100) size = 100;
  if (size < 1) size = 1;
  let num = parseInt(params.num, 10) || 1;
  if (num < 1) num = 1;
  const offset = (num - 1) * size;
  const where = built.conds.length ? " WHERE " + built.conds.join(" AND ") : "";
  const order = params.timeSort === "asc" ? "ASC" : "DESC";
  const rows = (await ctx.env.db.prepare("SELECT * FROM emails" + where + " ORDER BY received_at " + order + ", id " + order + " LIMIT ? OFFSET ?").bind(...built.binds, size, offset).all()).results || [];
  const total = (await ctx.env.db.prepare("SELECT COUNT(*) AS c FROM emails" + where).bind(...built.binds).first()).c;
  return { total, rows, filtered: built.conds.length > 0 };
}
__name(recvQueryRows, "recvQueryRows");
async function recvSearchRows(ctx, params, requireFilter) {
  const q = await recvQueryRows(ctx, params, requireFilter);
  if (q.error) return q.error;
  const base = ctx.url.origin;
  const out = [];
  for (const row of q.rows) {
    const token = await recvJwtSign(ctx.env.db, { emailId: row.id });
    out.push(Object.assign({}, recvMapPublicRow(row), { preview: row.preview || "", link: base + "/telegram/getEmail/" + token }));
  }
  return recvOk({ count: q.total, results: out });
}
__name(recvSearchRows, "recvSearchRows");
function recvQueryParams(ctx) {
  const params = {};
  for (const [k, v] of ctx.url.searchParams) params[k] = v;
  return params;
}
__name(recvQueryParams, "recvQueryParams");
async function recvSearch(ctx) {
  const deny = await recvGuard(ctx, "envelope");
  if (deny) return deny;
  return recvSearchRows(ctx, recvQueryParams(ctx), true);
}
__name(recvSearch, "recvSearch");
function recvPlainText(text, status) {
  return new Response(text, {
    status: status || 200,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }
  });
}
__name(recvPlainText, "recvPlainText");
async function recvKeyRulePage(db, rules) {
  const tz = await getSetting(db, "mailTime", "original");
  const maxScope = rules.reduce((m, r) => Math.max(m, Math.max(1, Math.min(1e3, parseInt(r.search_scope, 10) || 5))), 1);
  const allRows = (await db.prepare("SELECT id, from_name, from_addr, to_addr, subject, received_at, body_text, body_html FROM emails ORDER BY received_at DESC, id DESC LIMIT ?").bind(maxScope).all()).results || [];
  return renderRuleChain(rules, allRows, tz, "addr");
}
__name(recvKeyRulePage, "recvKeyRulePage");
async function recvDefaultView(db) {
  const tz = await getSetting(db, "mailTime", "original");
  const rows = (await db.prepare("SELECT id, from_name, from_addr, to_addr, subject, received_at, body_text, body_html FROM emails ORDER BY received_at DESC, id DESC LIMIT 15").all()).results || [];
  if (!rows.length) return recvPlainText("\u6CA1\u6709\u5339\u914D\u90AE\u4EF6");
  let out = "";
  for (const mail of rows) {
    const text = wrapLinks(toCleanText(mail)).replace(/\s+/g, " ").trim();
    out += fmtPubPlainTime(mail.received_at, tz) + " | " + ruleAddrPure(mail.from_addr) + " -> " + ruleAddrPure(mail.to_addr) + " | " + text + "\n\n";
  }
  return recvPlainText(out);
}
__name(recvDefaultView, "recvDefaultView");
async function recvCatchAll(ctx) {
  if (!ctx.enabled || !await recvKeyOk(ctx.request, ctx.env, ctx.url)) {
    return recvFail(401, "\u6697\u53F7\u9519\u8BEF\uFF0C\u65E0\u6743\u8BBF\u95EE");
  }
  const db = ctx.env.db;
  const rule = await db.prepare("SELECT * FROM key_rules ORDER BY id DESC LIMIT 1").first();
  if (rule) return recvKeyRulePage(db, [rule]);
  return recvDefaultView(db);
}
__name(recvCatchAll, "recvCatchAll");
async function recvBatchDelete(ctx) {
  const deny = await recvGuard(ctx, "envelope");
  if (deny) return deny;
  const db = ctx.env.db;
  const params = {};
  for (const [k, v] of ctx.url.searchParams) params[k] = v;
  const body = await readBody(ctx.request);
  for (const k in body) params[k] = body[k];
  let ids = [];
  const rawIds = params.ids;
  if (Array.isArray(rawIds)) {
    ids = rawIds.map((x) => parseInt(x, 10)).filter((x) => Number.isInteger(x) && x > 0);
  } else if (rawIds) {
    ids = String(rawIds).split(",").map((s) => parseInt(s.trim(), 10)).filter((x) => Number.isInteger(x) && x > 0);
  }
  let count = 0;
  if (ids.length) {
    await runInChunks(db, ids, (n) => "SELECT COUNT(*) AS c FROM emails WHERE id IN (" + inPh(n) + ")", (row) => {
      count += row.c;
    });
    await runInChunks(db, ids, (n) => "DELETE FROM emails WHERE id IN (" + inPh(n) + ")");
  } else {
    const built = recvBuildConditions(params);
    if (!built.conds.length) {
      return recvFail(
        400,
        "\u7F3A\u5C11\u5220\u9664\u6761\u4EF6\uFF1Aids \u6216\u68C0\u7D22\u6761\u4EF6\uFF08toEmail/sendEmail/sendName/subject/content/q/startTime/endTime\uFF09\u81F3\u5C11\u586B\u4E00\u4E2A"
      );
    }
    const where = " WHERE " + built.conds.join(" AND ");
    count = (await db.prepare("SELECT COUNT(*) AS c FROM emails" + where).bind(...built.binds).first()).c;
    await db.prepare("DELETE FROM emails" + where).bind(...built.binds).run();
  }
  if (count) await logActivity(db, "mail", "\u6536\u7801 API \u6279\u91CF\u5220\u9664\u90AE\u4EF6 " + count + " \u5C01");
  return recvOk({ count });
}
__name(recvBatchDelete, "recvBatchDelete");
function recvTimeBound(v, end) {
  const s = String(v || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return end ? s + "T23:59:59.999Z" : s + "T00:00:00.000Z";
  return s;
}
__name(recvTimeBound, "recvTimeBound");
async function recvTestDelete(ctx) {
  const deny = await recvGuard(ctx, "envelope");
  if (deny) return deny;
  const p = recvQueryParams(ctx);
  const conds = [];
  const binds = [];
  const addrList = /* @__PURE__ */ __name((v) => String(v || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean), "addrList");
  const senders = addrList(p.sendEmail);
  const recips = addrList(p.toEmail);
  if (senders.length) {
    conds.push("LOWER(from_addr) IN (" + senders.map(() => "?").join(",") + ")");
    for (const a of senders) binds.push(a);
  }
  if (recips.length) {
    conds.push("LOWER(to_addr) IN (" + recips.map(() => "?").join(",") + ")");
    for (const a of recips) binds.push(a);
  }
  if (p.startTime) {
    conds.push("received_at >= ?");
    binds.push(recvTimeBound(p.startTime, false));
  }
  if (p.endTime) {
    conds.push("received_at <= ?");
    binds.push(recvTimeBound(p.endTime, true));
  }
  if (!conds.length) {
    return recvFail(400, "\u7F3A\u5C11\u5220\u9664\u6761\u4EF6\uFF1AsendEmail / toEmail / startTime / endTime \u81F3\u5C11\u586B\u4E00\u4E2A");
  }
  const where = " WHERE " + conds.join(" AND ");
  const count = (await ctx.env.db.prepare("SELECT COUNT(*) AS c FROM emails" + where).bind(...binds).first()).c;
  await ctx.env.db.prepare("DELETE FROM emails" + where).bind(...binds).run();
  if (count) await logActivity(ctx.env.db, "mail", "\u6536\u7801 API \u5220\u9664\u90AE\u4EF6 " + count + " \u5C01");
  return recvOk({ count });
}
__name(recvTestDelete, "recvTestDelete");
function recvSetCache(resp) {
  resp.headers.set("cache-control", "public, max-age=604800, immutable");
  return resp;
}
__name(recvSetCache, "recvSetCache");
async function recvTelegramGetEmail(ctx) {
  if (!ctx.enabled) return recvFail(401, "Unauthorized");
  const db = ctx.env.db;
  const token = String(ctx.params.token || "");
  if (token.indexOf(".") > 0) {
    const payload = await recvJwtVerify(db, token);
    if (!payload || !payload.emailId) return recvSetCache(plainTextResponse("Access denied"));
    const row = await db.prepare("SELECT * FROM emails WHERE id = ?").bind(Number(payload.emailId)).first();
    if (!row) return recvSetCache(plainTextResponse("The email does not exist"));
    if (row.body_html) {
      return recvSetCache(
        htmlResponse('<iframe class="frame" sandbox="allow-popups allow-popups-to-escape-sandbox" srcdoc="' + escapeHtml(forceBlankLinks(mailFrameDoc(row.body_html))) + '"></iframe>')
      );
    }
    return recvSetCache(plainTextResponse(row.body_text || ""));
  }
  const mb = await db.prepare("SELECT id, address FROM mailboxes WHERE query_code = ?").bind(token).first();
  if (!mb) return recvFail(404, "The email does not exist");
  const rows = (await db.prepare("SELECT * FROM emails WHERE to_addr = ? ORDER BY id DESC LIMIT 20").bind(mb.address).all()).results || [];
  return recvOk({ address: mb.address, count: rows.length, results: rows.map(recvMapMessage) });
}
__name(recvTelegramGetEmail, "recvTelegramGetEmail");
var RECV_MAX_LIMIT = 50;
var RECV_ROUTES = [
  // 方言 1：cloudflare_temp_email 兼容（15 条）
  ["POST", "/new_address", recvNewAddress],
  ["POST", "/api/new_address", recvNewAddress],
  ["POST", "/admin/new_address", recvNewAddress],
  ["GET", "/mails", recvMailList],
  ["GET", "/api/mails", recvMailList],
  ["GET", "/admin/mails", recvMailList],
  ["GET", "/parsed_mails", recvMailList],
  ["GET", "/api/parsed_mails", recvMailList],
  ["GET", "/mails/:id", recvMailDetail],
  ["GET", "/api/mails/:id", recvMailDetail],
  ["GET", "/admin/mails/:id", recvMailDetail],
  ["GET", "/parsed_mail/:id", recvMailDetail],
  ["GET", "/api/parsed_mail/:id", recvMailDetail],
  ["GET", "/settings", recvSettings],
  ["GET", "/api/settings", recvSettings],
  // 方言 2：messages（4 条）
  ["GET", "/messages", recvMessagesGet],
  ["GET", "/api/messages", recvMessagesGet],
  ["DELETE", "/messages", recvMessagesDelete],
  ["DELETE", "/api/messages", recvMessagesDelete],
  // 方言 3：public 令牌（3 条）
  ["POST", "/public/genToken", recvGenToken],
  ["POST", "/public/emailList", recvEmailList],
  ["POST", "/public/addUser", recvAddUser],
  // key 全库明文检索与批量删除通道（7 条）
  ["GET", "/search", recvSearch],
  ["GET", "/api/search", recvSearch],
  ["GET", "/admin/search", recvSearch],
  ["DELETE", "/batchDelete", recvBatchDelete],
  ["DELETE", "/api/batchDelete", recvBatchDelete],
  ["DELETE", "/admin/batchDelete", recvBatchDelete],
  // mymail-api 兼容删除（1 条，用法与 mymail-api 保持不变）
  ["GET", "/api/test/delete", recvTestDelete],
  // 方言 4：直取（1 条）
  ["GET", "/telegram/getEmail/:token", recvTelegramGetEmail]
];
function recvMatchPattern(pattern, path) {
  const ps = pattern.split("/");
  const pp = path.split("/");
  if (ps.length !== pp.length) return null;
  const params = {};
  for (let i = 0; i < ps.length; i++) {
    if (ps[i].charAt(0) === ":") {
      params[ps[i].slice(1)] = recvDecode(pp[i]);
    } else if (ps[i] !== pp[i]) {
      return null;
    }
  }
  return params;
}
__name(recvMatchPattern, "recvMatchPattern");
function recvMatchRoute(method, path) {
  for (const route of RECV_ROUTES) {
    if (route[0] !== method) continue;
    const params = recvMatchPattern(route[1], path);
    if (params) return { handler: route[2], params };
  }
  return null;
}
__name(recvMatchRoute, "recvMatchRoute");
function recvIsApiPath(path) {
  for (const route of RECV_ROUTES) {
    if (recvMatchPattern(route[1], path)) return true;
  }
  return false;
}
__name(recvIsApiPath, "recvIsApiPath");
var RECV_CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, POST, PUT, DELETE, OPTIONS",
  "access-control-allow-headers": "Authorization, Content-Type, x-admin-auth, x-api-key, api_key, key",
  "access-control-max-age": "86400"
};
function recvCors(resp) {
  for (const k in RECV_CORS_HEADERS) resp.headers.set(k, RECV_CORS_HEADERS[k]);
  return resp;
}
__name(recvCors, "recvCors");
async function recvFetch(request, env, url) {
  const path = url.pathname;
  if (path === "/" && request.method === "GET" && recvExtractKey(request, url)) {
    const rootEnabled = await getSetting(env.db, RECV_SWITCH_SETTING, "0") === "1";
    return recvCors(await recvCatchAll({ request, env, url, params: {}, enabled: rootEnabled }));
  }
  const matched = recvMatchRoute(request.method, path);
  if (!matched) {
    if (request.method !== "OPTIONS" || !recvIsApiPath(path)) return null;
    return recvCors(new Response(null, { status: 204 }));
  }
  if (path === "/api/settings" && request.method === "GET" && !recvExtractKey(request, url)) return null;
  const enabled = await getSetting(env.db, RECV_SWITCH_SETTING, "0") === "1";
  const resp = await matched.handler({ request, env, url, params: matched.params, enabled });
  return recvCors(resp);
}
__name(recvFetch, "recvFetch");

// ../../../.npm/_npx/32026684e21afda6/node_modules/wrangler/templates/middleware/middleware-ensure-req-body-drained.ts
var drainBody = /* @__PURE__ */ __name(async (request, env, _ctx, middlewareCtx) => {
  try {
    return await middlewareCtx.next(request, env);
  } finally {
    try {
      if (request.body !== null && !request.bodyUsed) {
        const reader = request.body.getReader();
        while (!(await reader.read()).done) {
        }
      }
    } catch (e) {
      console.error("Failed to drain the unused request body.", e);
    }
  }
}, "drainBody");
var middleware_ensure_req_body_drained_default = drainBody;

// ../../../.npm/_npx/32026684e21afda6/node_modules/wrangler/templates/middleware/middleware-miniflare3-json-error.ts
function reduceError(e) {
  return {
    name: e?.name,
    message: e?.message ?? String(e),
    stack: e?.stack,
    cause: e?.cause === void 0 ? void 0 : reduceError(e.cause)
  };
}
__name(reduceError, "reduceError");
var jsonError = /* @__PURE__ */ __name(async (request, env, _ctx, middlewareCtx) => {
  try {
    return await middlewareCtx.next(request, env);
  } catch (e) {
    const error = reduceError(e);
    const body = JSON.stringify(error);
    const headers = {
      "Content-Type": "application/json",
      "MF-Experimental-Error-Stack": "true"
    };
    const encoded = encodeURIComponent(body);
    if (encoded.length <= 8192) {
      headers["MF-Experimental-Error-Stack-Payload"] = encoded;
    }
    return new Response(body, { status: 500, headers });
  }
}, "jsonError");
var middleware_miniflare3_json_error_default = jsonError;

// .wrangler/tmp/bundle-GKEgAL/middleware-insertion-facade.js
var __INTERNAL_WRANGLER_MIDDLEWARE__ = [
  middleware_ensure_req_body_drained_default,
  middleware_miniflare3_json_error_default
];
var middleware_insertion_facade_default = worker_default;

// ../../../.npm/_npx/32026684e21afda6/node_modules/wrangler/templates/middleware/common.ts
var __facade_middleware__ = [];
function __facade_register__(...args) {
  __facade_middleware__.push(...args.flat());
}
__name(__facade_register__, "__facade_register__");
function __facade_invokeChain__(request, env, ctx, dispatch, middlewareChain) {
  const [head, ...tail] = middlewareChain;
  const middlewareCtx = {
    dispatch,
    next(newRequest, newEnv) {
      return __facade_invokeChain__(newRequest, newEnv, ctx, dispatch, tail);
    }
  };
  return head(request, env, ctx, middlewareCtx);
}
__name(__facade_invokeChain__, "__facade_invokeChain__");
function __facade_invoke__(request, env, ctx, dispatch, finalMiddleware) {
  return __facade_invokeChain__(request, env, ctx, dispatch, [
    ...__facade_middleware__,
    finalMiddleware
  ]);
}
__name(__facade_invoke__, "__facade_invoke__");

// .wrangler/tmp/bundle-GKEgAL/middleware-loader.entry.ts
var __Facade_ScheduledController__ = class ___Facade_ScheduledController__ {
  constructor(scheduledTime, cron, noRetry) {
    this.scheduledTime = scheduledTime;
    this.cron = cron;
    this.#noRetry = noRetry;
  }
  scheduledTime;
  cron;
  static {
    __name(this, "__Facade_ScheduledController__");
  }
  #noRetry;
  noRetry() {
    if (!(this instanceof ___Facade_ScheduledController__)) {
      throw new TypeError("Illegal invocation");
    }
    this.#noRetry();
  }
};
function wrapExportedHandler(worker) {
  if (__INTERNAL_WRANGLER_MIDDLEWARE__ === void 0 || __INTERNAL_WRANGLER_MIDDLEWARE__.length === 0) {
    return worker;
  }
  for (const middleware of __INTERNAL_WRANGLER_MIDDLEWARE__) {
    __facade_register__(middleware);
  }
  const fetchDispatcher = /* @__PURE__ */ __name(function(request, env, ctx) {
    if (worker.fetch === void 0) {
      throw new Error("Handler does not export a fetch() function.");
    }
    return worker.fetch(request, env, ctx);
  }, "fetchDispatcher");
  return {
    ...worker,
    fetch(request, env, ctx) {
      const dispatcher = /* @__PURE__ */ __name(function(type, init) {
        if (type === "scheduled" && worker.scheduled !== void 0) {
          const controller = new __Facade_ScheduledController__(
            Date.now(),
            init.cron ?? "",
            () => {
            }
          );
          return worker.scheduled(controller, env, ctx);
        }
      }, "dispatcher");
      return __facade_invoke__(request, env, ctx, dispatcher, fetchDispatcher);
    }
  };
}
__name(wrapExportedHandler, "wrapExportedHandler");
function wrapWorkerEntrypoint(klass) {
  if (__INTERNAL_WRANGLER_MIDDLEWARE__ === void 0 || __INTERNAL_WRANGLER_MIDDLEWARE__.length === 0) {
    return klass;
  }
  for (const middleware of __INTERNAL_WRANGLER_MIDDLEWARE__) {
    __facade_register__(middleware);
  }
  return class extends klass {
    #fetchDispatcher = /* @__PURE__ */ __name((request, env, ctx) => {
      this.env = env;
      this.ctx = ctx;
      if (super.fetch === void 0) {
        throw new Error("Entrypoint class does not define a fetch() function.");
      }
      return super.fetch(request);
    }, "#fetchDispatcher");
    #dispatcher = /* @__PURE__ */ __name((type, init) => {
      if (type === "scheduled" && super.scheduled !== void 0) {
        const controller = new __Facade_ScheduledController__(
          Date.now(),
          init.cron ?? "",
          () => {
          }
        );
        return super.scheduled(controller);
      }
    }, "#dispatcher");
    fetch(request) {
      return __facade_invoke__(
        request,
        this.env,
        this.ctx,
        this.#dispatcher,
        this.#fetchDispatcher
      );
    }
  };
}
__name(wrapWorkerEntrypoint, "wrapWorkerEntrypoint");
var WRAPPED_ENTRY;
if (typeof middleware_insertion_facade_default === "object") {
  WRAPPED_ENTRY = wrapExportedHandler(middleware_insertion_facade_default);
} else if (typeof middleware_insertion_facade_default === "function") {
  WRAPPED_ENTRY = wrapWorkerEntrypoint(middleware_insertion_facade_default);
}
var middleware_loader_entry_default = WRAPPED_ENTRY;
export {
  __INTERNAL_WRANGLER_MIDDLEWARE__,
  middleware_loader_entry_default as default
};
//# sourceMappingURL=worker.js.map
