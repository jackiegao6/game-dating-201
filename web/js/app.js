// 应用入口：路由、连接、房间外壳、消息分发。
// 游戏前端模块只负责把服务端下发的视图画出来，以及把操作发回去。

import { Connection } from './net.js';
import { createGomoku } from './games/gomoku.js';
import { createDrawGuess } from './games/draw_guess.js';

const app = document.getElementById('app');
const toastEl = document.getElementById('toast');

const state = {
  screen: 'home', // home | join | room
  code: '',
  view: null,
  session: loadSession(),
  status: 'idle',
  clockOffset: 0,
  pending: null,
  pendingName: '',
  homeError: '',
  joinError: '',
  roomShell: null,
  game: null,
  gameKey: null,
  roomList: null,
  joinFrom: 'home', // 'home' | 'join'：加入失败时回到哪个入口
};

// ---------------------------------------------------------------------------
// 存储
// ---------------------------------------------------------------------------

// 重连凭证放 sessionStorage：本标签页刷新/断网重连能恢复座位；重新开一个标签页则是新玩家。
function loadSession() {
  try {
    return JSON.parse(sessionStorage.getItem('party.session') || 'null');
  } catch {
    return null;
  }
}
function saveSession(s) {
  try {
    if (s) sessionStorage.setItem('party.session', JSON.stringify(s));
    else sessionStorage.removeItem('party.session');
  } catch { /* ignore */ }
}
function lastName() {
  try { return localStorage.getItem('party.name') || ''; } catch { return ''; }
}
function saveName(n) {
  try { localStorage.setItem('party.name', n); } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function toast(text) {
  toastEl.textContent = text;
  toastEl.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => toastEl.classList.add('hidden'), 2600);
}

