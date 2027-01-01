/* ModelBoard 手机端逻辑：
 * - 绑定管理（扫码 / 手动，localStorage 持久化）
 * - 连接：SSE 实时推送为主，指数退避重连 + 60s 兜底轮询
 * - 渲染：总览 / 渠道分组（展开看账号与到期批次）/ 用量 24h / 运行记录
 * - 操作：强制刷新、接口签到（all / scnet / workbuddy / workbuddy-ai）、解绑
 */
'use strict';

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const STORE_KEY = 'mb_phone_link';

const state = {
  link: null,        // { ips: [], port, token, serverName }
  snapshot: null,
  conn: 'closed',    // closed | connecting | live | stale | error
  sse: null,
  pollTimer: null,
  reconnect: { attempt: 0, timer: null },
  openGroups: new Set(JSON.parse(localStorage.getItem('mb_open_groups') || '[]')),
  jobBannerShown: false,
};

/* ---------------- 绑定 ---------------- */

function loadLink() {
  try { return JSON.parse(localStorage.getItem(STORE_KEY) || 'null'); } catch { return null; }
}
function saveLink(link) {
  state.link = link;
  try {
    if (link) localStorage.setItem(STORE_KEY, JSON.stringify(link));
    else localStorage.removeItem(STORE_KEY);
  } catch {}
}

function baseUrl() {
  const l = state.link;
  if (!l) return '';
  return `http://${l.host}:${l.port}`;
}
function authHeaders(extra = {}) {
  return { 'Authorization': 'Bearer ' + state.link.token, ...extra };
}

/* ---------------- 连接 ---------------- */

function setConn(mode, text) {
  state.conn = mode;
  const el = $('conn-banner');
  const t = $('conn-text');
  el.className = 'conn ' + (mode === 'live' ? 'ok live' : mode);
  const map = {
    live: text || '已连接 · 实时推送中',
    stale: '连接中断，正在重连…（显示最后数据）',
    error: '连接失败：' + (text || '无法访问电脑端'),
    connecting: '正在连接电脑…',
    closed: '未绑定',
  };
  t.textContent = map[mode] || mode;
}

