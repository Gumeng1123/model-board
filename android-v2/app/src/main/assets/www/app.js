/* ModelBoard 独立版 v2 前端：通过 window.NativeBridge 驱动本地引擎 */
'use strict';

// ---------- 桥封装 ----------
const Bridge = (() => {
  const pending = new Map();
  let seq = 0;

  window.__bridgeReply = (cbId, json) => {
    const p = pending.get(cbId);
    if (!p) return;
    pending.delete(cbId);
    clearTimeout(p.timer);
    try {
      p.resolve(typeof json === 'string' ? JSON.parse(json) : json);
    } catch (e) {
      p.reject(e);
    }
  };

  function call(method, ...args) {
    return new Promise((resolve, reject) => {
      const nb = window.NativeBridge;
      if (!nb || typeof nb[method] !== 'function') {
        reject(new Error('原生桥不可用：' + method));
        return;
      }
      const id = 'cb' + (++seq) + '_' + Date.now().toString(36);
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('桥调用超时：' + method));
      }, 120000);
      pending.set(id, { resolve, reject, timer });
      try {
        nb[method](...args, id);
      } catch (e) {
        pending.delete(id);
        clearTimeout(timer);
        reject(e);
      }
    });
  }
  return { call };
})();

// ---------- 工具 ----------
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function fmtNum(n) {
  if (n == null || !isFinite(n)) return '-';
  if (Math.abs(n) >= 1e8) return (n / 1e8).toFixed(2) + '亿';
  if (Math.abs(n) >= 1e4) return (n / 1e4).toFixed(2) + '万';
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

function fmtTime(ms) {
  if (!ms) return '-';
  const d = new Date(ms);
  const pad = x => String(x).padStart(2, '0');
  return `${d.getHours()}:${pad(d.getMinutes())}`;
}

function fmtExpire(ms, unit) {
  if (!ms) return '无固定到期';
  const diff = ms - Date.now();
  if (diff <= 0) return '已过期';
  const days = Math.ceil(diff / 86400000);
  if (days <= 1) return '今日到期';
  if (days <= 30) return `${days} 天后`;
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function toast(msg, isErr) {
  const box = $('#toasts');
  const t = document.createElement('div');
  t.className = 'toast' + (isErr ? ' error' : '');
  t.textContent = msg;
  box.appendChild(t);
  setTimeout(() => { t.style.opacity = '0'; t.style.transition = 'opacity .3s'; }, 2600);
  setTimeout(() => t.remove(), 3000);
}

// ---------- 视图切换 ----------
function switchView(name) {
  $$('.view').forEach(v => { v.style.display = v.id === name ? '' : 'none'; });
  $$('.tab').forEach(t => t.classList.toggle('active', t.dataset.view === name));
  if (name === 'view-accounts') renderAccounts();
  if (name === 'view-settings') renderSettings();
  window.scrollTo(0, 0);
}
$$('.tab').forEach(t => t.addEventListener('click', () => switchView(t.dataset.view)));

// ---------- 平台图标（内联 SVG，theme 自适应） ----------
// 每平台：渐变底 + 品牌化矢量图形；文本缩写作为 fallback 保留
const PLAT_SVG = {
  'workbuddy': '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="mbg-wb" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#6366f1"/><stop offset="1" stop-color="#38bdf8"/></linearGradient></defs><rect width="48" height="48" rx="12" fill="url(#mbg-wb)"/><path d="M13 30l5-12 6 8 6-8 5 12" fill="none" stroke="#fff" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"/><circle cx="24" cy="15" r="3.2" fill="#fff"/></svg>',
  'workbuddy-ai': '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="mbg-wai" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#8b5cf6"/><stop offset="1" stop-color="#ec4899"/></linearGradient></defs><rect width="48" height="48" rx="12" fill="url(#mbg-wai)"/><path d="M14 31l5-13 5 9 5-9 5 13" fill="none" stroke="#fff" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/><path d="M33 12l1.2 2.8L37 16l-2.8 1.2L33 20l-1.2-2.8L29 16l2.8-1.2z" fill="#fff"/><circle cx="17" cy="14" r="1.8" fill="#fff" opacity=".85"/></svg>',
  'qwenwork': '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="mbg-qw" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#7c3aed"/><stop offset="1" stop-color="#a78bfa"/></linearGradient></defs><rect width="48" height="48" rx="12" fill="url(#mbg-qw)"/><circle cx="23" cy="23" r="9.5" fill="none" stroke="#fff" stroke-width="3.2"/><path d="M30 30l6 6" stroke="#fff" stroke-width="3.4" stroke-linecap="round"/><circle cx="23" cy="23" r="3" fill="#fff"/></svg>',
  'doubao-work': '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="mbg-db" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#0ea5e9"/><stop offset="1" stop-color="#22d3ee"/></linearGradient></defs><rect width="48" height="48" rx="12" fill="url(#mbg-db)"/><path d="M15 18c0-2 1.6-3.5 3.6-3.5h10.8c2 0 3.6 1.5 3.6 3.5v6c0 5-4 9-9 9s-9-4-9-9z" fill="#fff"/><path d="M20 22.5c.9 1 4.2 1.6 6-0" fill="none" stroke="#0ea5e9" stroke-width="2" stroke-linecap="round"/><circle cx="19.5" cy="19.5" r="1.5" fill="#0ea5e9"/><circle cx="28.5" cy="19.5" r="1.5" fill="#0ea5e9"/><path d="M24 33v4" stroke="#fff" stroke-width="3" stroke-linecap="round"/></svg>',
  'scnet': '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="mbg-sc" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#f59e0b"/><stop offset="1" stop-color="#f97316"/></linearGradient></defs><rect width="48" height="48" rx="12" fill="url(#mbg-sc)"/><circle cx="24" cy="24" r="6.5" fill="#fff"/><ellipse cx="24" cy="24" rx="15" ry="6" fill="none" stroke="#fff" stroke-width="2.2" transform="rotate(-24 24 24)" opacity=".9"/><ellipse cx="24" cy="24" rx="15" ry="6" fill="none" stroke="#fff" stroke-width="2.2" transform="rotate(24 24 24)" opacity=".9"/></svg>',
  'mass': '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="mbg-ma" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ff6a00"/><stop offset="1" stop-color="#ffb300"/></linearGradient></defs><rect width="48" height="48" rx="12" fill="url(#mbg-ma)"/><path d="M17 34c-2.5-3-3.5-7.5-1.5-11.5C17.8 18 22 15.5 26 16c1-2 3.5-2.8 5.5-1.6 1.8 1 2.6 3.2 2 5.1 1.6 2.2 2.2 5.2 1.2 8-1.6 4.6-6.5 7.5-11.2 7.5-2.4 0-4.7-.7-6.5-3z" fill="#fff"/><circle cx="27.5" cy="19.5" r="1.6" fill="#ff6a00"/></svg>',
};

/** 平台图标 HTML：SVG 可用则用 SVG（无 id 冲突处理——同一平台图标可在页面多处出现，改为每次唯一 id）。 */
let mbSvgSeq = 0;
function platIconHtml(plat, fallbackText) {
  let svg = PLAT_SVG[plat];
  if (svg) {
    // 渐变 id 需要全局唯一，避免同页多实例引用第一个（display:none 容器里的）defs
    svg = svg.replace(/id="(mbg-[a-z-]+)"/g, (m, base) => 'id="' + base + '-' + (++mbSvgSeq) + '"')
             .replace(/url\(#(mbg-[a-z-]+)\)/g, (m, base) => 'url(#' + base + '-' + mbSvgSeq + ')');
    return svg;
  }
  return esc(fallbackText || (plat || '?').slice(0, 2).toUpperCase());
}

// ---------- 看板渲染 ----------
let lastSnap = null;

window.__emitSnapshot = snap => {
  lastSnap = typeof snap === 'string' ? JSON.parse(snap) : snap;
  renderBoard();
};

const BADGE = {
  done: ['done', '已签到'], pending: ['pending', '待签到'],
  failed: ['failed', '异常'], auth_failed: ['failed', '登录失效'],
  unknown: ['unknown', '待核对'], inactive: ['inactive', '未开启'],
  none: ['unknown', '自动发放'], unbound: ['unknown', '未登录'],
};

function badgeOf(state, label) {
  const [cls, def] = BADGE[state] || ['unknown', '未知'];
  return `<span class="badge ${cls}">${esc(label || def)}</span>`;
}

function renderBoard() {
  if (!lastSnap) {
    // 首次快照尚未就绪：显示加载占位而非空白
    const groupsEl = $('#groups');
    if (groupsEl && !groupsEl.dataset.loaded) {
      groupsEl.innerHTML = '<div class="empty-accts">正在加载看板数据…</div>';
    }
    return;
  }
  const snap = lastSnap;
  $('#hd-time').textContent = new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });

  const groupsEl = $('#groups');
  groupsEl.dataset.loaded = '1';

  // 引擎级失败（无 summary/groups 字段）：显示错误与重试入口，而不是误报「未绑定账号」
  if (!snap.summary || !snap.groups) {
    const errMsg = String(snap.error || '引擎未能生成快照');
    $('#sum-total').textContent = '-';
    $('#sum-credits').textContent = '-';
    groupsEl.innerHTML =
      '<div class="group" style="padding:16px">' +
      '<div class="group-error">' + esc(errMsg) + '</div>' +
      '<div class="checkin-row"><button class="btn" id="btn-board-retry">重新加载</button></div>' +
      '</div>';
    const retry = $('#btn-board-retry');
    if (retry) retry.addEventListener('click', () => {
      groupsEl.innerHTML = '<div class="empty-accts">正在重新加载…</div>';
      doRefresh(true);
    });
    return;
  }

  const st = snap.summary || {};
  $('#sum-total').textContent = `${st.totalChecked ?? 0} / ${st.totalCheckTargets ?? 0}`;
  $('#sum-credits').textContent = st.todayCredits ? fmtNum(st.todayCredits) : '0';

  Bridge.call('getNextRun').then(r => {
    const at = r && r.data && r.data.nextRunAt;
    const el = $('#sum-next');
    if (at) {
      const d = new Date(at);
      el.textContent = `下次自动签到：${d.getMonth() + 1}月${d.getDate()}日 ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}（可在设置中调整）`;
    } else el.textContent = '';
  }).catch(() => {});

  groupsEl.innerHTML = '';
  const groups = snap.groups || [];

  if (!groups.length) {
    groupsEl.innerHTML = '<div class="empty-accts">尚未绑定任何账号，请先到「账号」页添加</div>';
    return;
  }

  for (const g of groups) {
    const sec = document.createElement('div');
    sec.className = 'group';
    const headMeta = groupMeta(g);
    sec.innerHTML = `
      <div class="group-head" role="button" aria-expanded="false">
        <div class="g-icon g-icon-svg">${platIconHtml(g.key || g.provider, g.icon)}</div>
        <div class="g-main" style="min-width:0">
          <div class="g-name">${esc(g.title)}</div>
          <div class="g-meta">${esc(headMeta)}</div>
        </div>
        <div class="g-right">
          <div class="g-remain">${esc(groupRemain(g))}</div>
        </div>
        <svg class="g-chev" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M9 18l6-6-6-6"/></svg>
      </div>
      <div class="g-body"></div>`;
    const body = $('.g-body', sec);
    renderGroupBody(g, body);
    $('.group-head', sec).addEventListener('click', () => {
      const open = sec.classList.toggle('open');
      $('.group-head', sec).setAttribute('aria-expanded', String(open));
    });
    groupsEl.appendChild(sec);
  }
}

function groupRemain(g) {
  if (g.key === 'scnet') {
    const cr = g.scnetState && g.scnetState.credits;
    const tpSum = (g.scnetState && g.scnetState.tokenPlans || []).reduce((s, p) => s + (p.remainAmount || 0), 0);
    const v = Math.max(cr ? cr.totalBalance : 0, 0) + tpSum;
    return v > 0 ? fmtNum(v) : '-';
  }
  if (g.key === 'mass') {
    return g.massState && g.massState.totalRemaining ? fmtNum(g.massState.totalRemaining) : '-';
  }
  const sum = (g.accounts || []).reduce((s, a) => s + (a.remainTotal || 0), 0);
  return sum > 0 ? fmtNum(sum) : '-';
}

function groupMeta(g) {
  if (g.key === 'scnet') {
    const ck = g.checkin || {};
    return ck.label || '';
  }
  if (g.key === 'mass') {
    if (g.massState && g.massState.expired) return '会话已过期';
    if (g.massState && g.massState.sessionError) return '查询失败';
    const plans = (g.massState && g.massState.plans || []).filter(p => p.usable);
    return plans.length ? `${plans.length} 个生效套餐` : '未绑定或无套餐';
  }
  const accs = g.accounts || [];
  if (!accs.length) return '未绑定账号';
  const done = accs.filter(a => a.checkin && a.checkin.state === 'done').length;
  if (g.checkinSupported && accs.length) return `${done}/${accs.length} 已签到`;
  return `${accs.length} 个账号`;
}

function renderGroupBody(g, body) {
  const parts = [];
  if (g.error) parts.push(`<div class="group-error">${esc(g.error)}</div>`);
  if (g.checkinHint) parts.push(`<div class="hint-row">${esc(g.checkinHint)}</div>`);

  // SCNet 专属
  if (g.key === 'scnet' && g.scnetState) {
    const st = g.scnetState;
    if (!st.bound) {
      parts.push('<div class="empty">未登录，请到「账号」页绑定 SCNet</div>');
    } else if (st.error) {
      parts.push(`<div class="group-error">${esc(st.error)}</div>`);
    } else {
      // 活动
      const acts = st.activities || [];
      if (acts.length) {
        parts.push('<div style="margin:6px 0 2px" class="muted">每日免费活动</div>');
        for (const a of acts) {
          const cls = a.claimed === true ? 'done' : (a.claimed === false ? 'pending' : 'unknown');
          const txt = a.claimed === true ? '已领取' : (a.claimed === false ? '待领取' : '待确认');
          parts.push(`<div class="batch-row"><span class="batch-label">${esc(a.title || a.name)}</span><span class="badge ${cls}" style="margin-right:0">${txt}</span></div>`);
        }
      } else if (st.activitiesError) {
        parts.push(`<div class="group-error">${esc(st.activitiesError)}</div>`);
      }
      // Token Plans
      const tps = st.tokenPlans || [];
      if (tps.length) {
        parts.push('<div style="margin:10px 0 2px" class="muted">Token Plan 套餐</div>');
        for (const p of tps) {
          parts.push(`<div class="batch-row"><span class="batch-label">${esc(p.name)}</span><span class="batch-amt">${fmtNum(p.remainAmount)}</span><span class="batch-exp ${p.expireMs && p.expireMs - Date.now() < 3 * 86400000 ? 'soon' : ''}">${esc(fmtExpire(p.expireMs))}</span></div>`);
        }
      }
      // 量包
      const cr = st.credits;
      if (cr && cr.packs && cr.packs.length) {
        parts.push('<div style="margin:10px 0 2px" class="muted">免费量包</div>');
        for (const p of cr.packs) {
          if (p.balance <= 0) continue;
          parts.push(`<div class="batch-row"><span class="batch-label">${esc(p.model)}</span><span class="batch-amt">${fmtNum(p.balance)}</span><span class="batch-exp ${p.expireMs && p.expireMs - Date.now() < 3 * 86400000 ? 'soon' : ''}">${esc(fmtExpire(p.expireMs))}</span></div>`);
        }
        parts.push(`<div class="hint-row">合计可用 Tokens：${fmtNum(cr.totalBalance)}</div>`);
      }
      // 签到按钮
      if (g.checkinSupported) {
        parts.push(`<div class="checkin-row"><button class="btn" data-checkin="scnet">${badgeOf(g.checkin.state, g.checkin.label).includes('done') ? '重新核对' : '立即领取'}</button></div>`);
      }
    }
  }

  // Mass 专属
  if (g.key === 'mass') {
    const ms = g.massState || {};
    if (!ms.bound && !(ms.plans || []).length) {
      parts.push('<div class="empty">未绑定，请到「账号」页粘贴控制台 Cookie</div>');
    } else {
      if (ms.sessionError) parts.push(`<div class="group-error">${esc(ms.sessionError)}</div>`);
      for (const p of ms.plans || []) {
        if (!p.usable) continue;
        parts.push(`<div class="batch-row"><span class="batch-label">${esc(p.name)}</span><span class="batch-amt">${fmtNum(p.remainAmount)}</span><span class="batch-exp ${p.expireMs && p.expireMs - Date.now() < 3 * 86400000 ? 'soon' : ''}">${esc(fmtExpire(p.expireMs))}</span></div>`);
      }
      if (ms.totalRemaining) parts.push(`<div class="hint-row">可用合计：${fmtNum(ms.totalRemaining)} Credits</div>`);
    }
  }

  // 订阅类账号
  for (const a of g.accounts || []) {
    parts.push('<div class="acc-row">');
    parts.push(`<div style="min-width:0"><div class="acc-user">${esc(a.user || '账号')}</div>`);
    if (a.plan) parts.push(`<div class="acc-sub">${esc(a.plan)}</div>`);
    parts.push('</div>');
    if (g.checkinSupported) parts.push(badgeOf(a.checkin && a.checkin.state, a.checkin && a.checkin.label));
    parts.push(`<div class="acc-remain">${fmtNum(a.remainTotal)}</div>`);
    parts.push('</div>');
    if (a.checkin && a.checkin.text && a.checkin.state !== 'done') {
      parts.push(`<div class="state-note">${esc(a.checkin.text)}</div>`);
    }
    if (a.quotaError) parts.push(`<div class="group-error">${esc(a.quotaError)}</div>`);
    for (const it of a.items || []) {
      parts.push(`<div class="batch-row"><span class="batch-label">${esc(it.label)}${it.account ? ' · ' + esc(it.account) : ''}</span><span class="batch-amt">${fmtNum(it.remain)}</span><span class="batch-exp ${it.expireMs && it.expireMs - Date.now() < 3 * 86400000 ? 'soon' : ''}">${esc(fmtExpire(it.expireMs))}</span></div>`);
    }
  }

  // 签到按钮（订阅类）
  if (g.checkinSupported && (g.key === 'workbuddy' || g.key === 'workbuddy-ai')) {
    parts.push(`<div class="checkin-row"><button class="btn" data-checkin="${esc(g.key)}">签到 / 核对</button></div>`);
  }

  body.innerHTML = parts.join('');
  $$('[data-checkin]', body).forEach(btn => {
    btn.addEventListener('click', async () => {
      btn.classList.add('is-loading');
      btn.textContent = '执行中…';
      try {
        const r = await Bridge.call('runCheckin', btn.dataset.checkin);
        const results = (r && r.results) || [];
        const okCnt = results.filter(x => x.ok).length;
        if (results.length) {
          const first = results[0];
          toast(first.message || (okCnt ? '签到完成' : '已执行，详情见卡片'), !first.ok && first.outcome !== 'inactive');
        }
        await doRefresh(true);
      } catch (e) {
        toast(String(e.message || e), true);
        btn.classList.remove('is-loading');
        btn.textContent = '签到 / 核对';
      }
    });
  });
}

// ---------- 刷新 ----------
let refreshing = false;
async function doRefresh(force) {
  if (refreshing) return;
  refreshing = true;
  const btn = $('#btn-refresh');
  btn.classList.add('loading');
  try {
    const r = await Bridge.call('refresh', force ? '1' : '0');
    if (r && r.snapshot) {
      lastSnap = r.snapshot;
      renderBoard();
    }
  } catch (e) {
    toast('刷新失败：' + String(e.message || e), true);
  } finally {
    refreshing = false;
    btn.classList.remove('loading');
  }
}
$('#btn-refresh').addEventListener('click', () => doRefresh(true));

// ---------- 账号页 ----------
let curPlat = 'workbuddy';

const PLAT_FIELDS = {
  'workbuddy': { label: 'Access Token', uid: true, refresh: true, ph: '粘贴 WorkBuddy Access Token（JWT）' },
  'workbuddy-ai': { label: 'Access Token', uid: true, refresh: true, ph: '粘贴 WorkBuddy AI Access Token' },
  'qwenwork': { label: 'QwenWork Token', uid: false, refresh: false, ph: '粘贴 QwenWork Token（或使用上方官方授权）' },
  'doubao-work': { label: '豆包 Cookie', uid: false, refresh: false, ph: '粘贴包含 sessionid 的完整 Cookie' },
  'scnet': { label: 'SCNet Cookie / Token', uid: false, refresh: false, ph: '粘贴 Cookie（Token=xxx; jsessionid=xxx）或单 Token 值' },
  'mass': { label: '蚂蚁控制台 Cookie', uid: false, refresh: false, ph: '粘贴 maas.antdigital.com 的完整 Cookie' },
};

const PLAT_META = {
  'workbuddy': ['WB', 'WorkBuddy（国内版）'],
  'workbuddy-ai': ['WAI', 'WorkBuddy AI（国际版）'],
  'qwenwork': ['QW', 'QwenWork（千问办公）'],
  'doubao-work': ['豆', '豆包工作'],
  'scnet': ['超', '国家超算 SCNet'],
  'mass': ['蚂', '蚂蚁 Mass'],
};

/** 给平台选择 chips 注入小图标（一次性）。 */
function decoratePlatChips() {
  $$('#plat-pick .plat-chip').forEach(chip => {
    if (chip.dataset.decorated) return;
    chip.dataset.decorated = '1';
    const plat = chip.dataset.plat;
    const meta = PLAT_META[plat] || [plat.toUpperCase(), plat];
    chip.innerHTML = '<span class="plat-chip-icon">' + platIconHtml(plat, meta[0]) + '</span>' + esc(meta[1].replace(/（.*?）/, ''));
  });
}

function updatePlatUI() {
  const f = PLAT_FIELDS[curPlat];
  $('#lbl-input').textContent = f.label;
  $('#inp-token').placeholder = f.ph;
  $('#lbl-uid').style.display = f.uid ? '' : 'none';
  $('#inp-uid').style.display = f.uid ? '' : 'none';
  $('#row-refresh').style.display = f.refresh ? '' : 'none';
  $('#login-qw').style.display = curPlat === 'qwenwork' ? '' : 'none';
  // 手动输入对 qwenwork 也可用（粘贴 token）
}

$$('#plat-pick .plat-chip').forEach(chip => {
  chip.addEventListener('click', () => {
    $$('#plat-pick .plat-chip').forEach(c => c.classList.remove('active'));
    chip.classList.add('active');
    curPlat = chip.dataset.plat;
    updatePlatUI();
  });
});

async function renderAccounts() {
  try {
    const r = await Bridge.call('listAccounts', 'all');
    const box = $('#accounts-list');
    box.innerHTML = '';
    const byPlat = {};
    for (const a of r.accounts || []) {
      (byPlat[a.platform] = byPlat[a.platform] || []).push(a);
    }
    let n = 0;
    for (const [plat, accs] of Object.entries(byPlat)) {
      const meta = PLAT_META[plat] || [plat.toUpperCase(), plat];
      for (const a of accs) {
        n++;
        const card = document.createElement('div');
        card.className = 'card acc-card';
        let tail = '';
        const av = a.authView || {};
        if (av.accessTail) tail = `Token ···${esc(av.accessTail)}`;
        else if (av.tokenTail) tail = `Token ···${esc(av.tokenTail)}`;
        else if (av.cookieTail) tail = `Cookie ···${esc(av.cookieTail)}`;
        card.innerHTML = `
          <div class="acc-head">
            <div class="acc-icon acc-icon-svg">${platIconHtml(plat, meta[0])}</div>
            <div style="min-width:0">
              <div class="acc-name">${esc(a.label || meta[1])}</div>
              <div class="acc-tail">${esc(meta[1])}${tail ? ' · ' + tail : ''}</div>
            </div>
            <button class="acc-del" data-plat="${esc(plat)}" data-id="${esc(a.id)}">删除</button>
          </div>`;
        box.appendChild(card);
      }
    }
    // SCNet / Mass 单会话
    if (r.scnet && r.scnet.token) {
      n++;
      const card = document.createElement('div');
      card.className = 'card acc-card';
      card.innerHTML = `
        <div class="acc-head">
          <div class="acc-icon acc-icon-svg">${platIconHtml('scnet', '超')}</div>
          <div style="min-width:0">
            <div class="acc-name">${esc(r.scnet.userName || 'SCNet 会话')}</div>
            <div class="acc-tail">国家超算 SCNet${r.scnet.mobile ? ' · ' + esc(r.scnet.mobile) : ''}</div>
          </div>
          <button class="acc-del" data-plat="scnet" data-id="scnet">删除</button>
        </div>`;
      box.appendChild(card);
    }
    if (r.mass && r.mass.bound) {
      n++;
      const card = document.createElement('div');
      card.className = 'card acc-card';
      card.innerHTML = `
        <div class="acc-head">
          <div class="acc-icon acc-icon-svg">${platIconHtml('mass', '蚂')}</div>
          <div style="min-width:0">
            <div class="acc-name">蚂蚁 Mass 会话</div>
            <div class="acc-tail">maas.antdigital.com${r.mass.cookieTail ? ' · ···' + esc(r.mass.cookieTail) : ''}</div>
          </div>
          <button class="acc-del" data-plat="mass" data-id="mass">删除</button>
        </div>`;
      box.appendChild(card);
    }
    if (!n) {
      box.innerHTML = '<div class="empty-accts">尚未添加任何账号。<br>在下方选择平台并粘贴对应凭证完成绑定。</div>';
    }
    $$('.acc-del', box).forEach(btn => {
      btn.addEventListener('click', async () => {
        if (!confirm('确定删除该账号凭证？')) return;
        await Bridge.call('removeAccount', btn.dataset.plat, btn.dataset.id);
        toast('已删除');
        renderAccounts();
        doRefresh(true);
      });
    });
  } catch (e) {
    toast('读取账号失败：' + String(e.message || e), true);
  }
}

$('#btn-login').addEventListener('click', async () => {
  const btn = $('#btn-login');
  const val = $('#inp-token').value.trim();
  const uid = $('#inp-uid').value.trim();
  const refresh = $('#inp-refresh').value.trim();
  if (!val) { toast('请先粘贴凭证', true); return; }
  btn.disabled = true;
  btn.textContent = '验证中…';
  try {
    const payload = { };
    if (curPlat === 'workbuddy' || curPlat === 'workbuddy-ai') {
      payload.access = val;
      if (uid) payload.uid = uid;
      if (refresh) payload.refresh = refresh;
    } else if (curPlat === 'qwenwork') {
      payload.deviceToken = val;
    } else if (curPlat === 'doubao-work') {
      payload.cookie = val;
    } else {
      payload.cookie = val;
    }
    const r = await Bridge.call('login', curPlat, JSON.stringify(payload));
    if (r && r.ok) {
      toast('绑定成功：' + (r.accountLabel || r.data && r.data.accountLabel || '账号'));
      $('#inp-token').value = '';
      $('#inp-uid').value = '';
      $('#inp-refresh').value = '';
      renderAccounts();
      doRefresh(true);
    } else {
      toast(String((r && r.error) || '绑定失败'), true);
    }
  } catch (e) {
    toast(String(e.message || e), true);
  } finally {
    btn.disabled = false;
    btn.textContent = '验证并绑定';
  }
});

// QwenWork 设备码授权
let qwNonce = '';
$('#btn-qw-start').addEventListener('click', async () => {
  try {
    const r = await Bridge.call('getLoginUrl', 'qwenwork');
    const d = r && r.data;
    if (d && d.url) {
      qwNonce = d.nonce;
      $('#qw-state').textContent = '已打开授权页，完成后回到这里点击「检查授权结果」';
      // 在 WebView 内直接跳转（完成后手动返回）
      location.href = d.url;
    } else {
      toast(String((r && r.error) || '无法发起授权'), true);
    }
  } catch (e) {
    toast(String(e.message || e), true);
  }
});

$('#btn-qw-poll').addEventListener('click', async () => {
  if (!qwNonce) { toast('请先点击「打开官方授权页」', true); return; }
  const btn = $('#btn-qw-poll');
  btn.disabled = true;
  btn.textContent = '检查中…';
  try {
    const r = await Bridge.call('pollQwenLogin', qwNonce);
    if (r && r.ok && !r.pending) {
      toast('绑定成功：' + (r.accountLabel || r.data && r.data.accountLabel || '账号'));
      qwNonce = '';
      $('#qw-state').textContent = '授权完成';
      renderAccounts();
      doRefresh(true);
    } else if (r && r.pending) {
      toast('尚未完成授权，请在授权页确认后重试');
    } else {
      toast(String((r && r.error) || '授权检查失败'), true);
    }
  } catch (e) {
    toast(String(e.message || e), true);
  } finally {
    btn.disabled = false;
    btn.textContent = '检查授权结果';
  }
});

// ---------- 凭证扫码导入（电脑端「同步到手机」） ----------
let scanStream = null, scanRAF = 0, scanCancel = false;
let scanTrack = null, scanTorchOn = false;

function credState(msg, isErr) {
  const el = $('#cred-import-state');
  if (el) { el.textContent = msg || ''; el.style.color = isErr ? 'var(--err, #f87171)' : 'var(--ok, #34d399)'; }
}

async function doCredImport(qrText) {
  credState('正在连接电脑并导入凭证…');
  try {
    const r = await Bridge.call('importCredQr', qrText);
    if (r && r.ok) {
      credState('✓ 已导入：' + (r.data || r.summary || '完成'));
      toast('凭证同步成功：' + (r.data || ''), false);
      renderAccounts();
      doRefresh(true);
    } else {
      credState(String((r && r.error) || '导入失败'), true);
      toast(String((r && r.error) || '导入失败'), true);
    }
  } catch (e) {
    credState('导入失败：' + String(e.message || e), true);
    toast('导入失败：' + String(e.message || e), true);
  }
}

async function ensureCamera() {
  try {
    const s = await Bridge.call('cameraStatus');
    if (s && s.data && s.data.granted) return true;
    await Bridge.call('requestCamera');
    // 用户作答后短暂等待再查询
    for (let i = 0; i < 10; i++) {
      await new Promise(res => setTimeout(res, 300));
      const s2 = await Bridge.call('cameraStatus');
      if (s2 && s2.data && s2.data.granted) return true;
    }
    return false;
  } catch (e) {
    return false;
  }
}

function stopScan() {
  scanCancel = true;
  cancelAnimationFrame(scanRAF);
  scanTrack = null;
  scanTorchOn = false;
  if (scanStream) { scanStream.getTracks().forEach(t => t.stop()); scanStream = null; }
  const v = $('#scan-video');
  if (v) v.srcObject = null;
  $('#scan-box').style.display = 'none';
}

async function startScan() {
  $('#scan-box').style.display = 'flex';
  $('#scan-hint').textContent = '正在检查相机权限…';
  const granted = await ensureCamera();
  if (!granted) {
    stopScan();
    credState('摄像头权限被拒绝：请在系统设置中允许本 App 使用相机后重试', true);
    return;
  }
  try {
    // 优先后置摄像头；能力受限的设备自动降级（SystemWebView 模拟器/平板可能无 environment 标签）
    let stream = null, usedFallback = false;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
    } catch (e1) {
      usedFallback = true;
      stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    }
    scanStream = stream;
    const video = $('#scan-video');
    video.srcObject = stream;
    video.setAttribute('playsinline', '');
    video.setAttribute('autoplay', '');
    try { scanTrack = stream.getVideoTracks()[0] || null; } catch (ignored) { scanTrack = null; }
    try { await video.play(); } catch (e) {
      // 个别 WebView 需用户手势后 play()；等待一帧后重试一次
      await new Promise(res => setTimeout(res, 250));
      try { await video.play(); } catch (ignored) {}
    }
    if (usedFallback) {
      $('#scan-hint').textContent = '未找到后置摄像头，已使用可用摄像头';
    } else {
      $('#scan-hint').textContent = '对准电脑端「同步到手机」二维码（保持 15~30cm）';
    }
    scanCancel = false;
    tickScan();
  } catch (e) {
    stopScan();
    credState('摄像头不可用：' + (e.name === 'NotAllowedError' ? '请在系统设置中允许本 App 使用相机' : (e.message || e.name)), true);
  }
}

/** 把视频当前帧绘制到画布；mode: full=全帧缩放到 ≤maxW，crop=中央正方形原分辨率裁剪。 */
function drawFrame(ctx, video, canvas, mode, maxW) {
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || !vh) return null;
  if (mode === 'crop') {
    const side = Math.min(vw, vh);
    const sx = (vw - side) / 2, sy = (vh - side) / 2;
    canvas.width = side; canvas.height = side;
    ctx.drawImage(video, sx, sy, side, side, 0, 0, side, side);
  } else {
    const w = Math.min(maxW, vw);
    const h = Math.round(vh / vw * w);
    canvas.width = w; canvas.height = h;
    ctx.drawImage(video, 0, 0, w, h);
  }
  return ctx.getImageData(0, 0, canvas.width, canvas.height);
}