function fmtTs(ts) {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function gameTitle(kind) {
  return kind === 'gomoku' ? '五子棋' : kind === 'draw_guess' ? '你画我猜' : '游戏';
}

// ---------------------------------------------------------------------------
// 路由
// ---------------------------------------------------------------------------

function roomFromPath() {
  const m = location.pathname.match(/^\/r\/([A-Za-z0-9]{6})\/?$/);
  return m ? m[1].toUpperCase() : null;
}

function go(path, replace = false) {
  if (location.pathname === path) return;
  if (replace) history.replaceState({}, '', path);
  else history.pushState({}, '', path);
}

// ---------------------------------------------------------------------------
// 连接
// ---------------------------------------------------------------------------

const conn = new Connection({
  onMessage: handleMessage,
  onStatus: (st) => {
    state.status = st;
    updateConnBadge();
  },
  onOpen: () => {
    if (state.pending) {
      const msg = state.pending;
      state.pending = null;
      conn.send(msg);
      return;
    }
    if (state.screen === 'room' && state.session && state.session.room === state.code) {
      conn.send({
        type: 'join',
        room: state.session.room,
        name: state.session.name || lastName() || '玩家',
        token: state.session.token,
      });
      return;
    }
    // 首页每次连上就拉一次公开房间列表
    if (state.screen === 'home') {
      conn.send({ type: 'list_rooms' });
    }
  },
});

function sendOrQueue(msg) {
  if (conn.isOpen && conn.send(msg)) return;
  state.pending = msg;
  conn.ensureOpen();
}

const ctx = {
  // 游戏内操作不走队列：断线时直接丢弃并提示，避免重连后把旧操作补发出去。
  send: (msg) => {
    if (conn.isOpen && conn.send(msg)) return true;
    toast('连接中断，正在重连…');
    return false;
  },
  toast,
  serverNow: () => Date.now() - state.clockOffset,
  me: () => state.session?.playerId || '',
  view: () => state.view,
  nameOf: (pid) => state.view?.players.find((p) => p.id === pid)?.name || '某玩家',
};

// ---------------------------------------------------------------------------
// 消息处理
// ---------------------------------------------------------------------------

function handleMessage(msg) {
  switch (msg.type) {
    case 'welcome': {
      const name = state.pendingName || state.session?.name || lastName() || '玩家';
      state.session = { room: msg.room, token: msg.token, playerId: msg.player_id, name };
      saveSession(state.session);
      state.code = msg.room;
      if (state.screen !== 'room') {
        state.screen = 'room';
        state.roomShell = null;
      }
      go('/r/' + msg.room);
      if (!state.roomShell) render();
      break;
    }
    case 'room_state': {
      const v = msg.state;
      state.view = v;
      state.clockOffset = Date.now() - v.now_ms;
      if (state.screen !== 'room') {
        state.screen = 'room';
        state.roomShell = null;
      }
      if (!state.code) state.code = v.room;
      render();
      break;
    }
    case 'draw': {
      if (state.game && state.game.onDraw) state.game.onDraw(msg.event);
      break;
    }
    case 'room_list': {
      state.roomList = msg.rooms || [];
      // 只更新首页的房间列表区域，避免整页重绘把输入框内容冲掉
      if (state.screen === 'home') {
        const box = document.getElementById('rooms-list');
        if (box) box.innerHTML = roomsListHtml(state.roomList);
      }
      break;
    }
    case 'notice':
      toast(msg.text || '');
      break;
    case 'error':
      handleError(msg.code, msg.message);
      break;
    case 'pong':
    default:
      break;
  }
}

const FATAL_ERRORS = new Set([
  'room_not_found',
  'room_full',
  'bad_name',
  'already_in_room',
  'bad_password',
  'no_room',
]);

function handleError(code, message) {
  if (FATAL_ERRORS.has(code)) {
    // 加入 / 重连阶段失败：清掉失效会话，回到对应入口并展示原因
    const joining = state.screen === 'join' || (state.screen === 'room' && !state.view);
    state.session = null;
    saveSession(null);
    state.pending = null;
    state.pendingName = '';
    if (joining) {
      failJoin(message);
    } else {
      leaveToHomeLocal(message);
    }
    return;
  }
  if (state.screen === 'join') {
    state.joinError = message;
    render();
  } else {
    toast(message);
  }
}

/** 加入房间失败：回到发起加入的入口（首页或 /r/CODE 加入页）并显示原因。 */
function failJoin(message) {
  clearGame();
  if (state.joinFrom === 'join' && state.code) {
    state.screen = 'join';
    state.joinError = message;
    state.view = null;
    render();
    return;
  }
  state.screen = 'home';
  state.homeError = message;
  state.code = '';
  state.pendingName = '';
  go('/', true);
  render();
}

// ---------------------------------------------------------------------------
// 本地状态切换
// ---------------------------------------------------------------------------

function clearGame() {
  if (state.game) {
    try { state.game.destroy(); } catch { /* ignore */ }
    state.game = null;
  }
  state.gameKey = null;
  state.roomShell = null;
  state.view = null;
}

function leaveToHomeLocal(message = '') {
  clearGame();
  state.screen = 'home';
  state.code = '';
  state.pending = null;
  state.homeError = message;
  state.pendingName = '';
  state.joinFrom = 'home';
  go('/', true);
  render();
}

function clientLeave() {
  if (conn.isOpen) conn.send({ type: 'leave' });
  state.session = null;
  saveSession(null);
  leaveToHomeLocal('');
}

// ---------------------------------------------------------------------------
// 首页 / 加入页
// ---------------------------------------------------------------------------

function createRoom(game) {
  const input = document.getElementById('name-input');
  const name = (input?.value || '').trim();
  if (!name) {
    state.homeError = '先起个昵称吧';
    const err = document.getElementById('home-err');
    if (err) err.textContent = state.homeError;
    input?.focus();
    return;
  }
  state.pendingName = name;
  saveName(name);
  state.homeError = '';
  const msg = { type: 'create', game, name };
  if (game === 'gomoku') {
    msg.time = {
      total_secs: Number(document.getElementById('home-total')?.value ?? 600),
      move_secs: Number(document.getElementById('home-move')?.value ?? 30),
    };
  }
  const password = (document.getElementById('home-password')?.value || '').trim();
  if (password) msg.password = password;
  sendOrQueue(msg);
}

function joinByCode() {
  const nameInput = document.getElementById('name-input');
  const codeInput = document.getElementById('code-input');
  const name = (nameInput?.value || '').trim();
  const code = (codeInput?.value || '').trim().toUpperCase();
  if (!name) {
    state.homeError = '先起个昵称吧';
    render();
    return;
  }
  if (!/^[A-Z0-9]{6}$/.test(code)) {
    state.homeError = '房间码是 6 位字母或数字';
    render();
    return;
  }
  state.pendingName = name;
  saveName(name);
  state.homeError = '';
  state.joinFrom = 'home';
  joinRoomByCode(code, '', name);
}

/** 统一的加入入口：从首页房间码 / 公开列表 / 加入页进来都走这里。 */
function joinRoomByCode(code, password, nameFromInput) {
  const name = (nameFromInput || '').trim();
  if (!name) {
    state.homeError = '先起个昵称吧';
    render();
    return;
  }
  state.pendingName = name;
  saveName(name);
  state.homeError = '';
  state.joinError = '';
  state.code = code;
  state.pending = null;
  state.view = null;
  clearGame();
  state.screen = 'room';
  go('/r/' + code);
  const msg = { type: 'join', room: code, name, token: null };
  if (password && password.trim()) msg.password = password.trim();
  sendOrQueue(msg);
  render();
}

/** 快速加入：让服务端挑一个可加入的公开房间。 */
function quickJoin() {
  const name = (document.getElementById('name-input')?.value || '').trim();
  if (!name) {
    state.homeError = '先起个昵称吧';
    render();
    return;
  }
  state.pendingName = name;
  saveName(name);
  state.homeError = '';
  state.joinFrom = 'home';
  state.pending = null;
  clearGame();
  state.screen = 'room';
  state.view = null;
  render();
  sendOrQueue({ type: 'quick_join', name });
}

function requestRoomList() {
  if (conn.isOpen) {
    conn.send({ type: 'list_rooms' });
  } else {
    conn.ensureOpen();
  }
}

function phaseLabel(phase) {
  if (phase === 'waiting') return '等待中';
  if (phase === 'ended') return '已结束';
  return '进行中';
}

function roomsListHtml(rooms) {
  if (!rooms || rooms.length === 0) {
    return `<div class="muted rooms-empty">暂时没有公开房间，建一个吧</div>`;
  }
  return rooms
    .map((r) => {
      const pwInput = r.locked
        ? `<input class="input small pw-input" type="password" maxlength="32" placeholder="房间密码" data-pw="${esc(r.room)}">`
        : '';
      return `<div class="room-row" data-room="${esc(r.room)}">
        <div class="rr-main">
          <strong>${esc(gameTitle(r.game_kind))}</strong>
          <span class="mono">${esc(r.room)}</span>
          <span class="muted rr-meta">房主 ${esc(r.host || '—')} · ${r.players}/${r.max_players} 人 · ${phaseLabel(r.phase)}</span>
          ${r.locked ? '<span class="lock-tag">需密码</span>' : ''}
        </div>
        <div class="rr-actions">${pwInput}<button class="btn small" type="button" data-join-room="${esc(r.room)}">加入</button></div>
      </div>`;
    })
    .join('');
}

function renderHome() {
  app.innerHTML = `
    <div class="home">
      <div class="home-card">
        <h1>联机小游戏厅</h1>
        <p class="sub">建房，把链接丢进群里，点开就能一起玩。</p>
        <div class="field">
          <label for="name-input">你的昵称</label>
          <input id="name-input" class="input" maxlength="16" placeholder="例如：小明" value="${esc(lastName())}" autocomplete="nickname">
        </div>
        <div class="field">
          <label>创建房间</label>
          <div class="game-pick">
            <button class="pick-btn" data-create="gomoku" type="button">
              <strong>五子棋</strong>
              <span>2 人对弈，支持观战，15×15</span>
            </button>
            <button class="pick-btn" data-create="draw_guess" type="button">
              <strong>你画我猜</strong>
              <span>3–8 人，每轮 90 秒，轮数可设</span>
            </button>
          </div>
          <div class="time-opts">
            <span class="time-opts-title">五子棋限时</span>
            <select id="home-total" aria-label="总限时">
              <option value="0">总限时不限</option>
              <option value="300">总限时 5 分钟</option>
              <option value="600" selected>总限时 10 分钟</option>
              <option value="900">总限时 15 分钟</option>
              <option value="1800">总限时 30 分钟</option>
            </select>
            <select id="home-move" aria-label="每步限时">
              <option value="0">每步不限</option>
              <option value="15">每步 15 秒</option>
              <option value="30" selected>每步 30 秒</option>
              <option value="60">每步 60 秒</option>
            </select>
          </div>
          <div class="password-row">
            <input id="home-password" class="input" type="password" maxlength="32" placeholder="房间密码（可选，留空为公开房间）" autocomplete="new-password">
          </div>
        </div>
        <div class="or">或加入朋友的房间</div>
        <div class="join-row">
          <input id="code-input" class="input" maxlength="6" placeholder="6 位房间码" autocomplete="off" autocapitalize="characters" spellcheck="false">
          <button id="join-btn" class="btn" type="button">加入</button>
        </div>
        <div class="error-text" id="home-err">${esc(state.homeError || '')}</div>

        <div class="rooms-block">
          <div class="rooms-head">
            <span class="rooms-title">公开房间</span>
            <span class="grow"></span>
            <button id="rooms-refresh" class="btn small ghost" type="button">刷新</button>
            <button id="quick-join" class="btn small" type="button">快速加入</button>
          </div>
          <div id="rooms-list" class="rooms-list">${roomsListHtml(state.roomList || [])}</div>
        </div>
      </div>
      <div class="home-foot">规则由服务端判定 · 掉线自动重连回原座位 · 无需注册</div>
    </div>`;

  app.querySelectorAll('[data-create]').forEach((btn) => btn.addEventListener('click', () => createRoom(btn.dataset.create)));
  document.getElementById('join-btn').addEventListener('click', joinByCode);
  document.getElementById('code-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') joinByCode();
  });
  document.getElementById('name-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') document.getElementById('code-input')?.focus();
  });
  document.getElementById('quick-join').addEventListener('click', quickJoin);
  document.getElementById('rooms-refresh').addEventListener('click', () => {
    state.roomList = null;
    const box = document.getElementById('rooms-list');
    if (box) box.innerHTML = '<div class="muted rooms-empty">加载中…</div>';
    requestRoomList();
  });
  // 公开房间列表：点击行内「加入」（有锁的房间读同行密码框）
  const listBox = document.getElementById('rooms-list');
  listBox.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-join-room]');
    if (!btn) return;
    const room = btn.dataset.joinRoom;
    const row = btn.closest('.room-row');
    const pw = row?.querySelector('[data-pw]')?.value || '';
    const name = (document.getElementById('name-input')?.value || '').trim();
    if (!name) {
      state.homeError = '先起个昵称吧';
      const err = document.getElementById('home-err');
      if (err) err.textContent = state.homeError;
      document.getElementById('name-input')?.focus();
      return;
    }
    state.joinFrom = 'home';
    joinRoomByCode(room, pw, name);
  });
  listBox.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const pwInput = e.target.closest('[data-pw]');
    if (!pwInput) return;
    const row = pwInput.closest('.room-row');
    row?.querySelector('[data-join-room]')?.click();
  });

  requestRoomList();
}

