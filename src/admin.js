(function(){
'use strict';

var S = {
  page: 'dashboard',
  mbSortKey: 'created_at', mbSortDir: 'desc', mbSel: {}, mbIndex: {}, mbQuery: '', mbStatus: '', mbPage: 1, mbSize: 20,
  emSel: {}, emPage: 1, emTotal: 0, emQuery: '', emSortKey: 'received_at', emSortDir: 'desc', emSize: 20,
  dmItems: [], dmSel: {}, dmQuery: '', dmFilter: '', dmSortKey: 'domain', dmSortDir: 'asc', dmPage: 1, dmSize: 20,
  cfConfigured: false, cfAccount: '', cfWorker: 'meamil', cfType: 'user',
  cfUserToken: '', cfAccountToken: '', cfUserMasked: '', cfAccountMasked: '',
  cfg: null, editingMbId: 0, viewMail: null, viewMode: 'body', mbrDomMode: 'round',
  ruSel: {}, ruIndex: {}, ruItems: [], ruQuery: '', ruPage: 1, ruSize: 20, editingRuId: 0, ruExportSep: 'tab', ruJump: 0, mbRuleOpts: [], ruAction: 'add', ruBaseline: '',
  fwSel: {}, fwIndex: {}, fwItems: [], fwQuery: '', fwFilter: '', fwPage: 1, fwSize: 20,
  editingFwId: 0, fwMode: 'add', fwBaseline: '', fwOriginalKind: '', fwOriginalTarget: '',
  fwVerify: { email: '', verified: false }, fwBots: [],
  captchaEnabled: false, captchaToken: ''
};

function $(id){ return document.getElementById(id); }
function esc(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){ return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]; }); }

/* ---------- 分页（Naive UI Pagination 风格，三个列表统一：共N条 + 页码 + 每页条数，无跳页器） ---------- */
var PAGE_SIZE = 20;                        // 默认每页条数
var PAGE_SIZE_OPTIONS = [10, 20, 50, 100]; // 每页条数可选项

function pagerHtml(page, pages, total, size){
  // 页码窗口：以当前页为中心最多 7 个连续页；两端用省略号衔接首页/末页（如 1 2 3 4 5 6 7 … 20）
  var nums = []; // 0 代表省略号
  var W = 7;
  if (pages <= W) {
    for (var i = 1; i <= pages; i++) nums.push(i);
  } else {
    var start = Math.min(Math.max(1, page - 3), pages - W + 1);
    var end = start + W - 1;
    if (start > 1) {
      nums.push(1);
      if (start > 2) nums.push(0);
    }
    for (var p = start; p <= end; p++) nums.push(p);
    if (end < pages) {
      if (end < pages - 1) nums.push(0);
      nums.push(pages);
    }
  }
  // 左：共 N 条
  var h = '<span class="pg-total">共 ' + total + ' 条</span>';
  // 中：上一页 / 页码 / 下一页
  h += '<div class="pg-nums">';
  h += '<button class="pg-item pg-btn" data-p="' + (page - 1) + '"' + (page <= 1 ? ' disabled' : '') + ' title="上一页">‹</button>';
  for (var i = 0; i < nums.length; i++) {
    h += nums[i] === 0
      ? '<span class="pg-item pg-ellipsis">…</span>'
      : '<button class="pg-item' + (nums[i] === page ? ' active' : '') + '" data-p="' + nums[i] + '">' + nums[i] + '</button>';
  }
  h += '<button class="pg-item pg-btn" data-p="' + (page + 1) + '"' + (page >= pages ? ' disabled' : '') + ' title="下一页">›</button>';
  h += '</div>';
  // 右：每页条数（N/页）
  h += '<div class="pg-size"><select class="pg-size-sel" aria-label="每页条数">';
  for (var j = 0; j < PAGE_SIZE_OPTIONS.length; j++) {
    var o = PAGE_SIZE_OPTIONS[j];
    h += '<option value="' + o + '"' + (o === size ? ' selected' : '') + '>' + o + '/页</option>';
  }
  h += '</select></div>';
  return h;
}

function renderPager(el, page, pages, total, size, go, onSize){
  if (!el) return;
  el.innerHTML = pagerHtml(page, pages, total, size);
  el.onclick = function(e){
    var t = e.target;
    while (t && t !== el && !t.getAttribute('data-p')) t = t.parentNode;
    if (!t || t === el) return;
    var p = parseInt(t.getAttribute('data-p'), 10);
    if (!isNaN(p) && p >= 1 && p <= pages && p !== page) go(p);
  };
  var sel = el.querySelector('.pg-size-sel');
  if (sel && onSize) {
    sel.addEventListener('change', function(){
      var sz = parseInt(this.value, 10);
      if (!isNaN(sz) && sz > 0 && sz !== size) onSize(sz);
    });
  }
}

/* ---------- 密码 / 密钥输入框：右侧眼睛切换明文（默认星号掩码） ---------- */
var EYE_OPEN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
var EYE_OFF = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';

function toggleSecret(inp, btn){
  var shown = inp.getAttribute('type') === 'text';
  inp.setAttribute('type', shown ? 'password' : 'text');
  btn.innerHTML = shown ? EYE_OPEN : EYE_OFF;
  btn.classList.toggle('on', !shown);
  btn.title = shown ? '显示' : '隐藏';
  btn.setAttribute('aria-label', shown ? '显示' : '隐藏');
}

/* 给所有密码/密钥输入框套上眼睛图标；新加字段只要写 type="password" 或 data-secret 即可自动生效 */
function enhanceSecretFields(){
  var list = document.querySelectorAll('input[type="password"], input[data-secret]');
  for (var i = 0; i < list.length; i++) {
    var inp = list[i];
    if (inp.getAttribute('data-secret-ready')) continue;
    inp.setAttribute('data-secret-ready', '1');
    if (inp.getAttribute('type') !== 'password') inp.setAttribute('type', 'password');
    // 先量原间距，再换容器，避免被 :first-of-type 之类的规则吃掉
    var mt = window.getComputedStyle(inp).marginTop;
    var wrap = document.createElement('div');
    wrap.className = 'secret-wrap';
    inp.parentNode.insertBefore(wrap, inp);
    wrap.appendChild(inp);
    if (mt && mt !== '0px') { wrap.style.marginTop = mt; inp.style.marginTop = '0'; }
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'secret-eye';
    btn.title = '显示';
    btn.setAttribute('aria-label', '显示');
    btn.innerHTML = EYE_OPEN;
    wrap.appendChild(btn);
    btn.addEventListener('click', function(){ toggleSecret(this.parentNode.querySelector('input'), this); });
  }
}

/* 给所有搜索框右侧加 ✕ 一键清空；新加搜索框写 class="inp search" 即可自动生效 */
function enhanceSearchClear(){
  var list = document.querySelectorAll('input.inp.search');
  for (var i = 0; i < list.length; i++) {
    (function (inp) {
      if (inp.getAttribute('data-clear-ready')) return;
      inp.setAttribute('data-clear-ready', '1');
      var wrap = document.createElement('span');
      wrap.className = 'search-wrap';
      inp.parentNode.insertBefore(wrap, inp);
      wrap.appendChild(inp);
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'search-clear';
      btn.title = '清空';
      btn.setAttribute('aria-label', '清空');
      btn.innerHTML = '×';
      wrap.appendChild(btn);
      function sync(){ btn.style.display = inp.value ? '' : 'none'; }
      function clearNow(){
        inp.value = '';
        sync();
        inp.dispatchEvent(new Event('input', { bubbles: true }));
      }
      btn.addEventListener('click', function(){ clearNow(); inp.focus(); });
      inp.addEventListener('input', sync);
      inp.addEventListener('keydown', function(e){
        if (e.key === 'Escape' && inp.value) clearNow();
      });
      sync();
    })(list[i]);
  }
}

async function api(path, opts){
  opts = opts || {};
  var res = await fetch(path, {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    credentials: 'same-origin'
  });
  if (res.status === 401) { showLogin(); throw new Error('未登录'); }
  var j;
  try {
    j = await res.json();
  } catch (e) {
    // 非 JSON 响应（如服务端 500 错误页）：把异常显式弹出来，不许静默失败
    toast('接口异常（HTTP ' + res.status + '），请查看后台日志');
    throw new Error('HTTP ' + res.status);
  }
  if (j && j.error) { toast(j.error); throw new Error(j.error); }
  return j;
}

function toast(msg){
  var t = $('toast');
  t.textContent = msg;
  t.className = 'toast show';
  clearTimeout(t._h);
  t._h = setTimeout(function(){ t.className = 'toast'; }, 2600);
}

function copyText(t){
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(t).then(function(){ toast('已复制'); }, function(){ fallbackCopy(t); });
    return;
  }
  fallbackCopy(t);
}
function fallbackCopy(t){
  var ta = document.createElement('textarea');
  ta.value = t;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); toast('已复制'); } catch (e) { toast('复制失败'); }
  document.body.removeChild(ta);
}

function fmtTime(iso){
  if (!iso) return '';
  var d = new Date(iso);
  if (S.cfg && S.cfg.mailTime === 'china') {
    var c = new Date(d.getTime() + 8 * 3600 * 1000);
    return c.toISOString().slice(0, 10) + ' ' + c.toISOString().slice(11, 16);
  }
  return iso.slice(0, 10) + ' ' + iso.slice(11, 16) + ' (UTC)';
}

function openMask(id){ $(id).style.display = 'flex'; }
function closeMask(id){ $(id).style.display = 'none'; }
window.closeMask = closeMask;

/* ---------- 通用确认弹窗（替代浏览器 confirm） ---------- */
var _confirmResolve = null;
function askConfirm(opts){
  if (typeof opts === 'string') opts = { text: opts };
  $('confirm-title').textContent = opts.title || '确认操作';
  $('confirm-text').innerHTML = opts.html || esc(opts.text || '');
  $('confirm-ok').textContent = opts.okText || '确定';
  $('confirm-cancel').style.display = opts.hideCancel ? 'none' : '';
  openMask('mask-confirm');
  return new Promise(function(resolve){ _confirmResolve = resolve; });
}
function closeConfirm(v){
  closeMask('mask-confirm');
  if (_confirmResolve) { _confirmResolve(!!v); _confirmResolve = null; }
}
window.closeConfirm = closeConfirm;

/* ---------- 登录 ---------- */
/* 「记住我」：仅把账号/密码存在本机 localStorage，下次打开登录框自动填入。
   取消勾选即清除。⚠ 仅图方便，非加密存储，介意者请不要勾选。 */
var REMEMBER_KEY = 'meamil.remember';
function saveRemember(){
  try {
    if ($('login-remember') && $('login-remember').checked) {
      localStorage.setItem(REMEMBER_KEY, JSON.stringify({ u: $('login-user').value.trim(), p: $('login-pass').value }));
    } else {
      localStorage.removeItem(REMEMBER_KEY);
    }
  } catch (e) {}
}
function clearRemember(){ try { localStorage.removeItem(REMEMBER_KEY); } catch (e) {} }
function applyRemember(){
  try {
    var raw = localStorage.getItem(REMEMBER_KEY);
    if (!raw) return;
    var d = JSON.parse(raw);
    if (d && d.u) {
      $('login-user').value = d.u;
      $('login-pass').value = d.p || '';
      if ($('login-remember')) $('login-remember').checked = true;
    }
  } catch (e) {}
}

function hideBoot(){ var b = $('boot'); if (b) b.style.display = 'none'; }
function showLogin(){ hideBoot(); $('login').style.display = 'flex'; $('app').classList.add('hidden'); applyRemember(); loadCaptcha(); }
function showApp(){ hideBoot(); $('login').style.display = 'none'; $('app').classList.remove('hidden'); }

var PAGES = ['dashboard', 'mailboxes', 'emails', 'rules', 'forward', 'domains', 'settings'];
function initialPage(){
  var h = (location.hash || '').replace(/^#/, '');
  return PAGES.indexOf(h) >= 0 ? h : 'dashboard';
}

/* 拉取图片验证码（登录框用）；开关关闭时返回 {enabled:false} 并隐藏验证码栏 */
async function loadCaptcha(){
  try {
    var r = await api('/api/captcha');
    // 第三方登录入口显隐（当前仅 Telegram）
    var other = document.querySelector('.login-other');
    if (other) other.style.display = (r && r.telegramLogin) ? '' : 'none';
    if (!r || !r.enabled) { S.captchaEnabled = false; $('captcha-row').style.display = 'none'; return; }
    S.captchaEnabled = true;
    S.captchaToken = r.token;
    $('captcha-row').style.display = 'flex';
    $('captcha-img').src = r.image;
    $('login-captcha').value = '';
  } catch (e) {}
}

async function doLogin(){
  var body = { username: $('login-user').value.trim(), password: $('login-pass').value };
  if (S.captchaEnabled) { body.captcha = $('login-captcha').value.trim(); body.captchaToken = S.captchaToken; }
  try {
    var res = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), credentials: 'same-origin' });
    var j = await res.json().catch(function(){ return {}; });
    if (!res.ok || j.error) {
      toast(j.error || '登录失败');
      if (S.captchaEnabled) loadCaptcha(); // 验证码一次性，失败后刷新
      return;
    }
    S.cfg = { mailTime: 'original' };
    $('login-captcha').value = '';
    saveRemember();
    showApp();
    switchPage(initialPage());
    toast('登录成功');
  } catch (e) {
    toast('网络错误，请重试');
    if (S.captchaEnabled) loadCaptcha();
  }
}

/* ---------- 导航 ---------- */
function switchPage(page){
  if (PAGES.indexOf(page) < 0) page = 'dashboard';
  S.page = page;
  var items = document.querySelectorAll('.nav-item');
  for (var i = 0; i < items.length; i++) {
    items[i].classList.toggle('active', items[i].getAttribute('data-page') === page);
  }
  for (var j = 0; j < PAGES.length; j++) {
    var sec = $('page-' + PAGES[j]);
    if (sec) sec.classList.toggle('hidden', PAGES[j] !== page);
  }
  if (page === 'dashboard') loadDashboard();
  if (page === 'mailboxes') loadMailboxes();
  if (page === 'emails') loadEmails();
  if (page === 'rules') loadRules();
  if (page === 'forward') loadForwards();
  if (page === 'domains') loadDomains();
  if (page === 'settings') { loadSettings(); loadKeyRules(); }
  // 记住当前页：刷新/直链不再跳回仪表盘
  if (history && history.replaceState) history.replaceState(null, '', '#' + page);
}

/* ---------- 仪表盘 ---------- */
async function loadDashboard(){
  try {
    var d = await api('/api/dashboard');
    $('stat-total').textContent = d.total;
    $('stat-mb').textContent = d.mailboxes;
    $('stat-today').textContent = d.today;
    $('stat-dom').textContent = d.domains;
    $('stat-yesterday').textContent = '昨日 ' + d.yesterday + ' 封';
    $('week-count').textContent = d.week + ' 封';
    $('avg-count').textContent = (Math.round(d.week / 7 * 10) / 10) + ' 封';
    var max = 1;
    for (var i = 0; i < d.daily.length; i++) max = Math.max(max, d.daily[i].count);
    var bars = '';
    for (var k = 0; k < d.daily.length; k++) {
      var h = Math.max(3, Math.round(d.daily[k].count / max * 110));
      bars += '<div class="bar-item"><div class="bar-val">' + d.daily[k].count + '</div><div class="bar" style="height:' + h + 'px"></div><div class="bar-label">' + esc(d.daily[k].label) + '</div></div>';
    }
    $('daily-bars').innerHTML = bars;
    var acts = '';
    if (!d.recent.length) acts = '<div class="empty">暂无活动</div>';
    for (var a = 0; a < d.recent.length; a++) {
      acts += '<div class="act-item"><div class="act-dot"></div><div style="flex:1">' + esc(d.recent[a].detail) + '</div><div class="t">' + fmtTime(d.recent[a].created_at) + '</div></div>';
    }
    $('recent-activity').innerHTML = acts;
  } catch (e) {}
}

/* ---------- 全部邮箱 ---------- */
var mbLoadSeq = 0; // 列表加载序号：搜索/翻页连续触发时，过期响应直接丢弃（防旧结果覆盖新结果）
async function loadMailboxes(){
  var seq = ++mbLoadSeq;
  try {
    var d = await api('/api/mailboxes?q=' + encodeURIComponent(S.mbQuery) + '&status=' + S.mbStatus);
    if (seq !== mbLoadSeq) return;
    var items = d.items || [];
    $('mb-total').textContent = items.length;
    for (var xi = 0; xi < items.length; xi++) S.mbIndex[items[xi].id] = items[xi]; // 记录以备导出
    items.sort(function(a, b){
      var k = S.mbSortKey, va = a[k], vb = b[k];
      if (k === 'cnt') { va = Number(va); vb = Number(vb); }
      else { va = String(va); vb = String(vb); }
      if (va < vb) return S.mbSortDir === 'asc' ? -1 : 1;
      if (va > vb) return S.mbSortDir === 'asc' ? 1 : -1;
      return 0;
    });
    var size = S.mbSize || PAGE_SIZE;
    var pages = Math.max(1, Math.ceil(items.length / size));
    if (S.mbPage > pages) S.mbPage = pages;
    renderMailboxes(items.slice((S.mbPage - 1) * size, S.mbPage * size));
    renderPager($('mb-pagination'), S.mbPage, pages, items.length, size, function(p){ S.mbPage = p; loadMailboxes(); }, function(sz){ S.mbSize = sz; S.mbPage = 1; loadMailboxes(); });
  } catch (e) {}
}

/* ---- 邮箱 ↔ 规则绑定：弹窗多选 + 列表「规则名称」带框按钮 ---- */
function mbRulesCellHtml(it){
  var rs = (it && it.rules) || [];
  if (!rs.length) return '<span style="color:#c9cdd4">—</span>';
  var html = '';
  for (var i = 0; i < rs.length; i++) {
    html += '<button type="button" class="rule-chip" data-rule-id="' + rs[i].id + '" title="点击定位到「规则管理」对应规则">' + esc(rs[i].name) + '</button>';
  }
  return html;
}

function collectRuleIds(listId){
  var boxes = document.querySelectorAll('#' + listId + ' .mb-rule-opt');
  var out = [];
  for (var i = 0; i < boxes.length; i++) if (boxes[i].checked) out.push(Number(boxes[i].getAttribute('data-id')));
  return out;
}

function setRuleChecks(listId, checked){
  var boxes = document.querySelectorAll('#' + listId + ' .mb-rule-opt');
  for (var i = 0; i < boxes.length; i++) boxes[i].checked = checked;
}

function renderMbRuleOptions(list, sel){
  var opts = S.mbRuleOpts || [];
  if (!opts.length) { list.innerHTML = '<div class="hint" style="margin:4px 0">暂无规则，请先到「规则管理」添加</div>'; return; }
  var html = '';
  for (var i = 0; i < opts.length; i++) {
    var on = sel && sel[opts[i].id] ? ' checked' : '';
    html += '<label class="mbr-dom-item"><input type="checkbox" class="checkbox mb-rule-opt" data-id="' + opts[i].id + '"' + on + '> ' + esc(opts[i].name) + '</label>';
  }
  list.innerHTML = html;
}

/* 规则多选列表：邮箱弹窗（mb-rules-list）与随机生成弹窗（mbr-rules-list）共用一套渲染/收集 */
async function loadRulePicker(listId, sel){
  var list = $(listId);
  if (!list) return;
  list.innerHTML = '<div class="hint" style="margin:4px 0">加载中…</div>';
  try {
    var d = await api('/api/rules');
    S.mbRuleOpts = d.items || [];
  } catch (e) { S.mbRuleOpts = []; }
  renderMbRuleOptions(list, sel || {});
}

function openMbRulesPicker(sel){
  var wrap = $('mb-rules-wrap');
  if (!wrap) return;
  wrap.style.display = '';
  loadRulePicker('mb-rules-list', sel);
}

/* 点击「规则名称」带框按钮 → 切到规则管理并锚定到对应规则（翻页定位 + 高亮闪烁） */
function jumpToRule(rid){
  S.ruJump = rid;
  S.ruQuery = '';
  var se = $('ru-search');
  if (se) se.value = '';
  switchPage('rules');
}

