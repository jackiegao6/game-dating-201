// @ts-check
// 应用入口仅协调路由、连接、消息分发与三个独立控制器。
import { ROOM_CODE_LEN } from './protocol.generated.js';
import { loadSession, saveSession, loadUser, lastName } from './storage.js';
import { Connection } from './net.js';
import { createAccountController } from './account-controller.js';
import { createLobbyController } from './lobby-controller.js';
import { createRoomController } from './room-controller.js';

const app = /** @type {HTMLElement} */ (document.getElementById('app'));
const toastEl = /** @type {HTMLElement} */ (document.getElementById('toast'));

/** @type {import("./controller-types.js").AppState} */
const state = {
  screen: 'home', // home | join | room
  code: '',
  view: null,
  session: loadSession(),
  user: loadUser(), // 记住的用户 { id, nickname, points, token }（localStorage）
  matches: null, // 最近战绩（list_matches）
  leaderboard: null, // 积分榜（list_leaderboard）
  playerPanel: null, // 公开档案面板
  pendingAuth: null, // 登录后执行 { name, run, token, waitingPin }
  pendingPinChange:null,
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
  roomFilter: '',
  joinFrom: 'home', // 'home' | 'join'：加入失败时回到哪个入口
};

/** @type {number|undefined} */
let settingsTimer;
/** @type {number|undefined} */
let toastTimer;
/** @param {string} text */
function toast(text) {
  const feedback = state.roomShell?.settingsFeedback;
  if (state.roomShell?.settingsDialog.open && feedback) {
    feedback.textContent = text;
    clearTimeout(settingsTimer);
    settingsTimer = setTimeout(() => { feedback.textContent = ''; }, 3200);
    return;
  }
  toastEl.textContent = text;
  toastEl.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.add('hidden'), 2600);
}

function roomFromPath() {
  const m = location.pathname.match(new RegExp('^/r/([A-Za-z0-9]{' + ROOM_CODE_LEN + '})/?$'));
  return m ? m[1].toUpperCase() : null;
}

/** @param {string} path */
function go(path, replace = false) {
  if (location.pathname === path) return;
  if (replace) history.replaceState({}, '', path);
  else history.pushState({}, '', path);
}

const conn = new Connection({
  onMessage: handleMessage,
  onStatus: (st) => {
    state.status = st;
    account.connectionChanged(st);
    room.connectionChanged();
    lobby.connectionChanged(st);
  },
  onKicked: handleKicked,
  onOpen: () => {
    if (state.pending) {
      const msg = state.pending;
      state.pending = null;
      conn.send(msg);
      return;
    }
    if (state.pendingAuth) {
      // 上次等待登录时断线了：重连后补发登录
      if (!state.pendingAuth.waitingPin) conn.send({ type: 'login', nickname: state.pendingAuth.name, token:state.pendingAuth.token });
      return;
    }
    if (state.screen === 'room' && state.session && state.session.room === state.code) {
      /** @type {Extract<import("./protocol.generated.js").ClientMsg,{type:"join"}>} */
      const msg = {
        type: 'join',
        room: state.session.room,
        name: state.session.name || lastName() || '玩家',
        token: state.session.token,
      };
      if (state.user?.token) msg.user_token = state.user.token;
      conn.send(msg);
      return;
    }
    // 有缓存的用户凭证时静默登录，刷新昵称与积分（响应 logged_in）
    if (state.user?.token) conn.send({ type: 'login', token: state.user.token });
    // 首页每次连上就拉一次公开房间列表、积分榜与最近战绩
    if (state.screen === 'home') {
      conn.send({ type: 'list_rooms', game: state.roomFilter || null });
      conn.send({ type: 'list_leaderboard' });
      conn.send({ type: 'list_matches' });
      if (state.playerPanel) lobby.requestPlayerMatches(state.playerPanel.nickname, state.playerPanel.game, state.playerPanel.page);
    }
  },
});