function renderJoin() {
  app.innerHTML = `
    <div class="home">
      <div class="home-card">
        <h1>加入房间</h1>
        <p class="sub">房间码 <strong style="letter-spacing:3px">${esc(state.code)}</strong></p>
        <div class="field">
          <label for="join-name">你的昵称</label>
          <input id="join-name" class="input" maxlength="16" placeholder="例如：小明" value="${esc(lastName())}" autocomplete="nickname">
        </div>
        <div class="field">
          <label for="join-password">房间密码（如果房间设了密码）</label>
          <input id="join-password" class="input" type="password" maxlength="32" placeholder="没有密码可留空" autocomplete="off">
        </div>
        <button id="join-go" class="btn primary" style="width:100%" type="button">进入房间</button>
        <div class="error-text">${esc(state.joinError || '')}</div>
        <div style="margin-top:8px"><a href="/" id="back-home">返回首页</a></div>
      </div>
    </div>`;

  const go2 = () => {
    const name = (document.getElementById('join-name')?.value || '').trim();
    if (!name) {
      state.joinError = '先起个昵称吧';
      render();
      return;
    }
    const password = (document.getElementById('join-password')?.value || '').trim();
    state.joinFrom = 'join';
    joinRoomByCode(state.code, password, name);
  };
  document.getElementById('join-go').addEventListener('click', go2);
  document.getElementById('join-name').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') go2();
  });
  document.getElementById('join-password').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') go2();
  });
  document.getElementById('back-home').addEventListener('click', (e) => {
    e.preventDefault();
    leaveToHomeLocal('');
  });
  document.getElementById('join-name').focus();
}