function renderMailboxes(items){
  var html = '';
  if (!items.length) html = '<tr><td colspan="8"><div class="empty">暂无邮箱</div></td></tr>';
  for (var i = 0; i < items.length; i++) {
    var it = items[i];
    var checked = S.mbSel[it.id] ? ' checked' : '';
    var code = it.query_code || '';
    html += '<tr>' +
      '<td><input type="checkbox" class="checkbox mb-check" data-id="' + it.id + '"' + checked + '></td>' +
      '<td><span class="cp-text" data-cp="' + esc(it.address) + '" title="点击复制邮箱地址">' + esc(it.address) + '</span></td>' +
      '<td class="col-c">' + (code ? '<a class="link-btn" style="font-family:monospace;font-size:12px" href="/' + esc(code) + '" target="_blank" title="点击打开查询页（规则执行链）">' + esc(code) + '</a><button class="link-btn cp-code" style="margin-left:4px" data-address="' + esc(it.address) + '" data-code="' + esc(code) + '" title="复制：邮箱---https://域名/查询码">📋</button>' : '<span style="color:#c9cdd4">—</span>') + '</td>' +
      '<td>' + mbRulesCellHtml(it) + '</td>' +
      '<td class="col-c">' + it.cnt + '</td>' +
      '<td class="col-c"><div class="switch' + (it.status ? ' on' : '') + '" data-id="' + it.id + '" data-status="' + (it.status ? 1 : 0) + '"><div class="knob"></div></div></td>' +
      '<td class="c-time col-c">' + fmtTime(it.created_at) + '</td>' +
      '<td class="col-r"><div class="row-actions"><button class="act mb-edit" data-id="' + it.id + '" data-address="' + esc(it.address) + '" data-code="' + esc(code) + '" data-status="' + it.status + '">编辑</button><button class="act danger mb-del" data-id="' + it.id + '" title="删除该邮箱（含查询码与已收邮件）">删除</button></div></td>' +
      '</tr>';
  }
  $('mb-tbody').innerHTML = html;

  var checks = document.querySelectorAll('.mb-check');
  for (var c = 0; c < checks.length; c++) {
    checks[c].addEventListener('change', function(){
      var id = Number(this.getAttribute('data-id'));
      if (this.checked) S.mbSel[id] = true; else delete S.mbSel[id];
    });
  }
  var switches = document.querySelectorAll('#mb-tbody .switch');
  for (var s = 0; s < switches.length; s++) {
    switches[s].addEventListener('click', async function(){
      if (this.classList.contains('busy')) return;
      var el = this;
      var id = Number(el.getAttribute('data-id'));
      var st = el.getAttribute('data-status') === '1' ? 0 : 1;
      // 乐观更新：先翻开关（体感即时），失败再回滚
      el.setAttribute('data-status', String(st));
      el.classList.toggle('on', st === 1);
      el.classList.add('busy');
      try {
        await api('/api/mailboxes/' + id, { method: 'PUT', body: { status: st } });
      } catch (e) {
        el.setAttribute('data-status', st ? '0' : '1');
        el.classList.toggle('on', st !== 1);
      }
      el.classList.remove('busy');
      loadMailboxes();
    });
  }
  var cps = document.querySelectorAll('.cp-code');
  for (var c2 = 0; c2 < cps.length; c2++) {
    cps[c2].addEventListener('click', function(){
      var addr = this.getAttribute('data-address');
      var code = this.getAttribute('data-code');
      copyText(addr + '---' + location.origin + '/' + code);
    });
  }
  var cpTxtMb = document.querySelectorAll('#mb-tbody .cp-text');
  for (var ct1 = 0; ct1 < cpTxtMb.length; ct1++) {
    cpTxtMb[ct1].addEventListener('click', function(){ copyText(this.getAttribute('data-cp')); });
  }
  var chips = document.querySelectorAll('#mb-tbody .rule-chip');
  for (var ch = 0; ch < chips.length; ch++) {
    chips[ch].addEventListener('click', function(){ jumpToRule(Number(this.getAttribute('data-rule-id'))); });
  }
  var edits = document.querySelectorAll('.mb-edit');
  for (var e2 = 0; e2 < edits.length; e2++) {
    edits[e2].addEventListener('click', function(){
      S.editingMbId = Number(this.getAttribute('data-id'));
      $('mb-modal-title').textContent = '编辑邮箱';
      $('mb-mode-row').style.display = 'none';
      setMbMode('single');
      $('mb-modal-address').value = this.getAttribute('data-address');
      $('mb-modal-code').value = this.getAttribute('data-code') || '';
      $('mb-modal-code').placeholder = '查询码（用于 /查询码 查信，走规则执行链）';
      $('mb-modal-status').checked = this.getAttribute('data-status') === '1';
      openMask('mask-mb');
      var cur = S.mbIndex[S.editingMbId];
      var sel = {};
      var crs = (cur && cur.rules) || [];
      for (var ci = 0; ci < crs.length; ci++) sel[crs[ci].id] = true;
      openMbRulesPicker(sel);
    });
  }
  // 每行「删除」按钮：复用 deleteMbByIds 核心，与工具栏批量删除行为完全一致
  var dels = document.querySelectorAll('#mb-tbody .mb-del');
  for (var d2 = 0; d2 < dels.length; d2++) {
    dels[d2].addEventListener('click', function(){
      deleteMbByIds([Number(this.getAttribute('data-id'))]);
    });
  }
}

function setMbMode(mode){
  $('mb-single-wrap').style.display = mode === 'single' ? '' : 'none';
  $('mb-batch-wrap').style.display = mode === 'batch' ? '' : 'none';
}

function openMbAdd(){
  S.editingMbId = 0;
  $('mb-modal-title').textContent = '添加邮箱';
  $('mb-mode-row').style.display = '';
  var radios = document.querySelectorAll('input[name="mb-mode"]');
  for (var i = 0; i < radios.length; i++) radios[i].checked = (radios[i].value === 'single');
  setMbMode('single');
  $('mb-modal-address').value = '';
  $('mb-modal-code').value = '';
  $('mb-batch-text').value = '';
  $('mb-batch-file-name').textContent = '';
  $('mb-batch-result').innerHTML = '';
  $('mb-modal-status').checked = true;
  $('mb-modal-code').placeholder = '查询码（可选，空则自动生成 20 位唯一码，用于 /查询码 查信）';
  openMask('mask-mb');
  openMbRulesPicker({});
}

/* 解析批量文本（与「导出」格式互逆）：每行
     邮箱地址<分隔符>查询码<分隔符>状态<分隔符>规则名称<分隔符>添加时间
   - 分隔符按批量区所选（默认 Tab）；行里没有所选分隔符时回退 Tab，再回退旧「---」写法
   - 查询码/规则名称空值：写 - 或留空都可以（导出时空值也是 -）；只填邮箱名则自动生码
   - 状态：启用/停用（或 1/0），缺省用弹窗「启用状态」
   - 规则名称：多个用 | 分隔（按「规则管理」名称匹配）；缺省用弹窗勾选的关联规则
   - 添加时间（末列）：留空/- 取导入时间；填写则保留原时间（如 2026-11-29 20:35:06 或 ISO） */
function dashEmpty(s){ return s === '-' ? '' : s; }
function parseBatchLines(text, sep){
  sep = sep || '\t';
  var lines = String(text || '').split(/\r?\n/);
  var items = [];
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].trim();
    if (!line) continue;
    var addr = line, code = '', status, ruleNames, created;
    var useSep = line.indexOf(sep) >= 0 ? sep : (line.indexOf('\t') >= 0 ? '\t' : '');
    if (useSep) {
      var f = line.split(useSep);
      addr = (f[0] || '').trim();
      code = dashEmpty((f[1] || '').trim());
      var st = (f[2] || '').trim();
      if (st === '启用' || st === '1') status = 1;
      else if (st === '停用' || st === '0') status = 0;
      var rn = dashEmpty((f[3] || '').trim());
      if (f.length > 3) ruleNames = rn ? rn.split('|').map(function(x){ return x.trim(); }).filter(Boolean) : [];
      var ct = dashEmpty((f[4] || '').trim());
      if (f.length > 4 && ct) created = ct;
    } else {
      var parts = line.split('---');
      if (parts.length > 1) {
        addr = parts[0].trim();
        code = parts.slice(1).join('---').trim();
      }
    }
    items.push({ address: addr, query_code: code, status: status, rule_names: ruleNames, created_at: created, line: line });
  }
  return items;
}

/* 批量区分隔符（导入解析用，与弹窗单选同步） */
function mbSepChar(){
  var el = document.querySelector('input[name="mb-sep"]:checked');
  var v = el ? el.value : 'tab';
  return v === 'comma' ? ',' : v === 'semicolon' ? ';' : v === 'custom' ? ($('mb-sep-custom').value || '') : '\t';
}

async function saveBatchMailboxes(){
  var items = parseBatchLines($('mb-batch-text').value, mbSepChar());
  if (!items.length) { toast('请先输入或导入要添加的邮箱'); return; }
  var defStatus = $('mb-modal-status').checked ? 1 : 0;
  var defRuleIds = collectRuleIds('mb-rules-list');
  // 行内「规则名称」→ 规则 id（按「规则管理」名称匹配；找不到的名称跳过绑定并提示）
  var nameToId = {};
  var opts = S.mbRuleOpts || [];
  for (var o = 0; o < opts.length; o++) nameToId[opts[o].name] = opts[o].id;
  var unknown = {};
  var payload = [];
  for (var i = 0; i < items.length; i++) {
    var it = items[i], ids = defRuleIds;
    if (it.rule_names) {
      ids = [];
      for (var j = 0; j < it.rule_names.length; j++) {
        var rid = nameToId[it.rule_names[j]];
        if (rid) ids.push(rid); else unknown[it.rule_names[j]] = true;
      }
    }
    payload.push({ address: it.address, query_code: it.query_code, line: it.line, status: it.status !== undefined ? it.status : defStatus, rule_ids: ids, created_at: it.created_at });
  }
  $('mb-modal-save').disabled = true;
  try {
    var b = { items: payload, status: defStatus, rule_ids: defRuleIds };
    var r = await api('/api/mailboxes', { method: 'POST', body: b });
    var html = '<div class="hint">成功 ' + r.added + ' 个' + (r.skipped ? '，已存在跳过 ' + r.skipped + ' 个' : '') + '，共 ' + r.total + ' 行</div>';
    var un = Object.keys(unknown);
    if (un.length) html += '<div class="hint" style="color:#d46b08">⚠ 未找到同名规则，已跳过绑定：' + esc(un.join('、')) + '</div>';
    var fails = (r.results || []).filter(function(x){ return !x.ok && !x.skipped; });
    for (var i = 0; i < fails.length && i < 10; i++) {
      html += '<div class="hint" style="color:#cf1322">✕ ' + esc(fails[i].line) + '：' + esc(fails[i].error) + '</div>';
    }
    if (fails.length > 10) html += '<div class="hint" style="color:#cf1322">…另有 ' + (fails.length - 10) + ' 条失败</div>';
    $('mb-batch-result').innerHTML = html;
    toast('批量添加完成：成功 ' + r.added + ' 个');
    loadMailboxes();
  } catch (e) {
  } finally {
    $('mb-modal-save').disabled = false;
  }
}

async function saveMailbox(){
  var modeEl = document.querySelector('input[name="mb-mode"]:checked');
  if (!S.editingMbId && modeEl && modeEl.value === 'batch') { return saveBatchMailboxes(); }
  var address = $('mb-modal-address').value.trim();
  var status = $('mb-modal-status').checked ? 1 : 0;
  var code = $('mb-modal-code').value.trim();
  var ruleIds = collectRuleIds('mb-rules-list');
  try {
    if (S.editingMbId) {
      await api('/api/mailboxes/' + S.editingMbId, { method: 'PUT', body: { address: address, status: status, query_code: code, rule_ids: ruleIds } });
      toast('保存成功');
    } else {
      await api('/api/mailboxes', { method: 'POST', body: { address: address, status: status, query_code: code, rule_ids: ruleIds } });
      toast('保存成功');
    }
    closeMask('mask-mb');
    loadMailboxes();
  } catch (e) {}
}

async function deleteMailboxes(){
  var ids = Object.keys(S.mbSel).map(Number);
  if (!ids.length) { toast('请先勾选要删除的邮箱'); return; }
  await deleteMbByIds(ids);
}

/* 核心删除：给定一组邮箱 id，走【确认 → 删除】完整流程。
   工具栏批量删除与每行「删除」按钮共用，保证两处行为完全一致。 */
async function deleteMbByIds(ids){
  var one = ids.length === 1;
  if (!(await askConfirm({ text: one ? '确定删除该邮箱？删除后其查询码与已收邮件将一并清除。' : '确定删除选中的 ' + ids.length + ' 个邮箱？', okText: '删除' }))) return;
  try {
    await api('/api/mailboxes', { method: 'DELETE', body: { ids: ids } });
    S.mbSel = {};
    toast('删除成功');
    loadMailboxes();
  } catch (e) {}
}

/* ---------- 批量导出邮箱（邮箱---https://域名/查询码） ---------- */
function downloadText(filename, text){
  var blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  var url = URL.createObjectURL(blob);
  var a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(function(){ URL.revokeObjectURL(url); }, 1000);
}

function exportMailboxes(){
  var ids = Object.keys(S.mbSel).map(Number);
  if (!ids.length) { toast('请先勾选要导出的邮箱'); return; }
  var lines = [], noCode = 0;
  for (var i = 0; i < ids.length; i++) {
    var it = S.mbIndex[ids[i]];
    if (!it) continue;
    if (!it.query_code) { noCode++; continue; }
    lines.push(it.address + '---' + location.origin + '/' + (it.query_code || ''));
  }
  if (!lines.length) { toast('选中的邮箱缺少查询码，无法按该格式导出'); return; }
  var t = new Date();
  var pad = function(n){ return (n < 10 ? '0' : '') + n; };
  var name = '邮箱导出_' + t.getFullYear() + '-' + pad(t.getMonth() + 1) + '-' + pad(t.getDate()) + '_' + pad(t.getHours()) + pad(t.getMinutes()) + pad(t.getSeconds()) + '.txt';
  downloadText(name, lines.join('\n'));
  toast('已导出 ' + lines.length + ' 个邮箱' + (noCode ? '（跳过 ' + noCode + ' 个无查询码）' : ''));
}

/* ---------- 批量导出邮箱数据（5 列，与「批量添加」格式互逆，可原样回导） ---------- */
function mbxSepChar(){
  var el = document.querySelector('input[name="mbx-sep"]:checked');
  var v = el ? el.value : 'tab';
  return v === 'comma' ? ',' : v === 'semicolon' ? ';' : v === 'custom' ? $('mbx-custom').value : '\t';
}

function openMbExportData(){
  var ids = Object.keys(S.mbSel).map(Number);
  if (!ids.length) { toast('请先勾选要导出的邮箱'); return; }
  $('mbx-count').textContent = '将导出 ' + ids.length + ' 个邮箱';
  var radios = document.querySelectorAll('input[name="mbx-sep"]');
  for (var i = 0; i < radios.length; i++) radios[i].checked = radios[i].value === 'tab';
  $('mbx-custom').value = '';
  $('mbx-custom').style.display = 'none';
  openMask('mask-mbx');
}

function doExportMailboxData(){
  var sep = mbxSepChar();
  if (!sep) { toast('请填写自定义分隔符'); return; }
  if (sep === '|') { toast('分隔符不能用 |（规则名称内用 | 分隔）'); return; }
  var ids = Object.keys(S.mbSel).map(Number);
  if (!ids.length) { toast('请先勾选要导出的邮箱'); return; }
  var lines = [];
  for (var i = 0; i < ids.length; i++) {
    var it = S.mbIndex[ids[i]];
    if (!it) continue;
    var names = (it.rules || []).map(function(r){ return r.name; });
    lines.push([
      it.address,
      it.query_code || '-',
      it.status ? '启用' : '停用',
      names.length ? names.join('|') : '-',
      it.created_at || ''
    ].join(sep));
  }
  if (!lines.length) { toast('没有可导出的邮箱'); return; }
  var t = new Date();
  var pad = function(n){ return (n < 10 ? '0' : '') + n; };
  var name = '邮箱导出_' + t.getFullYear() + '-' + pad(t.getMonth() + 1) + '-' + pad(t.getDate()) + '_' + pad(t.getHours()) + pad(t.getMinutes()) + pad(t.getSeconds()) + '.txt';
  downloadText(name, lines.join('\n'));
  closeMask('mask-mbx');
  toast('已导出 ' + lines.length + ' 个邮箱');
}

/* ================= 规则管理 ================= */
function ruleVal(v){ return (v == null || v === '') ? '-' : v; }

var ruLoadSeq = 0;
async function loadRules(){
  var seq = ++ruLoadSeq;
  try {
    var d = await api('/api/rules?q=' + encodeURIComponent(S.ruQuery));
    if (seq !== ruLoadSeq) return;
    var items = d.items || [];
    S.ruItems = items;
    $('ru-total').textContent = items.length;
    for (var xi = 0; xi < items.length; xi++) S.ruIndex[items[xi].id] = items[xi];
    var size = S.ruSize || PAGE_SIZE;
    var pages = Math.max(1, Math.ceil(items.length / size));
    if (S.ruPage > pages) S.ruPage = pages;
    renderRules(items.slice((S.ruPage - 1) * size, S.ruPage * size));
    renderPager($('ru-pagination'), S.ruPage, pages, items.length, size, function(p){ S.ruPage = p; loadRules(); }, function(sz){ S.ruSize = sz; S.ruPage = 1; loadRules(); });
    // 锚点定位：从「全部邮箱」的「规则名称」按钮跳过来 → 翻到对应规则所在页并高亮
    if (S.ruJump) {
      var rid = S.ruJump;
      S.ruJump = 0;
      var idx = -1;
      for (var i = 0; i < items.length; i++) if (items[i].id === rid) idx = i;
      if (idx >= 0) {
        var pg = Math.floor(idx / size) + 1;
        if (pg !== S.ruPage) { S.ruPage = pg; return loadRules(); }
        setTimeout(function(){
          var cb = document.querySelector('#ru-tbody .ru-check[data-id="' + rid + '"]');
          var tr = cb && cb.closest ? cb.closest('tr') : null;
          if (!tr) return;
          tr.classList.add('row-flash');
          tr.scrollIntoView({ block: 'center', behavior: 'smooth' });
          setTimeout(function(){ tr.classList.remove('row-flash'); }, 2400);
        }, 80);
      }
    }
  } catch (e) {}
}

