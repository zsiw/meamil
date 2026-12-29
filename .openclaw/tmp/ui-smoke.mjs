/**
 * 转发设置列表渲染冒烟：真实 DOM（jsdom）加载 index.html + admin.js，
 * 喂几条转发数据进 renderForwards，断言「剩余时间/有效状态」两列已合并、
 * last_error 失败原因可见、每行 8 个单元格。
 *
 * admin.js 是 IIFE，外部拿不到内部函数，故在闭合括号前插一个一次性测试钩子
 * （只改注入用的内存副本，不动源文件）。
 */
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const html = readFileSync('src/index.html', 'utf8');
const js = readFileSync('src/admin.js', 'utf8');

const hook = '\nwindow.__fwTest = { renderForwards: renderForwards, fwRemainTag: fwRemainTag, renderRules: renderRules, S: S };\n';
const cut = js.lastIndexOf('})();');
if (cut < 0) throw new Error('admin.js 里找不到 IIFE 收尾');
const patched = js.slice(0, cut) + hook + js.slice(cut);

const dom = new JSDOM(html, { runScripts: 'dangerously', url: 'https://meamil.test/' });
const { window } = dom;
const s = window.document.createElement('script');
s.textContent = patched;
window.document.body.appendChild(s);

const errs = [];
const ok = (c, n) => {
  console.log((c ? '✅ ' : '❌ ') + n);
  if (!c) errs.push(n);
};

const tbl = window.document.querySelector('#fw-tbody').closest('table');
const ths = [...tbl.querySelectorAll('thead th')].map((t) => t.textContent.trim());
ok(ths.length === 8, `转发列表表头 8 列（实际 ${ths.length}）：${ths.join(' | ')}`);
ok(!ths.includes('有效状态'), '「有效状态」列已移除');
ok(ths.includes('剩余时间'), '「剩余时间」列保留');

const T = window.__fwTest;
ok(T && typeof T.renderForwards === 'function', 'renderForwards 已加载');
ok(T && typeof T.fwRemainTag === 'function', 'fwRemainTag 已定义');

T.renderForwards([
  { id: 1, kind: 'email', target: 'a@b.com', name: '永久', fwd_count: 3, status: 1, created_at: '2026-01-01T00:00:00.000Z', valid_state: 'permanent', remain_days: null, expires_at: '', last_error: '', bots: [], block_list: '[]' },
  { id: 2, kind: 'email', target: 'c@d.com', name: '有效', fwd_count: 1, status: 1, created_at: '2026-01-01T00:00:00.000Z', valid_state: 'valid', remain_days: 7, expires_at: '2027-01-01T00:00:00.000Z', last_error: '模拟发信失败：收件人未验证', bots: [], block_list: '[]' },
  { id: 3, kind: 'tg', tg_type: 'group', target: '@x', name: '过期', fwd_count: 0, status: 0, created_at: '2026-01-01T00:00:00.000Z', valid_state: 'expired', remain_days: 0, expires_at: '2020-01-01T00:00:00.000Z', last_error: '', bots: [{ name: 'Bot1' }], block_list: '[]' },
]);

const rows = [...window.document.querySelectorAll('#fw-tbody tr')];
ok(rows.length === 3, `渲染 3 行（实际 ${rows.length}）`);
ok(rows.every((r) => r.querySelectorAll('td').length === 8), '每行 8 个单元格');

const cell = (i, c) => rows[i].querySelectorAll('td')[c];
const t6 = (i) => cell(i, 6).textContent.trim();
ok(t6(0) === '永久', `永久行剩余时间列 =「${t6(0)}」`);
ok(t6(1) === '剩 7 天', `有效行剩余时间列 =「${t6(1)}」`);
ok(t6(2) === '已过期', `过期行剩余时间列 =「${t6(2)}」`);
ok(cell(1, 6).innerHTML.indexOf('tag-ok') > 0, '有效状态徽标已并入剩余时间列');
ok(cell(0, 6).innerHTML.indexOf('tag-blue') > 0, '永久用蓝色徽标');
ok(cell(2, 6).innerHTML.indexOf('tag-off') > 0, '已过期用灰色徽标');
ok(cell(1, 6).querySelector('[title]').getAttribute('title').indexOf('到期') === 0, '剩余天数悬浮可见到期时间');

ok(rows[1].querySelector('.fw-err') !== null, '失败原因显示在行内');
ok(rows[1].querySelector('.fw-err').textContent.indexOf('模拟发信失败') >= 0, '失败原因文本正确');
ok(rows[0].querySelector('.fw-err') === null, '无失败原因的行不显示');

/* ---- 转发设置：行内「复制」移到删除右边，且只留图标（去文字、去边框） ---- */
const fwActs = [...rows[0].querySelectorAll('.row-actions button')];
const fwLabels = fwActs.map((b) => b.textContent.trim());
ok(fwLabels.join('/') === '编辑/删除/📋', `操作列顺序 编辑/删除/📋（实际：${fwLabels.join('/')}）`);
const cpBtn = rows[0].querySelector('.fw-copy');
ok(!!cpBtn, '复制按钮存在');
ok(cpBtn.textContent.trim() === '📋', `复制按钮只剩图标（实际文本：「${cpBtn.textContent.trim()}」）`);
ok(cpBtn.classList.contains('icon'), '复制按钮挂了 icon（无边框）样式类');
ok(cpBtn.getAttribute('title').indexOf('复制新建') === 0, '悬浮提示保留');
const cssSrc = readFileSync('src/admin.css', 'utf8');
const iconRule = cssSrc.match(/\.act\.icon\s*\{[^}]*\}/);
ok(!!iconRule && /border:\s*0/.test(iconRule[0]), 'CSS：.act.icon 已去边框（border: 0）');
ok(/height:\s*22px/.test(iconRule[0]) && /min-width:\s*22px/.test(iconRule[0]), 'CSS：图标按钮缩到 22px，比旁边 26px 胶囊按钮矮');