// ---------------------------------------------------------------------------
// 房间
// ---------------------------------------------------------------------------

function buildRoomShell() {
  app.innerHTML = `
    <div class="room">
      <div class="topbar">
        <div class="title"><span id="game-title">房间</span></div>
        <div class="roomcode"><span id="room-code">------</span><button id="copy-btn" class="btn small ghost" type="button">复制链接</button></div>
        <div class="spacer"></div>
        <span id="conn-badge" class="conn-badge"></span>
        <button id="leave-btn" class="btn small" type="button">离开</button>
      </div>
      <div class="room-main">
        <section class="stage" id="stage"></section>
        <aside class="side">
          <div class="players" id="players"></div>
          <div class="log" id="log"></div>
          <form class="input-row" id="chat-form" autocomplete="off">
            <input id="chat-input" class="input" maxlength="120" placeholder="说点什么…">
            <button class="btn primary" type="submit">发送</button>
          </form>
        </aside>
      </div>
    </div>`;

  const shell = {
    title: document.getElementById('game-title'),
    code: document.getElementById('room-code'),
    copy: document.getElementById('copy-btn'),
    badge: document.getElementById('conn-badge'),
    leave: document.getElementById('leave-btn'),
    stage: document.getElementById('stage'),
    players: document.getElementById('players'),
    log: document.getElementById('log'),
    form: document.getElementById('chat-form'),
    input: document.getElementById('chat-input'),
    send: document.querySelector('#chat-form button'),
    logKey: '',
  };
  state.roomShell = shell;

  shell.copy.addEventListener('click', async () => {
    const url = `${location.origin}/r/${state.code}`;
    try {
      await navigator.clipboard.writeText(url);
      toast('链接已复制，发到群里吧');
    } catch {
      prompt('复制下面的链接：', url);
    }
  });
  shell.leave.addEventListener('click', clientLeave);
  shell.form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (shell.input.disabled) return;
    const text = shell.input.value.trim();
    if (!text) return;
    if (!conn.send({ type: 'guess', text })) {
      toast('连接已断开，正在重连…');
      return;
    }
    shell.input.value = '';
  });
  updateConnBadge();
}

