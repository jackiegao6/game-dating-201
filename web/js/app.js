import { openLoginPin, openPinSettings, pinDialogMode, pinDialogError, closePinDialog } from "./account-pin.js";
import { avatarHtml } from "./player-profile.js";
import { MAX_NAME_LEN, MAX_CHAT_LEN, ROOM_CODE_LEN, DRAW_GUESS_DRAW_MS } from "./protocol.generated.js";
import { loadSession, saveSession, loadUser, saveUser, lastName, saveName } from "./storage.js";
import { esc, gameTitle } from "./view-utils.js";
import { matchesListHtml, leaderboardHtml, playerPanelHtml, roomsListHtml } from "./lobby-views.js";
import { buildPlayersHtml, chatMode, updateLog } from "./room-views.js";
import { renderReadiness, renderSettings, updateSwitchButton, updateManagementButtons } from "./room-controls.js";
import { gameFields, gameRuleAction } from "./room-settings.js";
// 应用入口：路由、连接、房间外壳、消息分发。
// 游戏前端模块只负责把服务端下发的视图画出来，以及把操作发回去。

import { Connection } from './net.js';
import { createGomoku } from './games/gomoku.js';
import { createDrawGuess } from './games/draw_guess.js';
import { createTank } from './games/tank.js';
import { createUndercover } from './games/undercover.js';

const app = document.getElementById('app');
const toastEl = document.getElementById('toast');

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

// ---------------------------------------------------------------------------
// 存储
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

function toast(text) {
  const feedback = state.roomShell?.settingsFeedback;
  if (state.roomShell?.settingsDialog.open && feedback) {
    feedback.textContent = text;
    clearTimeout(toast._settingsTimer);
    toast._settingsTimer = setTimeout(() => { feedback.textContent = ''; }, 3200);
    return;
  }
  toastEl.textContent = text;
  toastEl.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => toastEl.classList.add('hidden'), 2600);
}

/** 昵称输入框的默认值：优先已记住的用户，其次上次输入的昵称。 */
function displayName() {
  return state.user?.nickname || lastName() || '';
}

function pointsBadgeHtml(points) {
  return `<span class="points-badge"><span class="pb-label">积分</span><b class="pb-num">${Number(points) || 0}</b></span>`;
}

/** 已登录用户条：显示记住的昵称 + 积分徽章 + 切换账号。 */
function userBarHtml() {
  if (!state.user) {
    return `<div class="user-bar guest" id="user-bar">输入昵称后会自动记住你，积分所有游戏通用。${state.screen==="home"?'<button class="btn small ghost" id="account-login-btn" type="button">登录昵称</button>':''}</div>`;
  }
  return `<div class="user-bar" id="user-bar">
    <span class="ub-hi">已记住你</span>
    ${avatarHtml(state.user.nickname)}
    ${state.screen === "home" ? `<button class="ub-name player-link" id="user-nick" type="button" data-player="${esc(state.user.nickname)}" title="查看我的游戏档案">${esc(state.user.nickname)}</button>` : `<b class="ub-name" id="user-nick">${esc(state.user.nickname)}</b>`}
    ${pointsBadgeHtml(state.user.points)}
    <span class="grow"></span>
    ${state.screen==="home"&&typeof state.user.pinEnabled==="boolean"?`<button class="btn small ghost pin-account-button" id="account-pin-btn" type="button">${state.user.pinEnabled?"PIN 已保护":"账号保护"}</button>`:''}
    <button class="btn small ghost" id="switch-user" type="button">切换账号</button>
  </div>`;
}

function bindUserBar() {
  document.getElementById('account-login-btn')?.addEventListener('click',()=>{
    const name=(document.getElementById('name-input')?.value||'').trim();
    if(!name){toast('先输入昵称');document.getElementById('name-input')?.focus();return;}
    ensureLogin(name,()=>renderHome());
  });
  document.getElementById('account-pin-btn')?.addEventListener('click',()=>{
    if(!state.user||state.screen!=='home')return;
    openPinSettings(state.user,(currentPin,newPin)=>{
      if(!state.user||!conn.isOpen)return false;
      state.pendingPinChange=state.user.id;
      const sent=conn.send({type:'set_account_pin',token:state.user.token,current_pin:currentPin,new_pin:newPin,disable:newPin===null});
      if(!sent)state.pendingPinChange=null;
      return sent;
    });
  });
  const sw = document.getElementById('switch-user');
  if (!sw) return;
  sw.addEventListener('click', () => {
    state.user = null;
    state.pendingAuth = null;
    state.pending=null;
    state.pendingPinChange=null;
    closePinDialog();
    saveUser(null);
    try { localStorage.removeItem('party.name'); } catch { /* ignore */ }
    render();
    (document.getElementById('name-input') || document.getElementById('join-name'))?.focus();
  });
}

/** 用服务端返回的用户资料 + 凭证更新本地缓存（记住用户）。 */
function adoptUser(user, token) {
  if (!user || !token) return;
  state.user = { id: user.id, nickname: user.nickname, points: Number(user.points) || 0, token, pinEnabled: user.pin_enabled };
  saveUser(state.user);
  saveName(user.nickname);
}

/** 房间快照里自己的积分变化时同步到本地记住的用户（返回首页/重连后立即是最新值）。 */
function syncUserPoints(points) {
  if (!state.user || !Number.isFinite(points)) return;
  if (state.user.points === points) return;
  state.user.points = points;
  // A stale tab must not overwrite a new token written by another tab.
  if (loadUser()?.token === state.user.token) saveUser(state.user);
}

/**
 * 确保以 `name` 身份登录成功再执行 `run(user)`：
 * 服务端验证记住的凭证或昵称；保护账号需要 PIN 后继续原操作。
 */
