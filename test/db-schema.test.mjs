/**
 * 表结构契约测试（node --experimental-sqlite test/db-schema.test.mjs）
 *
 * 本项目已不做旧库迁移（schema_ver 那套 ALTER 已整体移除）：CREATE TABLE 就是唯一真相。
 * 那么「建表语句漏列」不再是能自愈的小事，而是直接 500。本文件守住两条：
 *   1. 每张表都有代码真正读写的列（尤其 emails.raw_src、mailboxes.query_code 这种历史上漏过的）
 *   2. key_rules 不再有 name（「名称」字段已整体移除，别被重新加回来）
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
function hasAll(cols, want, name) {
  const missing = want.filter((c) => !cols.includes(c));
  ok(missing.length === 0, name + (missing.length ? '  缺列: ' + missing.join(', ') : ''));
}
// 缺列时给干净的 ❌，别让 SQL 异常把整个测试炸掉
function canWrite(sql, params, name) {
  try {
    sqlite.prepare(sql).run(...params);
    ok(true, name);
  } catch (e) {
    ok(false, name + '  ' + e.message);
  }
}
function canRead(sql, check, name) {
  try {
    ok(check(sqlite.prepare(sql).get()), name);
  } catch (e) {
    ok(false, name + '  ' + e.message);
  }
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

const sqlite = new DatabaseSync(':memory:');
const env = { db: makeD1(sqlite) };
const BASE = 'https://meamil.test';

// 预热：触发 initDB 建表
await worker.fetch(new Request(BASE + '/api/me'), env, {});

const tables = {};
for (const t of sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
  tables[t.name] = sqlite.prepare('PRAGMA table_info(' + t.name + ')').all().map((c) => c.name);
}

/* ---- 1. 代码真正读写的列，一张表都不能漏 ---- */
hasAll(tables.settings, ['key', 'value'], 'settings 列齐全');
hasAll(tables.domains, ['id', 'domain', 'status', 'created_at', 'nameservers', 'cf_zone_id', 'active', 'route_status', 'https_on'], 'domains 列齐全');
hasAll(tables.mailboxes, ['id', 'address', 'status', 'created_at', 'query_code'], 'mailboxes 列齐全（含 query_code）');
hasAll(tables.rules, ['id', 'name', 'sender', 'recipient', 'body', 'subject', 'match_type', 'status', 'created_at', 'search_scope', 'show_count', 'show_mode', 'block_list', 'show_chars'], 'rules 列齐全（含 subject）');
hasAll(tables.key_rules, ['id', 'sender', 'recipient', 'body', 'subject', 'match_type', 'status', 'created_at', 'search_scope', 'show_count', 'show_mode', 'block_list', 'show_chars'], 'key_rules 列齐全（含 subject）');
hasAll(tables.emails, ['id', 'mailbox', 'from_name', 'from_addr', 'to_addr', 'subject', 'preview', 'body_html', 'body_text', 'received_at', 'raw_src'], 'emails 列齐全（含 raw_src）');
hasAll(tables.activity, ['id', 'type', 'detail', 'created_at'], 'activity 列齐全');
hasAll(tables.mailbox_rules, ['mailbox_id', 'rule_id'], 'mailbox_rules 列齐全');
hasAll(tables.forwards, ['id', 'kind', 'target', 'tg_type', 'bot_ids', 'name', 'sender', 'recipient', 'subject', 'body', 'match_type', 'block_list', 'show_chars', 'valid_days', 'expires_at', 'status', 'fwd_count', 'created_at'], 'forwards 列齐全（转发设置）');
hasAll(tables.tg_bots, ['id', 'name', 'username', 'token', 'status', 'created_at'], 'tg_bots 列齐全（TGBot 设置）');
hasAll(tables.fwd_verify, ['email', 'code_hash', 'code_expires', 'tries', 'verified_at', 'cf_verified_at'], 'fwd_verify 列齐全（邮箱验证）');

/* ---- 2. key_rules 不许再有 name ---- */
ok(!(tables.key_rules || []).includes('name'), 'key_rules 不含 name（名称字段已移除）');
ok((tables.rules || []).includes('name'), 'rules 仍含 name（规则管理要靠它绑邮箱/导出）');

/* ---- 3. 不带 name 的读写真的能跑通 ---- */
canWrite('INSERT INTO key_rules (sender, body, match_type) VALUES (?, ?, ?)', ['shop@example.com', 'code', 'contains'], 'key_rules 不带 name 可正常写入');
canWrite('INSERT INTO emails (mailbox, from_addr, to_addr, raw_src, received_at) VALUES (?, ?, ?, ?, ?)', ['demo@example.com', 'a@b.c', 'demo@example.com', 'raw-source', '2026-01-01T00:00:00.000Z'], 'emails.raw_src 可正常写入');
canRead('SELECT sender, body FROM key_rules', (r) => !!r && r.sender === 'shop@example.com' && r.body === 'code', 'key_rules 内容读出正确');
canRead('SELECT raw_src AS r FROM emails', (r) => !!r && r.r === 'raw-source', 'emails.raw_src 读出正确');

/* ---------------- 汇总 ---------------- */
if (failures.length) {
  console.error('失败 ' + failures.length + ' 项：');
  for (const f of failures) console.error('  - ' + f);
  process.exit(1);
}
console.log('通过 ' + passed + ' 项断言，全部通过 ✅');