/** 同一账号在另一个标签页打开了这个房间：本连接被顶替（关闭码 4001），退出房间且不自动重连。 */
/** @param {number} code */
function handleKicked(code) {
  if(code===4002)account.clearStaleUser();
  account.clearPinChange();
  room.clearGame();
  state.session = null;
  saveSession(null);
  state.screen = 'home';
  state.code = '';
  state.pending = null;
  state.pendingAuth = null;
  go('/', true);
  render();
  toast(code===4002?'账号保护已变更，旧连接已失效，请重新登录':'你已在另一个标签页打开该房间，本页已退出');
}

/** @param {import("./protocol.generated.js").ClientMsg} msg */
function sendOrQueue(msg) {
  if (conn.isOpen && conn.send(msg)) return;
  state.pending = msg;
  conn.ensureOpen();
}

/** @type {import("./game-context.js").GameContext} */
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
  nameOf: (pid) => state.view?.players.find((p) => p.id === pid)?.name
    || state.view?.replay_names?.find(p => p.player === pid)?.name || '某玩家',
};


// 各控制器共享一次应用状态，但仅借助明确的依赖与回调协作。
// 工厂初始化时不渲染、不联网；实际操作从 boot() 开始。
const account = createAccountController({
  state, conn, sendOrQueue, render, toast,
  renderHome: () => lobby.renderHome(),
  renderJoin: () => lobby.renderJoin(),
  failJoin: message => room.failJoin(message),
});
const room = createRoomController({
  state, app, conn, ctx, account, sendOrQueue, render, go, toast,
  resetProfile: () => lobby.resetProfile(),
});
const lobby = createLobbyController({
  state, app, conn, account, sendOrQueue, render, go,
  clearGame: room.clearGame,
  leaveToHomeLocal: room.leaveToHomeLocal,
});

/** @param {import("./protocol.generated.js").ServerMsg} msg */
function handleMessage(msg) {
  switch (msg.type) {
    case 'welcome': room.handleWelcome(msg); break;
    case 'logged_in': account.handleLoggedIn(msg); break;
    case 'account_pin_changed': account.handlePinChanged(msg); break;
    case 'match_list':
    case 'leaderboard':
    case 'player_matches':
    case 'room_list': lobby.handleMessage(msg); break;
    case 'room_state': room.handleRoomState(msg); break;
    case 'draw': room.handleDraw(msg.event); break;
    case 'tank_tick': room.handleTankTick(msg.tick); break;
    case 'fighter_tick': room.handleFighterTick(msg.tick); break;
    case 'notice': toast(msg.text || ''); break;
    case 'error':
      if (!lobby.handleProfileError(msg.code,msg.message) && !account.handleError(msg.code,msg.message)) {
        room.handleError(msg.code,msg.message);
      }
      break;
    case 'pong':
    default: break;
  }
}

function render() {
  if (state.screen === 'home') lobby.renderHome();
  else if (state.screen === 'join') lobby.renderJoin();
  else room.renderRoom();
}

function boot() {
  const code = roomFromPath();
  if (code) room.enterRoomPath(code);
  else {
    state.screen = 'home';
    render();
  }

  lobby.bindProfileActions();

  window.addEventListener('popstate', () => {
    const c = roomFromPath();
    if (c) {
      if (state.screen !== 'room' || state.code !== c) room.enterRoomPath(c);
    } else if (state.screen !== 'home') {
      if (state.screen === 'room') {
        if (conn.isOpen) conn.send({ type: 'leave' });
        state.session = null;
        saveSession(null);
      }
      room.leaveToHomeLocal('');
    }
  });

  window.addEventListener('online', () => {
    if (state.screen === 'room' && state.session) conn.ensureOpen();
  });
  const {refreshVisibleLobby} = lobby;
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.screen === 'room' && state.session && state.status !== 'open') conn.ensureOpen();
    refreshVisibleLobby();
  });
  window.addEventListener('focus', refreshVisibleLobby);
  setInterval(refreshVisibleLobby, 4000);
}

boot();