function sameNickname(a,b){
  const fold=s=>String(s||'').replace(/[A-Z]/g,c=>c.toLowerCase());
  return fold(a)===fold(b);
}
function clearStaleUser(){
  const old=state.user?.token;
  if(old&&loadUser()?.token===old)saveUser(null);
  state.user=null;
}
function ensureLogin(name, run) {
  const token=state.user&&sameNickname(state.user.nickname,name)?state.user.token:null;
  state.pendingAuth={name,run,token,waitingPin:false};
  sendOrQueue({type:'login',nickname:name,token});
}
function promptLoginPin(message){
  const p=state.pendingAuth;
  if(!p)return;
  p.waitingPin=true;
  openLoginPin(p.name,pin=>{
    if(!conn.isOpen||state.pendingAuth!==p)return false;
    // PIN exists only in this outbound frame, never in pending/localStorage.
    return conn.send({type:'login',nickname:p.name,pin});
  },()=>{
    state.pendingAuth=null;state.pending=null;
    if(state.screen==='room'&&!state.view){
      state.session=null;saveSession(null);failJoin('已取消账号验证');
    }
  },message);
}

function createGame(kind, stage, ctx) {
  if (kind === 'gomoku') return createGomoku(stage, ctx);
  if (kind === 'draw_guess') return createDrawGuess(stage, ctx);
  if (kind === 'tank') return createTank(stage, ctx);
  if (kind === 'undercover') return createUndercover(stage, ctx);
  return createDrawGuess(stage, ctx);
}

// ---------------------------------------------------------------------------
// 路由
// ---------------------------------------------------------------------------

function roomFromPath() {
  const m = location.pathname.match(new RegExp('^/r/([A-Za-z0-9]{' + ROOM_CODE_LEN + '})/?$'));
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
    if(st!=='open'&&pinDialogMode())pinDialogError('连接中断，请重新输入 PIN 后重试');
    updateConnBadge();
    if (state.roomShell?.readyToggle) state.roomShell.readyToggle.disabled = st !== 'open';
    if (state.roomShell?.switchSelect) updateSwitchButton(state.roomShell, state.view, state.status);
    if (state.roomShell?.manageRoom && state.view) renderSettings(state.roomShell, state.view, state.status);
    if (state.screen === 'home' && st !== 'open') {
      const live = document.getElementById('rooms-live-status');
      if (live) live.textContent = '连接中 · 等待同步';
    }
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
      if (state.playerPanel) requestPlayerMatches(state.playerPanel.nickname, state.playerPanel.game, state.playerPanel.page);
    }
  },
});