function renderRules(items){
  var html = '';
  if (!items.length) html = '<tr><td colspan="9"><div class="empty">暂无规则</div></td></tr>';
  for (var i = 0; i < items.length; i++) {
    var it = items[i];
    var checked = S.ruSel[it.id] ? ' checked' : '';
    var mtTag = '<span class="tag ' + (it.match_type === 'equal' ? 'tag-off' : 'tag-ok') + '" style="margin-left:6px">' + (it.match_type === 'equal' ? '等值' : '包含') + '</span>';
    html += '<tr>' +
      '<td><input type="checkbox" class="checkbox ru-check" data-id="' + it.id + '"' + checked + '></td>' +
      '<td>' + esc(it.name) + mtTag + '</td>' +
      '<td>' + esc(ruleVal(it.sender)) + '</td>' +
      '<td>' + esc(ruleVal(it.recipient)) + '</td>' +
      '<td>' + esc(ruleVal(it.subject)) + '</td>' +
      '<td>' + esc(ruleVal(it.body)) + '</td>' +
      '<td class="col-c"><div class="switch' + (it.status ? ' on' : '') + '" data-id="' + it.id + '" data-status="' + (it.status ? 1 : 0) + '"><div class="knob"></div></div></td>' +
      '<td class="c-time col-c">' + fmtTime(it.created_at) + '</td>' +
      '<td class="col-r"><div class="row-actions"><button class="act ru-edit" data-id="' + it.id + '">编辑</button><button class="act danger ru-del" data-id="' + it.id + '" title="删除该规则">删除</button><button class="act icon ru-copy" data-id="' + it.id + '" title="复制新建（自动填充原配置）" aria-label="复制新建">📋</button></div></td>' +
      '</tr>';
  }
  $('ru-tbody').innerHTML = html;

  var checks = document.querySelectorAll('#ru-tbody .ru-check');
  for (var c = 0; c < checks.length; c++) {
    checks[c].addEventListener('change', function(){
      var id = Number(this.getAttribute('data-id'));
      if (this.checked) S.ruSel[id] = true; else delete S.ruSel[id];
    });
  }
  var switches = document.querySelectorAll('#ru-tbody .switch');
  for (var s = 0; s < switches.length; s++) {
    switches[s].addEventListener('click', async function(){
      if (this.classList.contains('busy')) return;
      var el = this;
      var id = Number(el.getAttribute('data-id'));
      var st = el.getAttribute('data-status') === '1' ? 0 : 1;
      // 乐观更新：先翻开关（体感即时），失败再回滚
      el.setAttribute('data-status', String(st));
      el.classList.toggle('on', st === 1);
      el.classList.add('busy');
      try {
        await api('/api/rules/' + id, { method: 'PUT', body: { status: st } });
      } catch (e) {
        el.setAttribute('data-status', st ? '0' : '1');
        el.classList.toggle('on', st !== 1);
      }
      el.classList.remove('busy');
      loadRules();
    });
  }
  var edits = document.querySelectorAll('#ru-tbody .ru-edit');
  for (var e2 = 0; e2 < edits.length; e2++) {
    edits[e2].addEventListener('click', function(){ openRuEdit(Number(this.getAttribute('data-id'))); });
  }
  var dels = document.querySelectorAll('#ru-tbody .ru-del');
  for (var d2 = 0; d2 < dels.length; d2++) {
    dels[d2].addEventListener('click', function(){ deleteRules([Number(this.getAttribute('data-id'))]); });
  }
  var copies = document.querySelectorAll('#ru-tbody .ru-copy');
  for (var c2 = 0; c2 < copies.length; c2++) {
    copies[c2].addEventListener('click', function(){ openRuCopy(Number(this.getAttribute('data-id'))); });
  }
}

function setRuMode(mode){
  $('ru-single-wrap').style.display = mode === 'single' ? '' : 'none';
  $('ru-batch-wrap').style.display = mode === 'batch' ? '' : 'none';
}

/* ---- 显示设置：屏蔽清单（开始/结尾组合，可多个） + 纯文本限定项联动 ---- */
function ruBlockRowHtml(){
  return '<div class="ru-row ru-block-row">' +
    '<span class="ru-lab">开始</span><input class="field ru-block-start" placeholder="开始文本">' +
    '<span class="ru-lab">结尾</span><input class="field ru-block-end" placeholder="结束文本">' +
    '<button class="act danger ru-block-del" type="button">删除</button></div>';
}

function renderRuBlockRows(list){
  var wrap = $('ru-block-list');
  if (!list || !list.length) list = [{ start: '', end: '' }];
  var html = '';
  for (var i = 0; i < list.length; i++) html += ruBlockRowHtml();
  wrap.innerHTML = html;
  var rows = wrap.querySelectorAll('.ru-block-row');
  for (var j = 0; j < rows.length; j++) {
    rows[j].querySelector('.ru-block-start').value = list[j].start || '';
    rows[j].querySelector('.ru-block-end').value = list[j].end || '';
    rows[j].querySelector('.ru-block-del').addEventListener('click', function(){
      var row = this.parentNode;
      row.parentNode.removeChild(row);
      if (!$('ru-block-list').querySelector('.ru-block-row')) renderRuBlockRows(null);
    });
  }
}

function getRuBlockList(){
  var rows = $('ru-block-list').querySelectorAll('.ru-block-row');
  var out = [];
  for (var i = 0; i < rows.length; i++) {
    var s = rows[i].querySelector('.ru-block-start').value.trim();
    var e = rows[i].querySelector('.ru-block-end').value.trim();
    if (s || e) out.push({ start: s, end: e });
  }
  return out;
}

// 显示方式 = HTML 时，屏蔽清单/显示字符数（纯文本限定）不可用
function updateRuShowMode(){
  var sel = document.querySelector('input[name="ru-show-mode"]:checked');
  var plainOnly = !sel || sel.value !== 'html';
  var blk = $('ru-block-wrap');
  var fields = blk.querySelectorAll('input, button');
  for (var i = 0; i < fields.length; i++) fields[i].disabled = !plainOnly;
  $('ru-show-chars').disabled = !plainOnly;
  $('ru-block-add').disabled = !plainOnly;
}

function openRuAdd(){
  S.editingRuId = 0;
  S.ruAction = 'add';
  S.ruBaseline = '';
  $('ru-modal-title').textContent = '添加规则';
  $('ru-mode-row').style.display = '';
  var radios = document.querySelectorAll('input[name="ru-mode"]');
  for (var i = 0; i < radios.length; i++) radios[i].checked = (radios[i].value === 'single');
  setRuMode('single');
  $('ru-name').value = '';
  $('ru-sender').value = '';
  $('ru-recipient').value = '';
  $('ru-subject').value = '';
  $('ru-body').value = '';
  var mr = document.querySelectorAll('input[name="ru-match"]');
  for (var m = 0; m < mr.length; m++) mr[m].checked = (mr[m].value === 'equal');
  $('ru-search-scope').value = '5';
  $('ru-show-count').value = '1';
  $('ru-show-chars').value = '500';
  var sm = document.querySelectorAll('input[name="ru-show-mode"]');
  for (var n = 0; n < sm.length; n++) sm[n].checked = (sm[n].value === 'text');
  renderRuBlockRows(null);
  updateRuShowMode();
  $('ru-batch-text').value = '';
  $('ru-batch-result').innerHTML = '';
  $('ru-batch-file-name').textContent = '';
  var rs = document.querySelectorAll('input[name="ru-sep"]');
  for (var q = 0; q < rs.length; q++) rs[q].checked = (rs[q].value === 'tab');
  $('ru-sep-custom').value = '';
  $('ru-sep-custom').style.display = 'none';
  updateRuBatchHint();
  $('ru-status').checked = true;
  openMask('mask-ru');
}

function openRuEdit(id){
  var it = S.ruIndex[id];
  if (!it) return;
  S.editingRuId = id;
  S.ruAction = 'edit';
  S.ruBaseline = '';
  $('ru-modal-title').textContent = '编辑规则';
  $('ru-mode-row').style.display = 'none';
  setRuMode('single');
  $('ru-name').value = it.name || '';
  $('ru-sender').value = it.sender || '';
  $('ru-recipient').value = it.recipient || '';
  $('ru-subject').value = it.subject || '';
  $('ru-body').value = it.body || '';
  var mr = document.querySelectorAll('input[name="ru-match"]');
  for (var m = 0; m < mr.length; m++) mr[m].checked = (mr[m].value === (it.match_type === 'equal' ? 'equal' : 'contains'));
  $('ru-search-scope').value = it.search_scope != null ? it.search_scope : 5;
  $('ru-show-count').value = it.show_count != null ? it.show_count : 1;
  $('ru-show-chars').value = it.show_chars != null ? it.show_chars : 500;
  var sm = document.querySelectorAll('input[name="ru-show-mode"]');
  for (var n = 0; n < sm.length; n++) sm[n].checked = (sm[n].value === (it.show_mode === 'html' ? 'html' : 'text'));
  var blk = [];
  try { blk = JSON.parse(it.block_list || '[]'); } catch (e) { blk = []; }
  renderRuBlockRows(blk);
  updateRuShowMode();
  $('ru-status').checked = !!it.status;
  openMask('mask-ru');
}

/* 表单快照：「复制新建」判未修改不允许创建用（与转发设置同一套语义） */
function ruSnapshot(){
  var mt = document.querySelector('input[name="ru-match"]:checked');
  var sm = document.querySelector('input[name="ru-show-mode"]:checked');
  return JSON.stringify({
    name: $('ru-name').value.trim(),
    sender: $('ru-sender').value.trim(),
    recipient: $('ru-recipient').value.trim(),
    subject: $('ru-subject').value.trim(),
    body: $('ru-body').value.trim(),
    match: mt ? mt.value : 'equal',
    status: $('ru-status').checked ? 1 : 0,
    searchScope: $('ru-search-scope').value.trim(),
    showCount: $('ru-show-count').value.trim(),
    showChars: $('ru-show-chars').value.trim(),
    showMode: sm ? sm.value : 'text',
    block: JSON.stringify(getRuBlockList())
  });
}

/* 复制新建：弹窗与「编辑」完全一致，只是标题换「复制新建」、保存走新建；
   未修改任何内容不允许创建（规则名必填且唯一，同名由服务端拦「规则名称已存在」） */
function openRuCopy(id){
  var it = S.ruIndex[id];
  if (!it) return;
  openRuEdit(id); // 复用编辑的回填（含匹配方式/显示设置/屏蔽清单联动）
  S.editingRuId = 0; // 不指向原行 → 保存走新建
  S.ruAction = 'copy';
  $('ru-modal-title').textContent = '复制新建';
  // 编辑弹窗不重置「单条/批量」单选，批量态下保存会走批量分支，这里强制单条
  var radios = document.querySelectorAll('input[name="ru-mode"]');
  for (var i = 0; i < radios.length; i++) radios[i].checked = (radios[i].value === 'single');
  setRuMode('single');
  S.ruBaseline = ruSnapshot(); // 未修改任何内容不允许创建
  toast('已自动填充原配置，修改后再保存');
}

// 解析批量/导入文本：每行 规则名称<分隔符>发件人<分隔符>收件人<分隔符>正文<分隔符>匹配方式（默认 Tab 分隔）
// 空字段写 - 或直接留空都算空；匹配方式留空默认等值
function ruSepChar(){
  var sel = document.querySelector('input[name="ru-sep"]:checked');
  var v = sel ? sel.value : 'tab';
  if (v === 'comma') return ',';
  if (v === 'semicolon') return ';';
  if (v === 'custom') return $('ru-sep-custom').value;
  return '\t';
}

function ruEmpty(v){
  v = (v == null ? '' : String(v)).trim();
  return (v === '' || v === '-') ? '' : v;
}

function parseRuleLines(text, sep){
  sep = sep || '\t';
  var lines = String(text || '').split(/\r?\n/);
  var items = [];
  for (var i = 0; i < lines.length; i++) {
    var trimmed = lines[i];
    // 去掉行尾多余分隔符，避免尾部空字段误拆
    while (sep && trimmed.length >= sep.length && trimmed.slice(-sep.length) === sep) trimmed = trimmed.slice(0, -sep.length);
    if (!trimmed.trim()) continue;
    var p = trimmed.split(sep);
    // 列格式：名称|发件人|收件人|主题|正文|匹配方式|启用状态|搜索范围|显示数量|显示方式|屏蔽清单|显示字符数
    var it = {
      name: (p[0] || '').trim(),
      sender: ruEmpty(p[1]),
      recipient: ruEmpty(p[2]),
      subject: ruEmpty(p[3]),
      body: ruEmpty(p[4]),
      match_type: (p[5] || '').trim() || 'equal', // 留空默认等值
      line: lines[i]
    };
    // 可选续列（与导出格式一致，缺省用弹窗/服务端默认值）：
    // 启用状态 / 搜索范围 / 显示数量 / 显示方式 / 屏蔽清单 / 显示字符数
    var st = ruEmpty(p[6]);
    if (st) it.status = (st === '0' || st === '停用' || st === '禁用') ? 0 : 1;
    var ss = ruEmpty(p[7]);
    if (ss && isFinite(parseInt(ss, 10))) it.search_scope = parseInt(ss, 10);
    var sc = ruEmpty(p[8]);
    if (sc && isFinite(parseInt(sc, 10))) it.show_count = parseInt(sc, 10);
    var sm = ruEmpty(p[9]);
    if (sm) it.show_mode = sm.toLowerCase() === 'html' ? 'html' : 'text';
    var bl = ruEmpty(p[10]);
    if (bl) it.block_list = bl; // JSON：[{start,end}]，无则 -
    var shc = ruEmpty(p[11]);
    if (shc && isFinite(parseInt(shc, 10))) it.show_chars = parseInt(shc, 10);
    items.push(it);
  }
  return items;
}

// 批量输入框占位提示：随所选分隔符实时变化
function updateRuBatchHint(){
  var ta = $('ru-batch-text');
  if (!ta) return;
  var sep = ruSepChar();
  var s = sep === '\t' ? '⇥' : (sep || '<分隔符>');
  ta.placeholder = '每行一条规则，字段用「' + s + '」分隔：\n' +
    '规则名称' + s + '发件人' + s + '收件人' + s + '主题' + s + '正文' + s + '匹配方式' + s + '启用状态' + s + '搜索范围' + s + '显示数量' + s + '显示方式' + s + '屏蔽清单' + s + '显示字符数\n' +
    '前 6 列必填（匹配方式留空默认等值；等值=条件全部满足，包含=任一满足）；后 6 列可选，缺省用弹窗默认值\n' +
    '启用状态填：启用/停用；显示方式填：纯文本/HTML；屏蔽清单为 JSON，如 [{"start":"a","end":"b"}]，无则 -\n' +
    '发件人/收件人/主题/正文为空：写 - 或直接留空\n' +
    '主题/正文多关键词用 | 分隔\n' +
    '示例：\n' +
    '注册确认' + s + 'noreply@example.com' + s + '-' + s + '订单' + s + '激活|验证' + s + '等值' + s + '启用' + s + '5' + s + '1' + s + '纯文本' + s + '-' + s + '500';
}

async function saveBatchRules(text, resultEl){
  var sep = ruSepChar();
  if (!sep) { toast('请填写自定义分隔符'); return; }
  if (sep === '|') { toast('分隔符不能用 |（正文内部用 | 分隔多关键词）'); return; }
  var items = parseRuleLines(text, sep);
  if (!items.length) { toast('请先输入或导入要添加的规则'); return; }
  var status = $('ru-status').checked ? 1 : 0;
  for (var k = 0; k < items.length; k++) if (items[k].status === undefined) items[k].status = status; // 行内已带启用状态则以行为准
  $('ru-modal-save').disabled = true;
  try {
    var r = await api('/api/rules', { method: 'POST', body: { items: items } });
    var html = '<div class="hint">成功 ' + r.added + ' 条' + (r.skipped ? '，跳过 ' + r.skipped + ' 条' : '') + '，共 ' + r.total + ' 行</div>';
    var fails = (r.results || []).filter(function(x){ return !x.ok && !x.skipped; });
    for (var i = 0; i < fails.length && i < 10; i++) {
      html += '<div class="hint" style="color:#cf1322">✕ ' + esc(fails[i].line) + '：' + esc(fails[i].error) + '</div>';
    }
    if (fails.length > 10) html += '<div class="hint" style="color:#cf1322">…另有 ' + (fails.length - 10) + ' 条失败</div>';
    resultEl.innerHTML = html;
    toast('批量添加完成：成功 ' + r.added + ' 条');
    loadRules();
  } catch (e) {
  } finally {
    $('ru-modal-save').disabled = false;
  }
}

async function saveRule(){
  if (S.ruAction === 'copy' && ruSnapshot() === S.ruBaseline) { toast('未修改任何内容，不允许创建'); return; }
  var modeEl = document.querySelector('input[name="ru-mode"]:checked');
  var mode = modeEl ? modeEl.value : 'single';
  if (!S.editingRuId && mode === 'batch') return saveBatchRules($('ru-batch-text').value, $('ru-batch-result'));
  var name = $('ru-name').value.trim();
  var sender = $('ru-sender').value.trim();
  var recipient = $('ru-recipient').value.trim();
  var subject = $('ru-subject').value.trim();
  var body = $('ru-body').value.trim();
  var matchEl = document.querySelector('input[name="ru-match"]:checked');
  var match_type = matchEl ? matchEl.value : 'contains';
  var status = $('ru-status').checked ? 1 : 0;
  var search_scope = parseInt($('ru-search-scope').value, 10) || 5;
  var show_count = parseInt($('ru-show-count').value, 10) || 1;
  var show_chars = parseInt($('ru-show-chars').value, 10) || 500;
  var smEl = document.querySelector('input[name="ru-show-mode"]:checked');
  var show_mode = smEl ? smEl.value : 'text';
  var block_list = getRuBlockList();
  var payload = { name: name, sender: sender, recipient: recipient, subject: subject, body: body, match_type: match_type, status: status, search_scope: search_scope, show_count: show_count, show_mode: show_mode, block_list: block_list, show_chars: show_chars };
  try {
    if (S.editingRuId) {
      await api('/api/rules/' + S.editingRuId, { method: 'PUT', body: payload });
      toast('保存成功');
    } else {
      await api('/api/rules', { method: 'POST', body: payload });
      toast(S.ruAction === 'copy' ? '复制新建成功' : '添加成功');
    }
    closeMask('mask-ru');
    loadRules();
  } catch (e) {}
}

async function deleteRules(ids){
  if (!ids || !ids.length) { toast('请先勾选要删除的规则'); return; }
  var one = ids.length === 1;
  if (!(await askConfirm({ text: one ? '确定删除该规则？' : '确定删除选中的 ' + ids.length + ' 条规则？', okText: '删除' }))) return;
  try {
    await api('/api/rules', { method: 'DELETE', body: { ids: ids } });
    S.ruSel = {};
    toast('删除成功');
    loadRules();
  } catch (e) {}
}

/* ---------- 导出规则（多选导出，自定分隔符，默认 Tab） ---------- */
function openRuExportList(list, label){
  if (!list.length) { toast('没有可导出的规则'); return; }
  S.ruExportList = list;
  var radios = document.querySelectorAll('input[name="rexp-sep"]');
  for (var i = 0; i < radios.length; i++) radios[i].checked = (radios[i].value === 'tab');
  $('rexp-custom').value = '';
  $('rexp-custom').style.display = 'none';
  $('rexp-title').textContent = list.length > 1 ? '批量导出规则' : '导出规则';
  $('rexp-count').textContent = '将导出 ' + list.length + ' 条规则（' + label + '）';
  openMask('mask-rexp');
}

function openRuExport(){
  var ids = Object.keys(S.ruSel).map(Number);
  if (!ids.length) { toast('请先勾选要导出的规则（支持多选导出）'); return; }
  var list = ids.map(function(id){ return S.ruIndex[id]; }).filter(Boolean);
  openRuExportList(list, '勾选的');
}

function rexpSepChar(){
  var sel = document.querySelector('input[name="rexp-sep"]:checked');
  var v = sel ? sel.value : 'tab';
  if (v === 'comma') return ',';
  if (v === 'semicolon') return ';';
  if (v === 'custom') return $('rexp-custom').value;
  return '\t';
}

function doExportRules(){
  var sep = rexpSepChar();
  if (!sep) { toast('请填写自定义分隔符'); return; }
  if (sep === '|') { toast('分隔符不能用 |（正文内部用 | 分隔多关键词）'); return; }
  var list = S.ruExportList || [];
  if (!list.length) { toast('没有可导出的规则'); return; }
  var lines = [];
  for (var i = 0; i < list.length; i++) {
    var it = list[i];
    var blk = '';
    try {
      blk = it.block_list ? (typeof it.block_list === 'string' ? it.block_list : JSON.stringify(it.block_list)) : '';
    } catch (e) { blk = ''; }
    if (blk === '[]') blk = '';
    // 全量导出（12 列）：规则名称/发件人/收件人/主题/正文/匹配方式/启用状态/搜索范围/显示数量/显示方式/屏蔽清单/显示字符数
    lines.push([
      it.name,
      ruleVal(it.sender),
      ruleVal(it.recipient),
      ruleVal(it.subject),
      ruleVal(it.body),
      it.match_type === 'equal' ? '等值' : '包含',
      it.status ? '启用' : '停用',
      String(it.search_scope != null ? it.search_scope : 5),
      String(it.show_count != null ? it.show_count : 1),
      it.show_mode === 'html' ? 'HTML' : '纯文本',
      ruleVal(blk),
      String(it.show_chars != null ? it.show_chars : 500)
    ].join(sep));
  }
  var t = new Date();
  var pad = function(n){ return (n < 10 ? '0' : '') + n; };
  var name = '规则导出_' + t.getFullYear() + '-' + pad(t.getMonth() + 1) + '-' + pad(t.getDate()) + '_' + pad(t.getHours()) + pad(t.getMinutes()) + pad(t.getSeconds()) + '.txt';
  downloadText(name, lines.join('\n'));
  closeMask('mask-rexp');
  toast('已导出 ' + lines.length + ' 条规则');
}