function buildPlayersHtml(v) {
  return v.players
    .map((p) => {
      const cls = ['chip', p.online ? '' : 'off', p.id === v.you ? 'me' : ''].filter(Boolean).join(' ');
      return `<span class="${cls}"><span class="dot"></span><span class="name">${esc(p.name)}</span>${p.is_host ? '<span class="crown">房主</span>' : ''}</span>`;
    })
    .join('');
}

function chatMode(v) {
  if (v.game_kind === 'gomoku') return { enabled: true, placeholder: '说点什么…' };
  const g = v.game;
  if (g.phase === 'drawing') {
    if (g.you_are_drawer) return { enabled: false, placeholder: '你在作画…' };
    if (g.you_guessed) return { enabled: false, placeholder: '已猜中，等其他人…' };
    if (!g.you_are_player) return { enabled: false, placeholder: '本轮观战中，下一轮参与…' };
    return { enabled: true, placeholder: '输入你猜的词，回车发送' };
  }
  if (g.phase === 'choosing') return { enabled: false, placeholder: '画手正在选词…' };
  if (g.phase === 'reveal') return { enabled: false, placeholder: '本轮结束…' };
  return { enabled: false, placeholder: g.phase === 'finished' ? '本局结束' : '等待开始…' };
}

function updateLog(shell, v) {
  const log = v.log || [];
  const last = log.length ? `${log.length}|${log[log.length - 1].ts}|${log[log.length - 1].text}` : '0';
  if (shell.logKey === last) return;
  shell.logKey = last;
  shell.log.innerHTML = log
    .map((e) => `<div class="log-line"><span class="ts">${fmtTs(e.ts)}</span>${esc(e.text)}</div>`)
    .join('');
  shell.log.scrollTop = shell.log.scrollHeight;
}