function tickScan() {
  const video = $('#scan-video');
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  let frames = 0, stage = 0, lastStageAt = Date.now();
  const hintEl = $('#scan-hint');
  const loop = () => {
    if (scanCancel) return;
    const now = Date.now();
    // 每 4 秒推进一个识别阶段，并在提示区反映当前策略
    if (now - lastStageAt > 4000) { stage = (stage + 1) % 4; lastStageAt = now; }
    if (video.readyState >= video.HAVE_ENOUGH_DATA && frames++ % 2 === 0) {
      // 阶段：0 全帧 1024 / 1 中央裁剪原分辨率 / 2 全帧 640 / 3 全帧 1280（远距离小码）
      const strategies = [
        () => drawFrame(ctx, video, canvas, 'full', 1024),
        () => drawFrame(ctx, video, canvas, 'crop', 0),
        () => drawFrame(ctx, video, canvas, 'full', 640),
        () => drawFrame(ctx, video, canvas, 'full', 1280),
      ];
      try {
        for (const s of strategies) {
          const img = s();
          if (!img) continue;
          const code = window.jsQR(img.data, img.width, img.height, {
            inversionAttempts: stage % 2 === 0 ? 'attemptBoth' : 'dontInvert',
          });
          if (code && code.data && code.data.startsWith('MODELBOARD-EXPORT|')) {
            stopScan();
            doCredImport(code.data);
            return;
          }
        }
        if (hintEl && stage === 1 && now - lastStageAt < 1500) {
          hintEl.textContent = '将二维码完整置于取景框中央（15~30cm）';
        } else if (hintEl && stage === 3 && now - lastStageAt < 1500) {
          hintEl.textContent = '仍未识别：请拉近距离或点击屏幕调亮二维码后重试';
        }
      } catch (ignored) {}
    }
    scanRAF = requestAnimationFrame(loop);
  };
  scanRAF = requestAnimationFrame(loop);
}