/* ---------- 随机生成邮箱 ---------- */
function mbrRenderDomains(){
  var items = S.dmItems || [];
  var html = '';
  if (!items.length) html = '<div class="hint" style="margin:4px 0">暂无域名，请先在「域名管理」中添加</div>';
  for (var i = 0; i < items.length; i++) {
    var it = items[i];
    var tip = it.status ? '' : ' <span style="color:#c9cdd4">（已停用）</span>';
    html += '<label class="mbr-dom-item"><input type="checkbox" class="checkbox mbr-dom" value="' + esc(it.domain) + '"' + (it.status ? ' checked' : '') + '> ' + esc(it.domain) + tip + '</label>';
  }
  $('mbr-dom-list').innerHTML = html;
}

function mbrSetDomains(checked){
  var cbs = document.querySelectorAll('.mbr-dom');
  for (var i = 0; i < cbs.length; i++) cbs[i].checked = checked;
}

function updateMbrDomMode(){
  var el = $('mbr-dom-mode');
  if (!el) return;
  el.classList.toggle('on', S.mbrDomMode === 'random');
  $('mbr-dom-mode-text').textContent = S.mbrDomMode === 'random' ? '随机分配' : '均匀轮流';
}

async function openMbRandom(){
  S.mbrDomMode = 'round';
  updateMbrDomMode();
  $('mbr-count').value = 10;
  $('mbr-len-min').value = 10;
  $('mbr-len-max').value = '';
  var typeRadios = document.querySelectorAll('input[name="mbr-type"]');
  for (var ti = 0; ti < typeRadios.length; ti++) typeRadios[ti].checked = (typeRadios[ti].value === 'mixed');
  $('mbr-code-prefix').value = '';
  $('mbr-status').checked = true;
  $('mbr-result').innerHTML = '';
  loadRulePicker('mbr-rules-list', {});
  try {
    var d = await api('/api/domains');
    S.dmItems = d.items || [];
  } catch (e) {}
  mbrRenderDomains();
  openMask('mask-mbr');
}

async function saveMbRandom(){
  var doms = [];
  var cbs = document.querySelectorAll('.mbr-dom');
  for (var i = 0; i < cbs.length; i++) if (cbs[i].checked) doms.push(cbs[i].value);
  if (!doms.length) { toast('请至少勾选一个域名'); return; }
  var count = parseInt($('mbr-count').value, 10) || 0;
  if (count < 1 || count > 500) { toast('生成数量需在 1-500 之间'); return; }
  var lenMin = parseInt($('mbr-len-min').value, 10) || 0;
  if (lenMin < 1 || lenMin > 64) { toast('邮箱前缀最短位数需在 1-64 之间'); return; }
  var lenMaxRaw = $('mbr-len-max').value.trim();
  var lenMax = lenMaxRaw === '' ? lenMin : (parseInt(lenMaxRaw, 10) || 0);
  if (lenMax < lenMin) { toast('邮箱前缀最长位数不能小于最短位数'); return; }
  if (lenMax > 64) { toast('邮箱前缀最长位数需在 1-64 之间'); return; }
  var typeEl = document.querySelector('input[name="mbr-type"]:checked');
  var prefixType = typeEl ? typeEl.value : 'mixed';
  var codePrefix = $('mbr-code-prefix').value.trim();
  if (codePrefix && !/^[A-Za-z0-9_-]{1,20}$/.test(codePrefix)) { toast('查询码前缀只能是字母/数字/_/-，最长 20 位'); return; }
  var status = $('mbr-status').checked ? 1 : 0;
  var ruleIds = collectRuleIds('mbr-rules-list');
  $('mbr-save').disabled = true;
  try {
    var r = await api('/api/mailboxes/random-generate', { method: 'POST', body: {
      domains: doms, count: count, prefixLenMin: lenMin, prefixLenMax: lenMax, prefixType: prefixType, domainMode: S.mbrDomMode, codePrefix: codePrefix, status: status, rule_ids: ruleIds
    }});
    var html = '<div class="hint">成功生成 ' + r.added + ' 个' + (r.skipped ? '，跳过 ' + r.skipped + ' 个' : '') + '，共 ' + r.total + ' 个' + (ruleIds.length ? '（每个绑定 ' + ruleIds.length + ' 条规则）' : '') + '</div>';
    var fails = (r.results || []).filter(function(x){ return !x.ok; });
    for (var i = 0; i < fails.length && i < 10; i++) {
      html += '<div class="hint" style="color:#cf1322">✕ ' + esc(fails[i].address) + '：' + esc(fails[i].error) + '</div>';
    }
    if (fails.length > 10) html += '<div class="hint" style="color:#cf1322">…另有 ' + (fails.length - 10) + ' 条跳过</div>';
    $('mbr-result').innerHTML = html;
    toast('随机生成完成：成功 ' + r.added + ' 个');
    loadMailboxes();
  } catch (e) {
  } finally {
    $('mbr-save').disabled = false;
  }
}

/* ================= 转发设置（邮箱 / Telegram 统一转发管理） =================
 * 工具栏：添加转发 / 搜索（邮箱-TG、规则名称、TGBot 名称）/ 状态筛选（9 项）/
 * 刷新 / 批量删除 / 导出 / 导入 / TGBot 设置；最右侧「共 X 个转发」。
 * 列表：复选框 | 邮箱/TG | 规则名称 | 转发数量 | 运行状态 | 添加时间 | 剩余时间（含有效状态） | 操作。
 * 弹窗复用项目现有样式：添加邮箱（邮箱+验证+验证码+确认）/ 添加 TG（类型+标识+Bot 多选），
 * 两种模式共用规则配置（规则名称/发件人/收件人/主题/正文/匹配方式/屏蔽清单组/截断/有效时长）。
 * 编辑=回填原配置；复制=「复制新建」标题、未修改不允许创建、相同配置不允许重复创建。 */
var fwLoadSeq = 0;
var FW_TG_TYPE_LABEL = { user: '个人账号', group: '群组', channel: '频道' };

function fwVal(v){ return (v == null || v === '') ? '-' : v; }

async function loadForwards(){
  var seq = ++fwLoadSeq;
  try {
    var d = await api('/api/forwards?q=' + encodeURIComponent(S.fwQuery) + '&filter=' + encodeURIComponent(S.fwFilter));
    if (seq !== fwLoadSeq) return;
    var items = d.items || [];
    S.fwItems = items;
    S.fwIndex = {};
    for (var i = 0; i < items.length; i++) S.fwIndex[items[i].id] = items[i];
    $('fw-total').textContent = items.length;
    var size = S.fwSize || PAGE_SIZE;
    var pages = Math.max(1, Math.ceil(items.length / size));
    if (S.fwPage > pages) S.fwPage = pages;
    renderForwards(items.slice((S.fwPage - 1) * size, S.fwPage * size));
    renderPager($('fw-pagination'), S.fwPage, pages, items.length, size, function(p){ S.fwPage = p; loadForwards(); }, function(sz){ S.fwSize = sz; S.fwPage = 1; loadForwards(); });
  } catch (e) {
    if (seq !== fwLoadSeq) return;
    // 不再吞错：列表拉不到就明说，否则页面只剩一张空表、无从判断是没数据还是接口挂了
    toast('加载转发列表失败：' + ((e && e.message) || '网络错误'));
  }
}

/* 「剩余时间」一列同时表示有效状态：永久 / 剩 N 天（有效）/ 已过期 */
function fwRemainTag(it){
  if (it.valid_state === 'permanent') return '<span class="tag tag-blue">永久</span>';
  if (it.valid_state === 'expired') return '<span class="tag tag-off">已过期</span>';
  return '<span class="tag tag-ok" title="到期：' + esc(fmtTime(it.expires_at)) + '">剩 ' + it.remain_days + ' 天</span>';
}

function renderForwards(items){
  var html = '';
  if (!items.length) html = '<tr><td colspan="8"><div class="empty">暂无转发</div></td></tr>';
  for (var i = 0; i < items.length; i++) {
    var it = items[i];
    var checked = S.fwSel[it.id] ? ' checked' : '';
    var kindTag = it.kind === 'tg'
      ? '<span class="tag tag-blue" style="margin-right:6px">TG</span>'
      : '<span class="tag tag-ok" style="margin-right:6px">邮箱</span>';
    var sub = '';
    if (it.kind === 'tg') {
      var names = (it.bots || []).map(function(b){ return b.name; }).join('、');
      sub = '<div class="fw-sub">' + esc(FW_TG_TYPE_LABEL[it.tg_type] || '') + (names ? '　Bot：' + esc(names) : '') + '</div>';
    }
    // 上次转发失败原因直接铺在目标下面，“为什么没反应”不用再翻活动日志
    if (it.last_error) sub += '<div class="fw-sub fw-err" title="' + esc(it.last_error) + '">⚠ ' + esc(it.last_error) + '</div>';
    html += '<tr>' +
      '<td><input type="checkbox" class="checkbox fw-check" data-id="' + it.id + '"' + checked + '></td>' +
      '<td><div class="fw-target">' + kindTag + '<span class="cp-text" data-cp="' + esc(it.target) + '" title="点击复制">' + esc(it.target) + '</span></div>' + sub + '</td>' +
      '<td>' + esc(it.name) + '</td>' +
      '<td class="col-c">' + it.fwd_count + '</td>' +
      '<td class="col-c"><div class="switch' + (it.status ? ' on' : '') + '" data-id="' + it.id + '" data-status="' + (it.status ? 1 : 0) + '"><div class="knob"></div></div></td>' +
      '<td class="c-time col-c">' + fmtTime(it.created_at) + '</td>' +
      '<td class="col-c">' + fwRemainTag(it) + '</td>' +
      '<td class="col-r"><div class="row-actions"><button class="act fw-edit" data-id="' + it.id + '">编辑</button><button class="act danger fw-del" data-id="' + it.id + '" title="删除该转发">删除</button><button class="act icon fw-copy" data-id="' + it.id + '" title="复制新建（自动填充原配置）" aria-label="复制新建">📋</button></div></td>' +
      '</tr>';
  }
  $('fw-tbody').innerHTML = html;

  var checks = document.querySelectorAll('#fw-tbody .fw-check');
  for (var c = 0; c < checks.length; c++) {
    checks[c].addEventListener('change', function(){
      var id = Number(this.getAttribute('data-id'));
      if (this.checked) S.fwSel[id] = true; else delete S.fwSel[id];
    });
  }
  var switches = document.querySelectorAll('#fw-tbody .switch');
  for (var s = 0; s < switches.length; s++) {
    switches[s].addEventListener('click', async function(){
      if (this.classList.contains('busy')) return;
      var el = this;
      var id = Number(el.getAttribute('data-id'));
      var st = el.getAttribute('data-status') === '1' ? 0 : 1;
      // 乐观更新：先翻开关（体感即时），失败再回滚
      el.setAttribute('data-status', String(st));
      el.classList.toggle('on', st === 1);
      el.classList.add('busy');
      try {
        await api('/api/forwards/' + id, { method: 'PUT', body: { status: st } });
      } catch (e) {
        el.setAttribute('data-status', st ? '0' : '1');
        el.classList.toggle('on', st !== 1);
      }
      el.classList.remove('busy');
      loadForwards();
    });
  }
  var cpTxt = document.querySelectorAll('#fw-tbody .cp-text');
  for (var ct = 0; ct < cpTxt.length; ct++) {
    cpTxt[ct].addEventListener('click', function(){ copyText(this.getAttribute('data-cp')); });
  }
  var edits = document.querySelectorAll('#fw-tbody .fw-edit');
  for (var e2 = 0; e2 < edits.length; e2++) {
    edits[e2].addEventListener('click', function(){ openFwEdit(Number(this.getAttribute('data-id'))); });
  }
  var copies = document.querySelectorAll('#fw-tbody .fw-copy');
  for (var p2 = 0; p2 < copies.length; p2++) {
    copies[p2].addEventListener('click', function(){ openFwCopy(Number(this.getAttribute('data-id'))); });
  }
  var dels = document.querySelectorAll('#fw-tbody .fw-del');
  for (var d2 = 0; d2 < dels.length; d2++) {
    dels[d2].addEventListener('click', function(){ deleteForwards([Number(this.getAttribute('data-id'))]); });
  }
}

/* ---- 弹窗：邮箱/TG 模式切换 + 屏蔽清单组（与规则管理同款组合行） ---- */
function fwSetKind(kind){
  $('fw-email-wrap').style.display = kind === 'email' ? '' : 'none';
  $('fw-tg-wrap').style.display = kind === 'tg' ? '' : 'none';
  var radios = document.querySelectorAll('input[name="fw-kind"]');
  for (var i = 0; i < radios.length; i++) radios[i].checked = (radios[i].value === kind);
  fwRenderVerifyState();
}

function fwBlockRowHtml(){
  return '<div class="ru-row fw-block-row">' +
    '<span class="ru-lab">开始</span><input class="field fw-block-start" placeholder="开始文本">' +
    '<span class="ru-lab">结尾</span><input class="field fw-block-end" placeholder="结束文本">' +
    '<button class="act danger fw-block-del" type="button">删除</button></div>';
}

function renderFwBlockRows(list){
  var wrap = $('fw-block-list');
  if (!list || !list.length) list = [{ start: '', end: '' }];
  var html = '';
  for (var i = 0; i < list.length; i++) html += fwBlockRowHtml();
  wrap.innerHTML = html;
  var rows = wrap.querySelectorAll('.fw-block-row');
  for (var j = 0; j < rows.length; j++) {
    rows[j].querySelector('.fw-block-start').value = list[j].start || '';
    rows[j].querySelector('.fw-block-end').value = list[j].end || '';
    rows[j].querySelector('.fw-block-del').addEventListener('click', function(){
      var row = this.parentNode;
      row.parentNode.removeChild(row);
      if (!$('fw-block-list').querySelector('.fw-block-row')) renderFwBlockRows(null);
    });
  }
}

function getFwBlockList(){
  var rows = $('fw-block-list').querySelectorAll('.fw-block-row');
  var out = [];
  for (var i = 0; i < rows.length; i++) {
    var s = rows[i].querySelector('.fw-block-start').value.trim();
    var e = rows[i].querySelector('.fw-block-end').value.trim();
    if (s || e) out.push({ start: s, end: e });
  }
  return out;
}

function collectFwBotIds(){
  var boxes = document.querySelectorAll('#fw-bots-list .fw-bot-opt');
  var out = [];
  for (var i = 0; i < boxes.length; i++) if (boxes[i].checked) out.push(Number(boxes[i].getAttribute('data-id')));
  return out;
}

/* 表单快照：「复制新建」判未修改 + 「已存在相同配置」预检用 */
function fwSnapshot(){
  var kindEl = document.querySelector('input[name="fw-kind"]:checked');
  var kind = kindEl ? kindEl.value : 'email';
  var mt = document.querySelector('input[name="fw-match"]:checked');
  var tt = document.querySelector('input[name="fw-tgtype"]:checked');
  return JSON.stringify({
    kind: kind,
    email: $('fw-email').value.trim().toLowerCase(),
    tgType: tt ? tt.value : 'user',
    tgId: $('fw-tg-id').value.trim(),
    bots: collectFwBotIds().join(','),
    name: $('fw-name').value.trim(),
    sender: $('fw-sender').value.trim(),
    recipient: $('fw-recipient').value.trim(),
    subject: $('fw-subject').value.trim(),
    body: $('fw-body').value.trim(),
    match: mt ? mt.value : 'equal',
    block: JSON.stringify(getFwBlockList()),
    chars: $('fw-show-chars').value.trim(),
    days: $('fw-valid-days').value.trim(),
    status: $('fw-status').checked ? 1 : 0
  });
}

function fwFillForm(it){
  var kind = it && it.kind === 'tg' ? 'tg' : 'email';
  fwSetKind(kind);
  $('fw-email').value = kind === 'email' && it ? it.target : '';
  $('fw-tg-id').value = kind === 'tg' && it ? it.target : '';
  var tt = document.querySelectorAll('input[name="fw-tgtype"]');
  var wantTg = it && it.tg_type ? it.tg_type : 'user';
  for (var i = 0; i < tt.length; i++) tt[i].checked = (tt[i].value === wantTg);
  $('fw-name').value = it ? (it.name || '') : '';
  $('fw-sender').value = it ? (it.sender || '') : '';
  $('fw-recipient').value = it ? (it.recipient || '') : '';
  $('fw-subject').value = it ? (it.subject || '') : '';
  $('fw-body').value = it ? (it.body || '') : '';
  var mr = document.querySelectorAll('input[name="fw-match"]');
  var want = it && it.match_type === 'contains' ? 'contains' : 'equal';
  for (var m = 0; m < mr.length; m++) mr[m].checked = (mr[m].value === want);
  $('fw-show-chars').value = it && it.show_chars != null ? it.show_chars : 500;
  $('fw-valid-days').value = it && it.valid_days ? String(it.valid_days) : '';
  var blk = [];
  if (it) { try { blk = JSON.parse(it.block_list || '[]'); } catch (e) { blk = []; } }
  renderFwBlockRows(blk);
  $('fw-status').checked = it ? !!it.status : true;
}

function fwRenderVerifyState(){
  var el = $('fw-verify-state');
  if (!el) return;
  var kindEl = document.querySelector('input[name="fw-kind"]:checked');
  if (kindEl && kindEl.value === 'tg') return;
  var email = $('fw-email').value.trim().toLowerCase();
  if (S.fwVerify.verified && S.fwVerify.email === email && email) {
    el.innerHTML = '<span style="color:#0e9f6e">✅ 已验证：' + esc(email) + '（可直接添加）</span>';
  } else {
    el.textContent = '未验证：输入邮箱后点「验证」';
  }
}

async function openFwAdd(){
  S.editingFwId = 0;
  S.fwMode = 'add';
  S.fwBaseline = '';
  S.fwOriginalKind = '';
  S.fwOriginalTarget = '';
  S.fwVerify = { email: '', verified: false };
  $('fw-modal-title').textContent = '添加转发';
  $('fw-kind-row').style.display = '';
  fwFillForm(null);
  openMask('mask-fw');
  await loadFwBots([]);
}

async function openFwEdit(id){
  var it = S.fwIndex[id];
  if (!it) return;
  S.editingFwId = id;
  S.fwMode = 'edit';
  S.fwOriginalKind = it.kind;
  S.fwOriginalTarget = it.target;
  S.fwVerify = { email: it.kind === 'email' ? it.target : '', verified: it.kind === 'email' };
  $('fw-modal-title').textContent = '编辑转发';
  $('fw-kind-row').style.display = 'none';
  fwFillForm(it);
  openMask('mask-fw');
  await loadFwBots(it.kind === 'tg' ? it.bot_ids : []);
}

async function openFwCopy(id){
  var it = S.fwIndex[id];
  if (!it) return;
  S.editingFwId = 0;
  S.fwMode = 'copy';
  S.fwOriginalKind = it.kind;
  S.fwOriginalTarget = it.target;
  S.fwVerify = { email: it.kind === 'email' ? it.target : '', verified: it.kind === 'email' };
  $('fw-modal-title').textContent = '复制新建';
  $('fw-kind-row').style.display = '';
  fwFillForm(it);
  openMask('mask-fw');
  await loadFwBots(it.kind === 'tg' ? it.bot_ids : []);
  S.fwBaseline = fwSnapshot(); // 未修改任何内容不允许创建
  toast('已自动填充原配置，修改后再保存');
}

/* ---- 邮箱验证（「验证」按钮 = 触发验证邮件 + 复查 Cloudflare 状态二合一；
   原「验证码输入框 + 确认按钮」已移除：验证链接必须在浏览器里点，粘贴无意义） ---- */