function updateConnBadge() {
  const el = state.roomShell?.badge;
  if (!el) return;
  if (state.status === 'open') {
    el.textContent = '';
    el.className = 'conn-badge';
  } else if (state.status === 'connecting') {
    el.textContent = '连接中断，重连中…';
    el.className = 'conn-badge off';
  } else {
    el.textContent = '';
    el.className = 'conn-badge';
  }
}

function renderRoom() {
  if (!state.roomShell) buildRoomShell();
  const shell = state.roomShell;
  const v = state.view;
  if (!v) {
    shell.stage.innerHTML = `<div class="waiting-panel"><div class="spinner"></div><div>正在连接房间…</div></div>`;
    return;
  }
  shell.title.textContent = gameTitle(v.game_kind);
  shell.code.textContent = v.room;
  shell.players.innerHTML = buildPlayersHtml(v);
  updateLog(shell, v);

  const mode = chatMode(v);
  shell.input.disabled = !mode.enabled;
  shell.send.disabled = !mode.enabled;
  shell.input.placeholder = mode.placeholder;

  if (state.gameKey !== v.game_kind) {
    if (state.game) {
      try { state.game.destroy(); } catch { /* ignore */ }
    }
    state.game = v.game_kind === 'gomoku' ? createGomoku(shell.stage, ctx) : createDrawGuess(shell.stage, ctx);
    state.gameKey = v.game_kind;
  }
  state.game.update(v.game, v);
}

// ---------------------------------------------------------------------------
// 渲染分发
// ---------------------------------------------------------------------------

function render() {
  if (state.screen === 'home') renderHome();
  else if (state.screen === 'join') renderJoin();
  else renderRoom();
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

function enterRoomPath(code) {
  state.code = code;
  state.homeError = '';
  state.joinError = '';
  const s = state.session;
  state.joinFrom = 'join';
  if (s && s.room === code && s.token) {
    state.screen = 'room';
    clearGame();
    render();
    sendOrQueue({ type: 'join', room: code, name: s.name || lastName() || '玩家', token: s.token });
  } else {
    state.screen = 'join';
    clearGame();
    render();
  }
}

function boot() {
  const code = roomFromPath();
  if (code) enterRoomPath(code);
  else {
    state.screen = 'home';
    render();
  }

  window.addEventListener('popstate', () => {
    const c = roomFromPath();
    if (c) {
      if (state.screen !== 'room' || state.code !== c) enterRoomPath(c);
    } else if (state.screen !== 'home') {
      if (state.screen === 'room') {
        if (conn.isOpen) conn.send({ type: 'leave' });
        state.session = null;
        saveSession(null);
      }
      leaveToHomeLocal('');
    }
  });

  window.addEventListener('online', () => {
    if (state.screen === 'room' && state.session) conn.ensureOpen();
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.screen === 'room' && state.session && state.status !== 'open') conn.ensureOpen();
  });
}

boot();
