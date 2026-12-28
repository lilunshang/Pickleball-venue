/**
 * venue/app.js — 場主 LIFF 頁面　v3.23（2026/11/25：應交與交付的每天應交可以展開，看每一場的活動、地點、時段、錢的組成；預設只展開最近一天）；v3.9（2026/11/12：應交／交付 — 收班回報改成確認手上的錢與應交相符，我的資料加「應交與交付」（當月收的錢全部繳回公司並記錄，場主費另外照付、不互抵，?page=profile&sec=due）；收班回報加「還沒收款」清單、名單外收入（匹客城／IG／其他：人數→應收、填實收）、臨時租拍；應交＝現金＋匹客城）；v3.7（2026/11/10：我的資料加「可排時間」— 可以安排的據點、每週時段、不可排日期，和教練 OA 共用；?page=profile&sec=avail 直接打開）；v3.5（2026/11/8：我的資料加「匯款帳戶」，可自己登錄／修改；?page=profile&sec=bank 直接打開）；v3.1（2026/11/1：我的排班改成整個月的月曆，可依地區、據點篩選；cal.js）；v2.5（2026/10/21：顯示付款人、同一付款人一起收款）；v2.4（比分在逾時／系統忙碌時保留重送）
 * v2.3（2026/10/19：開頁更快；含 v2.2 讀取優化、v2.1 我已到場定位）
 * v2.3：LINE 登入（liff.init）完成前就先顯示上次的畫面；切回 LINE 時立刻更新；排班頁預先載入今天的名單
 * v2.2：開頁一次 init、先顯示上次的資料再更新、30 秒輪詢只比對簽章、比分與簽到先更新畫面
 * 頁面：shifts 我的排班／checkin 今日球敘（點名・輪轉・比分・積分）／report 收班回報／profile 我的資料
 * 網址：https://liff.line.me/{LIFF_ID}?page=checkin（可加 &shift=排班ID&tab=score）
 */