async function fwVerifyStart(){
  var email = $('fw-email').value.trim().toLowerCase();
  if (!email) { toast('请先输入邮箱地址'); return; }
  $('fw-verify-btn').disabled = true;
  try {
    var r = await api('/api/forwards/verify', { method: 'POST', body: { email: email } });
    if (r.verified) {
      S.fwVerify = { email: email, verified: true };
      $('fw-verify-state').innerHTML = '<span style="color:#0e9f6e">✅ ' + esc(r.message || '已验证，可直接添加') + '</span>';
    } else {
      S.fwVerify = { email: email, verified: false };
      $('fw-verify-state').innerHTML = '<span style="color:#d46b08">⚠ ' + esc(r.message || '验证已发送') + '</span>';
    }
    toast(r.verified ? '邮箱已验证' : '验证邮件已发，点完邮件里的链接后回来再点「验证」');
  } catch (e) {
    $('fw-verify-state').innerHTML = '<span style="color:#cf1322">✕ 验证请求失败：' + esc((e && e.message) || '网络错误') + '</span>';
  } finally {
    $('fw-verify-btn').disabled = false;
  }
}

/* ---- 保存（添加 / 编辑 / 复制新建） ---- */
async function saveFw(){
  var kindEl = document.querySelector('input[name="fw-kind"]:checked');
  var kind = kindEl ? kindEl.value : 'email';
  if (S.fwMode === 'copy' && fwSnapshot() === S.fwBaseline) { toast('未修改任何内容，不允许创建'); return; }
  var payload = {};
  if (kind === 'email') {
    var email = $('fw-email').value.trim().toLowerCase();
    if (!email) { toast('请输入要转发到的邮箱地址'); return; }
    // 目标未变（编辑/复制同一邮箱）沿用已验证状态；换邮箱必须重新验证
    var sameTarget = S.fwOriginalKind === 'email' && S.fwOriginalTarget === email;
    if (!sameTarget && !(S.fwVerify.verified && S.fwVerify.email === email)) {
      toast('请先完成邮箱验证（点「验证」→「确认」）');
      return;
    }
    payload.kind = 'email';
    payload.target = email;
  } else {
    var ttEl = document.querySelector('input[name="fw-tgtype"]:checked');
    var tgid = $('fw-tg-id').value.trim();
    if (!tgid) { toast('请填写 TG 标识'); return; }
    var botIds = collectFwBotIds();
    if (!botIds.length) { toast('请至少选择一个 Bot（先在「TGBot 设置」里配置）'); return; }
    payload.kind = 'tg';
    payload.tg_type = ttEl ? ttEl.value : 'user';
    payload.target = tgid;
    payload.bot_ids = botIds;
  }
  var name = $('fw-name').value.trim();
  if (!name) { toast('请填写规则名称'); return; }
  var mtEl = document.querySelector('input[name="fw-match"]:checked');
  payload.name = name;
  payload.sender = $('fw-sender').value.trim();
  payload.recipient = $('fw-recipient').value.trim();
  payload.subject = $('fw-subject').value.trim();
  payload.body = $('fw-body').value.trim();
  payload.match_type = mtEl ? mtEl.value : 'equal';
  payload.block_list = getFwBlockList();
  payload.show_chars = parseInt($('fw-show-chars').value, 10) || 500;
  var daysRaw = $('fw-valid-days').value.trim();
  payload.valid_days = daysRaw === '' ? 0 : (parseInt(daysRaw, 10) || 0);
  payload.status = $('fw-status').checked ? 1 : 0;
  $('fw-modal-save').disabled = true;
  try {
    if (S.fwMode === 'edit' && S.editingFwId) {
      await api('/api/forwards/' + S.editingFwId, { method: 'PUT', body: payload });
      toast('保存成功');
    } else {
      await api('/api/forwards', { method: 'POST', body: payload });
      toast(S.fwMode === 'copy' ? '复制新建成功' : '添加成功');
    }
    closeMask('mask-fw');
    loadForwards();
  } catch (e) {
    toast('保存失败：' + ((e && e.message) || '网络错误'));
  } finally {
    $('fw-modal-save').disabled = false;
  }
}

async function deleteForwards(ids){
  if (!ids || !ids.length) { toast('请先勾选要删除的转发'); return; }
  var one = ids.length === 1;
  if (!(await askConfirm({ text: one ? '确定删除该转发？' : '确定删除选中的 ' + ids.length + ' 个转发？', okText: '删除' }))) return;
  try {
    await api('/api/forwards', { method: 'DELETE', body: { ids: ids } });
    S.fwSel = {};
    toast('删除成功');
    loadForwards();
  } catch (e) {}
}

/* ---------- 导出（14 列，与「导入」互逆，可原样回导） ---------- */
function fwexpSepChar(){
  var sel = document.querySelector('input[name="fwexp-sep"]:checked');
  var v = sel ? sel.value : 'tab';
  if (v === 'comma') return ',';
  if (v === 'semicolon') return ';';
  if (v === 'custom') return $('fwexp-custom').value;
  return '\t';
}

function openFwExport(){
  var ids = Object.keys(S.fwSel).map(Number);
  if (!ids.length) { toast('请先勾选要导出的转发配置'); return; }
  var radios = document.querySelectorAll('input[name="fwexp-sep"]');
  for (var i = 0; i < radios.length; i++) radios[i].checked = radios[i].value === 'tab';
  $('fwexp-custom').value = '';
  $('fwexp-custom').style.display = 'none';
  $('fwexp-count').textContent = '将导出 ' + ids.length + ' 条转发配置';
  openMask('mask-fw-exp');
}

function fwExportLine(it, sep){
  var bots = (it.bots || []).map(function(b){ return b.name; }).join('|');
  var blk = '';
  try {
    blk = it.block_list ? (typeof it.block_list === 'string' ? it.block_list : JSON.stringify(it.block_list)) : '';
  } catch (e) { blk = ''; }
  if (blk === '[]') blk = '';
  return [
    it.kind === 'tg' ? 'TG' : '邮箱',
    it.kind === 'tg' ? (FW_TG_TYPE_LABEL[it.tg_type] || '-') : '-',
    it.target,
    bots || '-',
    it.name,
    fwVal(it.sender),
    fwVal(it.recipient),
    fwVal(it.subject),
    fwVal(it.body),
    it.match_type === 'equal' ? '全部匹配' : '任意匹配',
    fwVal(blk),
    String(it.show_chars != null ? it.show_chars : 500),
    String(it.valid_days != null ? it.valid_days : 0),
    it.status ? '启用' : '停用'
  ].join(sep);
}

function doExportForwards(){
  var sep = fwexpSepChar();
  if (!sep) { toast('请填写自定义分隔符'); return; }
  if (sep === '|') { toast('分隔符不能用 |（TGBot 名称内用 | 分隔）'); return; }
  var ids = Object.keys(S.fwSel).map(Number);
  if (!ids.length) { toast('请先勾选要导出的转发配置'); return; }
  var lines = [];
  for (var i = 0; i < ids.length; i++) {
    var it = S.fwIndex[ids[i]];
    if (it) lines.push(fwExportLine(it, sep));
  }
  if (!lines.length) { toast('没有可导出的转发配置'); return; }
  var t = new Date();
  var pad = function(n){ return (n < 10 ? '0' : '') + n; };
  var name = '转发导出_' + t.getFullYear() + '-' + pad(t.getMonth() + 1) + '-' + pad(t.getDate()) + '_' + pad(t.getHours()) + pad(t.getMinutes()) + pad(t.getSeconds()) + '.txt';
  downloadText(name, lines.join('\n'));
  closeMask('mask-fw-exp');
  toast('已导出 ' + lines.length + ' 条转发配置');
}

/* ---------- 导入（与「导出」格式互逆；Bot 名称按「TGBot 设置」解析，未验证邮箱跳过） ---------- */
function fwimpSepChar(){
  var sel = document.querySelector('input[name="fwimp-sep"]:checked');
  var v = sel ? sel.value : 'tab';
  if (v === 'comma') return ',';
  if (v === 'semicolon') return ';';
  if (v === 'custom') return $('fwimp-custom').value;
  return '\t';
}

function parseFwLines(text, sep){
  sep = sep || '\t';
  var lines = String(text || '').split(/\r?\n/);
  var items = [];
  for (var i = 0; i < lines.length; i++) {
    var trimmed = lines[i];
    while (sep && trimmed.length >= sep.length && trimmed.slice(-sep.length) === sep) trimmed = trimmed.slice(0, -sep.length);
    if (!trimmed.trim()) continue;
    var p = trimmed.split(sep);
    var kindRaw = (p[0] || '').trim();
    var kind = (kindRaw === 'TG' || kindRaw.toLowerCase() === 'tg') ? 'tg' : 'email';
    var tgTypeRaw = ruEmpty(p[1]);
    var tgType = (tgTypeRaw === '群组' || tgTypeRaw === 'group') ? 'group'
      : (tgTypeRaw === '频道' || tgTypeRaw === 'channel') ? 'channel' : 'user';
    var botNames = ruEmpty(p[3]);
    var it = {
      kind: kind,
      tg_type: kind === 'tg' ? tgType : '',
      target: (p[2] || '').trim(),
      bot_names: botNames ? botNames.split('|').map(function(x){ return x.trim(); }).filter(Boolean) : [],
      name: (p[4] || '').trim(),
      sender: ruEmpty(p[5]),
      recipient: ruEmpty(p[6]),
      subject: ruEmpty(p[7]),
      body: ruEmpty(p[8]),
      match_type: ((p[9] || '').trim() === '全部匹配' || (p[9] || '').trim() === 'equal') ? 'equal' : 'contains',
      line: lines[i]
    };
    var blk = ruEmpty(p[10]);
    if (blk) it.block_list = blk;
    var ch = ruEmpty(p[11]);
    if (ch && isFinite(parseInt(ch, 10))) it.show_chars = parseInt(ch, 10);
    var vd = ruEmpty(p[12]);
    if (vd !== '' && isFinite(parseInt(vd, 10))) it.valid_days = parseInt(vd, 10);
    var st = ruEmpty(p[13]);
    if (st) it.status = (st === '停用' || st === '禁用' || st === '0') ? 0 : 1;
    items.push(it);
  }
  return items;
}

function openFwImport(){
  $('fwimp-text').value = '';
  $('fwimp-result').innerHTML = '';
  $('fwimp-file-name').textContent = '';
  var radios = document.querySelectorAll('input[name="fwimp-sep"]');
  for (var i = 0; i < radios.length; i++) radios[i].checked = radios[i].value === 'tab';
  $('fwimp-custom').value = '';
  $('fwimp-custom').style.display = 'none';
  openMask('mask-fw-imp');
}

async function doImportForwards(){
  var sep = fwimpSepChar();
  if (!sep) { toast('请填写自定义分隔符'); return; }
  if (sep === '|') { toast('分隔符不能用 |（TGBot 名称内用 | 分隔）'); return; }
  var items = parseFwLines($('fwimp-text').value, sep);
  if (!items.length) { toast('请先输入或导入转发配置'); return; }
  // TGBot 名称 → id（按「TGBot 设置」名称匹配；找不到的名称跳过该行并提示）
  var nameToId = {};
  var bots = S.fwBots || [];
  for (var b = 0; b < bots.length; b++) nameToId[bots[b].name] = bots[b].id;
  var unknown = {};
  var payload = [];
  for (var i = 0; i < items.length; i++) {
    var it = items[i];
    if (it.kind === 'tg') {
      var ids = [];
      for (var j = 0; j < it.bot_names.length; j++) {
        var bid = nameToId[it.bot_names[j]];
        if (bid) ids.push(bid); else unknown[it.bot_names[j]] = true;
      }
      if (!ids.length) { continue; }
      it.bot_ids = ids;
    }
    delete it.bot_names;
    payload.push(it);
  }
  $('fwimp-run').disabled = true;
  try {
    var r = await api('/api/forwards', { method: 'POST', body: { items: payload } });
    var html = '<div class="hint">成功 ' + r.added + ' 条' + (r.skipped ? '，跳过 ' + r.skipped + ' 条' : '') + '，共 ' + r.total + ' 行</div>';
    var un = Object.keys(unknown);
    if (un.length) html += '<div class="hint" style="color:#d46b08">⚠ 未找到同名 TGBot，已跳过：' + esc(un.join('、')) + '</div>';
    var fails = (r.results || []).filter(function(x){ return !x.ok && !x.skipped; });
    for (var k = 0; k < fails.length && k < 10; k++) {
      html += '<div class="hint" style="color:#cf1322">✕ ' + esc(fails[k].line) + '：' + esc(fails[k].error) + '</div>';
    }
    if (fails.length > 10) html += '<div class="hint" style="color:#cf1322">…另有 ' + (fails.length - 10) + ' 条失败</div>';
    $('fwimp-result').innerHTML = html;
    toast('导入完成：成功 ' + r.added + ' 条');
    loadForwards();
  } catch (e) {
    toast('导入失败：' + ((e && e.message) || '网络错误'));
  } finally {
    $('fwimp-run').disabled = false;
  }
}

/* ---------- TGBot 设置（支持配置多个 Bot） ---------- */
var fwbEditId = 0;

async function loadFwBots(selIds){
  try {
    var d = await api('/api/tgbots');
    S.fwBots = d.items || [];
  } catch (e) { S.fwBots = []; }
  renderFwBotTable();
  renderFwBotPicker(selIds);
}

function renderFwBotPicker(selIds){
  var list = $('fw-bots-list');
  if (!list) return;
  var bots = S.fwBots || [];
  if (!bots.length) {
    list.innerHTML = '<div class="hint" style="margin:4px 0">暂无 Bot：点右上角「去配置 TGBot」或工具栏「TGBot 设置」添加</div>';
    return;
  }
  var html = '';
  for (var i = 0; i < bots.length; i++) {
    var b = bots[i];
    var on = selIds && selIds.indexOf(b.id) >= 0 ? ' checked' : '';
    html += '<label class="mbr-dom-item"><input type="checkbox" class="checkbox fw-bot-opt" data-id="' + b.id + '"' + on + '> ' + esc(b.name) +
      (b.username ? ' <span class="hint" style="margin:0">@' + esc(b.username) + '</span>' : '') + '</label>';
  }
  list.innerHTML = html;
}

function renderFwBotTable(){
  var items = S.fwBots || [];
  var html = '';
  if (!items.length) html = '<tr><td colspan="5"><div class="empty">暂无 Bot</div></td></tr>';
  for (var i = 0; i < items.length; i++) {
    var b = items[i];
    html += '<tr>' +
      '<td>' + esc(b.name) + '</td>' +
      '<td>' + (b.username ? '@' + esc(b.username) : '<span style="color:#c9cdd4">—</span>') + '</td>' +
      '<td>' + esc(b.token_masked || '') + '</td>' +
      '<td class="col-c"><div class="switch' + (b.status ? ' on' : '') + '" data-id="' + b.id + '" data-status="' + (b.status ? 1 : 0) + '"><div class="knob"></div></div></td>' +
      '<td class="col-r"><div class="row-actions"><button class="act fwb-edit" data-id="' + b.id + '">编辑</button><button class="act danger fwb-del" data-id="' + b.id + '">删除</button></div></td>' +
      '</tr>';
  }
  $('fwb-tbody').innerHTML = html;

  var switches = document.querySelectorAll('#fwb-tbody .switch');
  for (var s = 0; s < switches.length; s++) {
    switches[s].addEventListener('click', async function(){
      if (this.classList.contains('busy')) return;
      var el = this;
      var id = Number(el.getAttribute('data-id'));
      var st = el.getAttribute('data-status') === '1' ? 0 : 1;
      el.setAttribute('data-status', String(st));
      el.classList.toggle('on', st === 1);
      el.classList.add('busy');
      try {
        await api('/api/tgbots/' + id, { method: 'PUT', body: { status: st } });
      } catch (e) {
        el.setAttribute('data-status', st ? '0' : '1');
        el.classList.toggle('on', st !== 1);
      }
      el.classList.remove('busy');
    });
  }
  var edits = document.querySelectorAll('#fwb-tbody .fwb-edit');
  for (var e2 = 0; e2 < edits.length; e2++) {
    edits[e2].addEventListener('click', function(){ openFwBotEdit(Number(this.getAttribute('data-id'))); });
  }
  var dels = document.querySelectorAll('#fwb-tbody .fwb-del');
  for (var d2 = 0; d2 < dels.length; d2++) {
    dels[d2].addEventListener('click', async function(){
      var id = Number(this.getAttribute('data-id'));
      if (!(await askConfirm({ text: '确定删除该 Bot？删除后引用它的转发会失去该 Bot。', okText: '删除' }))) return;
      try {
        await api('/api/tgbots', { method: 'DELETE', body: { ids: [id] } });
        toast('已删除');
        fwbResetForm();
        await loadFwBots(collectFwBotIds());
      } catch (e) {}
    });
  }
}

function fwbResetForm(){
  fwbEditId = 0;
  $('fwb-modal-title').textContent = 'TGBot 设置（支持配置多个 Bot）';
  $('fwb-name').value = '';
  $('fwb-token').value = '';
  $('fwb-token').placeholder = 'Bot Token（123456789:AAF… 格式，向 @BotFather 发送 /newbot 获取）';
  $('fwb-username').value = '';
  $('fwb-cancel').style.display = 'none';
}

function openFwBotEdit(id){
  var list = S.fwBots || [];
  var b = null;
  for (var i = 0; i < list.length; i++) if (list[i].id === id) b = list[i];
  if (!b) return;
  fwbEditId = id;
  $('fwb-modal-title').textContent = '编辑 Bot：' + b.name;
  $('fwb-name').value = b.name || '';
  $('fwb-token').value = '';
  $('fwb-token').placeholder = b.token_set ? ('Bot Token（已保存 ' + b.token_masked + '，留空不修改）') : 'Bot Token（123456789:AAF… 格式）';
  $('fwb-username').value = b.username || '';
  $('fwb-cancel').style.display = '';
  $('fwb-name').focus();
}

async function saveFwBot(){
  var name = $('fwb-name').value.trim();
  var token = $('fwb-token').value.trim();
  var username = $('fwb-username').value.trim();
  if (!name) { toast('请填写 Bot 名称'); return; }
  if (!token && !fwbEditId) { toast('请填写 Bot Token'); return; }
  var body = { name: name, username: username };
  if (token) body.token = token;
  $('fwb-save').disabled = true;
  try {
    if (fwbEditId) {
      await api('/api/tgbots/' + fwbEditId, { method: 'PUT', body: body });
      toast('保存成功');
    } else {
      await api('/api/tgbots', { method: 'POST', body: body });
      toast('添加成功');
    }
    fwbResetForm();
    await loadFwBots(collectFwBotIds());
  } catch (e) {
    toast('保存 Bot 失败：' + ((e && e.message) || '网络错误'));
  } finally {
    $('fwb-save').disabled = false;
  }
}

