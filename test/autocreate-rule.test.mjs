/**
 * 通配自动建号 → 自动绑定「全接收」规则 测试（node --experimental-sqlite test/autocreate-rule.test.mjs）
 *
 * 覆盖：
 *   1. 通配来信自动建号 → 自动创建「全接收」规则并绑定，查询码页直接显示来信
 *   2. 第二封/第二个自动邮箱复用同一条「全接收」规则（不重复创建）
 *   3. 手动添加的邮箱不自动绑定「全接收」（保持原有行为）
 *   4. 已存在同名「全接收」规则时直接复用用户已有的那条
 *
 * 零依赖（仅 Node 内置 node:sqlite），退出码 0 = 通过。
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
  const url = new URL('../worker.js?autocreate=' + freshSeq, import.meta.url);
  return (await import(url.href)).default;
}
async function call(w, env, path, opts = {}) {
  const init = { method: opts.method || 'GET', headers: opts.headers || {} };
  if (opts.body !== undefined) {
    init.body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
    init.headers['content-type'] = 'application/json';
  }
  const resp = await w.fetch(new Request(BASE + path, init), env, {});
  const text = await resp.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch (e) {
    data = text;
  }
  return { status: resp.status, headers: resp.headers, body: data, text };
}
function rawMime(subject, body, from, to) {
  return ['From: ' + from, 'To: ' + to, 'Subject: ' + subject, 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', '', body].join('\r\n');
}

const sqlite = new DatabaseSync(':memory:');
const env = { db: makeD1(sqlite) };
const worker = await freshWorker();
await call(worker, env, '/api/me'); // 触发建表
sqlite.prepare("INSERT INTO domains (domain, status, created_at, active, route_status) VALUES ('example.com', 1, '2026-01-01T00:00:00.000Z', 1, 1)").run();

async function deliver(to, subject, body) {
  const waitList = [];
  await worker.email({ to, from: 'x@sender.com', raw: rawMime(subject, body, 'Sender <x@sender.com>', to) }, env, {
    waitUntil: (p) => waitList.push(Promise.resolve(p).catch(() => {})),
  });
  await Promise.all(waitList);
}

/* ================= 1. 通配来信 → 自动建号 + 绑定「全接收」 ================= */
await deliver('auto1@example.com', '第一封', 'hello auto one');
let mb = sqlite.prepare("SELECT * FROM mailboxes WHERE address = 'auto1@example.com'").get();
ok(!!mb && !!mb.query_code, '自动建号成功且有查询码');
let rule = sqlite.prepare("SELECT * FROM rules WHERE name = '全接收'").get();
ok(!!rule, '自动创建「全接收」规则');
eq([rule.sender, rule.recipient, rule.subject, rule.body], ['', '', '', ''], '全接收四项匹配条件全空（匹配所有邮件）');
eq([rule.search_scope, rule.show_count, rule.show_mode, rule.status], [1000, 1000, 'text', 1], '全接收显示参数：范围/数量上限 1000、纯文本、启用');
let bind = sqlite.prepare('SELECT * FROM mailbox_rules WHERE mailbox_id = ? AND rule_id = ?').get(mb.id, rule.id);
ok(!!bind, '自动邮箱已绑定「全接收」规则');
let page = await call(worker, env, '/' + mb.query_code);
eq(page.status, 200, '查询码页 200');
ok(page.text.indexOf('hello auto one') >= 0, '查询码页直接显示来信（不再是「暂无关联规则」）');
ok(page.text.indexOf('第一封') < 0, '纯文本行格式不带主题（与规则链一致）');

/* ================= 2. 第二个自动邮箱复用同一条规则 ================= */
await deliver('auto2@example.com', '第二封', 'hello auto two');
mb = sqlite.prepare("SELECT * FROM mailboxes WHERE address = 'auto2@example.com'").get();
eq(sqlite.prepare("SELECT COUNT(*) AS c FROM rules WHERE name = '全接收'").get().c, 1, '「全接收」规则只有一条（不重复创建）');
bind = sqlite.prepare('SELECT * FROM mailbox_rules WHERE mailbox_id = ? AND rule_id = ?').get(mb.id, rule.id);
ok(!!bind, '第二个自动邮箱同样绑定成功');

/* ================= 3. 手动添加的邮箱不自动绑定 ================= */
sqlite.prepare("INSERT INTO mailboxes (address, status, created_at, query_code) VALUES ('manual@example.com', 1, '2026-01-01T00:00:00.000Z', 'MANUALCODE01')").run();
const manual = sqlite.prepare("SELECT * FROM mailboxes WHERE address = 'manual@example.com'").get();
eq(sqlite.prepare('SELECT COUNT(*) AS c FROM mailbox_rules WHERE mailbox_id = ?').get(manual.id).c, 0, '手动添加的邮箱不自动绑定任何规则');
page = await call(worker, env, '/MANUALCODE01');
ok(page.text.indexOf('暂无关联规则') >= 0, '手动邮箱查询码页仍提示「暂无关联规则」（原有行为不变）');

/* ================= 4. 已有同名「全接收」规则 → 直接复用 ================= */
const sqlite2 = new DatabaseSync(':memory:');
const env2 = { db: makeD1(sqlite2) };
const worker2 = await freshWorker();
await call(worker2, env2, '/api/me');
sqlite2.prepare("INSERT INTO domains (domain, status, created_at, active, route_status) VALUES ('example.com', 1, '2026-01-01T00:00:00.000Z', 1, 1)").run();
sqlite2
  .prepare(
    "INSERT INTO rules (name, sender, recipient, subject, body, match_type, status, created_at, search_scope, show_count, show_mode, block_list, show_chars) VALUES ('全接收','','','','','contains',1,'2026-01-01T00:00:00.000Z',50,50,'text','[]',500)"
  )
  .run();
const waitList = [];
await worker2.email(
  { to: 'auto3@example.com', from: 'x@sender.com', raw: rawMime('第三封', 'hello auto three', 'Sender <x@sender.com>', 'auto3@example.com') },
  env2,
  { waitUntil: (p) => waitList.push(Promise.resolve(p).catch(() => {})) }
);
await Promise.all(waitList);
eq(sqlite2.prepare("SELECT COUNT(*) AS c FROM rules WHERE name = '全接收'").get().c, 1, '不重复创建，复用已有「全接收」');
const userRule = sqlite2.prepare("SELECT * FROM rules WHERE name = '全接收'").get();
eq(userRule.search_scope, 50, '复用用户已有规则的配置（search_scope 50 未被覆盖）');
const mb3 = sqlite2.prepare("SELECT * FROM mailboxes WHERE address = 'auto3@example.com'").get();
ok(!!sqlite2.prepare('SELECT * FROM mailbox_rules WHERE mailbox_id = ? AND rule_id = ?').get(mb3.id, userRule.id), '自动邮箱绑定到已有那条「全接收」');

console.log(failures.length ? `❌ ${failures.length} 项失败 / 共 ${passed + failures.length} 项` : `通过 ${passed} 项断言，全部通过 ✅`);
process.exit(failures.length ? 1 : 0);