(function () {
  'use strict';

  const { esc, toast, money } = LiffKit;
  const CFG = window.APP_CONFIG || {};
  const PAGES = ['shifts', 'checkin', 'report', 'profile'];
  const TABS = [
    ['roll', '點名'],
    ['rotation', '輪轉'],
    ['score', '比分'],
    ['rank', '積分'],
  ];
  const POLL_MS = 30000;
  const FLUSH_MS = 15000;
  const QUEUE_KEY = 'venue.pendingScores.v1';
  const SNAP_KEY = 'venue.snapshot.v2';   // 上次的 me、排班、名單（開頁先顯示）
  const FULL_EVERY = 5;                    // 輪詢每 5 次（約 2.5 分鐘）抓一次完整名單（含收款變化）

  const state = {
    me: null, page: 'shifts', tab: 'roll', shiftId: '', roster: null, court: '',
    pollTimer: null, flushTimer: null, busy: false, flushing: false,
    shifts: null, stale: false, pollCount: 0,
    rosterOld: {}, // v3.45：從快照來、還沒向伺服器更新過的名單
    rosters: {}, grpSel: {}, grpOpen: {}, // v3.44：同時段各球面的名單、排班頁選中的球面、活動卡收合
    shiftMonth: '', monthShifts: {}, cal: { region: '', venue: '', day: '' }, // v3.1：月曆
  };
  const app = document.getElementById('app');
  const modal = document.getElementById('modal');
  const tabs = document.getElementById('tabs');

  // v3.14：開啟計時 — 手機端各段花多久（從網頁開始載入算起，毫秒），開完頁後在背景回報一次（不擋畫面）
  //   伺服器回傳 perf＝1 才回報（指令碼屬性 PERF_LOG＝off 可關閉）；超過 2.5 秒的其他請求也回報來回時間
  const APP_VER = '3.53';
  const PERF = { t: {}, srv: {}, first: '', tok: 0, hop: 0 };
  function pmark(k) { try { if (!(k in PERF.t)) PERF.t[k] = Math.round(performance.now()); } catch (e) { /* 計時失敗不影響功能 */ } }
  function perfSend(item, x) {
    try {
      const idToken = LiffKit.token();
      if (!LiffKit.meta.perf || !idToken) return;
      const c = navigator.connection || {};
      const ua = navigator.userAgent || '';
      const body = Object.assign({ action: 'perf', idToken: idToken, v: APP_VER, item: item, net: c.effectiveType || '',
        dev: /iPhone|iPad|iPod/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : '其他' }, x || {});
      setTimeout(function () {
        fetch(CFG.GAS_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(body), keepalive: true }).catch(function () {});
      }, 1200);
    } catch (e) { /* 回報失敗不影響功能 */ }
  }
  const PERF_ACT_MS = 2500;
  // v3.53（12/28 Imperfect：冪等性）：寫入動作每次送出帶一個請求編號。逾時或斷線時不知道伺服器做完沒有 →
  //   記住編號，再按一次「一模一樣的送出」（或比分佇列重送）帶同一個編號，伺服器認得、不會記兩次（10 分鐘內；有明確回應就忘掉）
  const READ_ACTIONS = ['init', 'poll', 'quick', 'me', 'myShifts', 'roster', 'bankGet', 'availGet', 'dueGet'];
  const SID = { m: {}, KEEP: 600000, UNSURE: ['TIMEOUT', 'NETWORK', 'BAD_RESPONSE'] };
  const sidNew = () => (window.crypto && crypto.randomUUID ? crypto.randomUUID() : 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 12) + Math.random().toString(36).slice(2, 12)).replace(/-/g, '');
  const api = async (action, data) => {
    const t0 = performance.now();
    const write = READ_ACTIONS.indexOf(action) < 0;
    let k = '';
    let sid = '';
    if (write) {
      k = action + '|' + JSON.stringify(data || {});
      const kept = SID.m[k];
      sid = kept && Date.now() - kept.at < SID.KEEP ? kept.sid : sidNew();
    }
    let r;
    try {
      r = await LiffKit.call(CFG.GAS_URL, action, data, sid);
    } catch (e) {
      if (write) {
        if (SID.UNSURE.indexOf(e.code) >= 0) {
          SID.m[k] = { sid: sid, at: Date.now() };
          e.message = '連線不穩定，這次可能已經完成。請再按一次同樣的送出，系統不會重複記錄。';
        } else if (e.code !== 'BUSY') delete SID.m[k]; // 忙碌中：上一次可能還在寫 → 編號留著
        if (e.code === 'REPLAY') setTimeout(function () { location.reload(); }, 1500); // 做過了但結果太大沒留 → 重新載入看最新資料
      }
      throw e;
    }
    if (write) delete SID.m[k];
    const ms = Math.round(performance.now() - t0);
    if (action !== 'init' && ms >= PERF_ACT_MS) perfSend('act:' + action, { back: ms, srv: LiffKit.meta.ms });
    return r;
  };

  /* ---------- 啟動 ---------- */

  async function boot() {
    try {
      const p = LiffKit.params();
      state.page = PAGES.indexOf(p.get('page')) >= 0 ? p.get('page') : 'shifts';
      state.shiftId = p.get('shift') || '';
      state.wantBank = p.get('sec') === 'bank'; // v3.5
      state.wantAvail = p.get('sec') === 'avail'; // v3.7
      state.wantDue = p.get('sec') === 'due'; // v3.9
      if (TABS.some((t) => t[0] === p.get('tab'))) state.tab = p.get('tab');
      window.addEventListener('online', flushScores);
      state.flushTimer = setInterval(flushScores, FLUSH_MS);

      // 先用上次的資料畫出畫面（標示更新中），同時向伺服器要最新資料
      const snap = loadSnap();
      if (snap && snap.me && snap.me.state === 'active') {
        state.me = snap.me;
        state.shifts = snap.shifts || null;
        if (!state.shiftId && state.page !== 'shifts' && snap.roster && snap.roster.session.date === todayStr()) state.shiftId = snap.shiftId;
        if (snap.roster && snap.shiftId === state.shiftId) state.roster = snap.roster;
        // v3.45：手機上也記著今天其他球面的名單（球面膠囊切換不用等；標成舊的，進現場頁後會在背景更新）
        Object.keys(snap.rosters || {}).forEach(function (id) {
          const r = snap.rosters[id];
          if (r && r.session && r.session.date === todayStr()) { state.rosters[id] = r; state.rosterOld[id] = true; }
        });
        setStale(true);
        showWho();
        const canShow = state.page === 'profile' || (state.page === 'shifts' && state.shifts) ||
          ((state.page === 'checkin' || state.page === 'report') && state.roster);
        if (canShow) { route(); PERF.first = '上次畫面'; pmark('paint'); }
      }
      // v3.45：公開人數檔（同一個網站上的小檔，不需要身分）→ 先把上次畫面裡的人數換成最新的
      const snapAt = snap && snap.at ? snap.at : 0;
      let initDone = false;
      fetchPub().then(function (pub) { if (!initDone && applyPub(pub, snapAt)) pmark('pub'); });

      // v2.3：上次的畫面已先顯示，這裡才等 LINE 登入
      // v3.14：上次的身分憑證還有效 → 不等 LINE 登入就先送 init（LINE 登入在背景做，完成後換上新的憑證）
      const tok = LiffKit.earlyToken();
      PERF.tok = tok ? 1 : 0;
      PERF.hop = new URLSearchParams(location.search).has('liff.state') ? 1 : 0;
      const liffP = LiffKit.init(CFG.LIFF_ID, { onSwitch: function () { try { localStorage.removeItem(SNAP_KEY); } catch (e) { /* 略過 */ } } });
      liffP.then(function () { pmark('liff'); }, function () {});
      if (!tok) await liffP;
      else liffP.catch(function () { toast('LINE 連線異常，如果按鈕沒反應請關閉後重開', 'error'); });
      pmark('send');
      // v3.45：伺服器快照 — 手機上沒有上次畫面、或上次畫面超過 30 分鐘 → 同時要一份「不讀試算表」的快照先畫，完整資料照常接著來
      if (!PERF.first || Date.now() - snapAt > QUICK_AFTER_MS) {
        api('quick').then(function (q) { if (!initDone && applyQuick(q, snapAt)) { pmark('quick'); if (PERF.first !== '上次畫面') { PERF.first = '伺服器快照'; pmark('paint'); } } }, function () { /* 沒有快照：照舊等完整資料 */ });
      }
      const init = await api('init', { page: state.page, shiftId: state.shiftId });
      initDone = true;
      pmark('init');
      PERF.srv.init = LiffKit.meta.ms;
      state.me = init.me;
      state.shifts = init.shifts || null;
      if (init.shiftId) state.shiftId = init.shiftId;
      state.roster = init.roster || (state.shiftId && init.shiftId === state.shiftId ? state.roster : null);
      if (state.shiftId && !init.roster && state.page !== 'shifts') state.shiftId = '';
      state.shiftsStale = false;
      if (state.roster) { state.rosters[state.roster.shift.shiftId] = state.roster; delete state.rosterOld[state.roster.shift.shiftId]; }
      setStale(false);
      saveSnap();
      showWho();
      route();
      // v3.14：開啟計時
      pmark('done');
      if (!PERF.first) { PERF.first = '等待'; PERF.t.paint = PERF.t.done; }
      perfSend('open:' + state.page, { first: PERF.first, tok: PERF.tok, hop: PERF.hop, t: PERF.t, srv: PERF.srv });
      flushScores();
      document.addEventListener('visibilitychange', onVisible);
    } catch (e) {
      if (state.stale) {
        // 已經顯示上次的畫面：不要整頁換成錯誤，提示即可
        toast(e.message || '無法更新，請稍後再試', 'error');
        const bar = document.querySelector('.stalebar');
        if (bar) bar.textContent = '目前顯示上次的資料（無法更新：' + (e.message || '連線問題') + '）';
      } else {
        showFatal(e);
      }
    }
  }

  /** v2.3：從背景切回 LINE 時立刻檢查一次，不必等 30 秒 */
  let lastVisibleCheck = 0;
  function onVisible() {
    if (document.visibilityState !== 'visible' || state.stale) return;
    if (Date.now() - lastVisibleCheck < 10000) return;
    lastVisibleCheck = Date.now();
    if (state.page === 'checkin' && state.roster) pollRoster(true);
  }

  /** v2.3：在排班頁時，背景先載入「今天唯一一場」的名單，點進今日球敘就不用等 */
  async function prefetchToday() {
    if (state.stale || !state.shifts) return;
    const today = state.shifts.filter((s) => s.isToday && s.editable && s.sessionStatus !== '取消');
    if (today.length !== 1) return;
    const id = today[0].shiftId;
    if (state.roster && state.roster.shift.shiftId === id) return;
    try {
      state.prefetch = { id: id, p: api('roster', { shiftId: id }) };
      const r = await state.prefetch.p;
      state.prefetch = null;
      if (!state.roster || state.page !== 'checkin') {
        state.roster = r;
        if (!state.shiftId) state.shiftId = id;
        saveSnap();
      }
    } catch (e) { state.prefetch = null; /* 背景載入失敗不影響 */ }
  }

  function showWho() {
    document.getElementById('who').textContent = '場主・' + (state.me.profile ? state.me.profile.name : state.me.lineName); // v3.46：頁首改成「場主・名字」
  }

  function todayStr() {
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  /** 顯示上次資料時：按鈕暫停使用，頂端顯示「更新中」 */
  function setStale(on) {
    state.stale = on;
    document.body.classList.toggle('stale', on);
  }

  function loadSnap() {
    try {
      return JSON.parse(localStorage.getItem(SNAP_KEY) || 'null');
    } catch (e) {
      return null;
    }
  }

  function saveSnap() {
    const base = { at: Date.now(), me: state.me, shifts: state.shifts, shiftId: state.shiftId, roster: state.roster };
    try {
      localStorage.setItem(SNAP_KEY, JSON.stringify(Object.assign({ rosters: todayRosters() }, base))); // v3.45：連今天其他球面的名單
    } catch (e) {
      try { localStorage.setItem(SNAP_KEY, JSON.stringify(base)); } catch (e2) { /* 手機不能存時略過 */ }
    }
  }

  /** v3.45：今天的各面名單（存手機用；最多 12 場，存不下時 saveSnap 會整份略過 → 退回只存目前這一場） */
  function todayRosters() {
    const out = {};
    const t = todayStr();
    Object.keys(state.rosters).filter((id) => state.rosters[id] && state.rosters[id].session && state.rosters[id].session.date === t)
      .slice(0, 12).forEach((id) => { out[id] = state.rosters[id]; });
    return out;
  }

  /* ---------- v3.45：伺服器快照、公開人數檔 ---------- */

  const QUICK_AFTER_MS = 30 * 60000;   // 手機上次畫面超過這麼久，就另外要伺服器快照
  const PUB_MAX_AGE_MS = 4 * 3600000;  // 公開人數檔超過這麼久就不用（內容沒變時伺服器每 3 小時才更新一次時間）

  function fetchPub() {
    try {
      if (typeof fetch !== 'function') return Promise.resolve(null);
      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 4000) : null;
      return fetch('pubsnap.json?t=' + Math.floor(Date.now() / 60000), { cache: 'no-store', signal: ctrl ? ctrl.signal : undefined })
        .then(function (r) { return r.ok ? r.json() : null; })
        .catch(function () { return null; })
        .then(function (j) { if (timer) clearTimeout(timer); return j; });
    } catch (e) { return Promise.resolve(null); }
  }

  /** 公開人數檔 → 換掉排班卡片上的人數（只在還顯示舊資料時；比手機上那份新才用）。回傳有沒有換 */
  function applyPub(pub, snapAt) {
    if (!pub || pub.fmt !== 1 || !Array.isArray(pub.games) || !state.stale || !state.shifts) return false;
    if (!pub.fileAt || Date.now() - pub.fileAt > PUB_MAX_AGE_MS || pub.fileAt <= snapAt) return false;
    const by = {};
    pub.games.forEach((g) => { by[g.id] = g; });
    let hit = 0;
    state.shifts.forEach((s) => {
      const g = s.sessionId && by[s.sessionId];
      if (!g || !g.count || !s.count) return;
      const keep = s.count.outside || {};
      Object.assign(s.count, g.count, { outside: Object.assign({}, keep, g.count.outside || {}) });
      // 各面人數：公開檔只在多面時才有；名稱對得上才換
      hit++;
    });
    if (hit && state.page === 'shifts' && state.stale && modal.hidden) drawShifts(state.shifts);
    return hit > 0;
  }

  /** 現場／回報頁沒指定場次時：今天只有一個時段就直接用（跟 pickShift 同一套） */
  function autoShiftId() {
    const list = (state.shifts || []).filter((s) => s.editable && s.sessionStatus !== '取消');
    const today = list.filter((s) => s.isToday);
    const groups = groupShifts(today.length ? today : list);
    if (groups.length !== 1) return '';
    return (groups[0].shifts.find((s) => s.shiftId === state.grpSel[groups[0].key]) || groups[0].shifts[0]).shiftId;
  }

  /** 伺服器快照 → 先畫（按鈕暫停，等完整資料）。比手機上那份新才用。回傳有沒有畫 */
  function applyQuick(q, snapAt) {
    if (!q || !q.quick || !q.me || q.me.state !== 'active' || !(q.snapAt > snapAt)) return false;
    state.me = q.me;
    state.shifts = q.shifts || null;
    Object.keys(q.rosters || {}).forEach((id) => { state.rosters[id] = q.rosters[id]; state.rosterOld[id] = true; });
    if (state.page === 'checkin' || state.page === 'report') {
      const id = state.shiftId || autoShiftId();
      if (id && state.rosters[id]) { state.shiftId = id; state.roster = state.rosters[id]; }
    }
    setStale(true);
    showWho();
    const canShow = (state.page === 'shifts' && state.shifts) || ((state.page === 'checkin' || state.page === 'report') && state.roster);
    if (!canShow || !modal.hidden) return false;
    route();
    return true;
  }

  /* ---------- v3.46：區塊收合（Imperfect 12/17：每個區塊太長要可以收起來） ----------
     白卡片最上面的標題（h2）、名單裡每一組的標題（group-title）點一下＝收合／展開；記在這支手機上，下次開還是一樣。
     畫面每次重畫（30 秒自動更新也是）之後重新套用一次。 */
  const FOLD_KEY = 'venue.folds.v1';
  let folds = {};
  try { folds = JSON.parse(localStorage.getItem(FOLD_KEY) || '{}') || {}; } catch (e) { folds = {}; }
  function foldKey(el) {
    const t = el.firstChild && el.firstChild.nodeType === 3 ? el.firstChild.textContent : el.textContent;
    return state.page + '|' + String(t || '').replace(/[\d\s／/()（）,.:：$]|NT/g, '').slice(0, 20);
  }
  function applyFolds() {
    app.querySelectorAll('.card:not(.notice) > h2:first-child').forEach((h) => {
      const off = !!folds[foldKey(h)];
      h.classList.add('foldable');
      h.setAttribute('role', 'button');
      h.setAttribute('tabindex', '0');
      h.setAttribute('aria-expanded', off ? 'false' : 'true');
      h.parentNode.classList.toggle('folded', off);
    });
    app.querySelectorAll('.group-title').forEach((g) => {
      const off = !!folds[foldKey(g)];
      g.classList.add('foldable');
      g.classList.toggle('is-folded', off);
      g.setAttribute('role', 'button');
      g.setAttribute('tabindex', '0');
      g.setAttribute('aria-expanded', off ? 'false' : 'true');
      for (let n = g.nextElementSibling; n && !n.matches('.group-title, .listhead, .seg, .owebar, h1'); n = n.nextElementSibling) {
        if (off) n.setAttribute('data-foldhide', '1'); else n.removeAttribute('data-foldhide');
      }
    });
  }
  function toggleFold(el) {
    const k = foldKey(el);
    if (folds[k]) delete folds[k]; else folds[k] = 1;
    try { localStorage.setItem(FOLD_KEY, JSON.stringify(folds)); } catch (e) { /* 存不了就只在這次有效 */ }
    applyFolds();
  }
  app.addEventListener('click', (ev) => {
    const el = ev.target.closest('.foldable');
    if (!el || ev.target.closest('button, a, input, select')) return;
    toggleFold(el);
  });
  app.addEventListener('keydown', (ev) => {
    if ((ev.key === 'Enter' || ev.key === ' ') && ev.target.classList && ev.target.classList.contains('foldable')) { ev.preventDefault(); toggleFold(ev.target); }
  });
  if (typeof MutationObserver !== 'undefined') {
    let foldQueued = false;
    new MutationObserver(() => {
      if (foldQueued) return;
      foldQueued = true;
      Promise.resolve().then(() => { foldQueued = false; applyFolds(); });
    }).observe(app, { childList: true, subtree: true });
  }

  function showFatal(e) {
    app.innerHTML = '<div class="card notice error"><h2>無法開啟</h2><p>' + esc(e.message) + '</p>' +
      (e.code ? '<p class="muted">代碼：' + esc(e.code) + '</p>' : '') + '</div>';
  }

  function route() {
    stopPoll();
    closeModal();
    const s = state.me.state;
    tabs.hidden = s !== 'active';
    if (s === 'unregistered') return renderProfile(true);
    if (s === 'pending') return renderNotice('審核中', '資料已送出，總場主核准後就能使用排班與點名。核准後重新開啟即可。');
    if (s === 'inactive') return renderNotice('帳號停用', '你的帳號目前停用，如有疑問請直接在聊天室留言給總場主。');

    tabs.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.page === state.page));
    if (state.page === 'shifts') return renderShifts();
    if (state.page === 'checkin') return renderSession();
    if (state.page === 'report') return renderReport();
    return renderProfile(false);
  }

  function go(page, shiftId) {
    closeModal();
    if (page === 'shifts') navDrop('page'); else navPush('page'); // v3.44：返回鍵先回排班
    state.page = page;
    if (shiftId !== undefined) state.shiftId = shiftId;
    window.scrollTo(0, 0);
    route();
  }

  tabs.addEventListener('click', (ev) => {
    const b = ev.target.closest('button[data-page]');
    if (!b) return;
    // v3.11：從排班頁點進未來場次的名單後，再按「現場／回報」分頁要回到今天的場次
    const cur = state.shiftId && [].concat(state.shifts || [], ...Object.values(state.monthShifts)).find((x) => x.shiftId === state.shiftId);
    if (cur && !cur.editable) state.shiftId = ''; // v3.21：代班場次也是；v3.47：已結束的場次也是
    go(b.dataset.page);
  });

  function renderNotice(title, text) {
    app.innerHTML = '<div class="card notice"><h2>' + esc(title) + '</h2><p>' + esc(text) + '</p></div>';
  }

  function loading(text) {
    app.innerHTML = '<div class="skeleton" aria-label="' + esc(text || '載入中') + '">' +
      '<div class="sk-card"><i style="width:60%"></i><i style="width:85%"></i><i style="width:40%"></i></div>' +
      '<div class="sk-card"><i style="width:70%"></i><i style="width:50%"></i></div>' +
      '<div class="sk-card"><i style="width:65%"></i><i style="width:45%"></i></div></div>';
  }

  /** 執行寫入動作：防止連點，錯誤統一提示 */
  /** v2.1：取得定位 { lat, lng, acc }；失敗回傳 { error } */
  function getLocation() {
    return new Promise((resolve) => {
      if (!navigator.geolocation) return resolve({ error: 'UNSUPPORTED' });
      navigator.geolocation.getCurrentPosition(
        (p) => resolve({ lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy }),
        (e) => resolve({ error: e.code === 1 ? 'DENIED' : 'UNAVAILABLE' }),
        { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 }
      );
    });
  }

  async function act(fn, okMsg) {
    if (state.busy) return null;
    state.busy = true;
    document.body.classList.add('busy');
    try {
      const r = await fn();
      const msg = (r && r.message) || okMsg;
      if (msg) toast(msg, 'ok');
      return r;
    } catch (e) {
      toast(e.message, 'error');
      if (e.code === 'AUTH_EXPIRED') stopPoll();
      return null;
    } finally {
      state.busy = false;
      document.body.classList.remove('busy');
    }
  }

  /** 場次相關的寫入：成功時更新資料並重畫 */
  async function rosterAct(action, data, okMsg) {
    const res = await act(() => api(action, Object.assign({ shiftId: state.shiftId }, data)), okMsg);
    if (res) {
      applyResult(res);
      closeModal();
      if (state.page === 'report') renderReport(); else drawSession(); // v3.9：收班回報頁也會收款
    }
    return res;
  }

  /** 輪轉、比分類動作只回傳 game 與簽章；其他動作回傳完整名單 */
  function applyResult(res) {
    if (res.people) { state.roster = res; state.rosters[res.shift.shiftId] = res; delete state.rosterOld[res.shift.shiftId]; }
    else if (res.game && state.roster) {
      state.roster.game = res.game;
      state.roster.sig = res.sig;
    }
    saveSnap();
  }

  /* ---------- 我的排班 ---------- */

  async function renderShifts() {
    // v3.1：本月用開頁一起帶回的排班；其他月份另外讀
    const cur = MonthCal.thisMonth();
    if (!state.shiftMonth) state.shiftMonth = cur;
    if (state.shiftMonth !== cur) return renderOtherMonth(state.shiftMonth);
    let list = state.shifts;
    if (!list || state.shiftsStale) {
      if (list) drawShifts(list); else loading();
      try {
        list = state.shifts = await api('myShifts');
        state.shiftsStale = false;
        saveSnap();
      } catch (e) {
        if (!state.shifts) return showFatal(e);
        toast(e.message, 'error');
        return null;
      }
      if (state.page !== 'shifts') return null;
    }
    state.shiftsStale = true; // 下次切回排班頁時重新整理
    const out = drawShifts(list);
    setTimeout(prefetchToday, 300);
    return out;
  }

  /** v3.1：其他月份（手機上記住讀過的月份，先畫再更新） */
  async function renderOtherMonth(month) {
    const have = state.monthShifts[month];
    if (have) drawShifts(have, month); else loading();
    try {
      const list = await api('myShifts', { month: month });
      state.monthShifts[month] = list;
      if (state.page === 'shifts' && state.shiftMonth === month) drawShifts(list, month);
    } catch (e) {
      if (!have) return showFatal(e);
      toast(e.message, 'error');
    }
    return null;
  }

  /** v3.1：整個月的月曆（地區 → 據點 → 月曆），下面依日期列出排班 */
  function drawShifts(list, month) {
    month = month || state.shiftMonth || MonthCal.thisMonth();
    const items = list.filter((s) => String(s.date).slice(0, 7) === month);
    // v3.12：行事曆下方預設顯示最近一場（今天有就今天）；點其他天換成那天；「顯示整個月」看全部
    if (state.calAuto !== month) {
      state.calAuto = month;
      const t = todayStr();
      state.cal.day = items.filter((x) => x.date >= t && x.sessionStatus !== '取消').map((x) => x.date).sort()[0] || '';
    }
    app.innerHTML = '<h1>我的排班</h1><div id="calBox"></div>';
    MonthCal.render(document.getElementById('calBox'), {
      month: month, today: todayStr(), items: groupShifts(items), state: state.cal, unit: '個時段',
      emptyText: '這個月沒有你的排班。排班由營運安排，有新的排班時會在前一晚提醒你。',
      dayText: (its) => { // v3.11：日期下方顯示已報名人數（今天以後）
        const cs = [].concat(...its.map((g) => g.shifts)).filter((x) => x.count);
        return cs.length ? cs.reduce((t, x) => t + x.count.reg, 0) + ' 人' : '';
      },
      onMonth: (m) => { state.shiftMonth = m; state.cal.day = ''; renderShifts(); window.scrollTo(0, 0); },
      itemNode: groupNode,
    });
  }

  /* ---------- v3.44：同據點同時段的場次合成一張「活動卡」，用球面膠囊切換（業主 12/16）---------- */

  function slotKey(s) { return [s.date, s.venueId, s.start, s.end].join('|'); }
  function allShifts() { return [].concat(state.shifts || [], ...Object.values(state.monthShifts)); }
  /** 膠囊上的字：球面名稱（伺服器沒給時用球敘名稱「・」後面那段） */
  /** v3.47：球面名稱前面跟據點重複的字拿掉（「永平國小－B場、永平國小－C場」→「B場、C場」）；拿掉後變空白就用原本的 */
  function shortCourts(names, venue) {
    const v = String(venue || '').trim();
    if (!v) return names;
    return String(names || '').split('、').map((n) => {
      const t = n.trim();
      if (t.indexOf(v) !== 0) return t;
      const rest = t.slice(v.length).replace(/^[\s\-－—–‧・·:：_／/|]+/, '');
      return rest || t;
    }).join('、');
  }
  function courtLabel(s) { return s.courtNames ? shortCourts(s.courtNames, s.venue) : String(s.sessionName || '').split('・').pop(); }
  function typeLabel(s) { return s.typeName || String(s.sessionName || '').split('・').pop(); }
  function shortType(s) { return typeLabel(s).replace(/球敘$/, '') || '球敘'; }

  /** 排班清單 → 活動（同一天、同據點、同時段）；取消的場次各自一張，不併進來 */
  function groupShifts(list) {
    const out = [];
    const by = {};
    const perDay = {};
    list.forEach((s) => {
      const k = slotKey(s) + (s.sessionStatus === '取消' ? '|x' + s.shiftId : '');
      let g = by[k];
      if (!g) {
        g = by[k] = { key: k, date: s.date, start: s.start, end: s.end, venue: s.venue, venueId: s.venueId, region: s.region, shifts: [] };
        out.push(g);
        (perDay[s.date] = perDay[s.date] || []).push(g);
      }
      g.shifts.push(s);
    });
    Object.keys(perDay).forEach((d) => { perDay[d].forEach((g, i) => { g.first = i === 0; g.dayGroups = perDay[d]; }); });
    return out;
  }

  /** 還沒收款的筆數：有名單就用名單（含名單外），沒有就用排班頁的人數 */
  function oweOf(s) {
    const r = state.rosters[s.shiftId];
    if (r) return r.people.filter((p) => p.status === '已報名' && p.hasAr && p.unpaid > 0).length + outsideOwe(r).length;
    return s.count ? s.count.unpaid || 0 : 0;
  }
  function outsideOwe(r) {
    return ((r.outside && r.outside.list) || []).filter((x) => !x.comp && x.due > x.paid);
  }

  /** 球面膠囊：mode＝shift（排班：報名人數）／live（現場：在場人數） */
  function capsRow(shifts, curId, mode) {
    return '<div class="caps">' + shifts.map((s) => {
      const c = s.count;
      const r = state.rosters[s.shiftId];
      let sub = c ? '報名 ' + c.reg + (c.cap ? '／' + c.cap : '') : '';
      if (mode === 'live' && r) sub = '在場 ' + r.summary.present + '／' + r.summary.registered;
      const n = oweOf(s);
      return `<button type="button" data-cap="${esc(s.shiftId)}" class="${s.shiftId === curId ? 'on' : ''}">
        <b>${esc(courtLabel(s))}</b><span>${esc(shortType(s))}</span><span>${esc(sub)}</span>
        ${n ? `<i class="capdot" aria-label="還沒收款 ${n} 筆">${n}</i>` : ''}</button>`;
    }).join('') + '</div>';
  }

  /** 當天總覽：一天有兩場以上才顯示（今天以後） */
  function dayOverview(g) {
    const all = [].concat(...g.dayGroups.map((x) => x.shifts)).filter((s) => s.count);
    if (all.length < 2) return null;
    const sum = (f) => all.reduce((t, s) => t + (f(s.count) || 0), 0);
    const div = document.createElement('div');
    div.className = 'card dayov';
    div.innerHTML = `<div class="ov-title">這天總覽</div>
      <div class="ov-grid">
        <div><b>${g.dayGroups.length}</b><span>時段</span></div>
        <div><b>${all.length}</b><span>球面／場</span></div>
        <div><b>${sum((c) => c.reg + ((c.outside && c.outside.heads) || 0))}</b><span>報名＋名單外</span></div>
        <div class="${sum((c) => c.unpaid) ? 'warn' : ''}"><b>${sum((c) => c.unpaid)}</b><span>還沒付款</span></div>
      </div>`;
    return div;
  }

  /** 活動卡：標題（一天有多個時段時可收合）＋球面膠囊＋選中那一面的內容 */
  function groupNode(g) {
    const wrap = document.createElement('div');
    if (g.first) { const ov = dayOverview(g); if (ov) wrap.appendChild(ov); }
    const live = g.shifts.filter((s) => s.sessionStatus !== '取消');
    if (g.shifts.length === 1 && g.dayGroups.length === 1) { wrap.appendChild(shiftNode(g.shifts[0])); return wrap; }
    const multi = g.dayGroups.length > 1;
    const canFold = true; // v3.46：只有一個時段也可以收合（預設展開）
    const hasToday = g.shifts.some((s) => s.isToday);
    const open = state.grpOpen[g.key] === undefined ? (!multi ? true : (hasToday ? g === g.dayGroups.filter((x) => x.shifts.some((s) => s.editable && s.sessionStatus !== '取消'))[0] || g.first : g.first) ) : state.grpOpen[g.key];
    let cur = g.shifts.find((s) => s.shiftId === state.grpSel[g.key]) || live[0] || g.shifts[0];
    const reg = g.shifts.filter((s) => s.count).reduce((t, s) => t + s.count.reg, 0);
    const owe = g.shifts.reduce((t, s) => t + oweOf(s), 0);
    const card = document.createElement('div');
    card.className = 'card grp' + (hasToday ? ' today' : '');
    card.innerHTML = `
      <button type="button" class="grp-head" ${canFold ? `aria-expanded="${open ? 'true' : 'false'}"` : 'disabled'}>
        <span>
          <span class="slot">${esc(g.start)}–${esc(g.end)}${hasToday ? '<span class="tag green">今天</span>' : ''}</span>
          <span class="title">${esc(g.venue)}</span>
          <span class="muted">${g.shifts.length > 1 ? g.shifts.length + ' 面' : esc(courtLabel(g.shifts[0]))}${g.shifts.some((s) => s.count) ? '・報名 ' + reg + ' 人' : ''}${g.shifts[0].sessionStatus === '取消' ? '（已取消）' : ''}</span>
        </span>
        <span class="grp-side">${owe ? `<span class="tag orange">待收 ${owe}</span>` : ''}${canFold ? `<span class="car">${open ? '▾' : '▸'}</span>` : ''}</span>
      </button>
      ${open && g.shifts.length > 1 ? capsRow(g.shifts, cur.shiftId, 'shift') : ''}`;
    if (open) card.appendChild(shiftNode(cur, true));
    const head = card.querySelector('.grp-head');
    if (canFold) head.addEventListener('click', () => { state.grpOpen[g.key] = !open; redrawShifts(); });
    card.querySelectorAll('[data-cap]').forEach((b) => b.addEventListener('click', () => { state.grpSel[g.key] = b.dataset.cap; redrawShifts(); }));
    wrap.appendChild(card);
    return wrap;
  }

  function redrawShifts() {
    const m = state.shiftMonth && state.shiftMonth !== MonthCal.thisMonth() ? state.shiftMonth : '';
    drawShifts(m ? state.monthShifts[m] || [] : state.shifts || [], m || undefined);
  }

  /** 現場／回報頁最上面的球面膠囊：同一天、同據點、同時段、可操作的場次 */
  function siblingsOf(shiftId) {
    const all = allShifts();
    const cur = all.find((s) => s.shiftId === shiftId);
    if (!cur) return [];
    const seen = {};
    return all.filter((s) => slotKey(s) === slotKey(cur) && s.sessionStatus !== '取消' && !seen[s.shiftId] && (seen[s.shiftId] = true));
  }
  function siblingCaps() {
    const sib = siblingsOf(state.shiftId);
    return sib.length > 1 ? capsRow(sib, state.shiftId, 'live') : '';
  }
  function bindCaps() {
    app.querySelectorAll('[data-cap]').forEach((b) => b.addEventListener('click', () => switchShift(b.dataset.cap)));
  }
  /** 換球面：有讀過就先畫，再到伺服器拿最新的 */
  function switchShift(id) {
    if (id === state.shiftId || state.busy) return;
    stopPoll();
    state.shiftId = id;
    state.court = '';
    const have = state.rosters[id];
    if (have) {
      state.roster = have;
      if (state.page === 'report') renderReport(); else { drawSession(); startPoll(); }
      refreshRoster(true);
    } else {
      state.roster = null;
      route();
    }
  }
  /** 進現場頁後，背景把同時段其他面的名單讀好（切換不用等、膠囊上的數字才準） */
  async function prefetchSiblings() {
    const sib = siblingsOf(state.shiftId).filter((s) => s.shiftId !== state.shiftId && (!state.rosters[s.shiftId] || state.rosterOld[s.shiftId])); // v3.45：快照來的也要更新
    for (const s of sib) {
      if (state.stale || state.page === 'shifts') return;
      try {
        state.rosters[s.shiftId] = await api('roster', { shiftId: s.shiftId });
        delete state.rosterOld[s.shiftId];
        if (state.page === 'checkin' && modal.hidden && !state.busy) drawSession();
      } catch (e) { return; }
    }
  }

  function shiftNode(s, inner) {
    const div = document.createElement('div');
    div.className = (inner ? 'shift inner' : 'card shift' + (s.isToday ? ' today' : '')) + (s.sessionStatus === '取消' ? ' cancelled' : '') + (s.cover ? ' cover' : '');
    div.innerHTML = `
        ${inner ? `<div class="row"><div class="title">${esc(courtLabel(s))}・${esc(typeLabel(s))}</div><span class="tag${s.cover ? ' orange' : ''}">${esc(s.arrive)}</span></div>` : `
        <div class="row">
          <div>
            <div class="slot">${esc(s.start)}–${esc(s.end)}${s.isToday ? '<span class="tag green">今天</span>' : ''}</div>
            <div class="title">${esc(s.venue)}</div>
            <div class="muted">${esc(s.sessionName)}${s.courtNames ? '・' + esc(s.courtNames) : ''}${s.sessionStatus === '取消' ? '（已取消）' : ''}</div>
          </div>
          <span class="tag${s.cover ? ' orange' : ''}">${esc(s.arrive)}</span>
        </div>
        `}
        ${s.cover ? `<div class="coverbar">${s.cover.none ? '你這天請假，這場<b>還沒安排代班</b>（行政客服處理中）。' : '你這天請假，由 <b>' + esc(s.cover.by) + '</b> 代班。'}<br>你可以看報名名單、＋名單外報名；點名、收款、收班回報由代班場主負責。</div>` : ''}
        ${s.editable && s.sessionStatus !== '取消' ? `
        <div class="actions">
          <button class="btn" data-go="checkin" data-shift="${esc(s.shiftId)}">今日球敘</button>
          <button class="btn ghost" data-go="report" data-shift="${esc(s.shiftId)}">收班回報</button>
        </div>` : ''}
        ${countBlock(s)}
        ${seatBlock(s)}`;
    div.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => go(b.dataset.go, b.dataset.shift)));
    const ob = div.querySelector('[data-outside]');
    if (ob) ob.addEventListener('click', () => openOutsideShift(s));
    const rel = div.querySelector('[data-release]');
    if (rel) rel.addEventListener('click', () => releaseSeat(s));
    return div;
  }

  /** v3.11（11/14）：今天以後的場次直接看人數；未來場次可以先看名單（只能看） */
  function countBlock(s) {
    const c = s.count;
    if (!c) return '';
    const pct = c.cap ? Math.min(100, Math.round(c.reg / c.cap * 100)) : 0;
    const past = !s.editable && s.date < todayStr(); // v3.47：已結束、過了補填期限 → 只能看
    const future = !s.editable && (s.date > todayStr() || (s.cover && s.date === todayStr())); // v3.21：代班場次當天也能看名單
    const o = c.outside || {};
    const tags = (c.formed ? '<span class="tag green">已成團</span>' : '')
      + (past ? '<span class="tag">已結束・只能看</span>' : c.full ? '<span class="tag orange">已額滿</span>' : c.formed ? '' : `<span class="tag orange">報名中${c.form ? '・還沒成團' : ''}</span>`);
    return `<div class="hc">
        <div class="hc-tags">${tags}</div>
        <div class="hc-row"><span>系統報名</span><b>${c.reg}${c.cap ? ' ／ ' + c.cap : ''} 人</b></div>
        ${c.cap ? `<div class="hc-bar"><i style="width:${pct}%"></i></div>` : ''}
        ${c.adjusted ? `<div class="hc-adj">系統名額已調整為 ${c.adjusted.to} 人（球面原本 ${c.adjusted.from} 人，其餘留給名單外報名）</div>` : ''}
        <div class="hc-grid">
          ${c.courts.map((x) => `<div>${esc(x.name)}　<b>${x.n}</b> 人${x.out ? `<br><span class="hc-out">＋名單外 <b>${x.out}</b> 人</span>` : ''}</div>`).join('')}
          <div>已付款 <b>${c.paid}</b>・待付 <b>${c.unpaid}</b></div>
          <div>租拍 <b>${c.rackets}</b> 支・候補 <b>${c.wait}</b></div>
          ${o.on ? `<div>名單外 <b>${o.heads}</b> 人${o.text ? '（' + esc(o.text) + '）' : ''}${o.noCourt ? `<br><span class="hc-out">其中 <b>${o.noCourt}</b> 人還沒分面</span>` : ''}</div>
          <div>現場預計 <b>${c.expect}</b> 人${c.hostSeat ? (s.cover ? '＋場主' : '＋你') : ''}</div>` : ''}
        </div>
        ${c.cash ? `<div class="hc-cash">💵 現場付現金 <b>${c.cash}</b> 人・預計收 <b>${money(c.cashDue)}</b></div>` : ''}
        ${c.hostSeat ? '<div class="muted">系統名額已扣掉' + (s.cover ? '代班場主' : '你') + '的 1 個位子</div>' : ''}
        ${c.form ? `<div class="hc-form ${c.form.short ? 'short' : ''}">成團檢查 ${esc(c.form.at)}：${c.form.need} 位球友成團${c.form.withHost ? '（加' + (s.cover ? '場主' : '你') + '共 ' + c.form.withHost + ' 人）' : ''}${c.lowCap ? '（名額已調低，門檻跟著調整）' : ''}・${c.form.short ? '目前還差 ' + c.form.short + ' 人' : '人數已夠'}${c.outside && c.outside.heads ? '（含名單外 ' + c.outside.heads + ' 人）' : ''}${c.form.keepAll && c.expect < c.form.keepAll ? '（' + c.form.keepAll + ' 位球友才會保留全部面數，不夠會併面）' : ''}</div>` : ''}
        <div class="hc-btns">${future || past ? `<button class="btn${past ? ' ghost' : ''}" data-go="checkin" data-shift="${esc(s.shiftId)}">${past ? '看當時的名單' : '看報名名單'}</button>` : ''}${o.on && !past ? '<button class="btn ghost" data-outside="1">＋名單外報名</button>' : ''}</div>
      </div>`;
  }

  /** v3.37：名單外報名的「球面」選單（多面的球敘才有；可以先不選，之後按「分面」） */
  function courtSelect(courts) {
    if (!courts || courts.length < 2) return '';
    return `<label>球面（這些人在哪一面）<select id="oCourt"><option value="">還沒決定（之後再分）</option>${courts.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}（目前 ${c.n + c.out} 人）</option>`).join('')}</select></label>
        <p class="muted">一筆只能選一面；同一批人要分在兩面，請分兩筆登記，或儲存後按「分面」。</p>`;
  }
  function courtAlloc(n) {
    const el = document.getElementById('oCourt');
    const o = {};
    if (el && el.value) o[el.value] = Math.max(0, Math.floor(Number(n) || 0));
    return el && el.value ? o : undefined;
  }
  function whereText(x, courts) {
    if (!courts || courts.length < 2 || x.kind === 'racket') return '';
    const parts = courts.filter((c) => x.alloc && x.alloc[c.id] > 0).map((c) => esc(c.name) + ' ' + x.alloc[c.id] + ' 人');
    const used = courts.reduce((t, c) => t + ((x.alloc && x.alloc[c.id]) || 0), 0);
    if (x.n - used > 0) parts.push('未分面 ' + (x.n - used) + ' 人');
    return parts.join('、');
  }
  /** v3.37：分面 — 已登記的名單外報名，每一面填幾個人（合計不超過這筆的人數；沒分到的算還沒分面） */
  function openOutsideCourt(x, courts, send) {
    modal.innerHTML = `
      <div class="sheet">
        <h2>分面</h2>
        <p class="muted">${esc(x.source || '名單外')} ${x.n} 人：每一面填幾個人。加起來不能超過 ${x.n} 人，沒填到的算「還沒分面」。</p>
        ${courts.map((c) => `<label>${esc(c.name)}（目前 ${c.n + c.out} 人）<input class="ocN" data-court="${esc(c.id)}" type="number" inputmode="numeric" min="0" max="${x.n}" value="${(x.alloc && x.alloc[c.id]) || 0}"></label>`).join('')}
        <p id="ocSum" class="muted"></p>
        <div class="actions">
          <button class="btn ghost" id="ocCancel">取消</button>
          <button class="btn" id="ocOk">儲存</button>
        </div>
      </div>`;
    showModal();
    const ins = Array.from(modal.querySelectorAll('.ocN'));
    const sum = () => ins.reduce((t, i) => t + Math.max(0, Math.floor(Number(i.value) || 0)), 0);
    const sync = () => {
      const t = sum();
      const el = document.getElementById('ocSum');
      el.textContent = t > x.n ? '已經填了 ' + t + ' 人，超過這筆的 ' + x.n + ' 人' : t < x.n ? '還有 ' + (x.n - t) + ' 人沒分面' : x.n + ' 人都分好了';
      el.className = t > x.n ? 'warn-text' : 'muted';
    };
    ins.forEach((i) => i.addEventListener('input', sync));
    sync();
    document.getElementById('ocCancel').addEventListener('click', closeModal);
    document.getElementById('ocOk').addEventListener('click', () => {
      if (sum() > x.n) { toast('分到各面的人數超過這筆的 ' + x.n + ' 人', 'error'); return; }
      const alloc = {};
      ins.forEach((i) => { alloc[i.dataset.court] = Math.max(0, Math.floor(Number(i.value) || 0)); });
      send({ id: x.id, alloc: alloc });
    });
  }

  /** v3.12：排班頁的名單外報名（提前登記；與收班回報同一份紀錄） */
  function openOutsideShift(s) {
    const c = s.count;
    const o = c.outside;
    const unit = c.fee;
    const month = state.shiftMonth && state.shiftMonth !== MonthCal.thisMonth() ? state.shiftMonth : '';
    const send = async (action, data) => {
      const res = await act(() => api(action, Object.assign({ shiftId: s.shiftId, from: 'shifts', month: month }, data)));
      if (!res) return;
      closeModal();
      if (month) state.monthShifts[month] = res.shifts;
      else { state.shifts = res.shifts; saveSnap(); }
      state.roster = null; // 名單頁的名單外資料要重讀
      drawShifts(res.shifts, month || undefined);
    };
    modal.innerHTML = `
      <div class="sheet">
        <h2>名單外報名</h2>
        <p class="muted">${esc(s.date.slice(5).replace('-', '/'))} ${esc(s.start)}　${esc(s.venue)}・每人 ${money(unit)}<br>不是從我們系統報名的人（匹客城、IG 等）記在這裡。和收班回報是同一份，這裡填過，回報時不用再填。</p>
        ${o.list.length ? '<h3>已登記</h3>' + o.list.map((x) => `
          <div class="row" style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin:6px 0">
            <span>${esc(x.comp ? '同行' + (x.name ? '・' + x.name : '') : x.source || '名單外')} ${x.n} 人${x.where && x.where.length ? '<br><span class="muted">' + x.where.map((w) => esc(w.name) + ' ' + w.n + ' 人').join('、') + '</span>' : ''}<br><span class="muted">應收 ${money(x.due)}・${x.paid ? '實收 ' + money(x.paid) : '實收還沒填'}${x.comp ? '・營運登記' : ''}</span></span>
            <span style="display:flex;gap:6px;flex:0 0 auto">${!x.comp && o.courts && o.courts.length ? `<button class="btn sm" type="button" data-ocourt="${esc(x.id)}">分面</button>` : ''}
            ${!x.comp && (!x.status || x.status === '待確認') ? `<button class="btn sm ghost" type="button" data-odel="${esc(x.id)}">刪除</button>` : ''}</span>
          </div>`).join('') : ''}
        <h3>新增一筆</h3>
        <label>來源<select id="oSource">${o.sources.map((x) => `<option>${esc(x)}</option>`).join('')}</select></label>
        <label>人數<input id="oN" type="number" inputmode="numeric" min="1" max="40" value="1"></label>
        ${courtSelect(o.courts)}
        <p>應收 <b id="oDue">${money(unit)}</b>（自動算）</p>
        ${s.cover ? '<p class="muted">你這天請假：先登記人數就好，實收由代班場主當天在收班回報補。</p>' : ''}
        <label${s.cover ? ' style="display:none"' : ''}>實收金額（還沒收可以先空著，當天在收班回報補）<input id="oGot" type="number" inputmode="numeric" min="0" placeholder="NT$"></label>
        <label id="oMethodWrap" hidden>收款方式<select id="oMethod">${o.methods.map((m) => `<option>${esc(m)}</option>`).join('')}</select></label>
        <label>備註（選填）<input id="oNote" maxlength="150" placeholder="例：小美揪的朋友"></label>
        <div class="actions">
          <button class="btn ghost" id="oCancel">關閉</button>
          <button class="btn" id="oOk">儲存</button>
        </div>
      </div>`;
    showModal();
    const nEl = document.getElementById('oN');
    const gotEl = document.getElementById('oGot');
    const method = document.getElementById('oMethod');
    const src = document.getElementById('oSource');
    const sync = () => {
      document.getElementById('oDue').textContent = money(Math.max(0, Math.floor(Number(nEl.value) || 0)) * unit);
      document.getElementById('oMethodWrap').hidden = !(Number(gotEl.value) > 0);
    };
    nEl.addEventListener('input', sync);
    gotEl.addEventListener('input', sync);
    src.addEventListener('change', () => { method.value = src.value === '匹客城' ? '匹客城' : '現金'; });
    method.value = '匹客城';
    document.getElementById('oCancel').addEventListener('click', closeModal);
    document.getElementById('oOk').addEventListener('click', () => send('outsideAdd', {
      kind: 'signup', source: src.value, n: Number(nEl.value), received: gotEl.value, method: method.value, note: document.getElementById('oNote').value,
      alloc: courtAlloc(nEl.value),
    }));
    modal.querySelectorAll('[data-ocourt]').forEach((b) => b.addEventListener('click', () => {
      const x = o.list.find((y) => y.id === b.dataset.ocourt);
      if (x) openOutsideCourt(x, o.courts, (data) => send('outsideCourt', data));
    }));
    modal.querySelectorAll('[data-odel]').forEach((b) => b.addEventListener('click', () => {
      if (confirm('刪除這筆名單外紀錄？')) send('outsideDelete', { id: b.dataset.odel });
    }));
  }

  /** v3.3（11/3）：讓出名額 — 可讓出顯示按鈕；已讓出顯示時間；其他情況不顯示 */
  function seatBlock(s) {
    const seat = s.seat || {};
    if (seat.state === 'released') return `<div class="seatbar done">✓ 已讓出名額（${esc(seat.at)}）・這場學員名額＋1</div>`;
    if (seat.state !== 'can') return '';
    return `<div class="seatbar">
        <div>這場你佔 1 個學員名額（免費下場打球）。不打的話可以讓給學員。</div>
        <button class="btn ghost sm" data-release="1">讓出我的名額</button>
        <div class="muted">${esc(seat.until)} 前可讓出${seat.hours != null ? `（開打前 ${esc(seat.hours)} 小時）` : ''}</div>
      </div>`;
  }

  async function releaseSeat(s) {
    const msg = '讓出你在這場的名額？\n\n' + s.date + ' ' + s.start + '　' + s.venue + '\n'
      + '・學員名額多 1 位，有候補會自動遞補\n'
      + '・同時段你負責的其他場也一樣不佔位\n\n'
      + '⚠ 送出後不能改回。';
    if (!confirm(msg)) return;
    const month = state.shiftMonth && state.shiftMonth !== MonthCal.thisMonth() ? state.shiftMonth : '';
    const res = await act(() => api('releaseSeat', { shiftId: s.shiftId, month: month }));
    if (!res) return;
    if (month) state.monthShifts[month] = res.shifts;
    else { state.shifts = res.shifts; saveSnap(); }
    drawShifts(res.shifts, month || undefined);
  }

  /** 沒有指定排班時：今天只有一場就直接用，多場就讓人選 */
  async function pickShift(page) {
    if (state.shiftId) return state.shiftId;
    if (!state.shifts) {
      loading();
      state.shifts = await api('myShifts');
    }
    const list = state.shifts.filter((s) => s.editable && s.sessionStatus !== '取消');
    const today = list.filter((s) => s.isToday);
    const candidates = today.length ? today : list;
    if (!candidates.length) {
      renderNotice('今天沒有你的排班', '如果你正在現場，請確認營運是否已排班，或在聊天室告訴總場主。');
      return '';
    }
    // v3.44：同據點同時段的幾面算一個活動，進去後用膠囊切換；不同時段才需要選
    const groups = groupShifts(candidates);
    const firstOf = (g) => (g.shifts.find((s) => s.shiftId === state.grpSel[g.key]) || g.shifts[0]).shiftId;
    if (groups.length === 1) return (state.shiftId = firstOf(groups[0]));
    app.innerHTML = '<h1>選擇時段</h1>' + groups.map((g, i) => `
      <button class="card pick" data-grp="${i}">
        <div class="date">${esc(g.date)}</div>
        <div class="title">${esc(g.start)}–${esc(g.end)}　${esc(g.venue)}</div>
        <div class="muted">${esc(g.shifts.map(courtLabel).join('、'))}</div>
      </button>`).join('');
    app.querySelectorAll('[data-grp]').forEach((b) => b.addEventListener('click', () => go(page, firstOf(groups[Number(b.dataset.grp)]))));
    return '';
  }

  /* ---------- 今日球敘 ---------- */

  async function renderSession() {
    let shiftId;
    try {
      shiftId = await pickShift('checkin');
      if (!shiftId) return;
      if (!state.roster || state.roster.shift.shiftId !== shiftId) {
        loading();
        // 排班頁正在預先載入同一場時，等它就好，不重複呼叫
        state.roster = state.prefetch && state.prefetch.id === shiftId
          ? await state.prefetch.p : await api('roster', { shiftId: shiftId });
        state.rosters[shiftId] = state.roster;
        saveSnap();
      }
    } catch (e) {
      state.shiftId = '';
      return showFatal(e);
    }
    drawSession();
    if (!state.stale) { startPoll(); setTimeout(prefetchSiblings, 400); }
  }

  function drawSession() {
    const r = state.roster;
    if (!r || state.page !== 'checkin') return;
    const s = r.session;
    const sum = r.summary;
    const arrived = r.shift.arrive === '已到場' || r.shift.arrive === '遲到';
    const pendingN = Object.keys(loadQueue()).length;
    if (!state.court || !r.courts.some((c) => c.id === state.court)) state.court = r.courts.length ? r.courts[0].id : '';

    const body = {
      roll: drawRoll,
      rotation: drawRotation,
      score: drawScores,
      rank: drawRank,
    }[state.tab]();

    app.innerHTML = `
      <button type="button" class="backlink" id="btnBackShifts">‹ 排班</button>
      ${siblingCaps()}
      <div class="card head">
        <div class="muted">${esc(s.date)}　${esc(s.start)}–${esc(s.end)}　${esc(s.venue)}${r.courts.length ? '　' + esc(r.courts.map((c) => c.name).join('、')) : ''}</div>
        <div class="title">${esc(s.name)} <span class="tag ${(s.typeRule || s.type) === '不限' ? '' : 'blue'}">${esc(s.type)}</span></div>
        <div class="stats">
          <div><b>${sum.present}</b><span>在場</span></div>
          <div><b>${sum.registered}</b><span>報名／名額 ${s.capacity || '—'}${s.hostSeat ? '＋你' : ''}</span></div>
          <div><b>${sum.walkinPending + (s.started ? sum.waitlist : 0)}</b><span>待處理</span></div>
          <div><b>${money(sum.systemTotal)}</b><span>我收的款</span></div>
        </div>
        ${s.charter ? `<div class="chbar">🔒 包場 <b>${esc(s.charter.courts)}</b>・${s.charter.people || '—'} 人${s.charter.contact ? '　聯絡人 ' + esc(s.charter.contact) + (s.charter.phone ? ' <a href="tel:' + esc(s.charter.phone) + '">' + esc(s.charter.phone) + '</a>' : '') : ''}<div class="muted">名單只有聯絡人，不用逐一點名；場主費照包場人數算。</div></div>` : ''}
        ${s.racket && s.racket.on ? `<div class="rkbar">🏓 本場需要球拍 <b>${sum.rackets || 0}</b> 支${s.racket.left === null ? '' : '　還可租 ' + s.racket.left + ' 支'}${s.racket.used > (sum.rackets || 0) ? '<span class="muted">（同時段其他場' + (s.racket.classUsed ? '、課程' : '') + '另借 ' + (s.racket.used - (sum.rackets || 0)) + ' 支）</span>' : ''}</div>` : ''}
        ${arrived
          ? `<div class="arrived">✓ ${esc(r.shift.arrive)}　${esc(r.shift.arriveTime)}</div>`
          : s.editable ? '<button class="btn block" id="btnArrive">我已到場</button><p class="muted" style="text-align:center;margin:6px 0 0">開始前 30 分鐘起、在場地附近才能簽到</p>' : ''}
        ${s.cover ? '<div class="coverbar">你這天請假，' + (s.cover.by ? '由 <b>' + esc(s.cover.by) + '</b> 代班' : '這場還沒安排代班') + '：這裡只能看名單；要加名單外報名請回「排班」頁。</div>' : !s.editable ? (s.date > todayStr() && s.status !== '取消'
          ? '<div class="futurebar">還沒到球敘日，只能看名單。點名、收款、現場報名在 ' + esc(s.date.slice(5).replace('-', '/')) + ' 當天操作。</div>'
          : '<p class="muted">此場次目前不可修改（只能在球敘當天或隔天操作）。</p>') : ''}
        ${pendingN ? `<div class="offline">⚠ ${pendingN} 筆比分待上傳，恢復連線後會自動送出</div>` : ''}
        ${state.stale ? '<div class="stalebar">顯示上次的資料，更新中…</div>' : ''}
      </div>
      <div class="seg" role="tablist">
        ${TABS.map((t) => `<button data-tab="${t[0]}" class="${state.tab === t[0] ? 'on' : ''}">${t[1]}</button>`).join('')}
      </div>
      ${body}
    `;

    const btnBackShifts = document.getElementById('btnBackShifts');
    if (btnBackShifts) btnBackShifts.addEventListener('click', () => go('shifts'));
    const btnArrive = document.getElementById('btnArrive');
    // v2.1：開始前 30 分鐘起、在據點附近才能簽到 → 先取得定位再送出
    if (btnArrive) btnArrive.addEventListener('click', async () => {
      if (state.busy) return;
      btnArrive.disabled = true;
      btnArrive.textContent = '確認位置中…';
      const loc = await getLocation();
      btnArrive.disabled = false;
      btnArrive.textContent = '我已到場';
      if (loc.error) {
        return toast(loc.error === 'DENIED' ? '簽到需要定位，請允許 LINE 使用定位後再按一次' : '目前無法取得定位，請確認手機已開啟定位', 'error');
      }
      rosterAct('arrive', loc, '已記錄到場');
    });
    app.querySelectorAll('[data-tab]').forEach((b) => b.addEventListener('click', () => {
      state.tab = b.dataset.tab;
      drawSession();
    }));
    app.querySelectorAll('[data-court]').forEach((b) => b.addEventListener('click', () => {
      state.court = b.dataset.court;
      drawSession();
    }));
    const btnRefresh = document.getElementById('btnRefresh');
    if (btnRefresh) btnRefresh.addEventListener('click', refreshRoster);
    bindCaps();
    app.querySelectorAll('[data-oh]').forEach((b) => b.addEventListener('click', () => rosterAct('outsideHere', { id: b.dataset.oh, courtId: b.dataset.ohc, n: Number(b.dataset.ohn) }))); // v3.44
    const toRep = document.getElementById('btnToReport');
    if (toRep) toRep.addEventListener('click', () => go('report'));
    app.querySelectorAll('[data-act]').forEach((b) => b.addEventListener('click', onAction));
  }

  function courtChips() {
    const r = state.roster;
    if (r.courts.length < 2) return '';
    return '<div class="chips">' + r.courts.map((c) =>
      `<button data-court="${esc(c.id)}" class="${state.court === c.id ? 'on' : ''}">${esc(c.name)}</button>`).join('') + '</div>';
  }

  function gameOf(courtId) {
    return state.roster.game.find((g) => g.id === courtId);
  }

  /* ----- 點名 ----- */

  function drawRoll() {
    const r = state.roster;
    const can = r.session.editable;
    const walkins = r.people.filter((p) => p.status === '現場待確認');
    const groups = r.courts.map((c) => ({ id: c.id, name: c.name, comp: c.comp || 0, people: r.people.filter((p) => p.status === '已報名' && p.court === c.id) }));
    const none = r.people.filter((p) => p.status === '已報名' && !r.courts.some((c) => c.id === p.court));
    if (none.length) groups.push({ id: '', name: '未分面', people: none });

    let html = oweBanner(r) + `<div class="listhead"><span>名單（${r.summary.registered}）</span><button class="link" id="btnRefresh">重新整理</button></div>`;
    if (walkins.length) {
      html += '<div class="group-title">現場待確認</div>' + walkins.map((p) => personRow(p, can)).join('');
    }
    groups.forEach((g) => {
      const here = g.people.filter((p) => p.attend === '出席' && !p.left).length;
      html += `<div class="group-title">${esc(g.name)}<span class="muted">　在場 ${here}／${g.people.length}${g.comp ? '　＋同行 ' + g.comp + ' 人（後台登記，沒有個別名單）' : ''}</span></div>`;
      html += g.people.length ? g.people.map((p) => personRow(p, can)).join('') : '<div class="card muted">沒有人</div>';
      html += outsideRows(r, g.id); // v3.44：這一面的名單外
    });
    html += outsideRows(r, null);
    if (r.waitlist.length) {
      html += `<div class="group-title">候補（${r.waitlist.length}）</div>`;
      if (!r.session.started) html += '<p class="muted">開打前由系統自動遞補，開打後可在這裡讓現場的候補者上場。</p>';
      html += r.waitlist.map((w) => `
        <div class="card person">
          <div class="row">
            <div><div class="name">${w.rank}. ${esc(w.name)}</div><div class="muted">${esc(w.courtName || '未指定球面')}</div></div>
            ${can && r.session.started ? `<div class="btns"><button class="btn sm" data-act="acceptWait" data-id="${esc(w.regId)}">接受上場</button></div>` : ''}
          </div>
        </div>`).join('');
    }
    return html;
  }

  /** v3.44：點名頁最上面的「還沒收」提醒（名單內未付＋名單外未收），可直接去收班回報 */
  function oweBanner(r) {
    const ppl = r.people.filter((p) => p.status === '已報名' && p.hasAr && p.unpaid > 0);
    const outs = outsideOwe(r);
    const n = ppl.length + outs.length;
    if (!n) return '';
    const amt = ppl.reduce((t, p) => t + p.unpaid, 0) + outs.reduce((t, x) => t + (x.due - x.paid), 0);
    return `<div class="owebar"><span>這一場還有 <b>${n}</b> 筆沒收，共 <b>${money(amt)}</b>。收班前請收清</span><button class="btn sm amber" type="button" id="btnToReport">收班回報</button></div>`;
  }

  /** v3.44：各面的名單外（人數＋收款狀況）；courtId＝null → 多面時還沒分面的 */
  function outsideRows(r, courtId) {
    const list = ((r.outside && r.outside.list) || []).filter((x) => x.kind !== 'racket');
    if (!list.length) return '';
    const multi = r.courts.length > 1;
    const used = (x) => r.courts.reduce((t, c) => t + ((x.alloc && x.alloc[c.id]) || 0), 0);
    const rows = list.map((x) => {
      let n = 0;
      if (courtId === null) n = multi ? x.n - used(x) : 0;
      else if (courtId === '') n = 0;
      else n = multi ? (x.alloc && x.alloc[courtId]) || 0 : x.n;
      if (n <= 0) return '';
      const hk = multi && courtId ? courtId : '_';
      const here = Math.min(n, (x.here && x.here[hk]) || 0);
      const step = r.outside.hereOn && r.session.editable
        ? `<div class="btns"><button class="btn sm ghost" type="button" aria-label="到場人數減一" data-oh="${esc(x.id)}" data-ohc="${esc(multi && courtId ? courtId : '')}" data-ohn="${here - 1}" ${here <= 0 ? 'disabled' : ''}>−</button>
            <button class="btn sm" type="button" aria-label="到場人數加一" data-oh="${esc(x.id)}" data-ohc="${esc(multi && courtId ? courtId : '')}" data-ohn="${here + 1}" ${here >= n ? 'disabled' : ''}>＋</button></div>` : '';
      const owe = x.due - x.paid;
      const who = x.comp ? '同行' + (x.name ? '・' + esc(x.name) : '') : '名單外・' + esc(x.source || '其他');
      return `<div class="card person outrow"><div class="row"><div>
          <div class="name">${who} ${n} 人${multi && n !== x.n ? `<span class="muted">（整筆 ${x.n} 人）</span>` : ''}</div>
          <div class="muted">${r.outside.hereOn ? '到場 <b>' + here + '</b>／' + n : '沒有個別名單'}　${owe > 0 ? `<span class="due">未收 ${money(owe)}</span>` : '<span class="paid">已收 ' + money(x.paid) + '</span>'}</div>
        </div>${step}</div></div>`;
    }).join('');
    if (!rows) return '';
    return (courtId === null ? '<div class="group-title">名單外・還沒分面<span class="muted">　到「收班回報」按「分面」</span></div>' : '') + rows;
  }

  /** v3.44：沒付款的人簽到 → 先問要不要現在收（業主 12/16） */
  function openPayPrompt(person, doPresent) {
    modal.innerHTML = `
      <div class="sheet">
        <h2>${esc(person.name)} 還沒付款</h2>
        <p class="muted">${person.cash ? '報名時選了現場付現金。' : '線上還沒付款。'}要付 <b>${money(person.unpaid)}</b>${person.payer ? '（付款人 ' + esc(person.payer) + '）' : ''}</p>
        <button class="btn block amber" id="ppPay">簽到，並現在收款</button>
        <button class="btn block ghost" id="ppLater" style="margin-top:8px">先簽到，等等再收</button>
        <button class="btn block ghost" id="ppCancel" style="margin-top:8px">取消</button>
      </div>`;
    showModal();
    document.getElementById('ppCancel').addEventListener('click', closeModal);
    document.getElementById('ppLater').addEventListener('click', () => { closeModal(); doPresent(); });
    document.getElementById('ppPay').addEventListener('click', async () => {
      closeModal();
      await doPresent();
      const p = state.roster && state.roster.people.find((x) => x.regId === person.regId);
      if (p && p.hasAr && p.unpaid > 0) openCollect(p);
    });
  }

  function personRow(p, can) {
    const pending = p.status === '現場待確認';
    const present = p.attend === '出席';
    const tags = [
      pending ? '<span class="tag orange">現場待確認</span>' : '',
      p.left ? `<span class="tag">離場 ${esc(p.leftTime)}</span>` : '',
      p.isNew ? '<span class="tag blue">新人</span>' : '',
      p.isFree ? '<span class="tag">免費體驗</span>' : '',
      p.source === '現場' && !pending ? '<span class="tag">現場</span>' : '',
      p.dupr ? `<span class="tag">DUPR ${esc(p.dupr)}</span>` : '',
      p.payer ? `<span class="tag green">付款人 ${esc(p.payer)}</span>` : '', // v2.5
      p.rackets ? `<span class="tag orange">🏓 ${p.rackets}</span>` : '', // v2.7：租球拍支數
      p.cash && p.unpaid > 0 ? '<span class="tag orange">現場付現金</span>' : '', // v3.26
    ].join('');
    let pay = '';
    if (p.hasAr) {
      if (p.unpaid > 0 && p.cash) pay = `<span class="due cash">現場付 ${money(p.unpaid)}</span>`; // v3.26
      else if (p.unpaid > 0) pay = `<span class="due">未收 ${money(p.unpaid)}</span>${p.deadline ? `<span class="muted">（期限 ${esc(p.deadline)}）</span>` : ''}`;
      else if (p.pending > 0) pay = '<span class="paid">已付・待對帳</span>';
      else pay = '<span class="paid">已收清</span>';
    }

    let buttons = '';
    if (can && pending) {
      buttons = `
        <button class="btn sm" data-act="accept" data-id="${esc(p.regId)}">接受</button>
        <button class="btn sm ghost" data-act="decline" data-id="${esc(p.regId)}">婉拒</button>`;
    } else if (can) {
      if (!present) buttons += `<button class="btn sm" data-act="present" data-id="${esc(p.regId)}">簽到</button>`;
      if (p.hasAr && p.unpaid > 0) buttons += `<button class="btn sm amber" data-act="collect" data-id="${esc(p.regId)}">收款</button>`;
      buttons += `<button class="btn sm ghost" data-act="more" data-id="${esc(p.regId)}">更多</button>`;
    }

    const status = present ? (p.left ? '已離場' : '✓ ' + esc(p.time) + ' 簽到') : pending ? '超過上限的現場報名' : '尚未簽到';
    return `
      <div class="card person ${present && !p.left ? 'present' : ''} ${pending ? 'pending' : ''} ${p.left ? 'left' : ''}">
        <div class="row">
          <div>
            <div class="name">${esc(p.name)} ${tags}</div>
            <div class="muted">${status}　${pay}</div>
          </div>
          <div class="btns">${buttons}</div>
        </div>
      </div>`;
  }

  /* ----- 輪轉 ----- */

  function drawRotation() {
    const r = state.roster;
    const g = gameOf(state.court);
    if (!g) return '<div class="card muted">這場球敘沒有設定使用場地，請營運在 AppSheet 補上。</div>';
    const can = r.session.editable;
    const n = g.players.length;
    let html = courtChips();
    html += `<div class="card">
      <div class="row"><div class="title">${esc(g.name)}　<span class="muted">上場 ${n} 人</span></div>
      ${g.total ? `<span class="tag green">${g.done}／${g.total} 場</span>` : ''}</div>
      <div class="letters">${g.players.map((p) => `<span><b>${p.letter}</b>${esc(p.name)}</span>`).join('') || '<span class="muted">還沒有人簽到</span>'}</div>
    </div>`;

    if (!g.total) {
      if (n < 4) html += '<div class="card muted">這一面要 4～8 位已簽到的人才能產生輪轉表。人數不夠時可在「點名」把人換到這一面。</div>';
      else if (n > 8) html += '<div class="card muted">超過 8 人，請先在「點名」把人分到其他面（每面 4～8 人）。</div>';
      else if (can) {
        html += `<div class="card">
          ${g.options.length > 1 ? `<label class="inline">場數
            <select id="gGames">${g.options.map((o) => `<option value="${o}" ${o === g.defaultGames ? 'selected' : ''}>${o} 場（每人 ${o * 4 / n} 場）</option>`).join('')}</select></label>
            <p class="muted">${n} 人沒有完美的排法，系統以上場數平均、不重複搭檔、休息不連續為優先。</p>`
            : `<p class="muted">${n} 人共 ${g.defaultGames} 場${n === 8 ? '，每兩人當隊友剛好一次、每人打 7 場' : n === 5 ? '，每場 1 人休息' : '，每兩人當一次隊友'}。</p>`}
          <button class="btn block" data-act="generate">產生輪轉表</button>
          <p class="muted">產生前請確認點名與分面；已有比分後不能重新產生，只能補場或改人。</p>
        </div>`;
      }
      return html;
    }

    html += roundsTable(g, can);
    if (can) {
      html += '<div class="actions">';
      if (!g.done) html += '<button class="btn ghost" data-act="regen">重新產生</button><button class="btn ghost" data-act="clear">清除</button>';
      html += '<button class="btn ghost" data-act="addMatch">補場</button></div>';
    }
    return html;
  }

  function roundsTable(g, can) {
    const byRound = {};
    g.matches.forEach((m) => { (byRound[m.round] = byRound[m.round] || []).push(m); });
    const queue = loadQueue();
    return '<div class="card rounds">' + Object.keys(byRound).map(Number).sort((a, b) => a - b).map((rd) => `
      <div class="round"><div class="rno">第 ${rd} 輪</div><div class="games">
        ${byRound[rd].map((m) => {
          const q = queue[m.id];
          const score = q ? `<span class="tag orange">待上傳 ${q.sa}:${q.sb}</span>` : m.done ? `<b class="sc">${m.sa}:${m.sb}</b>` : '';
          return `<button class="game ${m.done ? 'done' : ''} ${m.hasInactive ? 'warn' : ''}" ${can && !m.done ? `data-act="editMatch" data-id="${esc(m.id)}"` : 'disabled'}>
            <span>${teamText(m.a)}</span><span class="vs">vs</span><span>${teamText(m.b)}</span>${score}
            ${m.hasInactive ? '<span class="tag orange">含離場或已換面的人</span>' : ''}
          </button>`;
        }).join('')}
      </div></div>`).join('') + '</div>';
  }

  function teamText(team) {
    return team.map((p) => esc(p.name)).join('・');
  }

  /* ----- 比分 ----- */

  function drawScores() {
    const r = state.roster;
    const g = gameOf(state.court);
    let html = courtChips();
    if (!g || !g.total) return html + '<div class="card muted">這一面還沒有輪轉表，請先到「輪轉」產生。</div>';
    const queue = loadQueue();
    html += '<p class="muted">點一場 → 輸入兩隊比分 → 儲存，會自動跳到下一場。已完成的也可以點開修改。</p>';
    html += g.matches.map((m) => {
      const q = queue[m.id];
      const sa = q ? q.sa : m.sa;
      const sb = q ? q.sb : m.sb;
      const has = !!(q || m.done);
      const st = q ? '<span class="tag orange">待上傳</span>' : m.done ? '<span class="tag green">已完成</span>' : '<span class="tag">未開始</span>';
      return `<button class="card scorecard ${has ? 'done' : ''}" ${r.session.editable ? `data-act="score" data-id="${esc(m.id)}"` : 'disabled'}>
        <div class="row"><span class="muted">第 ${m.round} 輪・第 ${m.seq} 場</span>${st}</div>
        <div class="teams">
          <div><span>${teamText(m.a)}</span><b>${has ? sa : ''}</b></div>
          <div><span>${teamText(m.b)}</span><b>${has ? sb : ''}</b></div>
        </div>
      </button>`;
    }).join('');
    return html;
  }

  /** 比分輸入：直接填兩隊分數（不選勝隊、不限分數、可平手） */
  function openScore(m) {
    const q = loadQueue()[m.id];
    const sa = q ? q.sa : m.sa;
    const sb = q ? q.sb : m.sb;

    modal.innerHTML = `
      <div class="sheet">
        <h2>第 ${m.round} 輪・第 ${m.seq} 場</h2>
        <p class="muted">輸入兩隊的比分（可平手）。</p>
        <div class="scoreinputs">
          <label>${teamText(m.a)}<input id="sA" type="number" inputmode="numeric" min="0" max="99"></label>
          <label>${teamText(m.b)}<input id="sB" type="number" inputmode="numeric" min="0" max="99"></label>
        </div>
        <div id="sErr" class="warn-text"></div>
        <div class="actions">
          ${m.done ? '<button class="btn ghost" id="sReset">清除比分</button>' : ''}
          <button class="btn ghost" id="sCancel">取消</button>
          <button class="btn" id="sOk">儲存</button>
        </div>
      </div>`;
    showModal();
    const inA = document.getElementById('sA');
    const inB = document.getElementById('sB');
    const errEl = document.getElementById('sErr');
    if (sa !== null && sa !== undefined) inA.value = sa;
    if (sb !== null && sb !== undefined) inB.value = sb;
    inA.focus();
    inA.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') inB.focus(); });
    inB.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') document.getElementById('sOk').click(); });
    document.getElementById('sCancel').addEventListener('click', closeModal);
    const reset = document.getElementById('sReset');
    if (reset) reset.addEventListener('click', () => {
      if (!confirm('清除這一場的比分？')) return;
      removeQueued(m.id);
      rosterAct('resetScore', { matchId: m.id });
    });
    document.getElementById('sOk').addEventListener('click', () => {
      const a = inA.value === '' ? NaN : Number(inA.value);
      const b = inB.value === '' ? NaN : Number(inB.value);
      const e = scoreError(a, b);
      if (e) { errEl.textContent = e; return; }
      saveScore(m, a, b);
    });
  }

  /** 與 GAS scoreError_ 相同的檢查：0 以上的整數即可 */
  function scoreError(sa, sb) {
    if (!isFinite(sa) || !isFinite(sb) || sa < 0 || sb < 0 || sa % 1 || sb % 1) return '比分要填 0 以上的整數';
    if (sa > 99 || sb > 99) return '比分太大，請確認';
    return '';
  }

  /** 先存在手機，再送出；斷線時留在「待上傳」，恢復連線後自動送出 */
  function saveScore(m, sa, sb) {
    const q = loadQueue();
    q[m.id] = { shiftId: state.shiftId, matchId: m.id, sa: sa, sb: sb, at: Date.now() };
    saveQueue(q);
    const g = gameOf(state.court);
    const idx = g.matches.findIndex((x) => x.id === m.id);
    const queued = loadQueue();
    const next = g.matches.slice(idx + 1).concat(g.matches.slice(0, idx))
      .find((x) => !x.done && !queued[x.id]);
    closeModal();
    drawSession();
    flushScores();
    if (next) openScore(next);
    else toast('這一面的比分都輸入完了', 'ok');
  }

  async function flushScores() {
    if (state.flushing) return;
    const q = loadQueue();
    const ids = Object.keys(q);
    if (!ids.length) return;
    state.flushing = true;
    let changed = false;
    try {
      for (const id of ids) {
        const item = q[id];
        try {
          const res = await api('saveScore', { shiftId: item.shiftId, matchId: item.matchId, sa: item.sa, sb: item.sb });
          removeQueued(id);
          changed = true;
          if (item.shiftId === state.shiftId) applyResult(res);
        } catch (e) {
          // v2.4：逾時、系統忙碌也保留在佇列下次再送（比分寫入可重送，不會重複）；v2.3 遇到忙碌會丟掉這筆比分
          if (['NETWORK', 'BAD_RESPONSE', 'TIMEOUT', 'BUSY', 'SERVER_ERROR'].indexOf(e.code) >= 0) break;
          removeQueued(id);
          changed = true;
          toast('比分沒有存成功：' + e.message, 'error');
        }
      }
    } finally {
      state.flushing = false;
    }
    if (changed && state.page === 'checkin' && modal.hidden) drawSession();
  }

  function loadQueue() {
    try {
      return JSON.parse(localStorage.getItem(QUEUE_KEY) || '{}') || {};
    } catch (e) {
      return {};
    }
  }

  function saveQueue(q) {
    try {
      localStorage.setItem(QUEUE_KEY, JSON.stringify(q));
    } catch (e) { /* 無法存在手機時仍會直接送出 */ }
  }

  function removeQueued(id) {
    const q = loadQueue();
    delete q[id];
    saveQueue(q);
  }

  /* ----- 積分 ----- */

  function drawRank() {
    const g = gameOf(state.court);
    let html = courtChips();
    if (!g || !g.standings.length) return html + '<div class="card muted">還沒有場次。</div>';
    html += `<div class="card rank">
      <div class="row"><div class="title">${esc(g.name)}</div><span class="muted">已完成 ${g.done}／${g.total} 場</span></div>
      <table>
        <thead><tr><th>#</th><th class="l">玩家</th><th>場</th><th>勝</th><th>敗</th><th>得</th><th>失</th><th>差</th></tr></thead>
        <tbody>${g.standings.map((x) => `<tr>
          <td>${x.rank}</td><td class="l">${esc(x.name)}</td><td>${x.played}</td><td><b>${x.win}</b></td><td>${x.lose}</td>
          <td>${x.pf}</td><td>${x.pa}</td><td class="${x.diff > 0 ? 'pos' : x.diff < 0 ? 'neg' : ''}">${x.diff > 0 ? '+' : ''}${x.diff}</td></tr>`).join('')}
        </tbody>
      </table>
      <p class="muted">排序：勝場 → 分差 → 得分。學員在學員帳號的球敘頁重新整理即可看到。</p>
    </div>`;
    return html;
  }

  /* ----- 動作 ----- */

  function onAction(ev) {
    const b = ev.currentTarget;
    const id = b.dataset.id;
    const r = state.roster;
    const person = r.people.find((p) => p.regId === id);
    const g = gameOf(state.court);

    switch (b.dataset.act) {
      case 'present': {
        // 先更新畫面，再送出；失敗時 rosterAct 會提示，並重新整理名單
        const doPresent = () => {
          const now = new Date();
          person.attend = '出席';
          person.time = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
          drawSession();
          return rosterAct('checkin', { regId: id, attend: '出席' }, person.name + ' 已簽到')
            .then((res) => { if (!res) refreshRoster(true); });
        };
        if (person.hasAr && person.unpaid > 0) return openPayPrompt(person, doPresent); // v3.44
        return doPresent();
      }
      case 'accept':
        return chooseCourt('接受 ' + person.name + ' 的現場報名', '會成立報名、建立應收並完成簽到。', person.court,
          (courtId) => rosterAct('walkin', { regId: id, decision: 'accept', courtId: courtId }, '已接受'));
      case 'decline':
        if (!confirm('婉拒 ' + person.name + ' 的現場報名？')) return null;
        return rosterAct('walkin', { regId: id, decision: 'decline' }, '已婉拒');
      case 'acceptWait': {
        const w = r.waitlist.find((x) => x.regId === id);
        return chooseCourt('讓候補的 ' + w.name + ' 上場', '會改為已報名、建立應收並完成簽到。', w.court,
          (courtId) => rosterAct('acceptWait', { regId: id, courtId: courtId }, '已接受上場'));
      }
      case 'collect':
        return openCollect(person);
      case 'more':
        return openMore(person);
      case 'generate': {
        const sel = document.getElementById('gGames');
        return rosterAct('generate', { courtId: state.court, games: sel ? Number(sel.value) : undefined });
      }
      case 'regen':
        if (!confirm('重新產生 ' + g.name + ' 的輪轉表？目前的場次會被取代。')) return null;
        return rosterAct('generate', { courtId: state.court, games: g.options.length > 1 ? g.total : undefined });
      case 'clear':
        if (!confirm('清除 ' + g.name + ' 的輪轉表？')) return null;
        return rosterAct('clearRotation', { courtId: state.court });
      case 'addMatch':
        return openMatchEditor(null);
      case 'editMatch':
        return openMatchEditor(g.matches.find((m) => m.id === id));
      case 'score':
        return openScore(g.matches.find((m) => m.id === id));
      default:
        return null;
    }
  }

  /** 選球面：只有一面時直接用 */
  function chooseCourt(title, note, preset, done) {
    const courts = state.roster.courts;
    if (courts.length <= 1) {
      if (!confirm(title + '？\n' + note)) return;
      done(courts.length ? courts[0].id : '');
      return;
    }
    modal.innerHTML = `
      <div class="sheet">
        <h2>${esc(title)}</h2>
        <p class="muted">${esc(note)}請選擇球面：</p>
        <div class="choice">${courts.map((c) => `<button class="btn ${c.id === preset ? '' : 'ghost'}" data-c="${esc(c.id)}">${esc(c.name)}</button>`).join('')}</div>
        <div class="actions"><button class="btn ghost" id="mCancel">取消</button></div>
      </div>`;
    showModal();
    document.getElementById('mCancel').addEventListener('click', closeModal);
    modal.querySelectorAll('[data-c]').forEach((b) => b.addEventListener('click', () => done(b.dataset.c)));
  }

  /** 更多：換面、離場、取消簽到 */
  function openMore(p) {
    const r = state.roster;
    const present = p.attend === '出席';
    const g = r.game.find((x) => x.id === p.court);
    const hasTodo = g && g.matches.some((m) => !m.done);
    const others = r.courts.filter((c) => c.id !== p.court);
    modal.innerHTML = `
      <div class="sheet">
        <h2>${esc(p.name)}</h2>
        <p class="muted">${esc(p.courtName || '未分面')}　${present ? (p.left ? '已離場' : '在場') : '尚未簽到'}</p>
        ${others.length ? `<div class="group-title">換到其他面</div>
          ${p.inMatch
            ? '<p class="muted">他已排進這一面的輪轉表，不能換面。還沒有比分時先到「輪轉」清除；已有比分時請用下方「離場並重排」，再換面並取消離場。</p>'
            : `<div class="choice">${others.map((c) => `<button class="btn ghost" data-move="${esc(c.id)}">${esc(c.name)}</button>`).join('')}</div>`}` : ''}
        <div class="group-title">中途離場</div>
        ${p.left
          ? '<button class="btn ghost block" id="mUndoLeave">取消離場</button>'
          : present
            ? (hasTodo
              ? `<button class="btn block" id="mLeaveRe">離場並重排剩餘場次</button>
                 <button class="btn ghost block" id="mLeave">只標記離場（之後自己改人）</button>
                 <p class="muted">重排：這一面未開始的場次會用剩下的人重新排；已完成的比分保留。</p>`
              : '<button class="btn ghost block" id="mLeave">標記離場</button>')
            : '<p class="muted">尚未簽到。</p>'}
        ${present && !p.left ? '<button class="btn ghost block" id="mUndoCheck">取消簽到（簽錯人時）</button>' : ''}
        ${r.session.racket && r.session.racket.on && p.status === '已報名' ? `<div class="group-title">球拍租借</div>
          <p class="muted">${p.rackets ? '已租 ' + p.rackets + ' 支。' : ''}每支 ${money(r.session.racket.fee)}${r.session.racket.left === null ? '' : '，還可租 ' + r.session.racket.left + ' 支'}</p>
          ${r.session.racket.left === 0 ? '' : '<button class="btn block amber" id="mRent">現場租球拍</button>'}` : ''}
        <div class="actions"><button class="btn ghost" id="mCancel">關閉</button></div>
      </div>`;
    showModal();
    const on = (sel, fn) => { const el = document.getElementById(sel); if (el) el.addEventListener('click', fn); };
    on('mCancel', closeModal);
    on('mUndoLeave', () => rosterAct('leave', { regId: p.regId, undo: true }));
    on('mLeaveRe', () => rosterAct('leave', { regId: p.regId, reschedule: true }));
    on('mLeave', () => rosterAct('leave', { regId: p.regId }));
    on('mUndoCheck', () => rosterAct('checkin', { regId: p.regId, attend: '未簽到' }, '已取消簽到'));
    on('mRent', () => openRent(p));
    modal.querySelectorAll('[data-move]').forEach((b) => b.addEventListener('click', () =>
      rosterAct('moveCourt', { regId: p.regId, courtId: b.dataset.move }, '已換到 ' + b.textContent)));
  }

  /** 補場（m＝null）或改人／刪除未開始的場次 */
  function openMatchEditor(m) {
    const g = gameOf(state.court);
    if (g.players.length < 4) { toast('這一面在場不到 4 人', 'error'); return; }
    const cur = m ? m.a.concat(m.b).map((x) => x.id) : g.players.slice(0, 4).map((x) => x.id);
    const sel = (i) => `<select data-slot="${i}">${g.players.map((p) =>
      `<option value="${esc(p.id)}" ${p.id === cur[i] ? 'selected' : ''}>${p.letter} ${esc(p.name)}</option>`).join('')}
      ${cur[i] && !g.players.some((p) => p.id === cur[i]) ? '<option value="" selected>（不在這一面，請換人）</option>' : ''}</select>`;
    modal.innerHTML = `
      <div class="sheet">
        <h2>${m ? '第 ' + m.round + ' 輪・第 ' + m.seq + ' 場' : '補一場（' + esc(g.name) + '）'}</h2>
        <div class="teamedit"><div><b>A 隊</b>${sel(0)}${sel(1)}</div><div><b>B 隊</b>${sel(2)}${sel(3)}</div></div>
        <div class="actions">
          ${m ? '<button class="btn ghost" id="eDel">刪除這一場</button>' : ''}
          <button class="btn ghost" id="eCancel">取消</button>
          <button class="btn" id="eOk">${m ? '儲存' : '新增'}</button>
        </div>
      </div>`;
    showModal();
    document.getElementById('eCancel').addEventListener('click', closeModal);
    const del = document.getElementById('eDel');
    if (del) del.addEventListener('click', () => {
      if (!confirm('刪除這一場？')) return;
      rosterAct('deleteMatch', { matchId: m.id });
    });
    document.getElementById('eOk').addEventListener('click', () => {
      const players = Array.from(modal.querySelectorAll('[data-slot]')).map((s) => s.value);
      if (new Set(players).size !== 4 || players.some((x) => !x)) { toast('四位選手不可重複', 'error'); return; }
      if (m) rosterAct('editMatch', { matchId: m.id, players: players });
      else rosterAct('addMatch', { courtId: state.court, players: players });
    });
  }

  function openCollect(p) {
    const methods = state.roster.payMethods;
    // v2.5：同一付款人（家長＋孩子）還有未收的 → 可勾選一起收，一次送出
    const mates = (state.roster.people || []).filter((x) =>
      x.regId !== p.regId && p.payerKey && x.payerKey === p.payerKey && x.hasAr && x.unpaid > 0 && x.status !== '現場待確認');
    const mateHtml = mates.length ? `
        <div class="card" style="margin:8px 0;padding:8px 10px">
          <div class="muted">同一付款人${p.payer ? '（' + esc(p.payer) + '）' : ''}還有未收，可一起收清：</div>
          ${mates.map((x) => `<label style="display:flex;gap:8px;align-items:center;margin:4px 0">
            <input type="checkbox" class="cMate" value="${esc(x.regId)}" data-amt="${x.unpaid}" checked style="width:auto">
            <span>${esc(x.name)}　${money(x.unpaid)}</span></label>`).join('')}
        </div>` : '';
    modal.innerHTML = `
      <div class="sheet">
        <h2>收款：${esc(p.name)}</h2>
        <p class="muted">應收 ${money(p.due)}　已收 ${money(p.paid)}　未收 <b>${money(p.unpaid)}</b>${p.payer ? '　付款人 ' + esc(p.payer) : ''}${p.cash ? '・學員選現場付現金' : ''}</p>
        ${mateHtml}
        <label>金額<input id="cAmount" type="number" inputmode="numeric" min="1" value="${p.unpaid}"></label>
        <p class="muted" id="cMateHint" hidden>一起收時每人收未收全額，合計 <b id="cMateSum"></b></p>
        <label>付款方式
          <select id="cMethod">${methods.map((m) => `<option${p.cash && m === '現金' ? ' selected' : ''}>${esc(m)}</option>`).join('')}</select>
        </label>
        <label id="cLast5Wrap" hidden>帳號末五碼<input id="cLast5" inputmode="numeric" maxlength="5"></label>
        <label>備註<input id="cNote" maxlength="200"></label>
        <p class="muted">送出後為「待確認」，由營運對帳後確認。</p>
        <div class="actions">
          <button class="btn ghost" id="cCancel">取消</button>
          <button class="btn" id="cOk">確認收款</button>
        </div>
      </div>`;
    showModal();
    const method = document.getElementById('cMethod');
    method.addEventListener('change', () => {
      document.getElementById('cLast5Wrap').hidden = method.value !== '轉帳';
    });
    const amountEl = document.getElementById('cAmount');
    const checkedMates = () => [...modal.querySelectorAll('.cMate:checked')];
    const syncMates = () => {
      const picked = checkedMates();
      const together = picked.length > 0;
      amountEl.disabled = together;
      if (together) amountEl.value = p.unpaid;
      document.getElementById('cMateHint').hidden = !together;
      document.getElementById('cMateSum').textContent =
        money(p.unpaid + picked.reduce((s, el) => s + Number(el.dataset.amt || 0), 0));
    };
    modal.querySelectorAll('.cMate').forEach((el) => el.addEventListener('change', syncMates));
    syncMates();
    document.getElementById('cCancel').addEventListener('click', closeModal);
    document.getElementById('cOk').addEventListener('click', () => rosterAct('collect', {
      regId: p.regId,
      regIds: checkedMates().length ? [p.regId].concat(checkedMates().map((el) => el.value)) : undefined,
      amount: document.getElementById('cAmount').value,
      method: method.value,
      last5: document.getElementById('cLast5').value,
      note: document.getElementById('cNote').value,
    }, '已記錄收款'));
  }

  /** v2.7：現場租球拍 — 選支數＋付款方式，送出＝新增應收（球拍租借）＋收款（待確認） */
  function openRent(p) {
    const rk = state.roster.session.racket;
    const methods = state.roster.payMethods;
    const max = Math.min(4, rk.left === null ? 4 : rk.left);
    if (max < 1) { toast('球拍已經租完了', 'error'); return; }
    modal.innerHTML = `
      <div class="sheet">
        <h2>現場租球拍：${esc(p.name)}</h2>
        <p class="muted">每支 ${money(rk.fee)}，不收押金${rk.left === null ? '' : '；還可租 ' + rk.left + ' 支'}。${p.rackets ? '線上已租 ' + p.rackets + ' 支。' : ''}</p>
        <label>支數<select id="rN">${Array.from({ length: max }, (_, i) => `<option value="${i + 1}">${i + 1} 支</option>`).join('')}</select></label>
        <p>應收 <b id="rSum">${money(rk.fee)}</b></p>
        <label>付款方式<select id="rMethod">${methods.map((m) => `<option>${esc(m)}</option>`).join('')}</select></label>
        <label id="rLast5Wrap" hidden>帳號末五碼<input id="rLast5" inputmode="numeric" maxlength="5"></label>
        <p class="muted">送出後記一筆收款（待確認），由營運對帳。</p>
        <div class="actions">
          <button class="btn ghost" id="rCancel">取消</button>
          <button class="btn" id="rOk">確認租出並收款</button>
        </div>
      </div>`;
    showModal();
    const nEl = document.getElementById('rN');
    const method = document.getElementById('rMethod');
    nEl.addEventListener('change', () => { document.getElementById('rSum').textContent = money(Number(nEl.value) * rk.fee); });
    method.addEventListener('change', () => { document.getElementById('rLast5Wrap').hidden = method.value !== '轉帳'; });
    document.getElementById('rCancel').addEventListener('click', closeModal);
    document.getElementById('rOk').addEventListener('click', () => rosterAct('rentRacket', {
      regId: p.regId, n: Number(nEl.value), method: method.value, last5: document.getElementById('rLast5').value,
    }));
  }

  /* ---------- v3.44：手機返回鍵（業主 12/16：按返回直接跳回官方帳號）----------
   * 開視窗、離開排班頁時各留一筆瀏覽紀錄；按返回＝先關視窗 → 再回排班 → 最外層才離開
   */
  const nav = { stack: [], skip: 0 };
  function navPush(kind) {
    if (nav.stack[nav.stack.length - 1] === kind) return;
    nav.stack.push(kind);
    try { history.pushState({ k: kind, n: nav.stack.length }, ''); } catch (e) { nav.stack.pop(); }
  }
  /** 畫面自己關掉（按取消、切回排班）→ 把那筆紀錄退掉，不然之後要多按一次返回 */
  function navDrop(kind) {
    const i = nav.stack.lastIndexOf(kind);
    if (i < 0) return;
    nav.stack.splice(i, 1);
    nav.skip += 1;
    try { history.back(); } catch (e) { nav.skip -= 1; }
  }
  window.addEventListener('popstate', () => {
    if (nav.skip > 0) { nav.skip -= 1; return; }
    const k = nav.stack.pop();
    if (k === 'modal') { modal.hidden = true; modal.innerHTML = ''; return; }
    if (k === 'page' && state.me) { state.page = 'shifts'; window.scrollTo(0, 0); route(); }
  });
  function showModal() {
    modal.hidden = false;
    navPush('modal');
  }

  function closeModal() {
    if (!modal.hidden) navDrop('modal');
    modal.hidden = true;
    modal.innerHTML = '';
  }

  /** 抓完整名單（force＝不管是否有視窗開著） */
  async function refreshRoster(force) {
    if (!state.shiftId || (!force && (state.busy || !modal.hidden))) return;
    try {
      const sid = state.shiftId;
      const got = await api('roster', { shiftId: sid });
      state.rosters[sid] = got;
      delete state.rosterOld[sid];
      if (sid !== state.shiftId) return; // 讀的時候已經換到別面
      state.roster = got;
      saveSnap();
      if (state.page === 'checkin' && modal.hidden) drawSession();
    } catch (e) {
      if (e.code === 'AUTH_EXPIRED') { stopPoll(); toast(e.message, 'error'); }
    }
  }

  /** 30 秒輪詢：先比對簽章（只讀報名與對戰），有變動或每 5 次才抓完整名單 */
  async function pollRoster(now) {
    if (state.busy || !modal.hidden || !state.shiftId || !state.roster) return;
    state.pollCount += 1;
    if (!now && state.pollCount % FULL_EVERY === 0) return refreshRoster();
    try {
      const r = await api('poll', { shiftId: state.shiftId, sig: state.roster.sig });
      if (r.changed) refreshRoster();
    } catch (e) {
      if (e.code === 'AUTH_EXPIRED') { stopPoll(); toast(e.message, 'error'); }
    }
  }

  /** 學員會用據點 QR 自助簽到，名單每 30 秒檢查一次 */
  function startPoll() {
    stopPoll();
    state.pollTimer = setInterval(() => {
      if (document.visibilityState === 'visible') pollRoster();
    }, POLL_MS);
  }

  function stopPoll() {
    if (state.pollTimer) clearInterval(state.pollTimer);
    state.pollTimer = null;
  }

  /* ---------- 收班回報 ---------- */

  async function renderReport() {
    let r;
    try {
      const shiftId = await pickShift('report');
      if (!shiftId) return;
      if (!state.roster || state.roster.shift.shiftId !== shiftId || state.stale) {
        loading();
        state.roster = await api('roster', { shiftId: shiftId });
        state.rosters[shiftId] = state.roster;
        saveSnap();
      }
      r = state.roster;
    } catch (e) {
      state.shiftId = '';
      return showFatal(e);
    }
    const s = r.session;
    const sh = r.shift;
    const sum = r.summary;
    const notDone = r.game.reduce((n, g) => n + (g.total - g.done), 0);
    const hand = sum.systemHand === undefined ? sum.systemCash : sum.systemHand; // v3.9
    const can = s.editable;

    app.innerHTML = `
      <h1>收班回報</h1>
      ${siblingCaps()}
      <div class="card head">
        <div class="muted">${esc(s.date)}　${esc(s.start)}–${esc(s.end)}　${esc(s.venue)}</div>
        <div class="title">${esc(s.name)}</div>
        ${notDone ? `<p class="warn-text">還有 ${notDone} 場沒有比分；沒打的場次可在「輪轉」刪除。</p>` : ''}
      </div>
      ${unpaidCard(r, can)}
      ${outsideCard(r, can)}
      <form id="fReport" class="card form">
        <div class="cashbox">
          <div>本場應交 <b>${money(hand)}</b></div>
          <div class="muted">＝我收的現金 ${money(sum.systemCash)}（名單內報名 ${money(sum.systemCash - (sum.racketCash || 0) - (sum.outsideCash || 0))}${s.racket && s.racket.on ? '・租拍 ' + money(sum.racketCash || 0) : ''}${sum.outsideCash ? '・名單外 ' + money(sum.outsideCash) : ''}）${sum.systemPickle ? '＋匹客城 ' + money(sum.systemPickle) : ''}</div>
          <div class="muted">轉帳、LINE Pay 已直接進公司帳戶，不算應交</div>
        </div>
        <p class="muted">應交＝應該要給公司的錢。<b>當月收的錢請在月底前全部繳回公司</b>（轉帳或交給主理人），繳回後到「資料 → 應交與交付」記錄。場主費由公司另外匯給你。</p>
        <label>手上這場的錢和應交一樣嗎？</label>
        <div class="choice" style="margin-top:6px">
          <label style="margin:0;font-weight:400"><input type="radio" name="match" value="1" style="width:auto;display:inline" ${sh.cash === '' || sh.cash === hand ? 'checked' : ''}> 一樣</label>
          <label style="margin:0;font-weight:400"><input type="radio" name="match" value="0" style="width:auto;display:inline" ${sh.cash !== '' && sh.cash !== hand ? 'checked' : ''}> 不一樣</label>
        </div>
        <label id="cashWrap" hidden>手上實際的錢（現金＋匹客城）<input name="cash" type="number" inputmode="numeric" min="0" value="${esc(sh.cash === '' ? hand : sh.cash)}"></label>
        <div id="cashDiff" class="muted"></div>
        <label id="cashReasonWrap" hidden>原因<textarea name="cashReason" rows="2" placeholder="例如找零少 50、一位朋友免費">${esc(sh.cashReason || '')}</textarea></label>
        ${r.fields.newcomers ? `<label>新人接待人數<input name="newcomers" type="number" inputmode="numeric" min="0" value="${esc(sh.newcomers === '' ? sum.newcomers : sh.newcomers)}"></label>` : ''}
        <label>球具狀況
          <select name="equip">
            <option value="">請選擇</option>
            ${r.equipOptions.map((o) => `<option ${o === sh.equip ? 'selected' : ''}>${esc(o)}</option>`).join('')}
          </select>
        </label>
        <label>場地異常<textarea name="venueIssue" rows="2" placeholder="沒有可留空">${esc(sh.venueIssue)}</textarea></label>
        <label>現場問題<textarea name="issue" rows="3" placeholder="例如學員反映、受傷、爭議">${esc(sh.issue)}</textarea></label>
        <p class="muted">球具異常、場地異常、現場問題或現金差異，送出後會通知總場主。</p>
        <button class="btn block" type="submit" ${s.editable ? '' : 'disabled'}>送出回報</button>
      </form>`;

    const form = document.getElementById('fReport');
    const diff = document.getElementById('cashDiff');
    const showDiff = () => {
      const same = form.match.value !== '0';
      document.getElementById('cashWrap').hidden = same;
      if (same) form.cash.value = hand;
      const v = form.cash.value;
      if (v === '') { diff.textContent = ''; document.getElementById('cashReasonWrap').hidden = true; return; }
      const d = Number(v) - hand;
      diff.textContent = d === 0 ? (same ? '' : '和應交一樣，請改選「一樣」') : '比應交' + (d > 0 ? '多 ' : '少 ') + Math.abs(d) + ' 元，請寫原因';
      diff.className = d === 0 ? 'ok-text' : 'warn-text';
      document.getElementById('cashReasonWrap').hidden = d === 0;
    };
    form.cash.addEventListener('input', showDiff);
    form.querySelectorAll('input[name=match]').forEach((el) => el.addEventListener('change', showDiff));
    showDiff();
    app.querySelectorAll('[data-rep]').forEach((b) => b.addEventListener('click', () => onReportAction(b))); // v3.9
    bindCaps();

    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const res = await act(() => api('report', {
        shiftId: state.shiftId,
        cash: form.cash.value,
        cashReason: form.cashReason.value,
        newcomers: form.newcomers ? form.newcomers.value : '',
        equip: form.equip.value,
        venueIssue: form.venueIssue.value,
        issue: form.issue.value,
      }), '回報已送出');
      if (res) applyResult(res);
    });
  }

  /* ---------- v3.9：收班回報的收款、名單外收入、臨時租拍 ---------- */

  /** 名單內還沒收清的人（系統報名、未付款）→ 直接收款 */
  function unpaidCard(r, can) {
    const list = (r.people || []).filter((p) => p.status === '已報名' && p.hasAr && p.unpaid > 0);
    if (!list.length) return '';
    // v3.26：學員選現場付現金的排前面、分一組
    const row = (p) => `
          <div class="row" style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin:6px 0">
            <span>${esc(p.name)}${p.payer ? '<span class="muted">（付款人 ' + esc(p.payer) + '）</span>' : ''}　<span class="due">${p.cash ? '現場付' : '未收'} ${money(p.unpaid)}</span>${p.attend === '出席' ? '' : ' <span class="muted">未簽到</span>'}</span>
            ${can ? `<button class="btn sm amber" type="button" data-rep="collect" data-id="${esc(p.regId)}">收款</button>` : ''}
          </div>`;
    const cash = list.filter((p) => p.cash);
    const other = list.filter((p) => !p.cash);
    const group = (title, arr) => arr.length ? `<div class="muted" style="margin-top:8px;font-weight:700">${title}（${arr.length} 人）</div>` + arr.map(row).join('') : '';
    return `
      <div class="card">
        <h2>還沒收款 <span class="muted">${list.length} 人・${money(list.reduce((t, p) => t + p.unpaid, 0))}</span></h2>
        <p class="muted">現場有收錢就按「收款」登錄金額，應交金額才會算進去；沒來或沒收到可以不收，營運會在待處理看到。</p>
        ${cash.length && other.length ? group('現場付現金', cash) + group('線上轉帳還沒付', other) : list.map(row).join('')}
      </div>`;
  }

  /** 名單外（匹客城／IG／其他）與臨時租拍 */
  function outsideCard(r, can) {
    const o = r.outside;
    if (!o || !o.on) return '';
    const rk = r.session.racket;
    const rows = o.list.map((x) => {
      const what = x.kind === 'racket' ? `臨時租拍 ${x.n} 支` : `${esc(x.comp ? '同行' + (x.name ? '・' + x.name : '') : x.source || '名單外')} ${x.n} 人`;
      const gap = x.due - x.paid;
      return `
        <div class="row" style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin:6px 0">
          <span>${what}${whereText(x, o.courts) ? '<br><span class="muted">' + whereText(x, o.courts) + '</span>' : ''}<br><span class="muted">應收 ${money(x.due)}・實收 ${money(x.paid)}${x.method ? '（' + esc(x.method) + '）' : ''}${gap > 0 ? '・<span class="warn-text">差 ' + money(gap) + '</span>' : ''}${x.note ? '・' + esc(x.note) : ''}</span></span>
          <span style="display:flex;gap:6px;flex:0 0 auto;flex-wrap:wrap;justify-content:flex-end">${can && !x.comp && x.kind !== 'racket' && o.courts && o.courts.length ? `<button class="btn sm" type="button" data-rep="outCourt" data-id="${esc(x.id)}">分面</button>` : ''}
          ${can && !x.paid ? `<button class="btn sm" type="button" data-rep="outPay" data-id="${esc(x.id)}">補實收</button>` : ''}
          ${can && x.mine && !x.comp && (!x.status || x.status === '待確認') ? `<button class="btn sm ghost" type="button" data-rep="outDel" data-id="${esc(x.id)}">刪除</button>` : ''}</span>
        </div>`;
    }).join('');
    return `
      <div class="card">
        <h2>名單外收入</h2>
        <p class="muted">不在系統名單的人（匹客城、IG、其他），填人數和實收就好，不用逐一登記。名單外的人租球拍記在「臨時租拍」。</p>
        ${rows || '<p class="muted">還沒有記錄。</p>'}
        ${can ? `<div class="btns">
          <button class="btn sm" type="button" data-rep="outAdd" data-kind="signup">＋名單外報名</button>
          ${rk && rk.on ? '<button class="btn sm" type="button" data-rep="outAdd" data-kind="racket">＋臨時租拍</button>' : ''}
        </div>` : ''}
      </div>`;
  }

  function onReportAction(b) {
    const r = state.roster;
    const id = b.dataset.id;
    switch (b.dataset.rep) {
      case 'collect': {
        const p = r.people.find((x) => x.regId === id);
        return p ? openCollect(p) : null;
      }
      case 'outAdd':
        return openOutside(b.dataset.kind);
      case 'outPay': { // v3.12：提前登記、還沒填實收的名單外報名
        const x = r.outside.list.find((y) => y.id === id);
        return x ? openOutsidePay(x) : null;
      }
      case 'outCourt': { // v3.37：分面
        const x = r.outside.list.find((y) => y.id === id);
        return x ? openOutsideCourt(x, r.outside.courts, (data) => rosterAct('outsideCourt', data)) : null;
      }
      case 'outDel':
        if (!confirm('刪除這筆名單外紀錄？')) return null;
        return rosterAct('outsideDelete', { id: id }, '已刪除');
      default:
        return null;
    }
  }

  function openOutsidePay(x) {
    const o = state.roster.outside;
    modal.innerHTML = `
      <div class="sheet">
        <h2>補實收</h2>
        <p class="muted">${esc(x.source || '名單外')} ${x.n} 人・應收 ${money(x.due)}</p>
        <label>實收金額<input id="pGot" type="number" inputmode="numeric" min="1" value="${x.due}"></label>
        <label>收款方式<select id="pMethod">${o.methods.map((m) => `<option>${esc(m)}</option>`).join('')}</select></label>
        <label id="pLast5Wrap" hidden>帳號末五碼<input id="pLast5" inputmode="numeric" maxlength="5"></label>
        <div class="actions">
          <button class="btn ghost" id="pCancel">取消</button>
          <button class="btn" id="pOk">送出</button>
        </div>
      </div>`;
    showModal();
    const method = document.getElementById('pMethod');
    method.value = x.source === '匹客城' ? '匹客城' : '現金';
    method.addEventListener('change', () => { document.getElementById('pLast5Wrap').hidden = method.value !== '轉帳'; });
    document.getElementById('pCancel').addEventListener('click', closeModal);
    document.getElementById('pOk').addEventListener('click', () => rosterAct('outsidePay', {
      id: x.id, received: document.getElementById('pGot').value, method: method.value, last5: document.getElementById('pLast5').value,
    }));
  }

  function openOutside(kind) {
    const r = state.roster;
    const o = r.outside;
    const racket = kind === 'racket';
    const rk = r.session.racket;
    const unit = racket ? rk.fee : r.session.fee;
    const max = racket ? Math.min(20, rk.left === null ? 20 : rk.left) : 40;
    if (racket && max < 1) { toast('球拍已經租完了', 'error'); return; }
    modal.innerHTML = `
      <div class="sheet">
        <h2>${racket ? '臨時租拍（名單外的人）' : '名單外報名'}</h2>
        ${racket ? `<p class="muted">每支 ${money(unit)}${rk.left === null ? '' : '；還可租 ' + rk.left + ' 支'}。名單內的人租拍請在點名頁按「更多」。</p>`
          : `<p class="muted">本場報名費每人 ${money(unit)}。</p>
        <label>來源<select id="oSource">${o.sources.map((x) => `<option>${esc(x)}</option>`).join('')}</select></label>`}
        <label>${racket ? '支數' : '人數'}<input id="oN" type="number" inputmode="numeric" min="1" max="${max}" value="1"></label>
        ${racket ? '' : courtSelect(o.courts)}
        <p>應收 <b id="oDue">${money(unit)}</b></p>
        <label>實收金額<input id="oGot" type="number" inputmode="numeric" min="0" value="${unit}"></label>
        <p class="muted" id="oGap"></p>
        <label>收款方式<select id="oMethod">${o.methods.filter((m) => !racket || m !== '匹客城').map((m) => `<option>${esc(m)}</option>`).join('')}</select></label>
        <label id="oLast5Wrap" hidden>帳號末五碼<input id="oLast5" inputmode="numeric" maxlength="5"></label>
        <label>備註<input id="oNote" maxlength="150" placeholder="例：一位租拍、兩位 IG 報名"></label>
        <p class="muted">現金和匹客城的錢在你手上，會算進應交金額；送出後為「待確認」，由營運對帳。</p>
        <div class="actions">
          <button class="btn ghost" id="oCancel">取消</button>
          <button class="btn" id="oOk">送出</button>
        </div>
      </div>`;
    showModal();
    const nEl = document.getElementById('oN');
    const gotEl = document.getElementById('oGot');
    const method = document.getElementById('oMethod');
    const src = document.getElementById('oSource');
    let gotTouched = false;
    const sync = () => {
      const n = Math.max(0, Math.floor(Number(nEl.value) || 0));
      const due = n * unit;
      document.getElementById('oDue').textContent = money(due);
      if (!gotTouched) gotEl.value = due;
      const gap = due - (Number(gotEl.value) || 0);
      const g = document.getElementById('oGap');
      g.textContent = gap > 0 ? '比應收少 ' + gap + ' 元，差額會留給營運處理；原因可寫在備註' : gap < 0 ? '比應收多 ' + (-gap) + ' 元' : '';
      g.className = gap ? 'warn-text' : 'muted';
      document.getElementById('oLast5Wrap').hidden = method.value !== '轉帳';
    };
    nEl.addEventListener('input', sync);
    gotEl.addEventListener('input', () => { gotTouched = true; sync(); });
    method.addEventListener('change', sync);
    if (src) src.addEventListener('change', () => { method.value = src.value === '匹客城' ? '匹客城' : '現金'; sync(); });
    if (src) method.value = src.value === '匹客城' ? '匹客城' : '現金';
    sync();
    document.getElementById('oCancel').addEventListener('click', closeModal);
    document.getElementById('oOk').addEventListener('click', () => rosterAct('outsideAdd', {
      kind: racket ? 'racket' : 'signup',
      source: src ? src.value : '',
      n: Number(nEl.value),
      received: gotEl.value,
      method: method.value,
      last5: document.getElementById('oLast5').value,
      note: document.getElementById('oNote').value,
      alloc: racket ? undefined : courtAlloc(nEl.value),
    }));
  }

  /* ---------- 我的資料（註冊／修改） ---------- */

  function renderProfile(isRegister) {
    const p = state.me.profile || {};
    app.innerHTML = `
      <h1>${isRegister ? '場主註冊' : '我的資料'}</h1>
      <form id="fProfile" class="card form">
        ${isRegister ? '<p class="muted">送出後由總場主審核，核准後即可使用排班與點名。</p>' : ''}
        <label>姓名<input name="name" required maxlength="20" value="${esc(p.name || state.me.lineName || '')}" ${isRegister ? '' : 'disabled'}></label>
        <label>手機<input name="phone" type="tel" inputmode="tel" required placeholder="0912345678" value="${esc(p.phone || '')}"></label>
        <label>Email<input name="email" type="email" required placeholder="常用的 Gmail" value="${esc(p.email || '')}"></label>
        ${isRegister ? '' : '<p class="muted">姓名、角色與費率由管理員設定，需要修改請在聊天室告訴總場主。</p>'}
        <button class="btn block" type="submit">${isRegister ? '送出註冊' : '儲存'}</button>
      </form>`;

    const form = document.getElementById('fProfile');
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const data = { name: form.name.value, phone: form.phone.value, email: form.email.value };
      if (isRegister) {
        const res = await act(() => api('register', data), '已送出');
        if (res) { state.me = await api('me'); saveSnap(); route(); }
      } else {
        const res = await act(() => api('updateProfile', data), '已儲存');
        if (res) { state.me = res; saveSnap(); }
      }
    });
    if (!isRegister) {
      // v3.9：應交與交付（月底和場主費一起結；月中可先交付）
      app.insertAdjacentHTML('beforeend', '<div class="card" id="dueCard"><h2>應交與交付</h2>' +
        '<p class="muted"><b>應交</b>＝你收的現金＋匹客城，應該要給公司的錢。<b>交付</b>＝你實際已經繳回公司的錢。<br>當月收的錢請在月底前（最晚次月 5 日）全部繳回，繳回後在這裡記錄。場主費由公司每月另外匯給你，不會互抵。</p>' +
        '<div id="dueBox"><button class="btn ghost block" type="button" id="dueOpen">查看本月應交</button></div></div>');
      document.getElementById('dueOpen').addEventListener('click', () => openDue());
      if (state.wantDue && !state.stale) { state.wantDue = false; openDue(); }
      app.insertAdjacentHTML('beforeend', '<div class="card" id="bankCard"><h2>匯款帳戶</h2>' +
        '<p class="muted">場主費、教練費會匯到這個帳戶。同時是場主和教練的人只要填一次，兩邊共用。</p>' +
        '<div id="bankBox"><button class="btn ghost block" type="button" id="bankOpen">查看／修改匯款帳戶</button></div></div>');
      document.getElementById('bankOpen').addEventListener('click', openBank);
      if (state.wantBank && !state.stale) { state.wantBank = false; openBank(); }
      // v3.7：可排時間（據點、每週時段、不可排日期；和教練 OA 共用）
      app.insertAdjacentHTML('beforeend', '<div class="card" id="availCard"><h2>可排時間</h2>' +
        '<p class="muted">可以安排的據點、每週時段，和不能排班的日期。同時是場主和教練的人填一次，兩邊共用。</p>' +
        '<div id="availBox"><button class="btn ghost block" type="button" id="availOpen">查看／修改可排時間</button></div></div>');
      document.getElementById('availOpen').addEventListener('click', openAvail);
      if (state.wantAvail && !state.stale) { state.wantAvail = false; openAvail(); document.getElementById('availCard').scrollIntoView(); }
    }
  }

  /* ---------- v3.9 應交與交付（打開才讀） ---------- */
  const dueOpen = { ym: '', set: new Set() }; // v3.23：每天的應交 展開了哪幾天
  async function openDue(ym) {
    const box = document.getElementById('dueBox');
    if (!box) return;
    box.innerHTML = '<p class="muted">讀取中…</p>';
    try {
      drawDue(await api('dueGet', { ym: ym || '' }));
    } catch (e) {
      box.innerHTML = '<p class="warn-text">' + esc(e.message) + '</p><button class="btn ghost block" type="button" id="dueOpen">再試一次</button>';
      document.getElementById('dueOpen').addEventListener('click', () => openDue(ym));
    }
  }

  function drawDue(d, adding) {
    const box = document.getElementById('dueBox');
    if (!box) return;
    const mlabel = (ym) => Number(ym.slice(5)) + ' 月';
    const chips = '<div class="chips">' + [d.cur, d.prev].map((ym) => `<button type="button" class="${ym === d.ym ? 'on' : ''}" data-dym="${ym}">${mlabel(ym)}</button>`).join('') + '</div>';
    // v3.23：每天一行，點開看每一場（活動、地點、時段、錢的組成）；預設只展開最近一天
    if (dueOpen.ym !== d.ym) { dueOpen.ym = d.ym; dueOpen.set = new Set(d.days.length ? [d.days[d.days.length - 1].date] : []); }
    const how = (x) => [x.cash ? '現金 ' + money(x.cash) : '', x.pickle ? '匹客城 ' + money(x.pickle) : ''].filter(Boolean).join('・');
    const allOpen = d.days.length > 0 && d.days.every((x) => dueOpen.set.has(x.date));
    const days = d.days.length ? '<div class="due-days">' + d.days.map((x) => {
      const open = dueOpen.set.has(x.date);
      const items = x.items || [];
      const body = open ? '<div class="due-items">' + (items.length ? items.map((it) => `<div class="due-item">
          <div class="row"><b>${esc(it.name)}</b><span>${money(it.total)}</span></div>
          ${it.venue || it.courts || it.start ? `<div class="muted">${esc([it.venue, it.courts ? it.courts : '', it.start ? it.start + (it.end ? '–' + it.end : '') : ''].filter(Boolean).join('・'))}${it.status === '取消' ? ' <span class="tag orange">已取消</span>' : ''}</div>` : ''}
          <div class="muted small">${esc(how(it))}${it.parts ? '（' + esc(it.parts) + '）' : ''}</div>
        </div>`).join('') : `<div class="due-item muted">${esc(how(x))}</div>`) + '</div>' : '';
      return `<div class="due-day"><button type="button" class="due-head" data-dday="${esc(x.date)}" aria-expanded="${open}">
          <span><b>${esc(dayText(x.date))}</b> <span class="muted">・${items.length || 1} 場</span></span>
          <span><b>${money(x.total != null ? x.total : x.cash + x.pickle)}</b> <span class="muted">${open ? '▲' : '▼'}</span></span>
        </button>${body}</div>`;
    }).join('') + '</div>' : '<p class="muted">這個月還沒有現金或匹客城的收款。</p>';
    const allBtn = d.days.length > 1 ? `<button class="btn sm ghost" type="button" id="dueAll">${allOpen ? '全部收合' : '全部展開'}</button>` : '';
    const hands = d.hands.map((h) => `<div class="row" style="margin:6px 0"><span>${esc(h.date.slice(5).replace('-', '/'))}　${money(h.amount)}<br><span class="muted">${esc(h.method)}${h.last5 ? '・末五碼 ' + esc(h.last5) : ''}${h.note ? '・' + esc(h.note) : ''}</span></span>` +
      `<span>${h.status === '已確認' ? '<span class="tag green">已確認</span>' : h.status === '有誤' ? '<span class="tag orange">有誤</span>' : '<span class="tag">待確認</span> <button class="btn sm ghost" type="button" data-ddel="' + esc(h.id) + '">刪除</button>'}</span></div>`).join('');
    box.innerHTML = chips + `
      <div class="ov-grid three duesum">
        <div><b>${money(d.due)}</b><span>${mlabel(d.ym)}應交</span></div>
        <div><b>${money(d.handed)}</b><span>已交付</span></div>
        <div class="${d.left > 0 ? 'warn' : ''}"><b>${money(d.left)}</b><span>還沒繳回</span></div>
      </div>
      <p class="muted">現金 ${money(d.cash)}・匹客城 ${money(d.pickle)}${d.left > 0 ? '　→ 請在月底前繳回公司' : ''}</p>
      <div class="row" style="margin-top:12px"><h2 style="margin:0">每天的應交</h2>${allBtn}</div>${days}
      <h2 style="margin-top:12px">繳回紀錄</h2>${hands || '<p class="muted">還沒有繳回紀錄。</p>'}
      ${d.on ? (adding ? `
      <form id="fDue" class="form">
        <label>交付日期<input name="date" type="date" required value="${esc(todayStr())}"></label>
        <label>金額<input name="amount" type="number" inputmode="numeric" min="1" required></label>
        <label>方式<select name="method">${d.methods.map((m) => '<option>' + esc(m) + '</option>').join('')}</select></label>
        <label id="dLast5">帳號末五碼（轉出帳戶）<input name="last5" inputmode="numeric" maxlength="5"></label>
        <label>備註<input name="note" maxlength="200" placeholder="例：11/1–11/15 的現金"></label>
        <p class="muted">轉帳到公司帳戶或交給主理人後再記錄；主理人確認後會顯示「已確認」。</p>
        <div class="actions"><button class="btn ghost" type="button" id="dueCancel">取消</button><button class="btn" type="submit">記錄繳回</button></div>
      </form>` : '<button class="btn block" type="button" id="dueAdd">＋記錄繳回</button>') : ''}`;
    box.querySelectorAll('[data-dym]').forEach((b) => b.addEventListener('click', () => openDue(b.dataset.dym)));
    box.querySelectorAll('[data-dday]').forEach((b) => b.addEventListener('click', () => {
      const k = b.dataset.dday;
      if (dueOpen.set.has(k)) dueOpen.set.delete(k); else dueOpen.set.add(k);
      drawDue(d, adding);
    }));
    const allB = document.getElementById('dueAll');
    if (allB) allB.addEventListener('click', () => { dueOpen.set = allOpen ? new Set() : new Set(d.days.map((x) => x.date)); drawDue(d, adding); });
    box.querySelectorAll('[data-ddel]').forEach((b) => b.addEventListener('click', async () => {
      if (!confirm('刪除這筆交付紀錄？')) return;
      const r = await act(() => api('dueDelete', { id: b.dataset.ddel }));
      if (r) drawDue(r);
    }));
    const add = document.getElementById('dueAdd');
    if (add) add.addEventListener('click', () => drawDue(d, true));
    const f = document.getElementById('fDue');
    if (!f) return;
    const sync = () => { document.getElementById('dLast5').hidden = f.method.value !== '轉帳'; };
    f.method.addEventListener('change', sync);
    sync();
    document.getElementById('dueCancel').addEventListener('click', () => drawDue(d));
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const r = await act(() => api('dueAdd', { date: f.date.value, amount: f.amount.value, method: f.method.value, last5: f.last5.value, note: f.note.value }));
      if (r) drawDue(r);
    });
  }

  /* ---------- v3.7 可排時間（1_人員_可排時段、2_教練不可排日期；打開才讀） ---------- */
  async function openAvail() {
    const box = document.getElementById('availBox');
    box.innerHTML = '<p class="muted">讀取中…</p>';
    let d;
    try {
      d = await api('availGet');
    } catch (e) {
      box.innerHTML = '<p class="warn-text">' + esc(e.message) + '</p><button class="btn ghost block" type="button" id="availOpen">再試一次</button>';
      document.getElementById('availOpen').addEventListener('click', openAvail);
      return;
    }
    drawAvail(d);
  }

  function dayText(k) {
    const p = k.split('-').map(Number);
    return p[1] + '/' + p[2] + '（' + '日一二三四五六'.charAt(new Date(p[0], p[1] - 1, p[2]).getDay()) + '）';
  }

  function drawAvail(d, conflicts) {
    const box = document.getElementById('availBox');
    const vs = new Set(d.mine.venues);
    const ks = new Set(d.mine.slots);
    let region = null;
    const venues = d.choices.map((v) => {
      const head = v.region !== region ? '<div class="av-region">' + esc((region = v.region) || '其他') + '</div>' : '';
      return head + '<div class="av-venue' + (vs.has(v.id) ? '' : ' off') + '" data-venue="' + esc(v.id) + '">' +
        '<label class="av-v"><input type="checkbox"' + (vs.has(v.id) ? ' checked' : '') + '> ' + esc(v.name) + '</label>' +
        '<div class="mc-chips">' + v.slots.map((s) => '<button type="button" class="mc-chip' + (ks.has(s.key) ? ' on' : '') + '" data-key="' + esc(s.key) + '">' + esc(s.label) + '</button>').join('') + '</div></div>';
    }).join('');
    const today = new Date();
    const t0 = today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0') + '-' + String(today.getDate()).padStart(2, '0');
    const offs = d.off.map((o) => '<div class="av-off"><span>' + esc(o.start === o.end ? dayText(o.start) : dayText(o.start) + ' ～ ' + dayText(o.end)) + '<br><span class="muted">' + esc(o.reason || '（未填原因）') + '</span></span>' +
      '<button class="btn ghost" type="button" data-off="' + esc(o.id) + '">刪除</button></div>').join('');
    const warn = conflicts && conflicts.length ? '<div class="cashbox" style="margin-bottom:10px"><b>這段期間有 ' + conflicts.length + ' 場球敘排給你，已通知管理員安排代班：</b><br>' +
      conflicts.map((c) => esc(c.dateText + ' ' + c.start + '　' + c.name)).join('<br>') + '</div>' : '';
    box.innerHTML = warn +
      '<h3 class="av-h">可以安排的據點與時段</h3>' +
      (d.ready ? '<p class="muted">勾據點，再點那個據點可以的時段；據點有勾、時段都沒點＝那個據點全部時段都可以。</p>' + (venues || '<p class="muted">目前沒有可以選的據點</p>') +
        '<button class="btn block" type="button" id="availSave">儲存可排時間</button>' +
        '<p class="muted" style="margin-top:6px">' + (d.mine.filled && d.mine.updated ? '上次更新：' + esc(String(d.mine.updated).slice(0, 10).replace(/-/g, '/')) : '還沒填過') + '</p>'
        : '<p class="warn-text">系統還沒開放這個功能，請聯絡營運</p>') +
      '<h3 class="av-h">不可排日期</h3>' +
      '<form id="fOff" class="form" autocomplete="off"><div class="av-row"><label>開始日期<input type="date" name="start" required min="' + t0 + '" value="' + t0 + '"></label>' +
      '<label>結束日期<input type="date" name="end" min="' + t0 + '"></label></div>' +
      '<label>原因<input name="reason" maxlength="200" placeholder="例：出國、比賽"></label>' +
      '<button class="btn ghost block" type="submit" style="margin-top:10px">新增不可排日期</button></form>' +
      '<div class="av-offs">' + (offs || '<p class="muted">目前沒有登記（今天以後）</p>') + '</div>';
    box.querySelectorAll('.av-venue').forEach((w) => {
      w.querySelector('.av-v input').addEventListener('change', (e) => w.classList.toggle('off', !e.target.checked));
      w.querySelectorAll('.mc-chip').forEach((b) => b.addEventListener('click', () => b.classList.toggle('on')));
    });
    const save = document.getElementById('availSave');
    if (save) save.addEventListener('click', async () => {
      const venues = [];
      const slots = [];
      box.querySelectorAll('.av-venue').forEach((w) => {
        if (!w.querySelector('.av-v input').checked) return;
        venues.push(w.dataset.venue);
        w.querySelectorAll('.mc-chip.on').forEach((b) => slots.push(b.dataset.key));
      });
      if (!venues.length) return toast('請至少勾選一個可以安排的據點', 'error');
      const res = await act(() => api('availSave', { venues: venues, slots: slots }));
      if (res) drawAvail(res);
    });
    const f = document.getElementById('fOff');
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const start = f.start.value;
      const end = f.end.value || start;
      if (!start) return toast('請選擇開始日期', 'error');
      if (end < start) return toast('結束日期不能早於開始日期', 'error');
      const res = await act(() => api('offSave', { start: start, end: end, reason: f.reason.value.trim() }));
      if (res) drawAvail(res, res.conflicts);
    });
    box.querySelectorAll('[data-off]').forEach((b) => b.addEventListener('click', async () => {
      if (!b.dataset.armed) { b.dataset.armed = '1'; b.textContent = '確定刪除？'; setTimeout(() => { b.dataset.armed = ''; b.textContent = '刪除'; }, 4000); return; }
      const res = await act(() => api('offDelete', { id: b.dataset.off }));
      if (res) drawAvail(res);
    }));
  }

  /* ---------- v3.5 匯款帳戶（1_人員_請款資料；打開才讀，不存在手機裡） ---------- */

  // 常用銀行（代碼＋名稱）；清單沒有的可以直接打字
  const BANKS = ['004 臺灣銀行', '005 土地銀行', '006 合作金庫', '007 第一銀行', '008 華南銀行', '009 彰化銀行',
    '011 上海商銀', '012 台北富邦', '013 國泰世華', '017 兆豐銀行', '048 王道銀行', '050 臺灣企銀', '052 渣打銀行',
    '053 台中銀行', '081 匯豐銀行', '103 新光銀行', '108 陽信銀行', '700 中華郵政', '803 聯邦銀行', '805 遠東銀行',
    '806 元大銀行', '807 永豐銀行', '808 玉山銀行', '809 凱基銀行', '810 星展銀行', '812 台新銀行', '822 中國信託',
    '823 將來銀行', '824 連線銀行（LINE Bank）', '826 樂天銀行'];

  async function openBank() {
    const box = document.getElementById('bankBox');
    if (!box) return;
    box.innerHTML = '<p class="muted">讀取中…</p>';
    let d;
    try {
      d = await api('bankGet');
    } catch (e) {
      box.innerHTML = '<p class="warn-text">' + esc(e.message) + '</p><button class="btn ghost block" type="button" id="bankOpen">再試一次</button>';
      document.getElementById('bankOpen').addEventListener('click', openBank);
      return;
    }
    drawBank(d, !d.has);
  }

  function drawBank(d, editing) {
    const box = document.getElementById('bankBox');
    if (!box) return;
    const cur = d.has
      ? '<div class="cashbox"><div><span class="muted">銀行</span>　<b>' + esc(d.bank || '（未填）') + '</b></div>' +
        '<div><span class="muted">帳號</span>　<b>' + (d.tail ? '•••• ' + esc(d.tail) : '（未填）') + '</b> <span class="muted">（只顯示末五碼）</span></div></div>'
      : '<p class="warn-text">還沒有登錄匯款帳戶</p>';
    if (!editing) {
      box.innerHTML = cur + '<button class="btn ghost block" type="button" id="bankEdit">修改匯款帳戶</button>';
      document.getElementById('bankEdit').addEventListener('click', () => drawBank(d, true));
      return;
    }
    box.innerHTML = (d.has ? cur : '') + `
      <form id="fBank" class="form" autocomplete="off">
        <label>銀行<input name="bank" list="bankList" required maxlength="40" placeholder="點一下選擇，或輸入「代碼 銀行名」" value="${esc(d.bank || '')}"></label>
        <datalist id="bankList">${BANKS.map((b) => '<option value="' + esc(b) + '">').join('')}</datalist>
        <label>帳號<input name="account" inputmode="numeric" required maxlength="24" placeholder="只填數字" autocomplete="off"></label>
        <label>再輸入一次帳號<input name="account2" inputmode="numeric" required maxlength="24" placeholder="確認用" autocomplete="off"></label>
        <p class="muted">戶名須是你本人。儲存後馬上生效，LINE 會傳一則通知給你。</p>
        <div class="actions">
          ${d.has ? '<button class="btn ghost" type="button" id="bankCancel">取消</button>' : ''}
          <button class="btn" type="submit">儲存</button>
        </div>
      </form>`;
    const form = document.getElementById('fBank');
    const cancel = document.getElementById('bankCancel');
    if (cancel) cancel.addEventListener('click', () => drawBank(d, false));
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const digits = (v) => String(v || '').replace(/\D/g, '');
      const data = { bank: form.bank.value.trim(), account: digits(form.account.value), account2: digits(form.account2.value) };
      if (!data.bank) return toast('請選擇或填寫銀行', 'error');
      if (!/^\d{8,16}$/.test(data.account)) return toast('帳號請填 8～16 位數字', 'error');
      if (data.account !== data.account2) return toast('兩次輸入的帳號不一樣', 'error');
      const res = await act(() => api('bankSave', data));
      if (res) drawBank(res, false);
    });
  }

  boot();
})();