/* ---------- 事件绑定（转发设置模块） ---------- */
function bindForward(){
  $('fw-add').addEventListener('click', openFwAdd);
  $('fw-search').addEventListener('input', function(){ S.fwQuery = this.value; S.fwPage = 1; loadForwards(); });
  $('fw-filter').addEventListener('change', function(){ S.fwFilter = this.value; S.fwPage = 1; loadForwards(); });
  bindSpinRefresh($('fw-refresh'), loadForwards);
  $('fw-delete').addEventListener('click', function(){ deleteForwards(Object.keys(S.fwSel).map(Number)); });
  $('fw-export').addEventListener('click', openFwExport);
  $('fw-import').addEventListener('click', openFwImport);
  $('fw-bots').addEventListener('click', function(){
    fwbResetForm();
    openMask('mask-fw-bots');
    loadFwBots(collectFwBotIds());
  });
  $('fw-bots-open').addEventListener('click', function(){
    fwbResetForm();
    openMask('mask-fw-bots');
    loadFwBots(collectFwBotIds());
  });
  $('fw-check-all').addEventListener('change', function(){
    var checks = document.querySelectorAll('#fw-tbody .fw-check');
    for (var c = 0; c < checks.length; c++) {
      checks[c].checked = this.checked;
      var id = Number(checks[c].getAttribute('data-id'));
      if (this.checked) S.fwSel[id] = true; else delete S.fwSel[id];
    }
  });

  /* 添加/编辑/复制 弹窗 */
  $('fw-modal-save').addEventListener('click', saveFw);
  var kinds = document.querySelectorAll('input[name="fw-kind"]');
  for (var k = 0; k < kinds.length; k++) {
    kinds[k].addEventListener('change', function(){ fwSetKind(this.value); });
  }
  $('fw-email').addEventListener('input', fwRenderVerifyState);
  $('fw-verify-btn').addEventListener('click', fwVerifyStart);
  $('fw-block-add').addEventListener('click', function(){
    var wrap = $('fw-block-list');
    var tmp = document.createElement('div');
    tmp.innerHTML = fwBlockRowHtml();
    var row = tmp.firstChild;
    wrap.appendChild(row);
    row.querySelector('.fw-block-del').addEventListener('click', function(){
      var r = this.parentNode;
      r.parentNode.removeChild(r);
      if (!$('fw-block-list').querySelector('.fw-block-row')) renderFwBlockRows(null);
    });
  });

  /* 导出 */
  $('fwexp-run').addEventListener('click', doExportForwards);
  var es = document.querySelectorAll('input[name="fwexp-sep"]');
  for (var i = 0; i < es.length; i++) {
    es[i].addEventListener('change', function(){
      $('fwexp-custom').style.display = this.value === 'custom' ? '' : 'none';
    });
  }

  /* 导入 */
  $('fwimp-run').addEventListener('click', doImportForwards);
  var is = document.querySelectorAll('input[name="fwimp-sep"]');
  for (var j = 0; j < is.length; j++) {
    is[j].addEventListener('change', function(){
      $('fwimp-custom').style.display = this.value === 'custom' ? '' : 'none';
    });
  }
  $('fwimp-file-btn').addEventListener('click', function(){ $('fwimp-file').click(); });
  $('fwimp-file').addEventListener('change', function(){
    var f = this.files && this.files[0];
    if (!f) return;
    var reader = new FileReader();
    reader.onload = function(){
      $('fwimp-text').value = String(reader.result || '');
      $('fwimp-file-name').textContent = f.name + '（' + parseFwLines(reader.result, fwimpSepChar()).length + ' 行）';
    };
    reader.readAsText(f, 'utf-8');
  });

  /* TGBot 设置 */
  $('fwb-save').addEventListener('click', saveFwBot);
  $('fwb-cancel').addEventListener('click', fwbResetForm);
}

/* ---------- 全部邮件 ---------- */
var emLoadSeq = 0;
async function loadEmails(){
  var seq = ++emLoadSeq;
  try {
    var size = S.emSize || PAGE_SIZE;
    var d = await api('/api/emails?q=' + encodeURIComponent(S.emQuery) + '&page=' + S.emPage +
      '&pageSize=' + size + '&sort=' + encodeURIComponent(S.emSortKey) + '&order=' + encodeURIComponent(S.emSortDir));
    if (seq !== emLoadSeq) return;
    S.emTotal = d.total;
    $('em-total').textContent = d.total;
    renderPager($('em-pagination'), d.page, Math.max(1, Math.ceil(d.total / d.pageSize)), d.total, d.pageSize, function(p){ S.emPage = p; loadEmails(); }, function(sz){ S.emSize = sz; S.emPage = 1; loadEmails(); });
    renderEmails(d.items || []);
  } catch (e) {}
}

function renderEmails(items){
  var html = '';
  if (!items.length) html = '<tr><td colspan="4"><div class="empty">暂无邮件</div></td></tr>';
  for (var i = 0; i < items.length; i++) {
    var it = items[i];
    var name = it.from_name || it.from_addr || '未知';
    var initial = esc(String(name).trim().charAt(0).toUpperCase() || '?');
    var checked = S.emSel[it.id] ? ' checked' : '';
    var toHtml = it.query_code
      ? '<a class="mail-to" href="/' + esc(it.query_code) + '" target="_blank" title="打开公开查询页 /' + esc(it.query_code) + '">To: ' + esc(it.to_addr) + '</a>'
      : '<span class="mail-to">To: ' + esc(it.to_addr) + '</span>';
    html += '<tr class="mail-row" data-id="' + it.id + '">' +
      '<td style="width:44px"><input type="checkbox" class="checkbox em-check" data-id="' + it.id + '"' + checked + '></td>' +
      '<td><div class="mail-cell">' +
        '<div class="avatar">' + initial + '</div>' +
        '<div class="mail-main">' +
          '<div class="mail-from"><span class="mail-name">' + esc(name) + '</span>' + toHtml + '</div>' +
          '<div class="mail-subject">' + esc(it.subject || '(无主题)') + '</div>' +
          '<div class="mail-meta">' + esc(it.preview || '') + '</div>' +
        '</div>' +
      '</div></td>' +
      '<td class="mail-time col-c">' + fmtTime(it.received_at) + '</td>' +
      '<td class="col-r"><div class="row-actions"><button class="act danger em-del" data-id="' + it.id + '" title="删除这封邮件">删除</button></div></td>' +
      '</tr>';
  }
  $('em-tbody').innerHTML = html;

  var checks = document.querySelectorAll('.em-check');
  for (var c = 0; c < checks.length; c++) {
    checks[c].addEventListener('change', function(ev){
      ev.stopPropagation();
      var id = Number(this.getAttribute('data-id'));
      if (this.checked) S.emSel[id] = true; else delete S.emSel[id];
    });
    checks[c].addEventListener('click', function(ev){ ev.stopPropagation(); });
  }
  var dels = document.querySelectorAll('.em-del');
  for (var d2 = 0; d2 < dels.length; d2++) {
    dels[d2].addEventListener('click', function(ev){
      ev.stopPropagation();
      deleteEmails([Number(this.getAttribute('data-id'))]);
    });
  }
  var rows = document.querySelectorAll('#em-tbody .mail-row');
  for (var r = 0; r < rows.length; r++) {
    rows[r].addEventListener('click', function(){
      viewMail(Number(this.getAttribute('data-id')));
    });
  }
  var rowLinks = document.querySelectorAll('#em-tbody .mail-row a');
  for (var rl = 0; rl < rowLinks.length; rl++) {
    rowLinks[rl].addEventListener('click', function(ev){ ev.stopPropagation(); });
  }
  var rowBtns = document.querySelectorAll('#em-tbody .mail-row button');
  for (var rb = 0; rb < rowBtns.length; rb++) {
    rowBtns[rb].addEventListener('click', function(ev){ ev.stopPropagation(); });
  }
}

async function viewMail(id){
  try {
    var m = await api('/api/emails/' + id);
    S.viewMail = m;
    S.viewMode = 'body';
    openMask('mask-view');
    renderMailView();
  } catch (e) {}
}

