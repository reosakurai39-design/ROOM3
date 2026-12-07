'use strict';
// ROOM3 v1.0 — 掃除当番アプリ(Supabase + 静的PWA)
(() => {
  const CFG = window.ROOM3_CONFIG || {};
  const root = document.getElementById('app');

  const TZ = 'Asia/Tokyo';
  const UNDO_MS = 10 * 60 * 1000;
  const COLORS = ['c-ai', 'c-take', 'c-yama'];
  const FREQ = { daily: '毎日', weekly: '毎週', monthly: '毎月' };
  const STATUS = { done: '完了', overdue: '期限超過', due_today: '本日期限', upcoming: '予定' };
  const WD = ['日', '月', '火', '水', '木', '金', '土'];
  const WEEKDAYS = [[1, '月曜'], [2, '火曜'], [3, '水曜'], [4, '木曜'], [5, '金曜'], [6, '土曜'], [7, '日曜']];
  const WEIGHT = { 1: '軽い', 2: 'ふつう', 3: '重い' };
  const SOON = {
    shopping: ['買い物', '切れたものをワンタップで登録し、買った人がチェックできるリストを追加する予定です。'],
    expense: ['精算', '立替を記録して、誰が誰にいくら払えばよいかを自動で計算する機能を追加する予定です。'],
    calendar: ['カレンダー', '来客や旅行など、3人の予定を共有する機能を追加する予定です。'],
    gourmet: ['グルメ', '行きたい店と行った店を、3人の評価つきで記録する機能を追加する予定です。']
  };

  const state = {
    sb: null,
    me: null,
    status: null,
    members: [],
    board: [],
    lastLoaded: 0,
    boardTab: 'weekly',
    noteFor: null,
    histMonth: null,
    histMember: '',
    histTask: ''
  };

  // ---------- DOM ヘルパー(文字列をHTMLとして扱わない) ----------
  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v == null || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
        else if (k === 'value') el.value = v;
        else if (k === 'checked') el.checked = !!v;
        else if (v === true) el.setAttribute(k, '');
        else el.setAttribute(k, String(v));
      }
    }
    for (const c of children.flat(Infinity)) {
      if (c == null || c === false) continue;
      el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }

  function svgIcon(d) {
    const ns = 'http://www.w3.org/2000/svg';
    const s = document.createElementNS(ns, 'svg');
    s.setAttribute('viewBox', '0 0 24 24');
    s.setAttribute('aria-hidden', 'true');
    s.setAttribute('class', 'icon');
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', d);
    s.append(p);
    return s;
  }

  // ---------- 日付(すべてJST) ----------
  const fmtISO = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
  const fmtTime = new Intl.DateTimeFormat('ja-JP', { timeZone: TZ, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const todayISO = () => fmtISO.format(new Date());
  const toDate = iso => new Date(iso + 'T00:00:00Z');
  const toISO = d => d.toISOString().slice(0, 10);
  const addDays = (iso, n) => { const d = toDate(iso); d.setUTCDate(d.getUTCDate() + n); return toISO(d); };
  const addMonths = (iso, n) => { const d = toDate(iso.slice(0, 8) + '01'); d.setUTCMonth(d.getUTCMonth() + n); return toISO(d); };
  const md = iso => { const d = toDate(iso); return `${d.getUTCMonth() + 1}/${d.getUTCDate()}(${WD[d.getUTCDay()]})`; };
  const mondayOf = iso => { const d = toDate(iso); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return toISO(d); };
  const firstOfMonth = iso => iso.slice(0, 8) + '01';
  const lastOfMonth = iso => { const d = toDate(firstOfMonth(iso)); d.setUTCMonth(d.getUTCMonth() + 1); d.setUTCDate(0); return toISO(d); };
  const monthLabel = iso => `${Number(iso.slice(0, 4))}年${Number(iso.slice(5, 7))}月`;

  function periodText(a) {
    if (a.frequency_type === 'weekly') return `${md(a.period_start)}〜${md(addDays(a.period_start, 6))}の週`;
    if (a.frequency_type === 'monthly') return `${Number(a.period_start.slice(5, 7))}月分`;
    return md(a.period_start);
  }

  // ---------- 通知とエラー ----------
  let toastTimer = null;
  function toast(msg, isError) {
    let el = document.getElementById('toast');
    if (!el) {
      el = h('div', { id: 'toast', class: 'toast', role: 'status', 'aria-live': 'polite' });
      document.body.append(el);
    }
    el.textContent = msg;
    el.classList.toggle('is-error', !!isError);
    el.classList.add('is-shown');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('is-shown'), 3200);
  }

  function errMsg(e) {
    const m = (e && (e.message || e.error_description)) || String(e);
    if (/Failed to fetch|NetworkError|Load failed/i.test(m)) return '通信できませんでした。電波の良い場所で、もう一度試してください。';
    if ((e && e.code === '42501') || /row-level security|permission denied/i.test(m)) return 'この操作の権限がありません。';
    if (/duplicate key/i.test(m)) return 'すでに登録されています。';
    return m;
  }

  function guardOnline() {
    if (navigator.onLine) return true;
    toast('オフラインです。通信が戻ってから操作してください。', true);
    return false;
  }

  async function withBusy(btn, fn) {
    if (btn) btn.disabled = true;
    try { await fn(); } finally { if (btn && btn.isConnected) btn.disabled = false; }
  }

  // ---------- メンバー表示 ----------
  function memberIndex(id) { const i = state.members.findIndex(m => m.id === id); return i < 0 ? 0 : i; }
  function colorOf(id) { return COLORS[memberIndex(id) % COLORS.length]; }
  function nameOf(id) { const m = state.members.find(x => x.id === id); return m ? m.display_name : '不明'; }
  function activeMembers() { return state.members.filter(m => m.is_active); }
  function fuda(id, name, size) {
    return h('span', { class: `fuda ${colorOf(id)}${size ? ' fuda-' + size : ''}`, 'aria-hidden': 'true' }, name);
  }
  const isAdmin = () => !!state.me && state.me.role === 'admin';

  // ---------- 単独画面 ----------
  function setScreen(node) {
    document.body.classList.remove('drawer-open');
    root.replaceChildren(node);
  }
  const plain = (...children) => h('main', { class: 'plain' }, ...children);

  function renderLoading(msg) { setScreen(plain(h('p', { class: 'loading', role: 'status' }, msg || '読み込み中'))); }

  function renderFatal(msg, canRetry) {
    setScreen(plain(
      h('h1', { class: 'plain-title' }, '表示できませんでした'),
      h('p', null, msg),
      canRetry && h('button', { class: 'btn btn-primary btn-wide', onclick: () => location.reload() }, '再読み込み')
    ));
  }

  function renderOffline() {
    setScreen(plain(
      h('h1', { class: 'plain-title' }, '通信できません'),
      h('p', null, 'オフラインのため表示できません。通信が戻ったら再読み込みしてください。'),
      h('button', { class: 'btn btn-primary btn-wide', onclick: () => location.reload() }, '再読み込み')
    ));
  }

  function brandBoard() {
    return h('div', { class: 'hookboard', 'aria-hidden': 'true' },
      h('span', { class: 'fuda c-ai' }, 'トイレ'),
      h('span', { class: 'fuda c-take' }, 'お風呂'),
      h('span', { class: 'fuda c-yama' }, 'ゴミ'));
  }

  function renderLogin() {
    setScreen(plain(
      brandBoard(),
      h('h1', { class: 'plain-title' }, 'ROOM3'),
      h('p', { class: 'lead' }, '3人の掃除当番を、今日の分からすぐ確認できます。'),
      h('button', { class: 'btn btn-primary btn-wide', onclick: e => withBusy(e.currentTarget, signIn) }, 'Googleでログイン'),
      h('p', { class: 'note' }, '登録された3人のGoogleアカウントだけが使えます。')
    ));
  }

  function renderDenied(msg) {
    setScreen(plain(
      h('h1', { class: 'plain-title' }, '利用できません'),
      h('p', null, msg),
      h('p', { class: 'note' }, '管理者に、許可メールへの登録を依頼してください。登録後にもう一度ログインすると使えます。'),
      h('button', { class: 'btn btn-wide', onclick: signOut }, 'ログイン画面に戻る')
    ));
  }

  function renderMaintenance(msg) {
    setScreen(plain(
      h('h1', { class: 'plain-title' }, 'メンテナンス中'),
      h('p', null, msg || 'ただいまメンテナンス中です。'),
      h('button', { class: 'btn btn-primary btn-wide', onclick: () => location.reload() }, '再読み込み'),
      h('button', { class: 'btn btn-wide', onclick: signOut }, 'ログアウト')
    ));
  }

  // ---------- 認証 ----------
  async function signIn() {
    if (!guardOnline()) return;
    const { error } = await state.sb.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: CFG.siteUrl } });
    if (error) toast(errMsg(error), true);
  }

  async function signOut() {
    try { await state.sb.auth.signOut(); } catch (e) { /* 失敗しても画面は戻す */ }
    state.me = null;
    history.replaceState(null, '', location.pathname);
    renderLogin();
  }

  function readAuthError() {
    const q = new URLSearchParams(location.search);
    const hs = location.hash.includes('error') ? new URLSearchParams(location.hash.slice(1)) : new URLSearchParams();
    const desc = q.get('error_description') || hs.get('error_description');
    const code = q.get('error') || hs.get('error');
    if (!desc && !code) return null;
    if (/saving new user|not allowed|許可/i.test(desc || '')) return 'このGoogleアカウントは、利用が許可されていません。';
    if (code === 'access_denied') return 'Googleでのログインがキャンセルされました。';
    return 'ログインできませんでした(' + (desc || code) + ')。';
  }

  function cleanUrl(hash) {
    history.replaceState(null, '', location.pathname + (hash || ''));
  }

  // ---------- 起動 ----------
  async function init() {
    if (!CFG.supabaseUrl || !CFG.supabaseKey || !CFG.siteUrl) return renderFatal('設定ファイル(config.js)を読み込めませんでした。', true);
    if (!window.supabase || !window.supabase.createClient) {
      return navigator.onLine
        ? renderFatal('部品(ライブラリ)を読み込めませんでした。再読み込みしてください。', true)
        : renderOffline();
    }
    state.sb = window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseKey, {
      auth: { flowType: 'pkce', persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
    });
    state.sb.auth.onAuthStateChange(event => {
      if (event === 'SIGNED_OUT' && state.me) { state.me = null; renderLogin(); }
    });
    const authErr = readAuthError();
    if (authErr) { cleanUrl(); return renderDenied(authErr); }
    await boot();
  }

  async function boot() {
    if (!navigator.onLine) return renderOffline();
    renderLoading('読み込み中');
    try {
      const { data: { session }, error } = await state.sb.auth.getSession();
      if (error) throw error;
      if (location.search.includes('code=')) cleanUrl('#home');
      if (!session) return renderLogin();

      const { data: st, error: e2 } = await state.sb.rpc('get_my_status');
      if (e2) throw e2;
      state.status = st;
      if (!st || !st.is_member) return renderDenied('このアカウントは利用を許可されていません。');
      state.me = { id: session.user.id, email: session.user.email, role: st.role, name: st.display_name };
      if (st.maintenance_mode && st.role !== 'admin') return renderMaintenance(st.maintenance_message);

      await ensureAssignments();
      await loadCore();
      if (!location.hash || location.hash === '#') cleanUrl('#home');
      renderRoute();
    } catch (e) {
      renderFatal('読み込みに失敗しました: ' + errMsg(e), true);
    }
  }

  async function ensureAssignments() {
    const { error } = await state.sb.rpc('ensure_cleaning_assignments');
    if (error) console.warn('担当の補完に失敗しました', error);
  }

  async function loadCore() {
    const t = todayISO();
    const [m, b] = await Promise.all([
      state.sb.from('members').select('id,email,display_name,role,rotation_order,is_active').order('rotation_order'),
      state.sb.from('v_cleaning_board').select('*')
        .gte('due_date', addDays(t, -62)).lte('due_date', addDays(t, 45))
        .order('due_date').order('task_name')
    ]);
    if (m.error) throw m.error;
    if (b.error) throw b.error;
    state.members = m.data || [];
    state.board = b.data || [];
    state.lastLoaded = Date.now();
  }

  async function refresh(manual) {
    if (!state.me) return;
    if (!navigator.onLine) { renderRoute(); if (manual) toast('オフラインです。', true); return; }
    try {
      const { data: st, error } = await state.sb.rpc('get_my_status');
      if (error) throw error;
      state.status = st;
      if (!st || !st.is_member) return renderDenied('このアカウントは利用を許可されていません。');
      if (st.maintenance_mode && st.role !== 'admin') return renderMaintenance(st.maintenance_message);
      state.me.role = st.role;
      state.me.name = st.display_name;
      await ensureAssignments();
      await loadCore();
      renderRoute();
      if (manual) toast('最新の状態にしました');
    } catch (e) {
      toast(errMsg(e), true);
    }
  }

  // ---------- 画面の枠とメニュー ----------
  function currentRoute() {
    const r = decodeURIComponent((location.hash || '#home').slice(1));
    return r || 'home';
  }

  function openDrawer() {
    document.body.classList.add('drawer-open');
    const btn = document.getElementById('menu-btn');
    if (btn) btn.setAttribute('aria-expanded', 'true');
    const first = document.querySelector('#drawer a');
    if (first) first.focus();
  }

  function closeDrawer() {
    if (!document.body.classList.contains('drawer-open')) return;
    document.body.classList.remove('drawer-open');
    const btn = document.getElementById('menu-btn');
    if (btn) { btn.setAttribute('aria-expanded', 'false'); btn.focus(); }
  }

  function navLink(hash, label, tag) {
    const r = currentRoute();
    const key = hash.slice(1);
    const active = r === key || (key === 'tasks' && r.startsWith('task/'));
    return h('a', { href: hash, class: 'nav-link' + (active ? ' is-active' : ''), 'aria-current': active ? 'page' : null },
      label, tag && h('span', { class: 'tag' }, tag));
  }

  function renderShell(title, body) {
    const admin = isAdmin();
    const drawer = h('nav', { class: 'drawer', id: 'drawer', 'aria-label': 'メニュー' },
      h('div', { class: 'drawer-head' },
        fuda(state.me.id, state.me.name, 'sm'),
        h('div', null,
          h('p', { class: 'drawer-name' }, state.me.name),
          h('p', { class: 'drawer-role' }, admin ? '管理者' : 'メンバー'))),
      navLink('#home', 'ホーム'),
      h('p', { class: 'nav-group' }, '掃除'),
      navLink('#board', '担当表'),
      navLink('#upcoming', '今後の予定'),
      navLink('#history', '履歴'),
      admin && navLink('#tasks', '場所の管理'),
      h('p', { class: 'nav-group' }, 'これから追加する機能'),
      navLink('#soon-shopping', '買い物', '準備中'),
      navLink('#soon-expense', '精算', '準備中'),
      navLink('#soon-calendar', 'カレンダー', '準備中'),
      navLink('#soon-gourmet', 'グルメ', '準備中'),
      h('p', { class: 'nav-group' }, '設定'),
      admin && navLink('#members', 'メンバー管理'),
      navLink('#settings', '設定'));

    const header = h('header', { class: 'topbar' },
      h('button', { id: 'menu-btn', class: 'icon-btn', 'aria-label': 'メニューを開く', 'aria-controls': 'drawer', 'aria-expanded': 'false', onclick: openDrawer },
        svgIcon('M4 7h16M4 12h16M4 17h16')),
      h('h1', { class: 'topbar-title' }, title),
      h('button', { class: 'icon-btn', 'aria-label': '最新の状態に更新', onclick: e => withBusy(e.currentTarget, () => refresh(true)) },
        svgIcon('M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5')));

    const banners = [];
    if (!navigator.onLine) banners.push(h('p', { class: 'banner', role: 'status' }, 'オフラインです。通信が戻るまで操作できません。'));
    if (state.status && state.status.maintenance_mode) banners.push(h('p', { class: 'banner' }, 'メンテナンス中です。管理者として操作しています。'));

    setScreen(h('div', { class: 'shell' },
      header, drawer, h('div', { class: 'scrim', onclick: closeDrawer }),
      h('main', { class: 'content', id: 'main' }, banners, body)));
  }

  const section = (title, body, cls) => h('section', { class: 'sec' + (cls ? ' ' + cls : '') }, h('h2', { class: 'sec-title' }, title), body);
  const empty = text => h('p', { class: 'empty' }, text);
  const loadingBlock = () => h('p', { class: 'loading', role: 'status' }, '読み込み中');

  // ---------- 当番カード ----------
  function canUndo(a) {
    if (!a.completion_id) return false;
    if (isAdmin()) return true;
    return a.completed_by === state.me.id && Date.now() - Date.parse(a.completed_at) < UNDO_MS;
  }

  function card(a, opts) {
    const o = opts || {};
    const done = a.status === 'done';
    const canAct = !o.readOnly && !done && a.is_started;
    const parts = [];

    parts.push(h('div', { class: 'card-head' },
      h('h3', { class: 'card-title' }, a.task_name),
      h('span', { class: `pill pill-${a.status}` }, STATUS[a.status] || a.status),
      h('span', { class: 'weight', 'aria-label': '重さ ' + (WEIGHT[a.weight] || '') }, '●'.repeat(a.weight) + '○'.repeat(3 - a.weight))));

    parts.push(h('p', { class: 'card-meta' }, `${FREQ[a.frequency_type]}の当番(${periodText(a)})。期限は${md(a.due_date)}`));
    if (o.showAssignee) {
      parts.push(h('p', { class: 'card-meta' }, h('span', { class: `who ${colorOf(a.assignee_id)}` }, h('span', { class: 'dot' }), `担当: ${a.assignee_name}`)));
    }
    if (a.task_description && !o.compact) parts.push(h('p', { class: 'card-desc' }, a.task_description));
    if (done) {
      const proxy = a.completed_by !== a.assignee_id ? '(代理)' : '';
      parts.push(h('p', { class: 'card-meta' }, `${a.completed_by_name}が${fmtTime.format(new Date(a.completed_at))}に完了${proxy}`));
      if (a.note) parts.push(h('p', { class: 'card-desc' }, `メモ: ${a.note}`));
    }

    if (canAct) {
      if (state.noteFor === a.assignment_id) {
        const input = h('input', { type: 'text', maxlength: '100', placeholder: '一言メモ(任意)', 'aria-label': '一言メモ' });
        parts.push(h('div', { class: 'note-row' }, input,
          h('button', { class: 'btn btn-complete', onclick: e => withBusy(e.currentTarget, () => complete(a, input.value)) }, '完了にする')));
        setTimeout(() => input.focus(), 0);
      } else {
        parts.push(h('div', { class: 'actions' },
          h('button', { class: 'btn btn-complete', disabled: !navigator.onLine, onclick: e => withBusy(e.currentTarget, () => complete(a, '')) },
            a.assignee_id === state.me.id ? '完了にする' : '代わりに完了にする'),
          h('button', { class: 'btn-text', onclick: () => { state.noteFor = a.assignment_id; renderRoute(); } }, 'メモを付ける')));
      }
    } else if (done && canUndo(a) && !o.noUndo) {
      parts.push(h('div', { class: 'actions' },
        h('button', { class: 'btn btn-small', onclick: e => withBusy(e.currentTarget, () => undo(a)) }, '完了を取り消す')));
    }

    return h('article', { class: `card ${colorOf(a.assignee_id)} card-${a.status}` }, parts);
  }

  async function complete(a, note) {
    if (!guardOnline()) return;
    const { error } = await state.sb.from('cleaning_completions').insert({
      assignment_id: a.assignment_id,
      completed_by: state.me.id,
      note: (note || '').trim() || null
    });
    state.noteFor = null;
    if (error) { toast(errMsg(error), true); return; }
    toast(`${a.task_name}を完了にしました`);
    await refresh(false);
  }

  async function undo(a) {
    if (!guardOnline()) return;
    const { data, error } = await state.sb.from('cleaning_completions').delete().eq('id', a.completion_id).select('id');
    if (error) { toast(errMsg(error), true); return; }
    if (!data || data.length === 0) { toast('取り消せる時間(10分)を過ぎています。管理者に依頼してください。', true); return; }
    toast('完了を取り消しました');
    await refresh(false);
    if (currentRoute() === 'history') renderHistory();
  }

  // ---------- ホーム ----------
  function viewHome() {
    const t = todayISO();
    const mine = state.board.filter(a => a.assignee_id === state.me.id);
    const overdue = mine.filter(a => a.status === 'overdue');
    const todo = mine.filter(a => a.is_started && (a.status === 'due_today' || a.status === 'upcoming'));
    const next = mine.filter(a => !a.is_started).slice(0, 3);
    const doneNow = mine.filter(a => a.status === 'done' && a.due_date >= t);
    const left = overdue.length + todo.length;

    const hero = h('section', { class: 'hero' },
      fuda(state.me.id, state.me.name, 'lg'),
      h('div', null,
        h('p', { class: 'hero-date' }, `今日は${md(t)}`),
        left === 0
          ? h('p', { class: 'hero-count' }, '今やる当番は、すべて済んでいます。')
          : h('p', { class: 'hero-count' }, h('span', { class: 'num' }, String(left)), '件の当番が残っています')));

    return [
      hero,
      overdue.length > 0 && section('期限を過ぎています', overdue.map(a => card(a)), 'sec-overdue'),
      section('今日やること', todo.length ? todo.map(a => card(a)) : empty('今やる当番はありません。')),
      doneNow.length > 0 && h('details', { class: 'more' },
        h('summary', null, `この期に済ませた当番(${doneNow.length}件)`),
        doneNow.map(a => card(a))),
      section('次の予定', next.length ? next.map(a => card(a, { compact: true })) : empty('14日先までの予定はまだありません。')),
      section('みんなの状況', teamStatus())
    ];
  }

  function teamStatus() {
    const t = todayISO();
    const current = state.board.filter(a => a.is_started && a.due_date >= t);
    return h('ul', { class: 'team' }, activeMembers().map(m => {
      const items = current.filter(a => a.assignee_id === m.id);
      const done = items.filter(a => a.status === 'done').length;
      const over = state.board.filter(a => a.assignee_id === m.id && a.status === 'overdue').length;
      const fill = h('span', { class: 'bar-fill' });
      fill.style.width = items.length ? `${Math.round((done / items.length) * 100)}%` : '0%';
      return h('li', { class: `team-row ${colorOf(m.id)}` },
        fuda(m.id, m.display_name, 'sm'),
        h('div', { class: 'team-body' },
          h('p', { class: 'team-line' }, `今の期は${items.length}件中${done}件完了`,
            over > 0 && h('span', { class: 'over' }, `、期限超過${over}件`)),
          h('span', { class: 'bar', role: 'img', 'aria-label': `${items.length}件中${done}件完了` }, fill)));
    }));
  }

  // ---------- 担当表 ----------
  function viewBoard() {
    const t = todayISO();
    const tab = state.boardTab;
    const start = tab === 'daily' ? t : tab === 'weekly' ? mondayOf(t) : firstOfMonth(t);
    const label = tab === 'daily' ? `今日 ${md(t)}`
      : tab === 'weekly' ? `今週 ${md(start)}〜${md(addDays(start, 6))}`
      : `今月 ${monthLabel(t)}`;
    const rows = state.board.filter(a => a.frequency_type === tab && a.period_start === start);

    const tabs = h('div', { class: 'seg', role: 'tablist', 'aria-label': '周期' },
      [['weekly', '週'], ['monthly', '月'], ['daily', '日']].map(([k, l]) =>
        h('button', {
          class: 'seg-btn' + (k === tab ? ' is-active' : ''), role: 'tab', 'aria-selected': k === tab ? 'true' : 'false',
          onclick: () => { state.boardTab = k; renderRoute(); }
        }, l)));

    const hooks = activeMembers().map(m => {
      const items = rows.filter(a => a.assignee_id === m.id);
      return h('section', { class: `hook ${colorOf(m.id)}`, 'aria-label': `${m.display_name}の当番` },
        fuda(m.id, m.display_name),
        h('div', { class: 'hook-items' }, items.length ? items.map(a => card(a)) : empty('この期の当番はありません。')));
    });

    return [tabs, h('p', { class: 'period' }, label), hooks];
  }

  // ---------- 今後の予定 ----------
  function viewUpcoming() {
    const t = todayISO();
    const end = addDays(t, 14);
    const rows = state.board.filter(a => a.due_date >= t && a.due_date <= end);
    if (!rows.length) return empty('14日先までの当番はまだありません。');
    const days = new Map();
    for (const a of rows) {
      if (!days.has(a.due_date)) days.set(a.due_date, []);
      days.get(a.due_date).push(a);
    }
    return [h('p', { class: 'period' }, '期限の日付ごとに、14日先まで表示しています。'),
      [...days].map(([d, items]) => h('section', null,
        h('h2', { class: 'day-title' }, d === t ? `今日 ${md(d)}` : md(d)),
        items.map(a => card(a, { showAssignee: true, compact: true }))))];
  }

  // ---------- 履歴 ----------
  async function renderHistory() {
    const t = todayISO();
    const month = state.histMonth || firstOfMonth(t);
    renderShell('履歴', loadingBlock());
    let rows = [];
    try {
      const to = lastOfMonth(month) < t ? lastOfMonth(month) : t;
      if (month <= t) {
        const { data, error } = await state.sb.from('v_cleaning_board').select('*')
          .gte('due_date', month).lte('due_date', to)
          .order('due_date', { ascending: false }).order('task_name');
        if (error) throw error;
        rows = data || [];
      }
    } catch (e) {
      if (currentRoute() === 'history') renderShell('履歴', empty('読み込めませんでした: ' + errMsg(e)));
      return;
    }
    if (currentRoute() !== 'history') return;

    const tasks = [...new Map(rows.map(a => [a.task_id, a.task_name]))];
    const filtered = rows.filter(a =>
      (!state.histMember || a.assignee_id === state.histMember) &&
      (!state.histTask || a.task_id === state.histTask));
    const done = filtered.filter(a => a.status === 'done').length;
    const counted = filtered.filter(a => a.status !== 'upcoming' && a.status !== 'due_today');

    const nav = h('div', { class: 'month-nav' },
      h('button', { class: 'btn btn-small', 'aria-label': '前の月', onclick: () => { state.histMonth = addMonths(month, -1); renderHistory(); } }, '前の月'),
      h('p', { class: 'month-label' }, monthLabel(month)),
      h('button', {
        class: 'btn btn-small', 'aria-label': '次の月', disabled: month >= firstOfMonth(t),
        onclick: () => { state.histMonth = addMonths(month, 1); renderHistory(); }
      }, '次の月'));

    const memberSel = h('select', { 'aria-label': '担当者で絞り込み', onchange: e => { state.histMember = e.target.value; renderHistory(); } },
      h('option', { value: '' }, '全員'),
      state.members.map(m => h('option', { value: m.id, selected: state.histMember === m.id }, m.display_name)));
    const taskSel = h('select', { 'aria-label': '場所で絞り込み', onchange: e => { state.histTask = e.target.value; renderHistory(); } },
      h('option', { value: '' }, 'すべての場所'),
      tasks.map(([id, name]) => h('option', { value: id, selected: state.histTask === id }, name)));

    const perMember = activeMembers().map(m => {
      const assigned = counted.filter(a => a.assignee_id === m.id);
      const own = assigned.filter(a => a.status === 'done').length;
      const byThem = filtered.filter(a => a.completed_by === m.id).length;
      return h('li', { class: `who ${colorOf(m.id)}` }, h('span', { class: 'dot' }),
        `${m.display_name}: 担当${assigned.length}件中${own}件完了、実際に掃除した回数${byThem}回`);
    });

    renderShell('履歴', [
      nav,
      h('div', { class: 'filters grid-2' }, memberSel, taskSel),
      h('div', { class: 'summary' },
        h('p', null, `期限を迎えた${counted.length}件のうち、${counted.filter(a => a.status === 'done').length}件が完了。この月の完了は合計${done}件です。`),
        h('ul', { class: 'summary-list' }, perMember)),
      filtered.length
        ? filtered.map(a => card(a, { showAssignee: true, readOnly: true, compact: true }))
        : h('div', { class: 'sec' }, empty('この月の記録はありません。'))
    ]);
  }

  // ---------- 場所の管理(管理者) ----------
  function taskRule(t) {
    let when = '';
    if (t.frequency_type === 'weekly') when = `毎週、${(WEEKDAYS.find(w => w[0] === (t.due_weekday || 7)) || [0, '日曜'])[1]}まで`;
    else if (t.frequency_type === 'monthly') when = `毎月、${t.due_day || 28}日まで`;
    else when = '毎日';
    const who = t.rotation_mode === 'fixed' ? `担当は${nameOf(t.fixed_member_id)}で固定` : '3人で順番に担当';
    return `${when}。重さは${WEIGHT[t.weight]}。${who}。${t.is_active ? '' : '停止中。'}`;
  }

  async function renderTasks() {
    renderShell('場所の管理', loadingBlock());
    const { data, error } = await state.sb.from('cleaning_tasks').select('*').order('sort_order').order('created_at');
    if (currentRoute() !== 'tasks') return;
    if (error) return renderShell('場所の管理', empty('読み込めませんでした: ' + errMsg(error)));
    const list = data || [];

    async function move(i, dir) {
      const j = i + dir;
      if (j < 0 || j >= list.length) return;
      const order = list.slice();
      [order[i], order[j]] = [order[j], order[i]];
      const updates = order.map((t, idx) => ({ id: t.id, sort_order: idx + 1, changed: t.sort_order !== idx + 1 })).filter(u => u.changed);
      for (const u of updates) {
        const { error: e } = await state.sb.from('cleaning_tasks').update({ sort_order: u.sort_order }).eq('id', u.id);
        if (e) { toast(errMsg(e), true); break; }
      }
      renderTasks();
    }

    renderShell('場所の管理', [
      h('p', { class: 'period' }, '変更や追加は、まだ作られていない期の担当から反映されます。確定済みの担当は変わりません。'),
      h('ul', { class: 'rows' }, list.map((t, i) => h('li', { class: 'row' + (t.is_active ? '' : ' is-off') },
        h('div', { class: 'row-main' },
          h('p', { class: 'row-name' }, t.name),
          h('p', { class: 'row-meta' }, taskRule(t))),
        h('button', { class: 'btn btn-small', 'aria-label': `${t.name}を上へ`, disabled: i === 0, onclick: e => withBusy(e.currentTarget, () => move(i, -1)) }, '上へ'),
        h('button', { class: 'btn btn-small', 'aria-label': `${t.name}を下へ`, disabled: i === list.length - 1, onclick: e => withBusy(e.currentTarget, () => move(i, 1)) }, '下へ'),
        h('a', { class: 'btn btn-small', href: `#task/${t.id}` }, '編集')))),
      h('div', { class: 'sec' }, h('a', { class: 'btn btn-primary btn-wide', href: '#task/new' }, '場所を追加'))
    ]);
  }

  function field(label, control, hint) {
    const id = 'f-' + Math.random().toString(36).slice(2, 9);
    control.id = id;
    return h('div', { class: 'field' },
      h('label', { class: 'field-label', for: id }, label), control, hint && h('p', { class: 'hint' }, hint));
  }

  async function renderTaskForm(id) {
    const isNew = id === 'new';
    const title = isNew ? '場所を追加' : '場所を編集';
    renderShell(title, loadingBlock());
    const { data, error } = await state.sb.from('cleaning_tasks').select('*').order('sort_order');
    if (!currentRoute().startsWith('task/')) return;
    if (error) return renderShell(title, empty('読み込めませんでした: ' + errMsg(error)));
    const all = data || [];
    let t = {
      name: '', description: '', frequency_type: 'weekly', due_weekday: 7, due_day: 28, weight: 2,
      rotation_mode: 'rotate', fixed_member_id: null, rotation_offset: all.length, is_active: true
    };
    if (!isNew) {
      const found = all.find(x => x.id === id);
      if (!found) return renderShell(title, empty('この場所は見つかりませんでした。'));
      t = found;
    }

    const name = h('input', { type: 'text', maxlength: '30', required: true, value: t.name || '', autocomplete: 'off' });
    const desc = h('textarea', { maxlength: '100' });
    desc.value = t.description || '';
    const freq = h('select', null, ['weekly', 'monthly', 'daily'].map(k => h('option', { value: k, selected: t.frequency_type === k }, FREQ[k])));
    const wd = h('select', null, WEEKDAYS.map(([v, l]) => h('option', { value: String(v), selected: (t.due_weekday || 7) === v }, l)));
    const day = h('input', { type: 'number', min: '1', max: '28', inputmode: 'numeric', value: String(t.due_day || 28) });
    const weight = h('select', null, [1, 2, 3].map(v => h('option', { value: String(v), selected: t.weight === v }, WEIGHT[v])));
    const mode = h('select', null,
      h('option', { value: 'rotate', selected: t.rotation_mode === 'rotate' }, '3人で順番に担当'),
      h('option', { value: 'fixed', selected: t.rotation_mode === 'fixed' }, '担当を固定'));
    const fixed = h('select', null, h('option', { value: '' }, '選んでください'),
      activeMembers().map(m => h('option', { value: m.id, selected: t.fixed_member_id === m.id }, m.display_name)));
    const offset = h('input', { type: 'number', min: '0', max: '99', inputmode: 'numeric', value: String(t.rotation_offset || 0) });
    const active = h('input', { type: 'checkbox', checked: t.is_active });

    const wdField = field('期限の曜日', wd);
    const dayField = field('期限の日', day, '1〜28日。月末を超える日は選べません。');
    const fixedField = field('固定の担当者', fixed);
    const sync = () => {
      wdField.hidden = freq.value !== 'weekly';
      dayField.hidden = freq.value !== 'monthly';
      fixedField.hidden = mode.value !== 'fixed';
    };
    freq.addEventListener('change', sync);
    mode.addEventListener('change', sync);
    sync();

    async function save(e) {
      e.preventDefault();
      if (!guardOnline()) return;
      const row = {
        name: name.value.trim(),
        description: desc.value.trim() || null,
        frequency_type: freq.value,
        due_weekday: freq.value === 'weekly' ? Number(wd.value) : null,
        due_day: freq.value === 'monthly' ? Math.min(28, Math.max(1, Number(day.value) || 28)) : null,
        weight: Number(weight.value),
        rotation_mode: mode.value,
        fixed_member_id: mode.value === 'fixed' ? (fixed.value || null) : null,
        rotation_offset: Math.min(99, Math.max(0, Number(offset.value) || 0)),
        is_active: active.checked
      };
      if (!row.name) { toast('名前を入れてください。', true); name.focus(); return; }
      if (row.rotation_mode === 'fixed' && !row.fixed_member_id) { toast('固定の担当者を選んでください。', true); return; }
      const submit = e.submitter || null;
      await withBusy(submit, async () => {
        const maxOrder = all.reduce((mx, x) => Math.max(mx, x.sort_order || 0), 0);
        const res = isNew
          ? await state.sb.from('cleaning_tasks').insert({ ...row, sort_order: maxOrder + 1 })
          : await state.sb.from('cleaning_tasks').update(row).eq('id', id);
        if (res.error) { toast(errMsg(res.error), true); return; }
        toast(isNew ? '場所を追加しました' : '変更を保存しました');
        await ensureAssignments();
        await loadCore();
        location.hash = '#tasks';
      });
    }

    renderShell(title, h('form', { class: 'sec', onsubmit: save, novalidate: true },
      field('名前', name, '例: トイレ、お風呂、ゴミ出し'),
      field('作業内容のメモ', desc, '任意。担当者に表示されます。'),
      field('周期', freq),
      wdField,
      dayField,
      field('重さ', weight, '表示と、負担の見える化に使います。'),
      field('担当の決め方', mode),
      fixedField,
      field('順番のずらし', offset, '場所ごとに違う数にすると、同じ期に3人が別々の場所を担当します。'),
      h('label', { class: 'check' }, active, '有効にする(オフにすると、以後の担当を作りません)'),
      h('div', { class: 'form-actions' },
        h('a', { class: 'btn', href: '#tasks' }, 'キャンセル'),
        h('button', { class: 'btn btn-primary', type: 'submit' }, isNew ? '追加する' : '保存する'))));
  }

  // ---------- メンバー管理(管理者) ----------
  async function renderMembers() {
    renderShell('メンバー管理', loadingBlock());
    const [m, a] = await Promise.all([
      state.sb.from('members').select('*').order('rotation_order'),
      state.sb.from('allowed_emails').select('*').order('rotation_order')
    ]);
    if (currentRoute() !== 'members') return;
    if (m.error || a.error) return renderShell('メンバー管理', empty('読み込めませんでした: ' + errMsg(m.error || a.error)));

    const memberPanels = (m.data || []).map(mem => {
      const self = mem.id === state.me.id;
      const name = h('input', { type: 'text', maxlength: '20', value: mem.display_name });
      const order = h('input', { type: 'number', min: '1', max: '99', inputmode: 'numeric', value: String(mem.rotation_order) });
      const role = h('select', { disabled: self },
        h('option', { value: 'member', selected: mem.role === 'member' }, 'メンバー'),
        h('option', { value: 'admin', selected: mem.role === 'admin' }, '管理者'));
      const active = h('input', { type: 'checkbox', checked: mem.is_active, disabled: self });
      const saveBtn = h('button', {
        class: 'btn btn-primary btn-small', type: 'button',
        onclick: e => withBusy(e.currentTarget, async () => {
          if (!guardOnline()) return;
          const row = { display_name: name.value.trim(), rotation_order: Math.max(1, Number(order.value) || 1) };
          if (!row.display_name) { toast('表示名を入れてください。', true); return; }
          if (!self) { row.role = role.value; row.is_active = active.checked; }
          const { error } = await state.sb.from('members').update(row).eq('id', mem.id);
          if (error) { toast(errMsg(error), true); return; }
          toast('保存しました');
          await refresh(false);
        })
      }, '保存する');
      return h('div', { class: 'panel' },
        h('h3', null, mem.email),
        field('表示名', name),
        h('div', { class: 'grid-2' }, field('順番', order), field('役割', role)),
        h('label', { class: 'check' }, active, self ? '利用中(自分自身は停止できません)' : '利用中'),
        h('div', { class: 'form-actions' }, saveBtn));
    });

    const allowedRows = (a.data || []).map(row => h('li', { class: 'row' + (row.is_active ? '' : ' is-off') },
      h('div', { class: 'row-main' },
        h('p', { class: 'row-name' }, row.email),
        h('p', { class: 'row-meta' }, `${row.display_name}、${row.role === 'admin' ? '管理者' : 'メンバー'}、順番${row.rotation_order}`)),
      h('button', {
        class: 'btn btn-small' + (row.is_active ? ' btn-danger' : ''),
        onclick: e => withBusy(e.currentTarget, async () => {
          if (!guardOnline()) return;
          if (row.is_active && row.email === (state.me.email || '').toLowerCase()) { toast('自分のメールは停止できません。', true); return; }
          const { error } = await state.sb.from('allowed_emails').update({ is_active: !row.is_active }).eq('email', row.email);
          if (error) { toast(errMsg(error), true); return; }
          toast(row.is_active ? 'ログインを停止しました' : 'ログインを再開しました');
          renderMembers();
        })
      }, row.is_active ? '停止する' : '再開する')));

    const email = h('input', { type: 'email', maxlength: '254', autocomplete: 'off', inputmode: 'email' });
    const dname = h('input', { type: 'text', maxlength: '20' });
    const nrole = h('select', null, h('option', { value: 'member' }, 'メンバー'), h('option', { value: 'admin' }, '管理者'));
    const norder = h('input', { type: 'number', min: '1', max: '99', inputmode: 'numeric', value: String((a.data || []).length + 1) });
    const addBtn = h('button', {
      class: 'btn btn-primary', type: 'button',
      onclick: e => withBusy(e.currentTarget, async () => {
        if (!guardOnline()) return;
        const mail = email.value.trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) { toast('メールアドレスの形式を確認してください。', true); return; }
        if (!dname.value.trim()) { toast('表示名を入れてください。', true); return; }
        const { error } = await state.sb.from('allowed_emails').insert({
          email: mail, display_name: dname.value.trim(), role: nrole.value, rotation_order: Math.max(1, Number(norder.value) || 1)
        });
        if (error) { toast(errMsg(error), true); return; }
        toast('許可メールを追加しました');
        renderMembers();
      })
    }, '追加する');

    renderShell('メンバー管理', [
      section('ログイン済みのメンバー', memberPanels.length ? memberPanels : empty('まだ誰もログインしていません。')),
      section('許可メール', [
        h('p', { class: 'hint' }, 'ここに登録されたGoogleアカウントだけがログインできます。表示名と役割は、初回ログイン時にメンバーへ引き継がれます。'),
        h('ul', { class: 'rows' }, allowedRows),
        h('div', { class: 'panel' },
          h('h3', null, '許可メールを追加'),
          field('Gmailアドレス', email),
          field('表示名', dname),
          h('div', { class: 'grid-2' }, field('役割', nrole), field('順番', norder)),
          h('div', { class: 'form-actions' }, addBtn))
      ])
    ]);
  }

  // ---------- 設定 ----------
  async function exportAll() {
    if (!guardOnline()) return;
    const tables = ['allowed_emails', 'members', 'app_settings', 'cleaning_tasks', 'cleaning_assignments', 'cleaning_completions'];
    const out = { app: 'ROOM3', version: CFG.version || '', exported_at: new Date().toISOString(), tables: {} };
    for (const name of tables) {
      const rows = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await state.sb.from(name).select('*').range(from, from + 999);
        if (error) { toast(`${name}の書き出しに失敗しました: ${errMsg(error)}`, true); return; }
        rows.push(...data);
        if (data.length < 1000) break;
      }
      out.tables[name] = rows;
    }
    const blob = new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = h('a', { href: url, download: `room3-backup-${todayISO()}.json` });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    toast('書き出しました。ファイルを安全な場所に保存してください。');
  }

  function viewSettings() {
    const admin = isAdmin();
    const parts = [
      section('あなたのアカウント', h('div', { class: 'panel' },
        h('p', null, state.me.name),
        h('p', { class: 'hint' }, `${state.me.email || ''}、${admin ? '管理者' : 'メンバー'}`))),
      section('ホーム画面に追加', h('p', { class: 'hint' }, 'Safariの共有ボタンから「ホーム画面に追加」を選ぶと、アプリのように開けます。'))
    ];

    if (admin) {
      const st = state.status || {};
      const toggle = h('input', { type: 'checkbox', checked: !!st.maintenance_mode });
      const message = h('textarea', { maxlength: '200' });
      message.value = st.maintenance_message || 'ただいまメンテナンス中です。';
      parts.push(section('メンテナンス', h('div', { class: 'panel' },
        h('label', { class: 'check' }, toggle, 'メンテナンス中にする(管理者以外は使えなくなります)'),
        field('案内文', message),
        h('div', { class: 'form-actions' }, h('button', {
          class: 'btn btn-primary', type: 'button',
          onclick: e => withBusy(e.currentTarget, async () => {
            if (!guardOnline()) return;
            const { error } = await state.sb.from('app_settings')
              .update({ maintenance_mode: toggle.checked, maintenance_message: message.value.trim() || 'ただいまメンテナンス中です。', updated_at: new Date().toISOString() })
              .eq('id', 1);
            if (error) { toast(errMsg(error), true); return; }
            toast(toggle.checked ? 'メンテナンス中にしました' : 'メンテナンスを終了しました');
            await refresh(false);
          })
        }, '保存する')))));

      parts.push(section('データの書き出し', h('div', { class: 'panel' },
        h('p', { class: 'hint' }, '全データをJSONファイルとして端末に保存します。無料プランには自動バックアップがないため、月に1回の保存をおすすめします。Safariで開いて実行してください。'),
        h('div', { class: 'form-actions' }, h('button', { class: 'btn', type: 'button', onclick: e => withBusy(e.currentTarget, exportAll) }, '書き出す')))));
    }

    parts.push(section('ログアウト', h('button', { class: 'btn btn-wide', onclick: signOut }, 'ログアウト')));
    parts.push(h('p', { class: 'note' }, `ROOM3 v${CFG.version || ''}`));
    return parts;
  }

  function viewSoon(key) {
    const item = SOON[key];
    if (!item) return empty('このページはありません。');
    return h('div', { class: 'sec' },
      h('p', null, item[1]),
      h('p', { class: 'hint' }, '今は掃除当番の機能だけが使えます。'));
  }

  // ---------- ルーティング ----------
  function renderRoute() {
    if (!state.me) return;
    const r = currentRoute();
    const admin = isAdmin();
    try {
      if (r === 'home') return renderShell('ホーム', viewHome());
      if (r === 'board') return renderShell('担当表', viewBoard());
      if (r === 'upcoming') return renderShell('今後の予定', viewUpcoming());
      if (r === 'history') return renderHistory();
      if (r === 'settings') return renderShell('設定', viewSettings());
      if (r.startsWith('soon-')) { const k = r.slice(5); return renderShell(SOON[k] ? SOON[k][0] : '準備中', viewSoon(k)); }
      if (admin && r === 'tasks') return renderTasks();
      if (admin && r.startsWith('task/')) return renderTaskForm(r.slice(5));
      if (admin && r === 'members') return renderMembers();
      cleanUrl('#home');
      return renderShell('ホーム', viewHome());
    } catch (e) {
      renderShell('エラー', empty('表示に失敗しました: ' + errMsg(e)));
    }
  }

  // ---------- イベント ----------
  window.addEventListener('hashchange', () => { state.noteFor = null; renderRoute(); window.scrollTo(0, 0); });
  window.addEventListener('online', () => refresh(false));
  window.addEventListener('offline', () => renderRoute());
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeDrawer(); });
  document.addEventListener('click', e => {
    const link = e.target.closest && e.target.closest('#drawer a');
    if (link) document.body.classList.remove('drawer-open');
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.me && Date.now() - state.lastLoaded > 60 * 1000) refresh(false);
  });

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => { navigator.serviceWorker.register('./sw.js').catch(() => {}); });
  }

  init().catch(e => renderFatal('起動に失敗しました: ' + errMsg(e), true));
})();