async function pairRequest(host, port, token) {
  const ctrl = new AbortController();
  const to = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await fetch(`http://${host}:${port}/api/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
      signal: ctrl.signal,
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
    return j;
  } finally { clearTimeout(to); }
}

function stopStream() {
  if (state.sse) { try { state.sse.close(); } catch {} state.sse = null; }
  clearTimeout(state.reconnect.timer);
  clearInterval(state.pollTimer);
  state.pollTimer = null;
}

function applySnapshot(snap, { fromStream = false } = {}) {
  if (!snap || !snap.groups) return;
  state.snapshot = snap;
  renderBoard();
  setConn('live', fromStream ? '已连接 · 实时推送中' : '已连接 · 轮询同步中');
  state.reconnect.attempt = 0;
}

function startStream() {
  stopStream();
  if (!state.link) return;
  const url = `${baseUrl()}/api/stream?token=${encodeURIComponent(state.link.token)}`;
  let opened = false;
  const es = new EventSource(url);
  state.sse = es;

  es.addEventListener('snapshot', ev => {
    try { applySnapshot(JSON.parse(ev.data), { fromStream: true }); } catch {}
  });
  es.addEventListener('hello', () => {
    opened = true;
    setConn('live', '已连接 · 实时推送中');
  });
  es.onerror = () => {
    // EventSource 自动重连；但token失效/服务关闭时onerror会反复触发——检测连接状态
    if (es.readyState === EventSource.CLOSED) {
      setConn('stale');
      scheduleReconnect();
    } else {
      setConn('stale');
    }
  };
  // 首包超时检测：8 秒无任何事件则判 stale 并主动重建
  const firstPkt = setTimeout(() => {
    if (!opened && !state.snapshot) setConn('connecting');
  }, 2500);

  // 兜底轮询（SSE 正常时仅低频校活；stale 时升频拉数据）
  state.pollTimer = setInterval(async () => {
    if (!navigator.onLine) return;
    if (state.sse && state.sse.readyState === EventSource.OPEN && state.conn === 'live') return;
    try {
      const r = await fetch(`${baseUrl()}/api/board`, { headers: authHeaders(), signal: AbortSignal.timeout(10000) });
      if (r.status === 401) throw Object.assign(new Error('配对码已失效，请重新扫码'), { authFail: true });
      const j = await r.json();
      applySnapshot(j.snapshot);
    } catch (e) {
      if (e.authFail) { toast(e.message, true); return; }
      if (state.conn !== 'live') setConn('stale');
    }
  }, 20000);
}

function scheduleReconnect() {
  const attempt = Math.min(state.reconnect.attempt + 1, 6);
  state.reconnect.attempt = attempt;
  const delay = Math.min(30000, 1500 * Math.pow(2, attempt - 1));
  clearTimeout(state.reconnect.timer);
  state.reconnect.timer = setTimeout(() => {
    if (state.link) startStream();
  }, delay);
}

/* ---------------- 绑定页交互 ---------------- */

function showBindMsg(msg, isErr = true) {
  const el = $('bind-msg');
  el.textContent = msg || '';
  el.style.color = isErr ? 'var(--err)' : 'var(--ok)';
}

async function tryPair(host, port, token) {
  showBindMsg('正在连接电脑…', false);
  try {
    const r = await pairRequest(host, port, token);
    saveLink({ host, port, token, serverName: r.serverName || '' });
    showBindMsg('');
    toast('绑定成功：' + (r.serverName || '电脑端'));
    enterBoard();
    startStream();
    // 用配对返回的快照立即渲染
    if (r.snapshot) applySnapshot(r.snapshot);
  } catch (e) {
    const msg = e.name === 'AbortError'
      ? '连接超时：请确认手机与电脑在同一 Wi-Fi，且电脑已开启手机桥接'
      : (e.message || '连接失败');
    showBindMsg(msg);
  }
}

/* 扫码 */
let scanStream = null, scanRAF = 0, scanCancel = false;
async function startScan() {
  const box = $('scan-box');
  const video = $('scan-video');
  scanCancel = false;
  box.style.display = 'flex';
  $('scan-hint').textContent = '正在启动摄像头…';
  try {
    scanStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false,
    });
    video.srcObject = scanStream;
    await video.play();
    $('scan-hint').textContent = '对准电脑端二维码';
    tickScan();
  } catch (e) {
    stopScan();
    showBindMsg('摄像头不可用：' + (e.name === 'NotAllowedError' ? '请在系统设置中允许本 App 使用相机' : (e.message || e.name)));
  }
}

function tickScan() {
  if (scanCancel) return;
  const video = $('scan-video');
  const canvas = document.createElement('canvas');
  let frames = 0;
  const loop = () => {
    if (scanCancel) return;
    if (video.readyState >= video.HAVE_ENOUGH_DATA && frames++ % 2 === 0) {
      const w = 480;
      const h = Math.round(video.videoHeight / video.videoWidth * w) || 360;
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(video, 0, 0, w, h);
      try {
        const img = ctx.getImageData(0, 0, w, h);
        const code = window.jsQR(img.data, w, h, { inversionAttempts: 'dontInvert' });
        if (code && code.data) {
          const ok = handleQrPayload(code.data);
          if (ok) { stopScan(); return; }
        }
      } catch {}
    }
    scanRAF = requestAnimationFrame(loop);
  };
  scanRAF = requestAnimationFrame(loop);
}

function stopScan() {
  scanCancel = true;
  cancelAnimationFrame(scanRAF);
  if (scanStream) { scanStream.getTracks().forEach(t => t.stop()); scanStream = null; }
  $('scan-video').srcObject = null;
  $('scan-box').style.display = 'none';
}

/** 解析 MODELBOARD|1|ips|port|token|name → true 表示已开始配对 */
function handleQrPayload(payload) {
  const parts = String(payload || '').split('|');
  if (parts[0] !== 'MODELBOARD' || parts[1] !== '1') return false;
  const ips = (parts[2] || '').split(',').filter(Boolean);
  const port = parseInt(parts[3] || '', 10);
  const token = parts[4] || '';
  const name = parts[5] || '';
  if (!ips.length || !port || !token) return false;
  // 依次尝试每个 IP（多网卡场景）
  (async () => {
    for (const ip of ips) {
      await tryPair(ip, port, token);
      if (state.link) return;
    }
    if (!state.link) showBindMsg('所有地址均连接失败：请检查同一 Wi-Fi / 防火墙放行 / AP 隔离');
  })();
  return true;
}

/* ---------------- 看板渲染 ---------------- */

function fmtNum(n) {
  const v = Number(n) || 0;
  if (Math.abs(v) >= 100000) return (v / 10000).toLocaleString('zh-CN', { maximumFractionDigits: 1 }) + '万';
  return v.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
}
function fmtTime(ms) {
  if (!ms) return '-';
  const d = new Date(Number(ms));
  const p = x => String(x).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function fmtAgo(ms) {
  if (!ms) return '';
  const s = Math.max(0, (Date.now() - Number(ms)) / 1000);
  if (s < 60) return '刚刚';
  if (s < 3600) return Math.floor(s / 60) + ' 分钟前';
  if (s < 86400) return Math.floor(s / 3600) + ' 小时前';
  return Math.floor(s / 86400) + ' 天前';
}
function unitShort(u) {
  return /token/i.test(u || '') ? 'Tokens' : (u === '额度' ? '额度' : '积分');
}

const GROUP_COLORS = {
  workbuddy: ['#6366f1', '#818cf8'], 'workbuddy-ai': ['#0ea5e9', '#38bdf8'],
  qwenwork: ['#8b5cf6', '#a78bfa'], 'doubao-work': ['#f97316', '#fb923c'],
  scnet: ['#10b981', '#34d399'], mass: ['#f59e0b', '#fbbf24'],
};

function groupRemainText(g) {
  const e = (g.expiry || []).find(x => !x.empty) || (g.expiry || [])[0];
  if (e && e.totalRemain != null) return fmtNum(e.totalRemain) + ' ' + unitShort(e.unit);
  if (g.key === 'scnet') {
    const st = g.scnetState || {};
    if (!st.bound) return '未绑定';
    if (st.error) return '会话异常';
    const tp = (st.tokenPlans || []).reduce((s, p) => s + (Number(p.remainAmount) || 0), 0);
    return tp ? fmtNum(tp) + ' Credits' : '-';
  }
  if (g.key === 'mass') {
    const st = g.massState || {};
    if (!st.bound) return '未绑定';
    if (st.sessionError && !st.credits) return '查询失败';
    const plans = ((st.credits || {}).plans || []).filter(p => p.active);
    return fmtNum(plans.reduce((s, p) => s + (Number(p.remainAmount) || 0), 0)) + ' Credits';
  }
  return '-';
}

function groupMeta(g) {
  if (g.kind === 'subscription' && g.checkinSupported) {
    const s = g.summary || {};
    return `账号 ${s.count ?? 0} · 已签 ${s.checked ?? 0}`;
  }
  if (g.key === 'scnet') {
    const st = g.scnetState || {};
    return st.bound ? (st.user?.userName || '已绑定') : '未绑定';
  }
  if (g.key === 'mass') {
    const st = g.massState || {};
    return st.bound ? (st.user?.loginName || '已绑定') : '未绑定';
  }
  return '';
}

function groupCheckinBadges(g) {
  if (g.key === 'scnet') {
    const c = g.checkin || {};
    if (!c.supported) return '';
    return `<span class="badge ${esc(c.state)}">${esc(c.label || '')}</span>`;
  }
  if (g.kind !== 'subscription' || !g.checkinSupported) return '';
  const accs = g.accounts || [];
  if (!accs.length) return '';
  const done = accs.filter(a => a.checkin?.state === 'done').length;
  if (done === accs.length) return `<span class="badge done">已签到 ${done}/${accs.length}</span>`;
  const pend = accs.filter(a => a.checkin?.state === 'pending').length;
  if (pend) return `<span class="badge pending">待签到 ${pend}</span>`;
  const fail = accs.filter(a => ['failed', 'auth_failed'].includes(a.checkin?.state)).length;
  if (fail) return `<span class="badge failed">异常 ${fail}</span>`;
  return `<span class="badge unknown">待核对</span>`;
}

function renderBatches(exp) {
  if (!exp || exp.empty) return '';
  const rows = [];
  if (exp.nearest) rows.push({ ...exp.nearest, mark: exp.nearest.daysLeft <= 3 ? 'soon' : '' });
  for (const b of (exp.upcoming || [])) rows.push(b);
  let html = rows.map(b => `
    <div class="batch-row">
      <span class="batch-label">${esc(b.items?.map(i => i.label + (i.account ? '·' + i.account : '')).join('，') || b.label || '批次')}</span>
      <span class="batch-amt">${esc(fmtNum(b.amount))}</span>
      <span class="batch-exp ${b.mark || (b.daysLeft <= 3 ? 'soon' : '')}">${esc(b.label || '')}</span>
    </div>`).join('');
  if (exp.unknownTotal > 0) {
    html += `<div class="batch-row"><span class="batch-label">无到期时间</span><span class="batch-amt">${esc(fmtNum(exp.unknownTotal))}</span><span class="batch-exp">长期有效</span></div>`;
  }
  if (exp.expiredTotal > 0) {
    html += `<div class="batch-row"><span class="batch-label">已过期清零</span><span class="batch-amt" style="color:var(--err)">${esc(fmtNum(exp.expiredTotal))}</span><span class="batch-exp expired">已过期</span></div>`;
  }
  if (exp.restCount > 0) {
    html += `<div class="batch-row"><span class="batch-label">其余 ${esc(String(exp.restCount))} 批</span><span class="batch-amt">${esc(fmtNum(exp.restTotal))}</span><span class="batch-exp"></span></div>`;
  }
  return html;
}

function renderGroup(g) {
  const open = state.openGroups.has(g.key);
  const [c1, c2] = GROUP_COLORS[g.key] || ['#6366f1', '#818cf8'];
  const checkinBtns = [];
  if (g.kind === 'subscription' && g.checkinSupported && !g.clientCheckinOnly && (g.accounts || []).length) {
    for (const t of ['all', g.key]) {
      if (t === 'all' && g.key !== 'scnet') continue;
    }
    checkinBtns.push(`<button class="btn ghost" data-action="checkin" data-target="${esc(g.key)}">签到 / 核对</button>`);
  }
  if (g.key === 'scnet' && (g.scnetState || {}).bound) {
    checkinBtns.length = 0;
    checkinBtns.push(`<button class="btn ghost" data-action="checkin" data-target="scnet">领取今日福利</button>`);
  }
  if (g.key === 'workbuddy' || g.key === 'workbuddy-ai') {
    checkinBtns.push(`<button class="btn ghost" data-action="checkin" data-target="${esc(g.key)}">签到渠道</button>`);
  }

  const accounts = (g.accounts || []).map(a => `
    <div class="acc-row">
      <div>
        <div class="acc-user">${esc(a.user || a.id)}</div>
        <div class="acc-sub">${esc((a.checkin && a.checkin.text) || a.plan || '')}</div>
        ${a.quotaError ? `<div class="acc-sub" style="color:var(--err)">${esc(a.quotaError)}</div>` : ''}
      </div>
      <div class="acc-remain">${esc(fmtNum(a.remainTotal))}<span class="muted" style="font-size:10.5px"> ${esc(unitShort(g.key === 'doubao-work' ? '额度' : 'credits'))}</span></div>
    </div>`).join('');

  const scnetDetail = g.key === 'scnet' && (g.scnetState || {}).bound && !(g.scnetState || {}).error
    ? renderBatches((g.expiry || [])[0])
    : '';
  const massDetail = g.key === 'mass' ? renderMassDetail(g.massState) : '';

  return `
  <div class="card group ${open ? 'open' : ''}" data-group="${esc(g.key)}">
    <div class="group-head" data-toggle="${esc(g.key)}">
      <div class="g-icon" style="background:linear-gradient(135deg,${c1},${c2})">${esc(g.icon || '?')}</div>
      <div>
        <div class="g-name">${esc(g.title)}</div>
        <div class="g-meta">${esc(groupMeta(g))}</div>
      </div>
      <div class="g-right">
        <div class="g-remain">${esc(groupRemainText(g))}</div>
        <div style="margin-top:4px">${groupCheckinBadges(g)}</div>
      </div>
      <svg class="g-chev" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6"/></svg>
    </div>
    <div class="g-body">
      ${g.error ? `<div class="group-error">${esc(g.error)}</div>` : ''}
      ${g.key === 'scnet' && (g.scnetState || {}).error ? `<div class="group-error">${esc(g.scnetState.error)}（请在电脑端重新登录 SCNet）</div>` : ''}
      ${g.key === 'mass' && (g.massState || {}).sessionError ? `<div class="group-error">${esc(g.massState.sessionError)}${g.massState.stale ? '（显示最后成功数据 · ' + esc(fmtAgo(g.massState.lastSuccessAt)) + '）' : ''}</div>` : ''}
      ${accounts}
      ${scnetDetail}
      ${massDetail}
      ${(g.expiry || []).filter(e => !e.empty && g.kind === 'subscription').map(renderBatches).join('')}
      ${g.checkinHint ? `<div class="hint-row">${esc(g.checkinHint)}</div>` : ''}
      ${checkinBtns.length ? `<div class="checkin-row">${checkinBtns.join('')}</div>` : ''}
    </div>
  </div>`;
}

function renderMassDetail(st) {
  if (!st || !st.bound) return '';
  const plans = ((st.credits || {}).plans || []).filter(p => p.active && Number(p.remainAmount) > 0);
  if (!plans.length) return '';
  return plans.map(p => `
    <div class="batch-row">
      <span class="batch-label">${esc(p.name || '套餐')}${p.status ? ' · ' + esc(p.status) : ''}</span>
      <span class="batch-amt">${esc(fmtNum(p.remainAmount))}</span>
      <span class="batch-exp ${p.expireMs && p.expireMs - Date.now() < 7 * 86400000 ? 'soon' : ''}">${esc(p.expireMs ? new Date(p.expireMs).toISOString().slice(0, 10) : '长期')}</span>
    </div>`).join('');
}

function renderUsageChart(usage) {
  const el = $('usage-chart');
  const sub = $('usage-sub');
  const avg = $('usage-avg');
  if (!usage || !Array.isArray(usage.hourly24) || !usage.hourly24.length) {
    el.innerHTML = '<div class="empty">暂无消耗数据（服务端每 15 秒采样一次余额差分）</div>';
    sub.textContent = ''; avg.textContent = '';
    return;
  }
  const maxC = Math.max(...usage.hourly24.map(h => h.cred || 0), 0.0001);
  const maxT = Math.max(...usage.hourly24.map(h => (h.tok || 0) / 1000), 0.0001);
  const maxE = Math.max(...usage.hourly24.map(h => (h.exp || 0) / 1000), 0.0001);
  const maxAll = Math.max(maxC, maxT, maxE);
  el.innerHTML = usage.hourly24.map(h => {
    const c = (h.cred || 0) / maxAll * 100;
    const t = (h.tok || 0) / 1000 / maxAll * 100;
    const e = (h.exp || 0) / 1000 / maxAll * 100;
    const tip = `${h.label}\n积分 ${fmtNum(h.cred || 0)}\nTokens ${fmtNum(h.tok || 0)}${h.exp ? '\n过期 ' + fmtNum(h.exp) : ''}`;
    return `<div class="u-col" title="${esc(tip)}">
      ${e > 0 ? `<i class="u-bar c-exp" style="height:${Math.max(2, e)}%"></i>` : ''}
      ${t > 0 ? `<i class="u-bar c-tok" style="height:${Math.max(2, t)}%"></i>` : ''}
      ${c > 0 ? `<i class="u-bar c-cred" style="height:${Math.max(2, c)}%"></i>` : ''}
    </div>`;
  }).join('');
  sub.textContent = `今 ${fmtNum(usage.today?.credits || 0)} 积分 · 昨 ${fmtNum(usage.yesterday?.credits || 0)}`;
  const avg7 = usage.avg7 || usage.avgDays;
  if (avg7) {
    avg.textContent = `近 7 个完整日日均：${fmtNum(avg7.credits)} 积分 · ${fmtNum(avg7.tokens)} Tokens` + (avg7.expired ? ` · 过期 ${fmtNum(avg7.expired)}` : '');
  } else avg.textContent = '';
}

function renderHistory(list) {
  const el = $('history-list');
  if (!list || !list.length) { el.innerHTML = '<div class="empty">暂无运行记录</div>'; return; }
  el.innerHTML = list.slice(0, 30).map(h => `
    <div class="h-row">
      <span class="h-dot ${h.ok ? 'ok' : 'bad'}"></span>
      <div class="h-main">
        <div class="h-msg">${esc(h.message || (h.ok ? '成功' : '失败'))}</div>
        <div class="h-sub">${esc(h.providerLabel || h.target || '')} · ${esc(h.trigger === 'schedule' ? '定时' : '手动')} · ${esc(fmtTime(h.at))}</div>
      </div>
    </div>`).join('');
}

function renderBoard() {
  const snap = state.snapshot;
  if (!snap) return;

  $('hd-server').textContent = state.link?.serverName || 'ModelBoard';
  $('hd-time').textContent = snap.generated ? fmtTime(Date.parse(snap.generated)) : '-';

  const s = snap.summary || {};
  $('sum-total').textContent = `${s.totalChecked ?? 0} / ${s.totalCheckTargets ?? 0}`;
  $('sum-credits').textContent = fmtNum(s.todayCredits || 0);
  $('sum-next').textContent = s.nextRunAt
    ? `下次自动签到：${new Date(Number(s.nextRunAt)).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}（失败自动重试，最晚当天 23:30）`
    : '';

  const groupsEl = $('groups');
  groupsEl.innerHTML = (snap.groups || []).map(renderGroup).join('');

  renderUsageChart(snap.usage);
  renderHistory(snap.history);

  // 任务运行横幅
  const jb = $('job-banner');
  if (snap.jobs?.running) {
    state.jobBannerShown = true;
    jb.style.display = '';
    jb.textContent = '⏳ ' + (snap.jobs.label || '正在执行任务…');
  } else if (state.jobBannerShown) {
    state.jobBannerShown = false;
    jb.style.display = 'none';
    const last = snap.jobs?.lastResult;
    if (last) {
      const fail = (last.results || []).filter(r => !r.ok && r.outcome !== 'inactive');
      if (!fail.length) toast('✓ 签到任务已完成');
      else toast('签到完成，' + fail.length + ' 项失败：' + fail.map(r => r.message || r.provider).join('；'), true, 8000);
    }
  }
}

/* ---------------- 看板页操作 ---------------- */

async function doRefresh() {
  const btn = $('btn-refresh');
  btn.classList.add('loading');
  try {
    const r = await fetch(`${baseUrl()}/api/refresh`, { method: 'POST', headers: authHeaders({ 'content-type': 'application/json', 'X-Model-Board': '1' }), body: '{}', signal: AbortSignal.timeout(60000) });
    if (r.status === 401) { toast('配对码已失效，请重新扫码绑定', true); unbind(); return; }
    const j = await r.json();
    if (j.snapshot) applySnapshot(j.snapshot, { fromStream: false });
    toast('已同步电脑端最新数据');
  } catch (e) {
    toast('刷新失败：' + (e.message || e), true);
  } finally {
    btn.classList.remove('loading');
  }
}

async function doCheckin(target) {
  try {
    const r = await fetch(`${baseUrl()}/api/checkin`, { method: 'POST', headers: authHeaders({ 'content-type': 'application/json', 'X-Model-Board': '1' }), body: JSON.stringify({ target }), signal: AbortSignal.timeout(20000) });
    const j = await r.json().catch(() => ({}));
    if (j.busy) { toast(j.message || '已有任务执行中', true); return; }
    if (r.status === 401) { toast('配对码已失效，请重新扫码绑定', true); unbind(); return; }
    toast(j.message || '已发起签到，结果将自动推送');
  } catch (e) {
    toast('操作失败：' + (e.message || e), true);
  }
}

function unbind() {
  if (!confirm('确定解绑这台电脑吗？解绑后需重新扫码。')) return;
  stopStream();
  saveLink(null);
  state.snapshot = null;
  setConn('closed');
  $('view-board').style.display = 'none';
  $('view-bind').style.display = '';
}

function enterBoard() {
  $('view-bind').style.display = 'none';
  $('view-board').style.display = '';
  setConn('connecting');
}

/* ---------------- toast ---------------- */

function toast(msg, isErr = false, duration = 4200) {
  const el = document.createElement('div');
  el.className = 'toast' + (isErr ? ' error' : '');
  el.textContent = msg;
  $('toasts').appendChild(el);
  while ($('toasts').children.length > 3) $('toasts').firstChild.remove();
  setTimeout(() => el.remove(), duration);
}

/* ---------------- 事件绑定与启动 ---------------- */

document.addEventListener('click', e => {
  // 渠道折叠
  const tg = e.target.closest('[data-toggle]');
  if (tg) {
    const key = tg.dataset.toggle;
    if (state.openGroups.has(key)) state.openGroups.delete(key); else state.openGroups.add(key);
    localStorage.setItem('mb_open_groups', JSON.stringify([...state.openGroups]));
    document.querySelector(`.group[data-group="${CSS.escape(key)}"]`)?.classList.toggle('open');
    return;
  }
  const act = e.target.closest('[data-action="checkin"]');
  if (act) {
    if (act.classList.contains('is-loading')) return;
    act.classList.add('is-loading');
    doCheckin(act.dataset.target).finally(() => act.classList.remove('is-loading'));
    return;
  }
});

$('btn-scan').addEventListener('click', startScan);
$('btn-scan-cancel').addEventListener('click', stopScan);
$('btn-manual').addEventListener('click', () => {
  const addr = $('manual-addr').value.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  const token = $('manual-token').value.trim();
  const m = /^(?:\[?([\w.:-]+)\]?)?:(\d+)$/.exec(addr) || /^([\w.-]+)$/.exec(addr);
  if (!addr || !token) { showBindMsg('请填写地址与配对码（电脑端「手机绑定」弹窗可查看）'); return; }
  let host = addr, port = 3458;
  if (m && m[2]) { host = m[1]; port = Number(m[2]); }
  else if (addr.includes(':')) { const [h, p] = addr.split(':'); host = h; port = Number(p) || 3458; }
  if (!host) { showBindMsg('地址格式不正确'); return; }
  tryPair(host, port, token);
});
$('btn-refresh').addEventListener('click', doRefresh);
$('btn-unbind').addEventListener('click', unbind);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.link && state.conn !== 'live') startStream();
});

(function init() {
  const link = loadLink();
  if (link && link.host && link.port && link.token) {
    state.link = link;
    enterBoard();
    startStream();
  } else {
    setConn('closed');
  }
})();