/* ---- 规则管理：只清除「操作」列里的导出，其余导出能力保留 ---- */
T.renderRules([
  { id: 11, name: '示例规则', sender: 'a@b.com', recipient: '', subject: '', body: '激活', match_type: 'equal', status: 1, created_at: '2026-01-01T00:00:00.000Z', search_scope: 5, show_count: 1, show_mode: 'text', block_list: '[]', show_chars: 500 },
]);
T.S.ruIndex = { 11: { id: 11, name: '示例规则', sender: 'a@b.com', recipient: '', subject: '', body: '激活', match_type: 'equal', status: 1, created_at: '2026-01-01T00:00:00.000Z', search_scope: 5, show_count: 1, show_mode: 'text', block_list: '[]', show_chars: 500 } };
const ruRow = window.document.querySelector('#ru-tbody tr');
ok(!!ruRow, '规则列表能正常渲染');
const ruActs = [...ruRow.querySelectorAll('.row-actions button')].map((b) => b.textContent.trim());
ok(ruActs.join('/') === '编辑/删除/📋', `规则操作列顺序 编辑/删除/📋（实际：${ruActs.join('/')}）`);
const ruCopy = ruRow.querySelector('.ru-copy');
ok(!!ruCopy && ruCopy.classList.contains('icon'), '规则复制按钮同为无边框图标按钮');
ok(ruRow.querySelectorAll('.ru-exp').length === 0, '行内「操作」列的导出按钮保持移除');

// 点击 → 弹「复制新建」，内容回填自原规则
ruCopy.click();
ok(window.document.getElementById('ru-modal-title').textContent === '复制新建', '弹窗标题为「复制新建」');
ok(window.document.getElementById('mask-ru').style.display === 'flex', '复制弹窗已打开（与编辑同窗）');
ok(window.document.getElementById('ru-name').value === '示例规则', '规则名回填自原规则');
ok(window.document.getElementById('ru-body').value === '激活', '正文回填自原规则');

// 未修改任何内容 → 不允许创建（不应发任何请求）
const calls = [];
window.fetch = async function(url, opts){
  calls.push({ url: String(url), method: (opts && opts.method) || 'GET' });
  return { status: 200, json: async () => ({ ok: true }) };
};
window.document.getElementById('ru-modal-save').click();
await new Promise((r) => setTimeout(r, 30));
const ruleCalls = () => calls.filter((c) => /\/api\/rules/.test(c.url));
ok(ruleCalls().length === 0, '未修改时不会发规则请求（新建被拦下）');
const tEl2 = window.document.getElementById('toast');
ok(tEl2.textContent === '未修改任何内容，不允许创建', `未修改提示（实际：${tEl2.textContent}）`);

// 改了规则名 → 走新建，且不碰原规则
window.document.getElementById('ru-name').value = '示例规则-副本';
window.document.getElementById('ru-modal-save').click();
await new Promise((r) => setTimeout(r, 30));
ok(ruleCalls().some((c) => c.method === 'POST' && /\/api\/rules$/.test(c.url)), '改名后走新建 POST /api/rules');
ok(ruleCalls().every((c) => !/\/api\/rules\/\d+/.test(c.url)), '不走 PUT，原规则不被修改');
ok(tEl2.textContent === '复制新建成功', `复制新建成功提示（实际：${tEl2.textContent}）`);

// 同名规则 → 服务端拦（已有规则则新建不了）；顺手改一个字段避开「未修改」拦截
window.fetch = async function(){ return { status: 400, json: async () => ({ error: '规则名称已存在' }) }; };
window.document.getElementById('ru-name').value = '示例规则';
window.document.getElementById('ru-sender').value = 'x@y.com';
window.document.getElementById('ru-modal-save').click();
await new Promise((r) => setTimeout(r, 30));
ok(tEl2.textContent === '规则名称已存在', `已有规则提示（实际：${tEl2.textContent}）`);
ok(window.document.getElementById('ru-export') !== null, '工具栏「导出选中」按钮保留');
ok(window.document.getElementById('mask-rexp') !== null, '「批量导出规则」弹窗保留');
// 工具栏导出链路必须还是通的（未勾选时应弹提示，而不是报错/无反应）
window.document.getElementById('ru-export').click();
const tEl = window.document.getElementById('toast');
ok(tEl.textContent.indexOf('请先勾选要导出的规则') >= 0, `工具栏导出功能仍可用（实际提示：${tEl.textContent}）`);

if (errs.length) {
  console.error(`\n失败 ${errs.length} 项`);
  process.exit(1);
}
console.log('\nUI 渲染冒烟全部通过 ✅');