$('#btn-cred-scan').addEventListener('click', startScan);
$('#btn-scan-cancel').addEventListener('click', stopScan);
$('#btn-cred-paste').addEventListener('click', async () => {
  const v = $('#inp-cred-paste').value.trim();
  if (!v) { toast('请先粘贴同步密文', true); return; }
  if (!v.startsWith('MODELBOARD-EXPORT|')) {
    toast('密文格式不对：应为 MODELBOARD-EXPORT|1|… 开头', true);
    return;
  }
  await doCredImport(v);
});

// ---------- 检查更新（GitHub Releases） ----------
let updateDownloading = false;

function updShow(row, title, sub, showBtn, btnText) {
  $('#upd-result-row').style.display = row ? '' : 'none';
  if (!row) return;
  $('#upd-result-title').textContent = title || '';
  $('#upd-result-sub').textContent = sub || '';
  const btn = $('#btn-do-update');
  btn.style.display = showBtn ? '' : 'none';
  if (btnText) btn.textContent = btnText;
}

async function pollDownloadDone() {
  updateDownloading = true;
  const btn = $('#btn-do-update');
  for (let i = 0; i < 600; i++) { // 最长等 5 分钟
    await new Promise(r => setTimeout(r, 500));
    try {
      const r = await Bridge.call('updateDownloadStatus');
      const st = r && r.data && r.data.status;
      if (st === 'done') {
        updateDownloading = false;
        btn.textContent = '安装更新';
        updShow(true, '下载完成', '点击「安装更新」开始安装（系统可能询问是否允许安装）', true, '安装更新');
        return;
      }
      if (st === 'failed' || st === 'none') {
        updateDownloading = false;
        updShow(true, '下载失败', '网络中断或存储不可用，请重试', true, '重新下载');
        return;
      }
      if (i % 4 === 0) btn.textContent = '下载中…';
    } catch (e) { /* 忽略轮询错误 */ }
  }
  updateDownloading = false;
  updShow(true, '下载超时', '请重新下载', true, '重新下载');
}

