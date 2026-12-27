/**
 * 规则管理 API 测试（node --experimental-sqlite test/rules.test.mjs）
 *
 * 覆盖：单个添加、列表、字段校验（名称必填/至少一项匹配/重名）、
 *       等值/包含 归一化、四字段搜索、修改、批量添加（含跳过/失败）、批量删除、
 *       显示设置（搜索范围/显示数量/显示方式/屏蔽清单/显示字符数：默认值、沿用、钳制）。
 * 零依赖（仅 Node 内置 node:sqlite），退出码 0 = 通过。
 */
import { DatabaseSync } from 'node:sqlite';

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

function makeD1(db) {
  function wrap(sql, args) {
    return {
      bind(...more) {
        // 与真实 D1 语义一致：bind() 返回只带「本次参数」的新语句，不累积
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

function mkEnv() {
  const sqlite = new DatabaseSync(':memory:');
  return { sqlite, env: { db: makeD1(sqlite) } };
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

async function main() {
  const worker = await freshWorker();
  const { sqlite, env } = mkEnv();
  await call(worker, env, '/api/me'); // 触发建表
  sqlite.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('captcha','0')").run();
  const login = await call(worker, env, '/api/login', {
    method: 'POST',
    body: { username: 'admin', password: '123456' },
  });
  const cookie = 'meamil_session=' + login.body.token;

  // 1) 单个添加
  let r = await call(worker, env, '/api/rules', {
    method: 'POST',
    body: { name: '注册确认', sender: 'noreply@example.com', subject: 'Order-Subject', body: '激活|验证', match_type: '包含' },
    headers: H(cookie),
  });
  eq(r.status, 200, '单个添加 status 200');
  eq(r.body.ok, true, '单个添加 ok');

  // 2) 列表
  r = await call(worker, env, '/api/rules', { headers: H(cookie) });
  eq(r.body.items.length, 1, '列表 1 条');
  eq(r.body.items[0].name, '注册确认', 'name');
  eq(r.body.items[0].match_type, 'contains', '包含 → contains');
  eq(r.body.items[0].recipient, '', '空 recipient 返回空串（前端显示 -）');
  eq(r.body.items[0].subject, 'Order-Subject', 'subject 字段已存回');

  // 3) 校验：名称必填
  r = await call(worker, env, '/api/rules', { method: 'POST', body: { sender: 'x@y.com' }, headers: H(cookie) });
  eq(r.status, 400, '缺名称 → 400');

  // 4) 校验：至少一项匹配
  r = await call(worker, env, '/api/rules', { method: 'POST', body: { name: '无匹配' }, headers: H(cookie) });
  eq(r.status, 400, '无任何匹配项 → 400');

  // 5) 校验：重名
  r = await call(worker, env, '/api/rules', {
    method: 'POST',
    body: { name: '注册确认', sender: 'a@b.com' },
    headers: H(cookie),
  });
  eq(r.status, 400, '重名 → 400');

  // 6) 等值 归一化
  r = await call(worker, env, '/api/rules', {
    method: 'POST',
    body: { name: '等值规则', recipient: 'target@x.com', match_type: '等值' },
    headers: H(cookie),
  });
  eq(r.body.ok, true, '等值添加 ok');
  let list = await call(worker, env, '/api/rules', { headers: H(cookie) });
  let eqRule = list.body.items.find((x) => x.name === '等值规则');
  eq(eqRule.match_type, 'equal', '等值 → equal');

  // 7) 五字段搜索
  r = await call(worker, env, '/api/rules?q=noreply', { headers: H(cookie) });
  eq(r.body.items.length, 1, '搜索 sender 命中 1');
  eq(r.body.items[0].name, '注册确认', 'sender 搜索结果正确');
  r = await call(worker, env, '/api/rules?q=激活', { headers: H(cookie) });
  eq(r.body.items.length, 1, '搜索 body 命中 1');
  r = await call(worker, env, '/api/rules?q=target', { headers: H(cookie) });
  eq(r.body.items.length, 1, '搜索 recipient 命中 1');
  r = await call(worker, env, '/api/rules?q=order-subj', { headers: H(cookie) });
  eq(r.body.items.length, 1, '搜索 subject 命中 1');
  r = await call(worker, env, '/api/rules?q=等值', { headers: H(cookie) });
  eq(r.body.items.length, 1, '搜索 name 命中 1');

  // 8) 修改
  const updId = eqRule.id;
  r = await call(worker, env, '/api/rules/' + updId, {
    method: 'PUT',
    body: { name: '等值规则V2', sender: 'new@x.com', recipient: 'target@x.com', body: '', match_type: 'contains' },
    headers: H(cookie),
  });
  eq(r.body.ok, true, 'PUT ok');
  list = await call(worker, env, '/api/rules?q=V2', { headers: H(cookie) });
  eq(list.body.items.length, 1, 'PUT 后可搜到 V2');
  eq(list.body.items[0].sender, 'new@x.com', 'PUT sender 更新');

  // 9) 批量添加（含重名跳过 + 校验失败行）
  r = await call(worker, env, '/api/rules', {
    method: 'POST',
    body: {
      items: [
        { name: '批量A', sender: 'a@x.com', line: '批量A' },
        { name: '批量B', recipient: 'b@x.com', match_type: 'equal', line: '批量B' },
        { name: '注册确认', sender: 'dup@x.com', line: '重名行' },
        { name: '', sender: 'bad@x.com', line: '无名字' },
        { name: '批量C', line: '无匹配' },
      ],
    },
    headers: H(cookie),
  });
  eq(r.body.added, 2, '批量 added 2');
  eq(r.body.skipped, 1, '批量 skipped 1（重名）');
  eq(r.body.total, 5, '批量 total 5');

  // 10) 批量删除
  list = await call(worker, env, '/api/rules', { headers: H(cookie) });
  const ids = list.body.items.map((x) => x.id);
  r = await call(worker, env, '/api/rules', { method: 'DELETE', body: { ids: [ids[0], ids[1]] }, headers: H(cookie) });
  eq(r.body.ok, true, 'DELETE ok');
  list = await call(worker, env, '/api/rules', { headers: H(cookie) });
  eq(list.body.items.length, ids.length - 2, 'DELETE 后剩余数量正确');

  // 11) 状态：默认启用 + 仅传 status 切停/切回
  r = await call(worker, env, '/api/rules', { method: 'POST', body: { name: '状态规则', sender: 's@x.com' }, headers: H(cookie) });
  eq(r.body.ok, true, '状态规则添加 ok');
  list = await call(worker, env, '/api/rules?q=状态规则', { headers: H(cookie) });
  eq(list.body.items[0].status, 1, '默认状态=1 启用');
  const sid = list.body.items[0].id;
  r = await call(worker, env, '/api/rules/' + sid, { method: 'PUT', body: { status: 0 }, headers: H(cookie) });
  eq(r.body.ok, true, '状态切换 ok');
  list = await call(worker, env, '/api/rules?q=状态规则', { headers: H(cookie) });
  eq(list.body.items[0].status, 0, '切停后 status=0');
  await call(worker, env, '/api/rules/' + sid, { method: 'PUT', body: { status: 1 }, headers: H(cookie) });
  list = await call(worker, env, '/api/rules?q=状态规则', { headers: H(cookie) });
  eq(list.body.items[0].status, 1, '再切回 status=1');
  // 带 status 的全量修改也保留状态
  await call(worker, env, '/api/rules/' + sid, { method: 'PUT', body: { name: '状态规则', sender: 's@x.com', status: 0 }, headers: H(cookie) });
  list = await call(worker, env, '/api/rules?q=状态规则', { headers: H(cookie) });
  eq(list.body.items[0].status, 0, '全量修改携带 status=0 生效');

  // 12) 显示设置：默认值 / 显式值 / 未传沿用 / 范围钳制 / 屏蔽清单过滤
  r = await call(worker, env, '/api/rules', { method: 'POST', body: { name: '显示默认', sender: 'd@x.com' }, headers: H(cookie) });
  eq(r.body.ok, true, '显示默认添加 ok');
  list = await call(worker, env, '/api/rules?q=显示默认', { headers: H(cookie) });
  const dft = list.body.items[0];
  eq(dft.search_scope, 5, '默认搜索范围=5（前 5 封最新收件）');
  eq(dft.show_count, 1, '默认显示数量=1（最新一封）');
  eq(dft.show_mode, 'text', '默认显示方式=纯文本');
  eq(JSON.parse(dft.block_list), [], '默认屏蔽清单为空');
  eq(dft.show_chars, 500, '默认显示字符数=500');

  r = await call(worker, env, '/api/rules', {
    method: 'POST',
    body: {
      name: '显示自定义',
      sender: 'c@x.com',
      search_scope: 8,
      show_count: 2,
      show_mode: 'html',
      block_list: [{ start: '广告开始', end: '广告结束' }, { start: '', end: '' }, { start: '页脚', end: '' }],
      show_chars: 300,
    },
    headers: H(cookie),
  });
  eq(r.body.ok, true, '显示自定义添加 ok');
  list = await call(worker, env, '/api/rules?q=显示自定义', { headers: H(cookie) });
  const cst = list.body.items[0];
  eq(cst.search_scope, 8, '搜索范围=8');
  eq(cst.show_count, 2, '显示数量=2');
  eq(cst.show_mode, 'html', '显示方式=html');
  eq(JSON.parse(cst.block_list), [{ start: '广告开始', end: '广告结束' }, { start: '页脚', end: '' }], '屏蔽清单过滤全空组合、保序');
  eq(cst.show_chars, 300, '显示字符数=300');

  // PUT 未传显示设置 → 沿用原值
  await call(worker, env, '/api/rules/' + cst.id, {
    method: 'PUT',
    body: { name: '显示自定义V2', sender: 'c@x.com' },
    headers: H(cookie),
  });
  list = await call(worker, env, '/api/rules?q=显示自定义V2', { headers: H(cookie) });
  eq(list.body.items[0].show_chars, 300, 'PUT 未传显示设置 → 沿用原值（show_chars）');
  eq(JSON.parse(list.body.items[0].block_list).length, 2, 'PUT 未传屏蔽清单 → 沿用原值');

  // PUT 传新值覆盖 + 范围钳制
  await call(worker, env, '/api/rules/' + cst.id, {
    method: 'PUT',
    body: { name: '显示自定义V2', sender: 'c@x.com', search_scope: 0, show_count: 9999, show_mode: '纯文本', block_list: [], show_chars: 200 },
    headers: H(cookie),
  });
  list = await call(worker, env, '/api/rules?q=显示自定义V2', { headers: H(cookie) });
  const v2 = list.body.items[0];
  eq(v2.search_scope, 1, '搜索范围钳制下限=1');
  eq(v2.show_count, 1000, '显示数量钳制上限=1000');
  eq(v2.show_mode, 'text', '显示方式 纯文本 → text');
  eq(JSON.parse(v2.block_list), [], '传空数组清空屏蔽清单');
  eq(v2.show_chars, 200, '显示字符数=200');

  console.log('通过 ' + passed + ' 项断言，全部通过 ✅');
  if (failures.length) {
    console.error('失败 ' + failures.length + ' 项');
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