/** 同一账号在另一个标签页打开了这个房间：本连接被顶替（关闭码 4001），退出房间且不自动重连。 */
function handleKicked(code) {
  if(code===4002)clearStaleUser();
  closePinDialog();state.pendingPinChange=null;
  clearGame();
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

// ---------------------------------------------------------------------------
// 消息处理
// ---------------------------------------------------------------------------

/** @param {import("./protocol.generated.js").ServerMsg} msg */
function handleMessage(msg) {
  switch (msg.type) {
    case 'welcome': {
      // 服务端在 welcome 里回传座位绑定的用户资料与凭证（浏览器缓存里还没有用户时也能记住）
      if (msg.user && msg.user_token) adoptUser(msg.user, msg.user_token);
      const name = msg.user?.nickname || state.pendingName || state.session?.name || lastName() || '玩家';
      state.session = { room: msg.room, token: msg.token, playerId: msg.player_id, name };
      saveSession(state.session);
      state.code = msg.room;
      if (state.screen !== 'room') {
        state.playerPanel = null;
        profileReturnFocus = null;
        state.screen = 'room';
        state.roomShell = null;
      }
      go('/r/' + msg.room);
      if (!state.roomShell) render();
      break;
    }
    case 'logged_in': {
      const pending = state.pendingAuth;
      if (pending && !sameNickname(msg.user.nickname,pending.name)) {
        // 这是页面打开时自动登录（旧身份）的响应，而用户已输入新昵称在等登录：忽略本次，避免用旧身份建房/加入
        break;
      }
      if(!pending&&state.user?.token!==msg.token)break; // 已换账号/取消时忽略迟到的登录响应
      const prev = state.user;
      if(pinDialogMode()==='login')closePinDialog();
      adoptUser(msg.user, msg.token);
      state.pendingAuth = null;
      if (pending) {
        // 登录成功后继续之前的创建/加入操作（用最新凭证）
        pending.run(state.user);
        return;
      }
      // 自动登录回来时若资料没变就不重绘，避免打断正在输入昵称
      const changed = !prev || prev.nickname !== state.user.nickname || prev.points !== state.user.points || prev.pinEnabled !== state.user.pinEnabled;
      if (changed) {
        if (state.screen === 'home') renderHome();
        else if (state.screen === 'join') renderJoin();
      }
      break;
    }
    case 'account_pin_changed': {
      if(state.pendingPinChange!==msg.user.id||state.user?.id!==msg.user.id)break;
      state.pendingPinChange=null;
      adoptUser(msg.user,msg.token);
      closePinDialog();
      render();
      toast(msg.user.pin_enabled?'账号 PIN 保护已保存，旧登录凭证已失效':'PIN 保护已关闭，旧登录凭证已失效');
      break;
    }
    case 'match_list': {
      state.matches = msg.matches || [];
      if (state.screen === 'home') {
        const box = document.getElementById('matches-list');
        if (box) box.innerHTML = matchesListHtml(state.matches);
      }
      break;
    }
    case 'leaderboard': {
      state.leaderboard = msg.entries || [];
      if (state.screen === 'home') {
        const box = document.getElementById('leaderboard-list');
        if (box) box.innerHTML = leaderboardHtml(state.leaderboard, state.user?.nickname);
      }
      break;
    }
    case 'player_matches': {
      const p = state.playerPanel;
      // Ignore stale player/filter/page responses; old servers still return default recent history.
      if (p && state.screen === 'home' && p.nickname === msg.nickname && (p.game || '') === (msg.game || '') && p.page === (msg.page ?? 0)) {
        state.playerPanel = { ...p, loading:false, error:'', matches:msg.matches||[], profile:msg.profile||null, results:msg.results||[], hasMore:!!msg.has_more };
        if (state.user && msg.profile?.nickname === state.user.nickname && Number.isFinite(msg.profile.account_points)) {
          syncUserPoints(msg.profile.account_points);
          const badge=document.querySelector('#user-bar .pb-num');
          if (badge) badge.textContent=String(state.user.points);
        }
        renderPlayerPanel();
      }
      break;
    }
    case 'room_state': {
      const v = msg.state;
      state.view = v;
      state.clockOffset = Date.now() - v.now_ms;
      const mine = v.players?.find((p) => p.id === v.you);
      if (mine) syncUserPoints(mine.points);
      if (state.screen !== 'room') {
        state.playerPanel = null;
        profileReturnFocus = null;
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
    case 'tank_tick': {
      if (state.game && state.game.onTick) state.game.onTick(msg.tick);
      break;
    }
    case 'room_list': {
      // 快速切换筛选时忽略上一个筛选的迟到响应。兼容旧服务器没有 game 字段的列表。
      if (msg.game !== undefined && (msg.game || '') !== state.roomFilter) break;
      state.roomList = msg.rooms || [];
      if (state.screen === 'home') renderRoomList();
      break;
    }
    case 'notice':
      toast(msg.text || '');
      break;
    case 'error':
      if (msg.code === 'store_error' && state.screen === 'home' && state.playerPanel?.loading) {
        state.playerPanel.loading=false;
        state.playerPanel.error=msg.message || '档案加载失败';
        renderPlayerPanel();
        break;
      }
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
  if(code==='pin_required'){
    // A retained room seat does not authenticate a protected account.
    if(!state.pendingAuth&&state.screen==='room'&&state.session){
      const seat=state.session;
      clearStaleUser();
      state.pendingAuth={name:seat.name||lastName(),waitingPin:true,token:null,run:user=>{
        sendOrQueue({type:'join',room:seat.room,name:user.nickname,token:seat.token,user_token:user.token});
      }};
    }
    if(state.pendingAuth){promptLoginPin(message);return;}
    if(state.screen==='room'&&!state.view){failJoin(message);return;}
  }
  if(pinDialogMode()&&['bad_pin','pin_locked','invalid_pin','pin_not_set','auth_busy','store_error'].includes(code)){
    pinDialogError(message);return;
  }
  if(code==='auth_revoked'){
    clearStaleUser();state.pendingPinChange=null;closePinDialog();
    state.pendingAuth=null;state.pending=null;
    if(state.screen==='room'&&!state.view){failJoin(message);return;}
    if(state.screen==='home'||state.screen==='join')render();
    toast(message);return;
  }
  if (code === 'unknown_user') {
    // 浏览器缓存里的用户凭证已失效（例如数据被清空）：清掉记住的用户，按昵称重新登录。
    // 若此时用户已经输入新昵称在等登录（pendingAuth），保留它，等新的 logged_in 回来继续。
    clearStaleUser();
    if(pinDialogMode()==='settings'){state.pendingPinChange=null;closePinDialog();}
    if (state.pendingAuth) return;
    if (state.screen === 'home') renderHome();
    else if (state.screen === 'join') renderJoin();
    else toast('登录已失效，请重新输入昵称');
    return;
  }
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
  const time =
    game === 'gomoku'
      ? {
          total_secs: Number(document.getElementById('home-total')?.value ?? 600),
          move_secs: Number(document.getElementById('home-move')?.value ?? 30),
        }
      : null;
  const password = (document.getElementById('home-password')?.value || '').trim();
  const waitReady = document.getElementById('home-wait-ready')?.checked === true;
  ensureLogin(name, (user) => {
    const msg = { type: 'create', game, name, user_token: user.token, wait_ready: waitReady };
    if (time) msg.time = time;
    if (password) msg.password = password;
    sendOrQueue(msg);
  });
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
  if (!new RegExp('^[A-Z0-9]{' + ROOM_CODE_LEN + '}$').test(code)) {
    state.homeError = '房间码是 ' + ROOM_CODE_LEN + ' 位字母或数字';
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
  render();
  ensureLogin(name, (user) => {
    const msg = { type: 'join', room: code, name, token: null, user_token: user.token };
    if (password && password.trim()) msg.password = password.trim();
    sendOrQueue(msg);
  });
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
  ensureLogin(name, (user) => {
    sendOrQueue({ type: 'quick_join', name, game: state.roomFilter || null, user_token: user.token });
  });
}

function requestRoomList() {
  if (conn.isOpen) {
    conn.send({ type: 'list_rooms', game: state.roomFilter || null });
  } else {
    conn.ensureOpen();
  }
}

function requestMatches() {
  if (conn.isOpen) {
    conn.send({ type: 'list_matches' });
  } else {
    conn.ensureOpen();
  }
}

function requestLeaderboard() {
  if (conn.isOpen) {
    conn.send({ type: 'list_leaderboard' });
  } else {
    conn.ensureOpen();
  }
}

function requestPlayerMatches(nickname, game=null, page=0) {
  if (conn.isOpen) {
    conn.send({ type: 'list_player_matches', nickname, game:game||null, page });
  } else {
    conn.ensureOpen();
  }
}

/** 公开个人档案：原生对话框保持键盘焦点及独立滚动。 */
let profileReturnFocus = null;
function closePlayerPanel() {
  state.playerPanel=null;
  const dialog=document.getElementById('player-panel');
  if(dialog?.open) dialog.close();
  dialog?.remove();
  if(profileReturnFocus?.isConnected) profileReturnFocus.focus({preventScroll:true});
  else document.getElementById('user-nick')?.focus({preventScroll:true});
  profileReturnFocus=null;
}

function renderPlayerPanel() {
  const slot=document.getElementById('player-panel-slot');
  if(!slot||!state.playerPanel) return;
  let dialog=document.getElementById('player-panel');
  if(!dialog) {
    dialog=document.createElement('dialog');
    dialog.id='player-panel';
    dialog.className='player-panel profile-dialog';
    dialog.setAttribute('aria-labelledby','profile-title');
    dialog.addEventListener('cancel',e=>{e.preventDefault();closePlayerPanel();});
    slot.append(dialog);
  }
  const scroll=dialog.querySelector('.profile-scroll')?.scrollTop||0;
  const focused=dialog.contains(document.activeElement)?document.activeElement.id:'';
  dialog.innerHTML=playerPanelHtml(state.playerPanel, state.user?.nickname);
  if(!dialog.open) dialog.showModal();
  const scrollBox=dialog.querySelector('.profile-scroll');
  if(scrollBox) scrollBox.scrollTop=scroll;
  if(focused) (document.getElementById(focused)||document.getElementById('player-panel-close'))?.focus({preventScroll:true});
}

function openPlayer(nickname, trigger) {
  if (!nickname || state.screen!=='home') return;
  if (!state.playerPanel) profileReturnFocus=trigger||document.activeElement;
  state.playerPanel = {nickname,game:'',page:0,loading:true,matches:null,profile:null,results:[],hasMore:false,error:''};
  renderPlayerPanel();
  requestPlayerMatches(nickname,'',0);
}

function changeProfilePage(game,page) {
  const p=state.playerPanel;
  if(!p) return;
  state.playerPanel={...p,game,page,loading:true,matches:null,results:[],error:''};
  renderPlayerPanel();
  requestPlayerMatches(p.nickname,game,page);
}

function visibleRooms() {
  return (state.roomList || []).filter(r => !state.roomFilter || r.game_kind === state.roomFilter);
}

/** 自动刷新不能冲掉正在输入的房间密码、焦点或大厅滚动位置。 */
function renderRoomList() {
  const box = document.getElementById('rooms-list');
  if (!box) return;
  const rooms = visibleRooms();
  const markup = roomsListHtml(rooms, state.roomList === null, state.roomFilter);
  if (box.roomMarkup !== markup) {
    const drafts = new Map([...box.querySelectorAll('[data-pw]')].map(el => [el.dataset.pw, el.value]));
    const active = document.activeElement;
    const focusKey = box.contains(active) ? active?.dataset?.pw : null;
    const selection = focusKey ? [active.selectionStart, active.selectionEnd] : null;
    const scroll = box.scrollTop;
    box.innerHTML = markup;
    box.roomMarkup = markup;
    for (const el of box.querySelectorAll('[data-pw]')) {
      if (drafts.has(el.dataset.pw)) el.value = drafts.get(el.dataset.pw);
      if (focusKey === el.dataset.pw) {
        el.focus({ preventScroll: true });
        if (selection) el.setSelectionRange(...selection);
      }
    }
    box.scrollTop = scroll;
  }
  const status = document.getElementById('rooms-live-status');
  if (status) status.textContent = state.roomList === null ? '正在同步' : rooms.length + ' 个房间 · 每 4 秒更新';
}

function renderHome() {
  app.innerHTML = `
    <div class="home lobby">
      <div class="home-card lobby-card">
        <header class="lobby-hero">
          <div class="lobby-brand">
            <div class="lobby-eyebrow"><span class="lobby-status-dot"></span> &#x684C;&#x6E38;&#x4E4B;&#x591C; <span class="lobby-eyebrow-divider">/</span> GAME NIGHT</div>
            <h1>联机小游戏厅</h1>
            <p class="sub">建房，把链接丢进群里，点开就能一起玩。</p>
          </div>
          <div class="lobby-hero-art" aria-hidden="true">
            <svg viewBox="0 0 220 142" fill="none" xmlns="http://www.w3.org/2000/svg"><g stroke="#2e3b35" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"><g transform="translate(44 10) rotate(-12 46 55)"><path d="M9 3 86 3 90 110 5 112 3 8Z" fill="#e8baaa"/><path d="M14 12 77 11 80 101 15 103Z" stroke-dasharray="3 5"/><path d="m24 33 8-11 9 11-9 12Z" fill="#f7e1a4"/><path d="m63 75 8-11 9 11-9 12Z" fill="#f7e1a4"/></g><g transform="translate(85 12) rotate(11 48 54)"><path d="M6 3 88 3 91 107 8 111 3 8Z" fill="#c5ddc4"/><path d="M16 16 77 15 78 97 18 99Z" stroke-dasharray="3 5"/><path d="M23 42h47M23 65l47-1M38 29l-1 48M58 29l-1 48" stroke-width="1.7"/><circle cx="38" cy="42" r="10" fill="#2e3b35"/><circle cx="58" cy="64" r="10" fill="#fff7e7"/></g><g transform="translate(146 82) rotate(13 24 24)"><path d="M6 2 43 3Q48 4 48 10l-1 34Q46 49 39 48L5 47Q1 46 1 40L2 9Q2 4 6 2Z" fill="#f4cb73"/><circle cx="13" cy="14" r="3" fill="#2e3b35"/><circle cx="35" cy="14" r="3" fill="#2e3b35"/><circle cx="24" cy="25" r="3" fill="#2e3b35"/><circle cx="13" cy="36" r="3" fill="#2e3b35"/><circle cx="35" cy="36" r="3" fill="#2e3b35"/></g><g transform="translate(22 96) rotate(-28)"><path d="M0 0h64v13H0l-17-6Z" fill="#f0ce79"/><path d="M51 0v13M4 0v13M-12 4l-5 3 5 2" stroke-width="2"/><path d="M64 0h8q6 6 0 13h-8Z" fill="#da8b77"/></g><path d="M15 18l4 8 9 1-7 5 1 9-7-5-8 5 3-9-7-6 9-1Z" fill="#f4cb73" stroke-width="1.9"/><path d="M195 24v15m-8-7h16M15 57l4-4m-4-3 4 4m186 15-8 5" stroke="#b46d42"/></g></svg>
          </div>
        </header>
        <div class="lobby-layout">
          <section class="lobby-play" aria-label="&#x5F00;&#x59CB;&#x6E38;&#x620F;">
            <div class="lobby-section-kicker"><span class="lobby-section-number">01</span> &#x5F00;&#x59CB;&#x6E38;&#x620F;</div>

            <div class="field">
              <label for="name-input">你的昵称</label>
              <input id="name-input" class="input" maxlength="${MAX_NAME_LEN}" placeholder="例如：小明" value="${esc(displayName())}" autocomplete="nickname">
              ${userBarHtml()}
            </div>
            <div class="field">
              <label>创建房间</label>
              <div class="game-pick">
                <button class="pick-btn" data-create="gomoku" type="button">
                  <span class="game-card-icon" aria-hidden="true"><svg viewBox="0 0 96 66" fill="none" xmlns="http://www.w3.org/2000/svg"><g stroke="#39433a" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="m11 10 61-4 11 48-65 7Z" fill="#e9c78c"/><path d="m21 19 49-3m-46 14 48-4m-45 15 48-4m-44 16 47-5M27 12l10 43M44 11l10 43M61 9l10 44" stroke-width="1.6"/><circle cx="32" cy="28" r="7" fill="#39433a"/><circle cx="53" cy="26" r="7.4" fill="#fff9ed"/><circle cx="55" cy="46" r="7.3" fill="#39433a"/><circle cx="73" cy="36" r="6.7" fill="#fff9ed"/><path d="m5 7 1-4m1 9 4-3m80 3-6 6m8-1-5 3" stroke="#7b915c" stroke-width="2"/></g></svg></span>
                  <strong>五子棋</strong>
                  <span>2 人对弈，支持观战，15×15</span>
                </button>
                <button class="pick-btn" data-create="draw_guess" type="button">
                  <span class="game-card-icon" aria-hidden="true"><svg viewBox="0 0 96 66" fill="none" xmlns="http://www.w3.org/2000/svg"><g stroke="#39433a" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m16 8 62 5-6 45-62-4Z" fill="#fff8df"/><path d="M23 40c8-15 13-3 19-10s15-12 22 4M22 46c10-3 23 8 31 0" stroke="#bd735b" stroke-width="2.7"/><path d="m63 45 19-28 7 5-19 28-10 5Z" fill="#f1cb72"/><path d="m77 24 7 5m-21 17 7 4m-6-4-4 9" stroke-width="1.9"/><path d="m83 16 2-4 7 5-3 5Z" fill="#d9947d"/><path d="M4 22l6-4m-5 15 4-1m76 27 5-4" stroke="#ad6348"/></g></svg></span>
                  <strong>你画我猜</strong>
                  <span>3–8 人，每轮 ${DRAW_GUESS_DRAW_MS/1000} 秒，轮数可设</span>
                </button>
                <button class="pick-btn" data-create="tank" type="button">
                  <span class="game-card-icon" aria-hidden="true"><svg viewBox="0 0 96 66" fill="none" xmlns="http://www.w3.org/2000/svg"><g stroke="#39433a" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><g transform="rotate(-9 47 36)"><path d="M25 15h12v43H24q-5 0-5-5V21q0-6 6-6ZM62 15h12q5 0 5 5v32q0 6-5 6H62" fill="#a0b7a5"/><path d="M24 24h8m-8 9h8m-8 9h8m37-18h8m-8 9h8m-8 9h8" stroke-width="1.5"/><rect x="33" y="17" width="33" height="38" rx="7" fill="#ccd8a8"/><circle cx="49.5" cy="36" r="11" fill="#8a9f74"/><path d="M46 36 45 5h9l-1 31Z" fill="#a0b77e"/></g><path d="m12 9 6 5m-8 5 7 2m67 37 6-2m-4-4 5 1" stroke="#b08851" stroke-width="2"/></g></svg></span>
                  <strong>坦克大战</strong>
                  <span>2–4 人实时对战，每人 3 条命</span>
                </button>
                <button class="pick-btn" data-create="undercover" type="button">
                  <span class="game-card-icon" aria-hidden="true"><svg viewBox="0 0 96 66" fill="none" xmlns="http://www.w3.org/2000/svg"><g stroke="#39433a" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M10 12h42q6 0 6 6v19q0 6-6 6H34l-11 9v-9h-9q-6 0-6-6V18q0-6 6-6Z" fill="#e6d3e8"/><path d="M42 27h40q6 0 6 6v17q0 6-6 6H72v9l-11-9H48q-6 0-6-6V33q0-6 6-6Z" fill="#f5e2b8"/><path d="M27 23a5 5 0 1 1 7 4c-2 2-3 3-3 5" stroke-width="2.6"/><circle cx="31" cy="37" r="1.8" fill="#39433a" stroke="none"/><path d="M58 38h20M58 45h12" stroke-width="2"/><path d="m8 8 2-4m2 7 4-2M88 8l-3 4m5 1 4 2" stroke="#8f6f4a" stroke-width="2"/></g></svg></span>
                  <strong>谁是卧底</strong>
                  <span>4–8 人，轮流描述 + 投票</span>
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
              <label class="ready-option" for="home-wait-ready">
                <input id="home-wait-ready" type="checkbox">
                <span><strong>&#x5168;&#x5458;&#x51C6;&#x5907;&#x540E;&#x5F00;&#x5C40;</strong><small>&#x52FE;&#x9009;&#x540E;&#x7B49;&#x6240;&#x6709;&#x53C2;&#x6218;&#x73A9;&#x5BB6;&#x5728;&#x7EBF;&#x4E14;&#x51C6;&#x5907;&#xFF0C;&#x4E0D;&#x52FE;&#x9009;&#x4FDD;&#x7559;&#x5FEB;&#x901F;&#x5F00;&#x5C40;&#x3002;</small></span>
              </label>
              <div class="password-row">
                <input id="home-password" class="input" type="password" maxlength="32" placeholder="房间密码（可选，留空为公开房间）" autocomplete="new-password">
              </div>
            </div>
            <div class="or">或加入朋友的房间</div>
            <div class="join-row">
              <input id="code-input" class="input" maxlength="${ROOM_CODE_LEN}" placeholder="${ROOM_CODE_LEN} 位房间码" autocomplete="off" autocapitalize="characters" spellcheck="false">
              <button id="join-btn" class="btn" type="button">加入</button>
            </div>
            <div class="error-text" id="home-err">${esc(state.homeError || '')}</div>

          </section>
          <section class="lobby-activity" aria-label="&#x623F;&#x95F4;&#x4E0E;&#x6218;&#x7EE9;">
            <div class="lobby-section-kicker"><span class="lobby-section-number">02</span> &#x4ECA;&#x65E5;&#x5927;&#x5385;</div>
            <div class="rooms-block">
              <div class="rooms-head">
                <span class="rooms-title">公开房间</span>
                <span class="grow"></span>
                <button id="rooms-refresh" class="btn small ghost" type="button">刷新</button>
                <button id="quick-join" class="btn small" type="button">快速加入</button>
              </div>
              <div class="room-filter-row">
                <label for="room-filter">游戏</label>
                <select id="room-filter" aria-label="筛选房间游戏">${['', 'gomoku', 'draw_guess', 'tank', 'undercover'].map(g => '<option value="' + g + '"' + (g === state.roomFilter ? ' selected' : '') + '>' + (g ? gameTitle(g) : '全部游戏') + '</option>').join('')}</select>
                <span id="rooms-live-status" class="room-live-status" aria-live="polite">正在同步</span>
              </div>
              <div id="rooms-list" class="rooms-list">${roomsListHtml(visibleRooms(), state.roomList === null, state.roomFilter)}</div>
            </div>

            <div class="rooms-block leaderboard-block">
              <div class="rooms-head">
                <span class="rooms-title">积分榜</span>
                <span class="grow"></span>
                <button id="leaderboard-refresh" class="btn small ghost" type="button">刷新</button>
              </div>
              <div id="leaderboard-list" class="leaderboard-list">${leaderboardHtml(state.leaderboard, state.user?.nickname)}</div>
            </div>

            <div class="rooms-block matches-block">
              <div class="rooms-head">
                <span class="rooms-title">最近战绩</span>
                <span class="grow"></span>
                <button id="matches-refresh" class="btn small ghost" type="button">刷新</button>
              </div>
              <div id="matches-list" class="matches-list">${matchesListHtml(state.matches)}</div>
              <div id="player-panel-slot"></div>
            </div>
          </section>
        </div>
      </div>
      <div class="home-foot">规则由服务端判定 · 掉线自动重连回原座位 · 无需密码，昵称自动记住</div>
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
  document.getElementById('matches-refresh').addEventListener('click', () => {
    state.matches = null;
    const box = document.getElementById('matches-list');
    if (box) box.innerHTML = '<div class="muted rooms-empty">加载中…</div>';
    requestMatches();
  });
  document.getElementById('leaderboard-refresh').addEventListener('click', () => {
    state.leaderboard = null;
    const box = document.getElementById('leaderboard-list');
    if (box) box.innerHTML = '<div class="muted rooms-empty">加载中…</div>';
    requestLeaderboard();
  });
  bindUserBar();
  document.getElementById('rooms-refresh').addEventListener('click', () => {
    requestRoomList();
  });
  document.getElementById('room-filter').addEventListener('change', (e) => {
    state.roomFilter = e.target.value;
    state.roomList = null;
    renderRoomList();
    requestRoomList();
  });
  renderRoomList();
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
  requestLeaderboard();
  requestMatches();
  if (state.playerPanel) {
    renderPlayerPanel();
    if(state.playerPanel.loading) requestPlayerMatches(state.playerPanel.nickname,state.playerPanel.game,state.playerPanel.page);
  }
}

function renderJoin() {
  app.innerHTML = `
    <div class="home join-screen">
      <div class="home-card join-card">
        <div class="join-kicker"><span aria-hidden="true"></span> &#x684C;&#x6E38;&#x4E4B;&#x591C; / GAME NIGHT</div>
        <h1>加入房间</h1>
        <p class="sub">房间码 <strong style="letter-spacing:3px">${esc(state.code)}</strong></p>
        <div class="field">
          <label for="join-name">你的昵称</label>
          <input id="join-name" class="input" maxlength="${MAX_NAME_LEN}" placeholder="例如：小明" value="${esc(displayName())}" autocomplete="nickname">
          ${userBarHtml()}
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
  bindUserBar();
  document.getElementById('join-name').focus();
}

// ---------------------------------------------------------------------------
// 房间
// ---------------------------------------------------------------------------

function buildRoomShell() {
  app.innerHTML = `
    <div class="room">
      <div class="topbar">
        <div class="title"><span class="room-title-mark" aria-hidden="true"><svg viewBox="0 0 28 28" fill="none"><rect x="4" y="4" width="20" height="20" rx="5" stroke="currentColor" stroke-width="1.8"/><circle cx="9" cy="9" r="1.7" fill="currentColor"/><circle cx="19" cy="19" r="1.7" fill="currentColor"/><circle cx="14" cy="14" r="1.7" fill="currentColor"/></svg></span><span id="game-title">房间</span></div>
        <div class="roomcode"><span id="room-code">------</span><button id="copy-btn" class="btn small ghost" type="button">复制链接</button></div>
        <div class="spacer"></div>
        <span id="points-chip" class="points-badge" title="我的累计积分（所有游戏通用）"></span>
        <span id="conn-badge" class="conn-badge"></span>
        <button id="room-settings-btn" class="btn small settings-trigger" type="button" aria-haspopup="dialog" disabled><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M3 6h18M3 12h18M3 18h18" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><circle cx="8" cy="6" r="2.5" fill="var(--paper-light)" stroke="currentColor" stroke-width="1.5"/><circle cx="16" cy="12" r="2.5" fill="var(--paper-light)" stroke="currentColor" stroke-width="1.5"/><circle cx="10" cy="18" r="2.5" fill="var(--paper-light)" stroke="currentColor" stroke-width="1.5"/></svg>设置</button>
        <button id="leave-btn" class="btn small" type="button">离开</button>
      </div>
      <div id="ready-strip" class="ready-strip" hidden>
        <div class="ready-strip-copy">
          <strong id="ready-summary"></strong>
          <span id="ready-hint" class="muted"></span>
        </div>
        <button id="ready-toggle" class="btn primary" type="button" aria-pressed="false" hidden></button>
        <div id="ready-roster" class="ready-roster" aria-label="&#x53C2;&#x6218;&#x73A9;&#x5BB6;&#x51C6;&#x5907;&#x72B6;&#x6001;"></div>
      </div>
      <dialog id="room-settings" class="room-settings" aria-labelledby="settings-title">
        <div class="settings-head">
          <div><div class="settings-kicker">TABLE NOTES · 桌边规则</div><h2 id="settings-title">房间设置</h2><p id="settings-access" class="muted"></p></div>
          <button id="settings-close" class="btn small settings-close" type="button" aria-label="关闭房间设置" autofocus>×</button>
        </div>
        <div class="settings-body">
          <section class="settings-card" aria-labelledby="settings-common-title">
            <h3 id="settings-common-title"><span>01</span> 房间规则</h3>
            <label class="setting-row" for="manage-ready-gate"><span><strong>全员准备后开局</strong><small>变更后重置准备状态，不会直接开始游戏。</small></span><input id="manage-ready-gate" type="checkbox" role="switch"></label>
            <div id="settings-grace-row" class="setting-row" hidden><label for="settings-grace"><strong>房主掉线移交</strong><small>连接确认断开后开始计时。期间重连保留房主身份；超时由在线好友接管。</small></label><select id="settings-grace" aria-label="房主掉线移交宽限期"></select></div>
            <p id="settings-grace-hint" class="muted settings-note"></p>
          </section>
          <section class="settings-card" aria-labelledby="settings-game-title">
            <h3 id="settings-game-title"><span>02</span> <b id="settings-game-name">游戏规则</b></h3>
            <div id="settings-game-fields"></div>
          </section>
          <section id="manage-room" class="settings-card manage-room" aria-labelledby="settings-manage-title" hidden>
            <h3 id="settings-manage-title"><span>03</span> 房主管理</h3>
            <form id="switch-game-form" class="switch-game-strip" hidden>
              <label for="switch-game"><strong>换个游戏</strong><small>同一房间、同一群朋友</small></label>
              <select id="switch-game" aria-label="选择下一款游戏"></select>
              <button id="switch-game-btn" class="btn small" type="submit" disabled>切换游戏</button>
              <small id="switch-game-hint" class="muted" aria-live="polite"></small>
            </form>
            <div class="manage-action"><label for="manage-transfer">移交房主</label><select id="manage-transfer"></select><button id="manage-transfer-btn" type="button" class="btn small" disabled>移交</button></div>
            <div class="manage-action"><label for="manage-remove">离线座位</label><select id="manage-remove"></select><button id="manage-remove-btn" type="button" class="btn small" disabled>释放</button></div>
            <small class="muted">释放离线座位不封禁好友，仍可重新加入。</small>
          </section>
        </div>
        <div class="settings-foot"><span id="settings-feedback" role="status" aria-live="polite"></span><button id="settings-done" class="btn primary" type="button">完成</button></div>
      </dialog>
      <div class="room-main">
        <section class="stage" id="stage"></section>
        <aside class="side" aria-label="&#x623F;&#x95F4;&#x4EA4;&#x6D41;">
          <div class="side-heading player-heading"><span class="side-heading-mark" aria-hidden="true"></span><h2>&#x73A9;&#x5BB6;&#x5E2D;</h2><span id="room-player-count" class="side-count"></span></div>
          <div class="players" id="players" role="list" aria-label="玩家席"></div>
          <div class="side-heading chat-heading"><span class="side-heading-mark" aria-hidden="true"></span><h2>&#x684C;&#x8FB9;&#x4EA4;&#x6D41;</h2></div>
          <div class="log" id="log" role="region" aria-label="&#x623F;&#x95F4;&#x804A;&#x5929;&#x4E0E;&#x5BF9;&#x5C40;&#x8BB0;&#x5F55;"></div>
          <form class="input-row" id="chat-form" autocomplete="off">
            <input id="chat-input" class="input" maxlength="${MAX_CHAT_LEN}" placeholder="说点什么…">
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
    points: document.getElementById('points-chip'),
    leave: document.getElementById('leave-btn'),
    stage: document.getElementById('stage'),
    players: document.getElementById('players'),
    playerCount: document.getElementById('room-player-count'),
    room: app.querySelector('.room'),
    readyStrip: document.getElementById('ready-strip'),
    readySummary: document.getElementById('ready-summary'),
    readyHint: document.getElementById('ready-hint'),
    readyToggle: document.getElementById('ready-toggle'),
    readyRoster: document.getElementById('ready-roster'),
    switchForm: document.getElementById('switch-game-form'),
    switchSelect: document.getElementById('switch-game'),
    switchButton: document.getElementById('switch-game-btn'),
    switchHint: document.getElementById('switch-game-hint'),
    switchKey: '',
    settingsButton: document.getElementById('room-settings-btn'),
    settingsDialog: document.getElementById('room-settings'),
    settingsFeedback: document.getElementById('settings-feedback'),
    settingsAccess: document.getElementById('settings-access'),
    settingsGameName: document.getElementById('settings-game-name'),
    settingsGameFields: document.getElementById('settings-game-fields'),
    gameSettingsKey: '',
    settingsGraceRow: document.getElementById('settings-grace-row'),
    settingsGrace: document.getElementById('settings-grace'),
    settingsGraceHint: document.getElementById('settings-grace-hint'),
    graceKey: '',
    settingsPhase: '',
    manageRoom: document.getElementById('manage-room'),
    manageGate: document.getElementById('manage-ready-gate'),
    manageTransfer: document.getElementById('manage-transfer'),
    manageTransferButton: document.getElementById('manage-transfer-btn'),
    manageRemove: document.getElementById('manage-remove'),
    manageRemoveButton: document.getElementById('manage-remove-btn'),
    manageKey: '',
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
  shell.readyToggle.addEventListener('click', () => {
    const v = state.view;
    const mine = v?.players?.find(p => p.id === v.you);
    if (!v?.readiness?.open || !mine?.online || typeof mine.ready !== 'boolean') return;
    ctx.send({ type: 'ready', ready: !mine.ready });
  });
  shell.settingsButton.addEventListener('click', () => {
    if (!shell.settingsDialog.open) {
      shell.settingsButton.focus({preventScroll:true});
      shell.settingsDialog.showModal();
    }
  });
  const closeSettings = () => { if (shell.settingsDialog.open) shell.settingsDialog.close(); };
  document.getElementById('settings-close').addEventListener('click', closeSettings);
  document.getElementById('settings-done').addEventListener('click', closeSettings);
  shell.settingsDialog.addEventListener('close', () => {
    shell.settingsFeedback.textContent = '';
    shell.settingsButton.focus();
  });
  shell.settingsGrace.addEventListener('change', () => {
    const v = state.view;
    if (v?.can_manage_room && state.status === 'open') ctx.send({type:'set_host_grace',secs:Number(shell.settingsGrace.value)});
    shell.settingsGrace.value = String(v?.host_grace_secs ?? '');
  });
  shell.settingsGameFields.addEventListener('change', e => {
    const v = state.view;
    if (!v?.can_manage_room || state.status !== 'open') return;
    const action = gameRuleAction(v,e.target.id,e.target.value);
    if (action) {
      ctx.send({type:'action',action});
      const current = gameFields(v).find(f => f.id === e.target.id);
      if (current) e.target.value = String(current.value);
    }
  });
  shell.switchSelect.addEventListener('change', () => updateSwitchButton(shell, state.view, state.status));
  shell.switchForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const v = state.view;
    const game = shell.switchSelect.value;
    const option = v?.switch_games?.find(x => x.game_kind === game);
    if (!option || v.players.length > option.max_players || shell.switchButton.disabled) return;
    ctx.send({ type: 'switch_game', from: v.game_kind, game });
  });
  shell.manageGate.addEventListener('change', () => {
    if (state.view?.can_manage_room) ctx.send({ type:'set_ready_gate', wait_ready:shell.manageGate.checked });
    shell.manageGate.checked = !!state.view?.readiness?.enforced;
  });
  shell.manageTransfer.addEventListener('change', () => updateManagementButtons(shell, state.view, state.status));
  shell.manageRemove.addEventListener('change', () => updateManagementButtons(shell, state.view, state.status));
  shell.manageTransferButton.addEventListener('click', () => {
    if (!shell.manageTransferButton.disabled && state.view?.can_manage_room) ctx.send({ type:'transfer_host', target:shell.manageTransfer.value });
  });
  shell.manageRemoveButton.addEventListener('click', () => {
    if (!shell.manageRemoveButton.disabled && state.view?.can_manage_room) ctx.send({ type:'remove_offline', target:shell.manageRemove.value });
  });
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

/** 顶栏积分组件：显示当前用户的累计积分（随房间快照更新）。 */
function updatePointsBadge(v) {
  const el = state.roomShell?.points;
  if (!el) return;
  const mine = v?.players?.find((p) => p.id === v.you);
  const pts = mine ? mine.points : state.user?.points;
  if (pts === undefined || pts === null) {
    el.innerHTML = '';
    el.hidden = true;
    return;
  }
  el.hidden = false;
  el.title = v?.settlement_pending ? "有对局积分等待入账，当前显示已提交积分" : "我的累计积分（所有游戏通用）";
  el.classList.toggle("pending", !!v?.settlement_pending);
  el.innerHTML = `<span class="pb-label">${v?.settlement_pending ? "待同步" : "积分"}</span><b class="pb-num">${Number(pts) || 0}</b>`;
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
    updatePointsBadge(null);
    return;
  }
  shell.title.textContent = gameTitle(v.game_kind);
  shell.room.dataset.gameKind = v.game_kind;
  shell.room.dataset.phase = typeof v.game.phase === 'object' ? 'finished' : v.game.phase;
  const online = v.players.filter(p => p.online).length;
  shell.playerCount.textContent = `${online}/${v.players.length} 在线`;
  shell.code.textContent = v.room;
  const playersHtml = buildPlayersHtml(v);
  if (shell.playersHtml !== playersHtml) {
    shell.playersHtml = playersHtml;
    shell.players.innerHTML = playersHtml;
  }
  renderReadiness(shell, v, state.status);
  renderSettings(shell, v, state.status);
  updatePointsBadge(v);
  updateLog(shell, v);

  const mode = chatMode(v, ctx.nameOf);
  shell.input.disabled = !mode.enabled;
  shell.send.disabled = !mode.enabled;
  shell.input.placeholder = mode.placeholder;

  if (state.gameKey !== v.game_kind) {
    if (state.game) {
      shell.input.value = '';
      toast('房主已切换为' + gameTitle(v.game_kind));
      try { state.game.destroy(); } catch { /* ignore */ }
    }
    state.game = createGame(v.game_kind, shell.stage, ctx);
    state.gameKey = v.game_kind;
  }
  state.game.update(v.game, v);
  if (v.readiness?.enforced && v.readiness.open) {
    for (const btn of shell.stage.querySelectorAll('[data-start], [data-tk-start], [data-uc-start]')) {
      btn.disabled = !v.readiness.all_ready;
      btn.title = btn.disabled ? '等全员在线并准备' : '';
    }
  }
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
    const msg = { type: 'join', room: code, name: s.name || lastName() || '玩家', token: s.token };
    if (state.user?.token) msg.user_token = state.user.token;
    sendOrQueue(msg);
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

  // 首页：点击玩家昵称（积分榜 / 最近战绩 / 个人面板内）查看其最近战绩；关闭面板
  app.addEventListener('click', (e) => {
    const pl = e.target.closest('.player-link');
    if (pl && pl.dataset.player) {
      openPlayer(pl.dataset.player, pl);
      return;
    }
    if (e.target.closest('#player-panel-close')) { closePlayerPanel(); return; }
    const filter=e.target.closest('button[data-profile-game]');
    const p=state.playerPanel;
    if(!p)return;
    if(filter) { changeProfilePage(filter.dataset.profileGame,0); return; }
    if(e.target.closest('#profile-prev') && p.page>0 && !p.loading) changeProfilePage(p.game,p.page-1);
    if(e.target.closest('#profile-next') && p.hasMore && !p.loading) changeProfilePage(p.game,p.page+1);
    if(e.target.closest('#profile-refresh')) changeProfilePage(p.game,p.page);
  });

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
  const refreshVisibleLobby = () => {
    if (!document.hidden && state.screen === 'home') requestRoomList();
  };
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.screen === 'room' && state.session && state.status !== 'open') conn.ensureOpen();
    refreshVisibleLobby();
  });
  window.addEventListener('focus', refreshVisibleLobby);
  setInterval(refreshVisibleLobby, 4000);
}

boot();