async function doCheckUpdate(silent) {
  const btn = $('#btn-check-update');
  if (!silent) {
    btn.disabled = true;
    btn.textContent = '检查中…';
  }
  try {
    const r = await Bridge.call('checkUpdate');
    if (r && r.ok) {
      if (r.hasUpdate) {
        const size = r.apkSize ? `（${(r.apkSize / 1024 / 1024).toFixed(1)} MB）` : '';
        updShow(true, `发现新版本 ${r.latest}`, `当前 ${r.current} · 点击下载${size}，下载完成后安装`, true, '下载并安装');
        if (silent) toast(`发现新版本 ${r.latest}，可在设置页更新`);
      } else {
        updShow(true, '已是最新版本', `当前 ${r.current} 就是最新发布版`, false);
        if (!silent) toast('已是最新版本');
      }
    } else {
      updShow(true, '检查失败', String((r && r.error) || '网络不可用'), false);
      if (!silent) toast(String((r && r.error) || '检查失败'), true);
    }
  } catch (e) {
    if (!silent) toast('检查更新失败：' + String(e.message || e), true);
  } finally {
    if (!silent) {
      btn.disabled = false;
      btn.textContent = '检查更新';
    }
  }
}

$('#btn-check-update').addEventListener('click', () => doCheckUpdate(false));

