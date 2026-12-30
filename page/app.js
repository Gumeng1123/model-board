// Magpie 侧栏沙盒页面：读取 data.js 快照，用 magpie.options.set 提交请求并接收回执。
(function () {
  const app = document.getElementById('app');
  const genTime = document.getElementById('gen-time');
  const toasts = document.getElementById('toasts');
  let lastData = window.MODEL_BOARD || null;
  let busySending = false;
  let lastReqId = null;

  function toast(msg, isError, durationMs = 5000) {
    const el = document.createElement('div');
    el.className = 'toast' + (isError ? ' error' : '');
    el.setAttribute('role', isError ? 'alert' : 'status');
    el.textContent = msg;
    toasts.appendChild(el);
    setTimeout(() => el.remove(), durationMs);
  }

  function paint() {
    if (!lastData) return;
    lastData.pageReceipt = lastData.pageReceipt && lastData.pageReceipt.id === lastReqId ? lastData.pageReceipt : null;
    window.MODEL_BOARD = lastData;
    window.BoardRender.renderDashboard(lastData, app);
    if (lastData.generated) genTime.textContent = ' · 更新于 ' + window.BoardRender.fmtDateTime(Date.parse(lastData.generated));
  }

  function reloadSnapshot(done) {
    const before = window.MODEL_BOARD;
    const s = document.createElement('script');
    s.src = 'data.js?t=' + Date.now();
    let finished = false;
    const finish = ok => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      s.remove();
      if (ok && window.MODEL_BOARD && window.MODEL_BOARD !== before) lastData = window.MODEL_BOARD;
      paint();
      done && done(ok);
    };
    const timer = setTimeout(() => finish(false), 6000);
    s.onload = () => finish(Boolean(window.MODEL_BOARD));
    s.onerror = () => finish(false);
    document.head.appendChild(s);
  }

  async function sendRequest(payload) {
    if (busySending) { toast('上一个请求正在提交，请稍候'); return; }
    if (!window.magpie || !magpie.options) { toast('当前不在 Magpie 页面环境中', true); return; }
    busySending = true;
    try {
      const id = 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      lastReqId = id;
      window.__LAST_REQ_ID = id;
      const saved = (await magpie.options.get()) || {};
      const next = { ...saved, request: { ...payload, id, at: Date.now() } };
      await magpie.options.set(next);
      const isDoubaoClient = payload.action === 'checkin' && payload.target === 'doubao-work';
      toast(payload.action === 'checkin' ? (isDoubaoClient ? '正在拉起本地豆包客户端，请稍候…' : '已提交签到请求，后台正在执行接口签到…') : '已提交请求');
      // 侧栏通过 options 触发宿主重新加载插件并转发给后台，轮询 data.js 观察回执与快照
      let tries = 0;
      const timer = setInterval(() => {
        tries++;
        reloadSnapshot(() => {
          const r = window.MODEL_BOARD?.pageReceipt;
          if (r && r.id === id) {
            clearInterval(timer);
            toast(r.message || (r.ok ? '已完成' : '处理失败'), !r.ok, isDoubaoClient ? (r.ok ? 9000 : 12000) : 5000);
          }
        });
        if (tries >= 30) clearInterval(timer);
      }, 2500);
    } catch (e) {
      toast('提交失败：' + (e?.message || e), true);
    } finally {
      busySending = false;
    }
  }

  document.addEventListener('click', e => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    if (action === 'checkin') sendRequest({ action: 'checkin', target: btn.dataset.target || 'all' });
    else if (action === 'refresh') { reloadSnapshot(ok => toast(ok ? '快照已刷新' : '暂时读不到新快照')); sendRequest({ action: 'refresh' }); }
    else if (action === 'open-panel') sendRequest({ action: 'open-panel' });
    else if (action === 'open-external') sendRequest({ action: 'open-url', url: btn.dataset.url || '' });
    else if (action === 'dismiss-banner') { window.__LAST_REQ_ID = null; paint(); }
    else if (action === 'bind-scnet' || action === 'unbind-scnet' || action === 'bind-mass' || action === 'open-mass-bind' || action === 'open-mass-cookie' || action === 'unbind-mass') {
      sendRequest({ action: 'open-panel' });
    }
    else if (action === 'platform-login') {
      sendRequest({ action: 'platform-login', platform: btn.dataset.platform || 'workbuddy' });
    }
  });

  // 初始加载 + 周期重读 data.js（后台每 15 秒~数分钟更新快照）
  reloadSnapshot();
  setInterval(() => reloadSnapshot(), 15000);
})();