/* 邮件正文 <a> 统一新标签打开（与 worker.js forceBlankLinks 同款），配合 iframe 放开弹新标签 */
function forceBlankLinks(html){
  return String(html || '').replace(/<a\b([^>]*)>/gi, function(m, attrs){
    var hm = attrs.match(/\bhref\s*=\s*(["'])([\s\S]*?)\1/i);
    var href = hm ? hm[2].trim() : '';
    if (!href || href.charAt(0) === '#' || /^javascript:/i.test(href)) return m;
    var out = attrs.replace(/\s*\btarget\s*=\s*(["'])[\s\S]*?\1/i, '');
    return '<a' + out + ' target="_blank" rel="noopener noreferrer">';
  });
}

/* 邮件正文进 iframe 前的“响应式收窄”（与 worker.js mailFrameDoc 同款）：
   桌面邮件多为 600px 写死宽度，窄屏 iframe 装不下，会在 iframe 底部拖出横向滚动条。
   压掉写死宽度 + 让不可断行内容折行：无横向滚动条、不裁内容、字号不变。
   实测等比缩小方案会让正文从 14px 掉到 9px，不可读，故不用。纯 CSS，sandbox 不变。
   覆盖面拿 15 条对抗性用例反打过（含 white-space:nowrap|pre 长行、min-width 写死、
   svg/object 写死宽度、absolute 定位溢出、邮件自带 <style> 写死宽度等）；
   两个关键点：nowrap|pre 不受 overflow-wrap 影响需单独覆盖；min-width 会压过 max-width 需一并归零。 */
var MAIL_FRAME_STYLE =
  '<style>' +
  '*{max-width:100%!important;min-width:0!important}' +
  'img,svg,object,embed,canvas,video,iframe,input,textarea,select{max-width:100%!important}' +
  'img{height:auto!important}' +
  'table{max-width:100%!important;width:100%!important;border-spacing:0}' +
  'td,th{max-width:100%!important;width:auto!important;min-width:0!important}' +
  'col{width:auto!important;min-width:0!important}' +
  'body,body *{overflow-wrap:anywhere;word-break:break-word;white-space:normal!important}' +
  'pre,code,textarea{white-space:pre-wrap!important}' +
  '</style>';

function mailFrameDoc(html) {
  var s = String(html == null ? '' : html);
  return /<head[^>]*>/i.test(s)
    ? s.replace(/<head[^>]*>/i, function (m) { return m + MAIL_FRAME_STYLE; })
    : MAIL_FRAME_STYLE + s;
}

function renderMailView(){
  var m = S.viewMail || {};
  $('view-title').textContent = m.subject || '(无主题)';
  $('view-meta').textContent = '发件人：' + (m.from_name ? m.from_name + ' <' + m.from_addr + '>' : m.from_addr) + '　收件人：' + m.to_addr + '　时间：' + fmtTime(m.received_at);
  var pre = 'width:100%;white-space:pre-wrap;word-break:break-all;font-size:12px;padding:10px;color:#1f2329';
  var body;
  if (S.viewMode === 'raw') {
    body = '<pre style="' + pre + '">' + esc(m.raw_src || '(无原邮件数据)') + '</pre>';
  } else if (S.viewMode === 'text') {
    // 纯文本：优先服务端清洗链 body_clean（链接展开为「文字（URL）」/裸链接包中文（），与查询页一致）
    var txt = (m.body_clean || m.body_text || '').replace(/\r?\n/g, ' ').replace(/ +/g, ' ').trim();
    body = '<style>.content-output{font-size:15px;font-weight:500;font-family:"Microsoft YaHei Bold","Microsoft YaHei",sans-serif;word-wrap:break-word;white-space:pre-wrap;margin:0}</style><div class="content-output">' + esc(txt || '(无纯文本内容)') + '</div>';
  } else {
    body = m.body_html ? forceBlankLinks(m.body_html) : (m.body_text ? '<pre style="' + pre + '">' + esc(m.body_text) + '</pre>' : '');
    if (!body) body = '<pre style="' + pre + '">' + esc(m.raw_src || '(正文为空)') + '</pre>';
  }
  // 每次重建 iframe：隐藏弹窗里的旧 iframe 二次写入 srcdoc 会渲染空白
  var old = $('view-frame');
  var f = document.createElement('iframe');
  f.id = 'view-frame';
  f.setAttribute('sandbox', 'allow-popups allow-popups-to-escape-sandbox');
  f.setAttribute('style', 'width:100%;height:420px;border:1px solid #eef0f3;border-radius:8px;background:#fff');
  old.parentNode.replaceChild(f, old);
  f.srcdoc = mailFrameDoc(body);
  $('view-raw-toggle').classList.toggle('active', S.viewMode === 'raw');
  $('view-text-toggle').classList.toggle('active', S.viewMode === 'text');
}

async function deleteEmails(ids){
  if (!Array.isArray(ids) || !ids.length) ids = Object.keys(S.emSel).map(Number);
  if (!ids.length) { toast('请先勾选要删除的邮件'); return; }
  if (!(await askConfirm({ text: '确定删除选中的 ' + ids.length + ' 封邮件？', okText: '删除' }))) return;
  try {
    await api('/api/emails', { method: 'DELETE', body: { ids: ids } });
    for (var i = 0; i < ids.length; i++) delete S.emSel[ids[i]];
    toast('删除成功');
    loadEmails();
  } catch (e) {}
}

async function runPurge(){
  var payload = {
    fromName: $('purge-from-name').value.trim(),
    subject: $('purge-subject').value.trim(),
    fromEmail: $('purge-from-email').value.trim(),
    toEmail: $('purge-to-email').value.trim(),
    dateFrom: $('purge-date-from').value,
    dateTo: $('purge-date-to').value,
    match: $('purge-match').value
  };
  if (!payload.fromName && !payload.subject && !payload.fromEmail && !payload.toEmail && !payload.dateFrom && !payload.dateTo) {
    toast('请至少填写一个清除条件');
    return;
  }
  if (!(await askConfirm({ title: '邮件清除', text: '清除后不可恢复，确定继续？', okText: '继续清除' }))) return;
  try {
    var r = await api('/api/emails/purge', { method: 'POST', body: payload });
    closeMask('mask-purge');
    toast('已清除 ' + (r.count || 0) + ' 封邮件');
    S.emSel = {};
    loadEmails();
  } catch (e) {}
}

/* ---------- 域名管理 ---------- */
var dmLoadSeq = 0;
async function loadDomains(){
  var seq = ++dmLoadSeq;
  try {
    var d = await api('/api/domains');
    if (seq !== dmLoadSeq) return;
    S.dmItems = d.items || [];
    applyCfView(d.cf);
    renderDomainTable();
  } catch (e) {}
}

function dmVisibleItems(){
  var q = S.dmQuery.toLowerCase();
  var list = [];
  for (var i = 0; i < S.dmItems.length; i++) {
    var it = S.dmItems[i];
    if (q && (it.domain + ' ' + it.nameservers.join(' ')).toLowerCase().indexOf(q) < 0) continue;
    if (S.dmFilter === 'active' && !it.active) continue;
    if (S.dmFilter === 'inactive' && it.active) continue;
    if (S.dmFilter === 'enabled' && !it.status) continue;
    if (S.dmFilter === 'disabled' && it.status) continue;
    list.push(it);
  }
  list.sort(function(a, b){
    var k = S.dmSortKey, va = a[k], vb = b[k];
    if (k === 'active') { va = Number(va); vb = Number(vb); }
    else { va = String(va); vb = String(vb); }
    if (va < vb) return S.dmSortDir === 'asc' ? -1 : 1;
    if (va > vb) return S.dmSortDir === 'asc' ? 1 : -1;
    return 0;
  });
  return list;
}

function findDm(id){
  for (var i = 0; i < S.dmItems.length; i++) if (S.dmItems[i].id === id) return S.dmItems[i];
  return null;
}

function renderDomainTable(){
  var list = dmVisibleItems();
  var size = S.dmSize || PAGE_SIZE;
  var pages = Math.max(1, Math.ceil(list.length / size));
  if (S.dmPage > pages) S.dmPage = pages;
  var items = list.slice((S.dmPage - 1) * size, S.dmPage * size);
  renderPager($('dm-pagination'), S.dmPage, pages, list.length, size, function(p){ S.dmPage = p; renderDomainTable(); }, function(sz){ S.dmSize = sz; S.dmPage = 1; renderDomainTable(); });
  var html = '';
  if (!items.length) html = '<tr><td colspan="8"><div class="empty">暂无域名</div></td></tr>';
  for (var i = 0; i < items.length; i++) {
    var it = items[i];
    var ns = it.nameservers.length
      ? '<div class="ns-lines">' + it.nameservers.map(esc).join('<br>') + '</div>'
      : '<span style="color:#c9cdd4">—</span>';
    var tag = it.active ? '<span class="tag tag-ok">活动</span>' : '<span class="tag tag-off">未活动</span>';
    var dis = it.active ? '' : ' disabled';
    var tip = it.active ? '' : ' title="域名活动（解析托管到 Cloudflare）后才能开启"';
    html += '<tr>' +
      '<td><input type="checkbox" class="checkbox dm-check" data-id="' + it.id + '"' + (S.dmSel[it.id] ? ' checked' : '') + '></td>' +
      '<td style="font-weight:600"><span class="cp-text" data-cp="' + esc(it.domain) + '" title="点击复制域名">' + esc(it.domain) + '</span></td>' +
      '<td>' + ns + '</td>' +
      '<td class="col-c">' + tag + '</td>' +
      '<td class="col-c"><div class="switch' + (it.status ? ' on' : '') + dis + '" data-act="status" data-id="' + it.id + '"' + tip + '><div class="knob"></div></div></td>' +
      '<td class="col-c"><div class="switch' + (it.route_status ? ' on' : '') + dis + '" data-act="route" data-id="' + it.id + '"' + tip + '><div class="knob"></div></div></td>' +
      '<td class="c-time col-c">' + fmtTime(it.created_at) + '</td>' +
      '<td class="col-r"><div class="row-actions"><button class="act danger dm-del" data-id="' + it.id + '" data-domain="' + esc(it.domain) + '">删除</button></div></td>' +
      '</tr>';
  }
  $('dm-tbody').innerHTML = html;

  var checks = document.querySelectorAll('.dm-check');
  for (var c = 0; c < checks.length; c++) {
    checks[c].addEventListener('change', function(){
      var id = Number(this.getAttribute('data-id'));
      if (this.checked) S.dmSel[id] = true; else delete S.dmSel[id];
    });
  }
  var switches = document.querySelectorAll('#dm-tbody .switch');
  for (var s = 0; s < switches.length; s++) {
    switches[s].addEventListener('click', async function(){
      if (this.classList.contains('disabled')) { toast('域名活动后才能开启'); return; }
      if (this.classList.contains('busy')) return;
      var el = this;
      var id = Number(el.getAttribute('data-id'));
      var act = el.getAttribute('data-act');
      var it = findDm(id);
      if (!it) return;
      var target = act === 'status' ? (it.status ? 0 : 1) : (it.route_status ? 0 : 1);
      var body = {};
      if (act === 'status') body.status = target;
      else body.route_status = target;
      // 乐观更新：先翻开关（体感即时）；路由开关后台要调 Cloudflare API，busy 防连点
      el.classList.toggle('on', target === 1);
      el.classList.add('busy');
      try {
        await api('/api/domains/' + id, { method: 'PUT', body: body });
      } catch (e) {
        el.classList.toggle('on', target !== 1);
      }
      el.classList.remove('busy');
      loadDomains();
    });
  }
  var cpTxtDm = document.querySelectorAll('#dm-tbody .cp-text');
  for (var ct2 = 0; ct2 < cpTxtDm.length; ct2++) {
    cpTxtDm[ct2].addEventListener('click', function(){ copyText(this.getAttribute('data-cp')); });
  }
  var dels = document.querySelectorAll('.dm-del');
  for (var e2 = 0; e2 < dels.length; e2++) {
    dels[e2].addEventListener('click', async function(){
      var id = Number(this.getAttribute('data-id'));
      var domain = this.getAttribute('data-domain');
      if (!(await askConfirm({ text: '确定删除域名 ' + domain + ' ？（仅从列表移除，不会删除 Cloudflare 上的 Zone）', okText: '删除' }))) return;
      try {
        await api('/api/domains', { method: 'DELETE', body: { ids: [id] } });
        toast('已删除');
        loadDomains();
      } catch (e) {}
    });
  }
}

function openDmAdd(){
  $('dm-domains').value = '';
  $('dm-add-results').innerHTML = '';
  $('dm-add-hint').innerHTML = S.cfConfigured
    ? '已配置 CF API Token：添加时自动创建 Cloudflare 免费计划并获取名称服务器。'
    : '未配置 CF API Token：域名将仅在本地记录；配置 Token 后点「刷新」可从 Cloudflare 同步。';
  openMask('mask-dm-add');
}

async function dmAddSave(){
  var raw = $('dm-domains').value.split(/[\s,;，；]+/);
  var list = [];
  for (var i = 0; i < raw.length; i++) {
    var v = raw[i].trim();
    if (v) list.push(v);
  }
  if (!list.length) { toast('请输入域名'); return; }
  try {
    var r = await api('/api/domains', { method: 'POST', body: { domains: list } });
    var ok = 0, fail = 0, lines = '';
    for (var k = 0; k < r.results.length; k++) {
      var it = r.results[k];
      if (it.ok) {
        ok++;
        lines += '<div class="domain-item"><span>✅ ' + esc(it.domain) +
          (it.nameservers && it.nameservers.length ? '　<span style="color:#86909c">' + esc(it.nameservers.join(' / ')) + '</span>' : '') +
          (it.note ? '　<span style="color:#86909c">' + esc(it.note) + '</span>' : '') + '</span></div>';
      } else {
        fail++;
        lines += '<div class="domain-item"><span>❌ ' + esc(it.domain) + '　<span style="color:#f53f3f">' + esc(it.error) + '</span></span></div>';
      }
    }
    $('dm-add-results').innerHTML = lines;
    toast('添加完成：成功 ' + ok + ' 个' + (fail ? '，失败 ' + fail + ' 个' : ''));
    loadDomains();
  } catch (e) {}
}

async function dmCfPurge(){
  var ids = Object.keys(S.dmSel).map(Number);
  if (!ids.length) { toast('请先勾选要清除的域名'); return; }
  var doms = [];
  for (var i = 0; i < ids.length; i++) {
    var it = findDm(ids[i]);
    if (it) doms.push(it.domain);
  }
  var listHtml = '<div style="max-height:180px;overflow:auto;margin-top:10px;padding:10px;background:#f7f8fa;border-radius:8px;font-family:monospace;font-size:12px;line-height:1.9">' + doms.map(esc).join('<br>') + '</div>';
  var ok = await askConfirm({
    title: '⚠ 清除 CF 域名（托管在CF的域名）',
    html: '<div style="color:#e5484d;font-weight:600">将删除以下 ' + doms.length + ' 个域名在 Cloudflare 上的 Zone：</div>' +
      '<div class="hint" style="margin-top:6px">包括其全部 DNS 记录、Email Routing 规则等，<b>删除后要重新托管</b>，并同时从域名列表移除。若提示无权限，请在 CF API Token 中添加 Zone:Delete 权限。</div>' + listHtml,
    okText: '确定删除'
  });
  if (!ok) return;
  try {
    var r = await api('/api/domains/purge', { method: 'POST', body: { ids: ids } });
    var fail = (r && r.results || []).filter(function(x){ return !x.ok; });
    toast('已清除 ' + (r.removed || 0) + ' 个' + (fail.length ? '，失败 ' + fail.length + ' 个（' + fail[0].domain + '：' + fail[0].error + '）' : ''));
    S.dmSel = {};
    loadDomains();
  } catch (e) {}
}

async function dmDelete(){
  var ids = Object.keys(S.dmSel).map(Number);
  if (!ids.length) { toast('请先勾选要删除的域名'); return; }
  if (!(await askConfirm({ text: '确定删除选中的 ' + ids.length + ' 个域名？（仅从列表移除，不会删除 Cloudflare 上的 Zone）', okText: '删除' }))) return;
  try {
    await api('/api/domains', { method: 'DELETE', body: { ids: ids } });
    S.dmSel = {};
    toast('删除成功');
    loadDomains();
  } catch (e) {}
}

async function dmSync(){
  try {
    toast('正在从 Cloudflare 同步…（新托管的域名要等几分钟后再次刷新）');
    var r = await api('/api/domains/sync', { method: 'POST', body: {} });
    toast('已同步 ' + (r.updated || 0) + ' 个域名');
    loadDomains();
  } catch (e) {}
}

function cfIsAccountType(){ return S.cfType === 'account'; }
function cfTokenInput(){ return cfIsAccountType() ? $('cf-token-account') : $('cf-token-user'); }

/* 令牌类型：选中后展出对应的填写框（用户令牌 / 账户令牌） */
function setCfType(type){
  var acc = type === 'account';
  S.cfType = acc ? 'account' : 'user';
  $('cf-fields-user').style.display = acc ? 'none' : '';
  $('cf-fields-account').style.display = acc ? '' : 'none';
  var radios = document.querySelectorAll('input[name="cf-type"]');
  for (var i = 0; i < radios.length; i++) radios[i].checked = (radios[i].value === S.cfType);
}

function updateCfStatus(){
  var um = S.cfUserMasked ? '已配置：' + S.cfUserMasked : '未配置';
  var am = S.cfAccountMasked ? '已配置：' + S.cfAccountMasked : '未配置';
  var cur = S.cfType === 'account' ? '账户令牌' : '用户令牌';
  $('cf-status').textContent = '用户令牌 ' + um + '｜账户令牌 ' + am + '｜当前启用：' + cur + (S.cfAccount ? '　账户：' + S.cfAccount : '') + '（两个令牌各存各的，互不影响）';
}

/* 后端返回的 CF 设置视图 → 本地状态（两个槽位各存各的） */
function applyCfView(cf){
  cf = cf || {};
  S.cfConfigured = !!cf.configured;
  S.cfType = cf.type === 'account' ? 'account' : 'user';
  S.cfUserToken = cf.user_token || '';
  S.cfAccountToken = cf.account_token || '';
  S.cfUserMasked = cf.user_masked || '';
  S.cfAccountMasked = cf.account_masked || '';
  S.cfAccount = cf.account_id || '';
  S.cfWorker = cf.worker_name || 'meamil';
}

async function cfSave(){
  var t = cfTokenInput().value.trim();
  var aid = $('cf-account').value.trim();
  var wn = $('cf-worker').value.trim() || 'meamil';
  if (!t && !(S.cfType === 'account' ? S.cfAccountMasked : S.cfUserMasked)) { toast('请输入 API Token'); return; }
  try {
    var body = { cfWorkerName: wn, cfTokenType: S.cfType };
    // 账户 ID 留空就不提交，交给后端自动获取（与提示文案一致）
    if (aid && S.cfType === 'account') body.cfAccountId = aid;
    // 当前选中哪个类型，Token 就存进哪个槽位（各存各的）
    if (t) { if (S.cfType === 'account') body.cfApiTokenAccount = t; else body.cfApiTokenUser = t; }
    var r = await api('/api/settings', { method: 'POST', body: body });
    // 后端版本不一致检测：双槽位后端必返回 type 字段，旧后端不会
    if (!r || r.type === undefined) { toast('保存失败：后端版本过旧或未更新，请重新部署后再试'); return; }
    applyCfView(r);
    // 各框回显各自槽位的值
    $('cf-token-user').value = S.cfUserToken || '';
    $('cf-token-account').value = S.cfAccountToken || '';
    $('cf-account').value = S.cfAccount || '';
    setCfType(S.cfType);
    updateCfStatus();
    toast('CF 设置已保存（当前启用：' + (S.cfType === 'account' ? '账户令牌' : '用户令牌') + '）');
  } catch (e) {}
}

async function cfClear(){
  var tyName = S.cfType === 'account' ? '账户令牌' : '用户令牌';
  if (!(await askConfirm({ title: '清除 CF ' + tyName, text: '确定清除「' + tyName + '」？另一种令牌不受影响。', okText: '清除' }))) return;
  try {
    var body = {};
    if (S.cfType === 'account') body.cfApiTokenAccount = ''; else body.cfApiTokenUser = '';
    var r = await api('/api/settings', { method: 'POST', body: body });
    applyCfView(r);
    $('cf-token-user').value = S.cfUserToken || '';
    $('cf-token-account').value = S.cfAccountToken || '';
    $('cf-account').value = S.cfAccount || '';
    setCfType(S.cfType);
    updateCfStatus();
    toast('已清除「' + tyName + '」');
  } catch (e) {}
}

async function cfTest(){
  try {
    var r = await api('/api/cf/test', { method: 'POST', body: { token: cfTokenInput().value.trim(), type: S.cfType } });
    toast('连接成功' + (r.accounts && r.accounts.length ? '：' + r.accounts.join('、') : ''));
  } catch (e) {}
}

/* ================= 收码规则（key 接码入口查看页；只设一条规则，发件人/收件人/正文多关键词 | 分隔、屏蔽清单可多组） ================= */
var krRule = null; // 当前唯一的收码规则（null = 未设置）

async function loadKeyRules(){
  try {
    var d = await api('/api/keyRules');
    var items = (d && d.items) || [];
    krRule = items.length ? items[0] : null;
    renderKrCard();
  } catch (e) {}
}

function renderKrCard(){
  var it = krRule;
  if (!it) {
    $('kr-summary').textContent = '未设置规则（查看页默认显示最新 15 封纯文本）';
    $('kr-delete').style.display = 'none';
  } else {
    $('kr-delete').style.display = '';
    var blk = [];
    try { blk = JSON.parse(it.block_list || '[]'); } catch (e) { blk = []; }
    // 搜索范围/显示数量/显示方式已改成卡片上的「显示设置」控件，不再进摘要
    var parts = [
      '发件人：' + ruleVal(it.sender),
      '收件人：' + ruleVal(it.recipient),
      '正文：' + ruleVal(it.body),
      '匹配方式：' + (it.match_type === 'equal' ? '等值' : '包含'),
      '屏蔽清单：' + (blk.length ? blk.length + ' 组' : '无'),
      '显示字符数：' + it.show_chars
    ];
    $('kr-summary').textContent = parts.join(' · ');
  }
  renderKrDisplay();
}

/* 「显示设置」三件套（搜索范围/显示数量/显示方式）在卡片上直接改，与规则同步；
   未设置规则时回落默认值，创建规则时随弹窗一起提交。 */
function renderKrDisplay(){
  var it = krRule;
  $('kr-search-scope').value = it && it.search_scope != null ? it.search_scope : 5;
  $('kr-show-count').value = it && it.show_count != null ? it.show_count : 1;
  var sm = document.querySelectorAll('input[name="kr-show-mode"]');
  for (var n = 0; n < sm.length; n++) sm[n].checked = (sm[n].value === (it && it.show_mode === 'html' ? 'html' : 'text'));
}

/* 改动即存：只传这三个字段，后端按原记录回填其余字段（部分更新不丢字段）。
   未设置规则时无可存对象，值先留在表单里，随首次创建一起提交。 */
function getKrDisplay(){
  var smEl = document.querySelector('input[name="kr-show-mode"]:checked');
  return {
    search_scope: parseInt($('kr-search-scope').value, 10) || 5,
    show_count: parseInt($('kr-show-count').value, 10) || 1,
    show_mode: smEl ? smEl.value : 'text'
  };
}

async function saveKrDisplay(){
  updateKrShowMode();
  if (!krRule) return;
  var d = getKrDisplay();
  try {
    await api('/api/keyRules/' + krRule.id, { method: 'PUT', body: d });
    krRule.search_scope = d.search_scope;
    krRule.show_count = d.show_count;
    krRule.show_mode = d.show_mode;
    toast('显示设置已保存');
  } catch (e) {}
}

/* ---- 显示设置：屏蔽清单（开始/结尾组合，可多个） + 纯文本限定项联动（收码规则弹窗） ---- */
function krBlockRowHtml(){
  return '<div class="ru-row kr-block-row">' +
    '<span class="ru-lab">开始</span><input class="field kr-block-start" placeholder="开始文本">' +
    '<span class="ru-lab">结尾</span><input class="field kr-block-end" placeholder="结束文本">' +
    '<button class="act danger kr-block-del" type="button">删除</button></div>';
}

function renderKrBlockRows(list){
  var wrap = $('kr-block-list');
  if (!list || !list.length) list = [{ start: '', end: '' }];
  var html = '';
  for (var i = 0; i < list.length; i++) html += krBlockRowHtml();
  wrap.innerHTML = html;
  var rows = wrap.querySelectorAll('.kr-block-row');
  for (var j = 0; j < rows.length; j++) {
    rows[j].querySelector('.kr-block-start').value = list[j].start || '';
    rows[j].querySelector('.kr-block-end').value = list[j].end || '';
    rows[j].querySelector('.kr-block-del').addEventListener('click', function(){
      var row = this.parentNode;
      row.parentNode.removeChild(row);
      if (!$('kr-block-list').querySelector('.kr-block-row')) renderKrBlockRows(null);
    });
  }
}

function getKrBlockList(){
  var rows = $('kr-block-list').querySelectorAll('.kr-block-row');
  var out = [];
  for (var i = 0; i < rows.length; i++) {
    var s = rows[i].querySelector('.kr-block-start').value.trim();
    var e = rows[i].querySelector('.kr-block-end').value.trim();
    if (s || e) out.push({ start: s, end: e });
  }
  return out;
}

// 显示方式 = HTML 时，屏蔽清单/显示字符数（纯文本限定）不可用
function updateKrShowMode(){
  var sel = document.querySelector('input[name="kr-show-mode"]:checked');
  var plainOnly = !sel || sel.value !== 'html';
  var blk = $('kr-block-wrap');
  var fields = blk.querySelectorAll('input, button');
  for (var i = 0; i < fields.length; i++) fields[i].disabled = !plainOnly;
  $('kr-show-chars').disabled = !plainOnly;
  $('kr-block-add').disabled = !plainOnly;
}

function openKrSetting(){
  var it = krRule;
  $('kr-modal-title').textContent = it ? '编辑收码规则' : '设置收码规则';
  $('kr-sender').value = it ? (it.sender || '') : '';
  $('kr-recipient').value = it ? (it.recipient || '') : '';
  $('kr-subject').value = it ? (it.subject || '') : '';
  $('kr-body').value = it ? (it.body || '') : '';
  var mr = document.querySelectorAll('input[name="kr-match"]');
  var want = it && it.match_type === 'contains' ? 'contains' : 'equal';
  for (var m = 0; m < mr.length; m++) mr[m].checked = (mr[m].value === want);
  $('kr-show-chars').value = it && it.show_chars != null ? it.show_chars : 500;
  var blk = [];
  if (it) { try { blk = JSON.parse(it.block_list || '[]'); } catch (e) { blk = []; } }
  renderKrBlockRows(blk);
  updateKrShowMode();
  openMask('mask-kr');
}

async function saveKeyRule(){
  var sender = $('kr-sender').value.trim();
  var recipient = $('kr-recipient').value.trim();
  var subject = $('kr-subject').value.trim();
  var body = $('kr-body').value.trim();
  var matchEl = document.querySelector('input[name="kr-match"]:checked');
  var match_type = matchEl ? matchEl.value : 'contains';
  var show_chars = parseInt($('kr-show-chars').value, 10) || 500;
  var disp = getKrDisplay();
  var block_list = getKrBlockList();
  var payload = { sender: sender, recipient: recipient, subject: subject, body: body, match_type: match_type, search_scope: disp.search_scope, show_count: disp.show_count, show_mode: disp.show_mode, block_list: block_list, show_chars: show_chars };
  try {
    if (krRule) {
      await api('/api/keyRules/' + krRule.id, { method: 'PUT', body: payload });
      toast('保存成功');
    } else {
      await api('/api/keyRules', { method: 'POST', body: payload });
      toast('设置成功');
    }
    closeMask('mask-kr');
    loadKeyRules();
  } catch (e) {}
}

async function deleteKeyRules(){
  if (!krRule) return;
  if (!(await askConfirm({ text: '确定删除该收码规则？删除后查看页恢复默认显示（最新 15 封纯文本）。', okText: '删除' }))) return;
  try {
    await api('/api/keyRules', { method: 'DELETE', body: { ids: [krRule.id] } });
    toast('删除成功');
    loadKeyRules();
  } catch (e) {}
}

/* ---------- 系统设置 ---------- */
async function loadSettings(){
  try {
    var d = await api('/api/settings');
    $('set-user').value = d.username || '';
    $('set-pass').value = '';
    var radios = document.querySelectorAll('input[name="mailtime"]');
    for (var i = 0; i < radios.length; i++) radios[i].checked = (radios[i].value === d.mailTime);
    $('set-retention').value = d.retentionDays != null ? d.retentionDays : 30;
    $('set-wildcard').checked = d.wildcard !== '0';
    var captchaOn = d.captcha !== '0' && d.captcha !== 0;
    $('set-captcha').classList.toggle('on', captchaOn);
    updateCaptchaSwitch();
    var recvOn = d.recvApi && (d.recvApi.enabled === true || d.recvApi.enabled === '1');
    $('set-recvapi').classList.toggle('on', !!recvOn);
    updateRecvApiSwitch();
    $('set-apikey').value = (d.recvApi && d.recvApi.key) || '';
    updateKrLink();
    fillTelegramLogin(d.telegramLogin || {});
    applyCfView(d.cf);
    setCfType(S.cfType);
  } catch (e) {}
}

async function saveAccount(){
  var body = { username: $('set-user').value.trim() };
  if ($('set-pass').value) body.password = $('set-pass').value;
  try {
    await api('/api/settings', { method: 'POST', body: body });
    toast('账号设置已保存');
    loadSettings();
  } catch (e) {}
}

async function saveTime(){
  var val = 'original';
  var radios = document.querySelectorAll('input[name="mailtime"]');
  for (var i = 0; i < radios.length; i++) if (radios[i].checked) val = radios[i].value;
  try {
    await api('/api/settings', { method: 'POST', body: { mailTime: val } });
    S.cfg = { mailTime: val };
    toast('时间设置已保存');
  } catch (e) {}
}

async function saveRetention(){
  var v = parseInt($('set-retention').value, 10);
  if (isNaN(v) || v < 0) v = 0;
  try {
    await api('/api/settings', { method: 'POST', body: { retentionDays: v } });
    toast(v ? ('已设置保留 ' + v + ' 天，旧邮件将在收信时自动清理') : '已设为永久保留');
  } catch (e) {}
}

async function saveWildcard(){
  try {
    await api('/api/settings', { method: 'POST', body: { wildcard: $('set-wildcard').checked ? '1' : '0' } });
    toast($('set-wildcard').checked ? '通配已开启：未登记地址来信自动建号' : '通配已关闭：仅全部邮箱中的邮箱可收信');
  } catch (e) {}
}

function updateRecvApiSwitch(){
  var on = $('set-recvapi').classList.contains('on');
  $('set-recvapi-text').textContent = on ? '已开启' : '已关闭';
  $('set-recvapi-text').style.color = on ? '#00a854' : '#86909c';
}

/* 「全收件设置」查看页链接：https://本页面域名/?key=*** 点击新页面打开；key 未设置时置灰不可点 */
function updateKrLink(){
  var key = $('set-apikey').value.trim();
  var a = $('kr-link');
  if (key) {
    var url = location.origin + '/?key=' + key;
    a.textContent = url;
    a.href = url;
    a.removeAttribute('data-empty');
  } else {
    a.textContent = location.origin + '/?key=***设置收码 API key）';
    a.href = '#';
    a.setAttribute('data-empty', '1');
  }
}

/* ---- 第三方账号登录：Telegram 登录（滑动开关 + Bot 用户名/Token 配置；登录对接后续实现） ---- */
function updateTgLoginSwitch(){
  var on = $('set-tglogin').classList.contains('on');
  $('set-tglogin-text').textContent = on ? '已开启' : '已关闭';
  $('set-tglogin-text').style.color = on ? '#00a854' : '#86909c';
}
function fillTelegramLogin(t){
  $('set-tglogin').classList.toggle('on', !!t.enabled);
  updateTgLoginSwitch();
  $('set-tglogin-bot').value = t.bot || '';
  $('set-tglogin-token').value = '';
  $('set-tglogin-token').placeholder = t.token_set ? ('Bot Token（已保存 ' + t.token_masked + '，留空不修改）') : 'Bot Token（123456789:AAF… 格式）';
  $('set-tglogin-clear').style.display = t.token_set ? '' : 'none';
}
async function toggleTgLogin(){
  var el = $('set-tglogin');
  if (el.classList.contains('busy')) return;
  var target = el.classList.contains('on') ? 0 : 1;
  el.classList.toggle('on', target === 1);
  updateTgLoginSwitch();
  el.classList.add('busy');
  try {
    await api('/api/settings', { method: 'POST', body: { tgLoginEnabled: target ? 1 : 0 } });
    toast(target ? 'Telegram 登录已开启' : 'Telegram 登录已关闭');
  } catch (e) {
    el.classList.toggle('on', target !== 1);
    updateTgLoginSwitch();
  }
  el.classList.remove('busy');
}
async function saveTelegramLogin(){
  try {
    var body = { tgLoginBot: $('set-tglogin-bot').value.trim() };
    var tok = $('set-tglogin-token').value.trim();
    if (tok) body.tgLoginBotToken = tok;
    var r = await api('/api/settings', { method: 'POST', body: body });
    if (r && r.telegramLogin) fillTelegramLogin(r.telegramLogin);
    toast('Telegram 登录设置已保存');
  } catch (e) {}
}
async function clearTgLoginToken(){
  try {
    var r = await api('/api/settings', { method: 'POST', body: { tgLoginBotTokenClear: '1' } });
    if (r && r.telegramLogin) fillTelegramLogin(r.telegramLogin);
    toast('Bot Token 已清除');
  } catch (e) {}
}


// 收码 API 开关：点击即时保存（乐观更新，失败回滚）；首次开启自动生成 key
async function toggleRecvApi(){
  var el = $('set-recvapi');
  if (el.classList.contains('busy')) return;
  var target = el.classList.contains('on') ? 0 : 1;
  el.classList.toggle('on', target === 1);
  updateRecvApiSwitch();
  el.classList.add('busy');
  try {
    var r = await api('/api/settings', { method: 'POST', body: { recvApiEnabled: target ? '1' : '0' } });
    if (r && r.recvApi) $('set-apikey').value = r.recvApi.key || '';
    updateKrLink();
    toast(target ? '收码 API 已开启，30 条收码路由生效' : '收码 API 已关闭，收码路由一律 401');
  } catch (e) {
    el.classList.toggle('on', target !== 1);
    updateRecvApiSwitch();
    toast('开关保存失败，请重试');
  }
  el.classList.remove('busy');
}

async function saveRecvApiKey(){
  try {
    var r = await api('/api/settings', { method: 'POST', body: { apiKey: $('set-apikey').value.trim() } });
    if (r && r.recvApi) $('set-apikey').value = r.recvApi.key || '';
    updateKrLink();
    toast('收码 API key 已保存');
  } catch (e) {}
}

function genRecvApiKey(){
  var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  var bytes = new Uint8Array(48);
  (window.crypto || window.msCrypto).getRandomValues(bytes);
  var out = '';
  for (var i = 0; i < bytes.length; i++) out += chars[bytes[i] % chars.length];
  $('set-apikey').value = out;
  updateKrLink();
  toast('已生成随机 key（字母+数字），点击「保存收码 API 设置」生效');
}

function updateCaptchaSwitch(){
  var on = $('set-captcha').classList.contains('on');
  $('set-captcha-text').textContent = on ? '已开启' : '已关闭';
  $('set-captcha-text').style.color = on ? '#00a854' : '#86909c';
}

// 登录验证码开关：点击即时保存（乐观更新，失败回滚）
async function toggleCaptcha(){
  var el = $('set-captcha');
  if (el.classList.contains('busy')) return;
  var target = el.classList.contains('on') ? 0 : 1;
  el.classList.toggle('on', target === 1);
  updateCaptchaSwitch();
  el.classList.add('busy');
  try {
    await api('/api/settings', { method: 'POST', body: { captcha: target ? '1' : '0' } });
    toast(target ? '登录验证码已开启' : '登录验证码已关闭');
  } catch (e) {
    el.classList.toggle('on', target !== 1);
    updateCaptchaSwitch();
  }
  el.classList.remove('busy');
}

/* 刷新按钮：点击时 ↻ 图标转圈（加载完成停，最少转 600ms 防闪烁） */
function bindSpinRefresh(btn, loader){
  if (!btn) return;
  btn.addEventListener('click', function(){
    var ico = btn.querySelector('.spin-ico');
    if (!ico) { loader(); return; }
    var t0 = Date.now();
    ico.classList.remove('spin');
    void ico.offsetWidth; // 强制重排，保证连续点击也能重新起转
    ico.classList.add('spin');
    var stop = function(){
      setTimeout(function(){ ico.classList.remove('spin'); }, Math.max(0, 600 - (Date.now() - t0)));
    };
    Promise.resolve().then(loader).then(stop, stop);
  });
}

/* ---------- 事件绑定 ---------- */
function bind(){
  $('login-btn').addEventListener('click', doLogin);
  $('login-pass').addEventListener('keydown', function(e){ if (e.key === 'Enter') doLogin(); });
  $('login-captcha').addEventListener('keydown', function(e){ if (e.key === 'Enter') doLogin(); });
  $('captcha-img').addEventListener('click', loadCaptcha);
  bindSpinRefresh($('captcha-refresh'), loadCaptcha);

  /* 记住我：取消勾选即清除本地记录 */
  if ($('login-remember')) {
    $('login-remember').addEventListener('change', function(){ if (!this.checked) clearRemember(); });
  }

  /* 其他账号登录：Telegram 徽章，点击切换配色（悬停变色由 CSS 负责） */
  if ($('login-tg')) {
    var tgToggle = function(){ this.classList.toggle('is-on'); };
    $('login-tg').addEventListener('click', function(){ tgToggle.call(this); });
    $('login-tg').addEventListener('keydown', function(e){
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); tgToggle.call(this); }
    });
  }

  $('logout-btn').addEventListener('click', async function(){
    try { await api('/api/logout', { method: 'POST' }); } catch (e) {}
    showLogin();
  });

  /* 转发设置（模块自带事件绑定） */
  bindForward();

  var items = document.querySelectorAll('.nav-item');
  for (var i = 0; i < items.length; i++) {
    items[i].addEventListener('click', function(){ switchPage(this.getAttribute('data-page')); });
  }

  /* 全部邮箱 */
  $('mb-add').addEventListener('click', openMbAdd);
  $('mb-rules-all').addEventListener('click', function(){ setRuleChecks('mb-rules-list', true); });
  $('mb-rules-none').addEventListener('click', function(){ setRuleChecks('mb-rules-list', false); });
  $('mbr-rules-all').addEventListener('click', function(){ setRuleChecks('mbr-rules-list', true); });
  $('mbr-rules-none').addEventListener('click', function(){ setRuleChecks('mbr-rules-list', false); });
  $('mb-random').addEventListener('click', openMbRandom);
  $('mbr-save').addEventListener('click', saveMbRandom);
  $('mbr-dom-all').addEventListener('click', function(){ mbrSetDomains(true); });
  $('mbr-dom-none').addEventListener('click', function(){ mbrSetDomains(false); });
  $('mbr-dom-mode').addEventListener('click', function(){
    S.mbrDomMode = S.mbrDomMode === 'round' ? 'random' : 'round';
    updateMbrDomMode();
  });
  $('mb-modal-save').addEventListener('click', saveMailbox);
  bindSpinRefresh($('mb-refresh'), loadMailboxes);
  $('mb-delete').addEventListener('click', deleteMailboxes);
  $('mb-export').addEventListener('click', exportMailboxes);
  $('mb-export-data').addEventListener('click', openMbExportData);
  $('mbx-run').addEventListener('click', doExportMailboxData);
  var mbxSeps = document.querySelectorAll('input[name="mbx-sep"]');
  for (var mx = 0; mx < mbxSeps.length; mx++) {
    mbxSeps[mx].addEventListener('change', function(){
      $('mbx-custom').style.display = this.value === 'custom' ? '' : 'none';
    });
  }
  var mbSeps = document.querySelectorAll('input[name="mb-sep"]');
  for (var ms = 0; ms < mbSeps.length; ms++) {
    mbSeps[ms].addEventListener('change', function(){
      $('mb-sep-custom').style.display = this.value === 'custom' ? '' : 'none';
    });
  }
  $('mb-search').addEventListener('input', function(){ S.mbQuery = this.value; S.mbPage = 1; loadMailboxes(); });
  $('mb-status').addEventListener('change', function(){ S.mbStatus = this.value; S.mbPage = 1; loadMailboxes(); });
  $('mb-check-all').addEventListener('change', function(){
    var checks = document.querySelectorAll('.mb-check');
    for (var c = 0; c < checks.length; c++) {
      checks[c].checked = this.checked;
      var id = Number(checks[c].getAttribute('data-id'));
      if (this.checked) S.mbSel[id] = true; else delete S.mbSel[id];
    }
  });
  var sorts = document.querySelectorAll('#page-mailboxes th.sortable');
  for (var s = 0; s < sorts.length; s++) {
    sorts[s].addEventListener('click', function(){
      var key = this.getAttribute('data-sort');
      if (S.mbSortKey === key) S.mbSortDir = (S.mbSortDir === 'asc' ? 'desc' : 'asc');
      else { S.mbSortKey = key; S.mbSortDir = 'asc'; }
      var arrows = this.parentNode.querySelectorAll('.sort-arrow');
      for (var a = 0; a < arrows.length; a++) { arrows[a].className = 'sort-arrow'; arrows[a].textContent = '⇅'; }
      var arrow = this.querySelector('.sort-arrow');
      arrow.className = 'sort-arrow ' + S.mbSortDir;
      arrow.textContent = S.mbSortDir === 'asc' ? '↑' : '↓';
      loadMailboxes();
    });
  }
  var dmSorts = document.querySelectorAll('#page-domains th.sortable');
  for (var ds = 0; ds < dmSorts.length; ds++) {
    dmSorts[ds].addEventListener('click', function(){
      var key = this.getAttribute('data-sort');
      if (S.dmSortKey === key) S.dmSortDir = (S.dmSortDir === 'asc' ? 'desc' : 'asc');
      else { S.dmSortKey = key; S.dmSortDir = 'asc'; }
      var arrows = this.parentNode.querySelectorAll('.sort-arrow');
      for (var a = 0; a < arrows.length; a++) { arrows[a].className = 'sort-arrow'; arrows[a].textContent = '⇅'; }
      var arrow = this.querySelector('.sort-arrow');
      arrow.className = 'sort-arrow ' + S.dmSortDir;
      arrow.textContent = S.dmSortDir === 'asc' ? '↑' : '↓';
      renderDomainTable();
    });
  }

  /* 规则管理 */
  $('ru-add').addEventListener('click', openRuAdd);
  $('ru-modal-save').addEventListener('click', saveRule);
  $('ru-block-add').addEventListener('click', function(){
    var wrap = $('ru-block-list');
    var tmp = document.createElement('div');
    tmp.innerHTML = ruBlockRowHtml();
    var row = tmp.firstChild;
    wrap.appendChild(row);
    row.querySelector('.ru-block-del').addEventListener('click', function(){
      var r = this.parentNode;
      r.parentNode.removeChild(r);
      if (!$('ru-block-list').querySelector('.ru-block-row')) renderRuBlockRows(null);
    });
  });
  var smRadios = document.querySelectorAll('input[name="ru-show-mode"]');
  for (var smi = 0; smi < smRadios.length; smi++) smRadios[smi].addEventListener('change', updateRuShowMode);
  bindSpinRefresh($('ru-refresh'), loadRules);
  $('ru-delete').addEventListener('click', function(){ deleteRules(Object.keys(S.ruSel).map(Number)); });
  $('ru-export').addEventListener('click', openRuExport);
  $('ru-search').addEventListener('input', function(){ S.ruQuery = this.value; S.ruPage = 1; loadRules(); });
  $('ru-check-all').addEventListener('change', function(){
    var checks = document.querySelectorAll('#ru-tbody .ru-check');
    for (var c = 0; c < checks.length; c++) {
      checks[c].checked = this.checked;
      var id = Number(checks[c].getAttribute('data-id'));
      if (this.checked) S.ruSel[id] = true; else delete S.ruSel[id];
    }
  });
  var ruModes = document.querySelectorAll('input[name="ru-mode"]');
  for (var rm = 0; rm < ruModes.length; rm++) {
    ruModes[rm].addEventListener('change', function(){ setRuMode(this.value); });
  }
  $('ru-batch-file-btn').addEventListener('click', function(){ $('ru-batch-file').click(); });
  var ruSeps = document.querySelectorAll('input[name="ru-sep"]');
  for (var rsk = 0; rsk < ruSeps.length; rsk++) {
    ruSeps[rsk].addEventListener('change', function(){
      $('ru-sep-custom').style.display = this.value === 'custom' ? '' : 'none';
      updateRuBatchHint();
    });
  }
  $('ru-sep-custom').addEventListener('input', updateRuBatchHint);
  $('ru-batch-file').addEventListener('change', function(){
    var f = this.files && this.files[0];
    if (!f) return;
    var reader = new FileReader();
    reader.onload = function(){
      $('ru-batch-text').value = String(reader.result || '');
      $('ru-batch-file-name').textContent = f.name + '（' + parseRuleLines(reader.result, ruSepChar()).length + ' 行）';
    };
    reader.readAsText(f, 'utf-8');
  });
  var rexpSeps = document.querySelectorAll('input[name="rexp-sep"]');
  for (var rs = 0; rs < rexpSeps.length; rs++) {
    rexpSeps[rs].addEventListener('change', function(){
      $('rexp-custom').style.display = this.value === 'custom' ? '' : 'none';
    });
  }
  $('rexp-run').addEventListener('click', doExportRules);

  /* 通用确认弹窗 */
  $('confirm-ok').addEventListener('click', function(){ closeConfirm(true); });
  $('confirm-cancel').addEventListener('click', function(){ closeConfirm(false); });

  /* 域名管理 */
  $('dm-add').addEventListener('click', openDmAdd);
  $('dm-add-save').addEventListener('click', dmAddSave);
  bindSpinRefresh($('dm-refresh'), dmSync);
  $('dm-delete').addEventListener('click', dmDelete);
  $('dm-cf-purge').addEventListener('click', dmCfPurge);
  $('dm-search').addEventListener('input', function(){ S.dmQuery = this.value; S.dmPage = 1; renderDomainTable(); });
  $('dm-filter').addEventListener('change', function(){ S.dmFilter = this.value; S.dmPage = 1; renderDomainTable(); });
  $('dm-cf').addEventListener('click', function(){
    $('cf-account').value = S.cfAccount || '';
    $('cf-worker').value = S.cfWorker || 'meamil';
    setCfType(S.cfType === 'account' ? 'account' : 'user');
    // 各框回显各自槽位的已存 Token（默认星号掩码，点眼睛看全）
    $('cf-token-user').value = S.cfUserToken || '';
    $('cf-token-account').value = S.cfAccountToken || '';
    updateCfStatus();
    openMask('mask-cf');
  });
  $('cf-save').addEventListener('click', cfSave);
  $('cf-clear').addEventListener('click', cfClear);
  $('cf-test').addEventListener('click', cfTest);
  var cfTypes = document.querySelectorAll('input[name="cf-type"]');
  for (var ct = 0; ct < cfTypes.length; ct++) {
    cfTypes[ct].addEventListener('change', function(){ setCfType(this.value); });
  }
  $('dm-check-all').addEventListener('change', function(){
    var checks = document.querySelectorAll('.dm-check');
    for (var c = 0; c < checks.length; c++) {
      checks[c].checked = this.checked;
      var id = Number(checks[c].getAttribute('data-id'));
      if (this.checked) S.dmSel[id] = true; else delete S.dmSel[id];
    }
  });

  /* 全部邮件 */
  $('em-search').addEventListener('input', function(){ S.emQuery = this.value; S.emPage = 1; loadEmails(); });
  bindSpinRefresh($('em-refresh'), loadEmails);
  $('em-delete').addEventListener('click', function(){ deleteEmails(); });
  $('em-check-all').addEventListener('change', function(){
    var checks = document.querySelectorAll('.em-check');
    for (var c = 0; c < checks.length; c++) {
      checks[c].checked = this.checked;
      var id = Number(checks[c].getAttribute('data-id'));
      if (this.checked) S.emSel[id] = true; else delete S.emSel[id];
    }
  });
  var emSorts = document.querySelectorAll('#page-emails th.sortable');
  for (var es = 0; es < emSorts.length; es++) {
    emSorts[es].addEventListener('click', function(){
      var key = this.getAttribute('data-sort');
      if (S.emSortKey === key) S.emSortDir = (S.emSortDir === 'asc' ? 'desc' : 'asc');
      else { S.emSortKey = key; S.emSortDir = 'asc'; }
      var arrows = this.parentNode.querySelectorAll('.sort-arrow');
      for (var a = 0; a < arrows.length; a++) { arrows[a].className = 'sort-arrow'; arrows[a].textContent = '⇅'; }
      var arrow = this.querySelector('.sort-arrow');
      arrow.className = 'sort-arrow ' + S.emSortDir;
      arrow.textContent = S.emSortDir === 'asc' ? '↑' : '↓';
      S.emPage = 1;
      loadEmails();
    });
  }
  $('em-purge').addEventListener('click', function(){ openMask('mask-purge'); });
  $('purge-run').addEventListener('click', runPurge);
  $('view-raw-toggle').addEventListener('click', function(){ S.viewMode = S.viewMode === 'raw' ? 'body' : 'raw'; renderMailView(); });
  $('view-text-toggle').addEventListener('click', function(){ S.viewMode = S.viewMode === 'text' ? 'body' : 'text'; renderMailView(); });

  /* 系统设置 */
  $('set-save-account').addEventListener('click', saveAccount);
  $('set-save-time').addEventListener('click', saveTime);
  $('set-save-retention').addEventListener('click', saveRetention);
  $('set-save-wildcard').addEventListener('click', saveWildcard);
  $('set-captcha').addEventListener('click', toggleCaptcha);
  $('set-recvapi').addEventListener('click', toggleRecvApi);
  $('set-save-recvapi').addEventListener('click', saveRecvApiKey);
  $('set-apikey-gen').addEventListener('click', genRecvApiKey);
  $('set-apikey-copy').addEventListener('click', function(){ copyText($('set-apikey').value); toast('key 已复制'); });
  $('kr-link-copy').addEventListener('click', function(){
    var a = $('kr-link');
    if (a.getAttribute('data-empty')) { toast('请先在下方设置收码 API key'); return; }
    copyText(a.textContent);
  });
  $('kr-link').addEventListener('click', function(e){
    if (this.getAttribute('data-empty')) { e.preventDefault(); toast('请先在下方设置收码 API key'); }
  });
  $('set-apikey').addEventListener('input', updateKrLink);
  $('set-tglogin').addEventListener('click', toggleTgLogin);
  $('set-tglogin-save').addEventListener('click', saveTelegramLogin);
  $('set-tglogin-clear').addEventListener('click', clearTgLoginToken);
  /* 收码规则（系统设置卡片） */
  $('kr-add').addEventListener('click', openKrSetting);
  $('kr-modal-save').addEventListener('click', saveKeyRule);
  $('kr-delete').addEventListener('click', deleteKeyRules);
  $('kr-block-add').addEventListener('click', function(){
    var wrap = $('kr-block-list');
    var tmp = document.createElement('div');
    tmp.innerHTML = krBlockRowHtml();
    var row = tmp.firstChild;
    wrap.appendChild(row);
    row.querySelector('.kr-block-del').addEventListener('click', function(){
      var r = this.parentNode;
      r.parentNode.removeChild(r);
      if (!$('kr-block-list').querySelector('.kr-block-row')) renderKrBlockRows(null);
    });
  });
  var ksmRadios = document.querySelectorAll('input[name="kr-show-mode"]');
  for (var ksi = 0; ksi < ksmRadios.length; ksi++) ksmRadios[ksi].addEventListener('change', saveKrDisplay);
  // 搜索范围/显示数量：失焦/回车提交时才存（change 事件），避免输入到一半就存
  $('kr-search-scope').addEventListener('change', saveKrDisplay);
  $('kr-show-count').addEventListener('change', saveKrDisplay);
  // 浏览器前进/后退或手改 #hash 时切换页面
  window.addEventListener('hashchange', function(){
    var h = (location.hash || '').replace(/^#/, '');
    if (PAGES.indexOf(h) >= 0 && h !== S.page) switchPage(h);
  });
  var mbModes = document.querySelectorAll('input[name="mb-mode"]');
  for (var mm = 0; mm < mbModes.length; mm++) {
    mbModes[mm].addEventListener('change', function(){ setMbMode(this.value); });
  }
  $('mb-batch-file-btn').addEventListener('click', function(){ $('mb-batch-file').click(); });
  $('mb-batch-file').addEventListener('change', function(){
    var f = this.files && this.files[0];
    if (!f) return;
    var reader = new FileReader();
    reader.onload = function(){
      $('mb-batch-text').value = String(reader.result || '');
      $('mb-batch-file-name').textContent = f.name + '（' + parseBatchLines(reader.result, mbSepChar()).length + ' 行）';
    };
    reader.readAsText(f, 'utf-8');
  });
}

/* ---------- 启动 ---------- */
async function init(){
  enhanceSecretFields();
  enhanceSearchClear();
  bind();
  try {
    var me = await api('/api/me');
    S.cfg = me.cfg;
    showApp();
    switchPage(initialPage());
  } catch (e) {
    showLogin();
  }
}

init();
})();