$('#btn-do-update').addEventListener('click', async () => {
  const btn = $('#btn-do-update');
  if (updateDownloading) return;
  if (btn.textContent.startsWith('安装更新')) {
    btn.disabled = true;
    try {
      const r = await Bridge.call('installUpdate');
      if (r && r.ok && r.data && r.data.needPermission) {
        toast('请在接下来的页面允许「安装未知应用」，返回后重试', true, 6000);
        updShow(true, '需要安装授权', '已跳转授权页：允许「来自此来源的应用」后返回，再点「安装更新」', true, '安装更新');
      } else if (r && r.ok) {
        toast('已发起安装');
      } else {
        toast(String((r && r.error) || '安装失败'), true);
      }
    } catch (e) {
      toast('安装失败：' + String(e.message || e), true);
    } finally {
      btn.disabled = false;
    }
    return;
  }
  // 开始下载
  btn.disabled = true;
  btn.textContent = '准备下载…';
  try {
    const r = await Bridge.call('downloadUpdate');
    if (r && r.ok) {
      btn.disabled = false;
      btn.textContent = '下载中…';
      updShow(true, `正在下载 ${r.data.latest}`, '可在系统通知栏查看进度', true, '下载中…');
      pollDownloadDone();
    } else {
      toast(String((r && r.error) || '下载失败'), true);
      btn.disabled = false;
      btn.textContent = '下载并安装';
    }
  } catch (e) {
    toast('下载失败：' + String(e.message || e), true);
    btn.disabled = false;
    btn.textContent = '下载并安装';
  }
});

// ---------- 设置页 ----------
async function renderSettings() {
  try {
    const r = await Bridge.call('getSettings');
    if (r && r.data && r.data.time) $('#set-time').value = r.data.time;
    const n = await Bridge.call('getNextRun');
    if (n && n.data && n.data.nextRunAt) {
      const d = new Date(n.data.nextRunAt);
      $('#set-next').textContent = `${d.getMonth() + 1}月${d.getDate()}日 ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
    }
    const v = await Bridge.call('getAppVersion');
    if (v && v.data && v.data.versionName) {
      $('#upd-current').textContent = `积分看板独立版 v${v.data.versionName}`;
    }
  } catch (e) { /* 静默 */ }
}

$('#set-time').addEventListener('change', async () => {
  const v = $('#set-time').value;
  if (!v) return;
  try {
    await Bridge.call('setCheckinTime', v);
    toast('签到时间已更新');
    renderSettings();
  } catch (e) {
    toast(String(e.message || e), true);
  }
});

$('#btn-run-now').addEventListener('click', async () => {
  const btn = $('#btn-run-now');
  btn.disabled = true;
  btn.textContent = '执行中…';
  try {
    const r = await Bridge.call('runCheckin', 'all');
    const results = (r && r.results) || [];
    if (results.length) {
      const fails = results.filter(x => !x.ok && x.outcome !== 'inactive');
      toast(fails.length ? `完成，${fails.length} 项失败` : '全部签到流程已执行');
    } else {
      toast('没有待执行的渠道（请先绑定账号）');
    }
    switchView('view-board');
    doRefresh(true);
  } catch (e) {
    toast(String(e.message || e), true);
  } finally {
    btn.disabled = false;
    btn.textContent = '立即执行';
  }
});

// ---------- 启动 ----------
(async function init() {
  updatePlatUI();
  decoratePlatChips();
  try {
    const r = await Bridge.call('getSnapshot');
    if (r && r.summary) {
      lastSnap = r;
      renderBoard();
    } else {
      renderBoard(); // 显示加载占位
    }
  } catch (e) { renderBoard(); /* 引擎尚未就绪，等推送 */ }
  // 页面可见时轻刷新
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !lastSnap) doRefresh(false);
  });
  // 启动静默检查更新（延迟 3s，避免与首屏快照抢网络；有更新才提示）
  setTimeout(() => doCheckUpdate(true), 3000);
})();
