// @ts-check
import { openLoginPin, openPinSettings, pinDialogMode, pinDialogError, closePinDialog } from "./account-pin.js";
import { avatarHtml } from "./player-profile.js";
import { loadUser, saveUser, lastName, saveName, saveSession } from './storage.js';
import { esc } from './view-utils.js';
import { findElement } from './dom-types.js';

// 账号控制器：本地账号缓存、PIN 挑战、登录后的原操作及用户条。
// 通过回调通知页面与房间，不直接导入其它控制器。
/** @param {import("./controller-types.js").AccountDeps} deps
 * @returns {import("./controller-types.js").AccountApi} */
export function createAccountController({state, conn, sendOrQueue, render, renderHome, renderJoin, failJoin, toast}) {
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
      const name=(findElement('name-input',HTMLInputElement)?.value||'').trim();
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
  /** @param {import("./protocol.generated.js").UserProfile|null|undefined} user @param {string|null|undefined} token */
  function adoptUser(user, token) {
    if (!user || !token) return;
    state.user = { id: user.id, nickname: user.nickname, points: Number(user.points) || 0, token, pinEnabled: user.pin_enabled };
    saveUser(state.user);
    saveName(user.nickname);
  }

  /** 房间快照里自己的积分变化时同步到本地记住的用户（返回首页/重连后立即是最新值）。 */
  /** @param {number|null|undefined} points */
  function syncUserPoints(points) {
    if (!state.user || typeof points !== 'number' || !Number.isFinite(points)) return;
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
  /** @param {string} name @param {(user: import("./controller-types.js").RememberedUser)=>void} run */
  function ensureLogin(name, run) {
    const token=state.user&&sameNickname(state.user.nickname,name)?state.user.token:null;
    state.pendingAuth={name,run,token,waitingPin:false};
    sendOrQueue({type:'login',nickname:name,token});
  }
  /** @param {string} message */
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

  /** @param {import("./controller-types.js").MessageOf<"logged_in">} msg */
  function handleLoggedIn(msg) {
    const pending = state.pendingAuth;
    if (pending && !sameNickname(msg.user.nickname,pending.name)) {
      // 这是页面打开时自动登录（旧身份）的响应，而用户已输入新昵称在等登录：忽略本次，避免用旧身份建房/加入
      return;
    }
    if(!pending&&state.user?.token!==msg.token)return; // 已换账号/取消时忽略迟到的登录响应
    const prev = state.user;
    if(pinDialogMode()==='login')closePinDialog();
    adoptUser(msg.user, msg.token);
    const user = state.user;
    if (!user) return;
    state.pendingAuth = null;
    if (pending) {
      // 登录成功后继续之前的创建/加入操作（用最新凭证）
      pending.run(user);
      return;
    }
    // 自动登录回来时若资料没变就不重绘，避免打断正在输入昵称
    const changed = !prev || prev.nickname !== user.nickname || prev.points !== user.points || prev.pinEnabled !== user.pinEnabled;
    if (changed) {
      if (state.screen === 'home') renderHome();
      else if (state.screen === 'join') renderJoin();
    }
  }

  /** @param {import("./controller-types.js").MessageOf<"account_pin_changed">} msg */
  function handlePinChanged(msg) {
    if(state.pendingPinChange!==msg.user.id||state.user?.id!==msg.user.id)return;
    state.pendingPinChange=null;
    adoptUser(msg.user,msg.token);
    closePinDialog();
    render();
    toast(msg.user.pin_enabled?'账号 PIN 保护已保存，旧登录凭证已失效':'PIN 保护已关闭，旧登录凭证已失效');
  }

  /** @param {string} code @param {string} message */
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
      if(state.pendingAuth){promptLoginPin(message);return true;}
      if(state.screen==='room'&&!state.view){failJoin(message);return true;}
    }
    if(pinDialogMode()&&['bad_pin','pin_locked','invalid_pin','pin_not_set','auth_busy','store_error'].includes(code)){
      pinDialogError(message);return true;
    }
    if(code==='auth_revoked'){
      clearStaleUser();state.pendingPinChange=null;closePinDialog();
      state.pendingAuth=null;state.pending=null;
      if(state.screen==='room'&&!state.view){failJoin(message);return true;}
      if(state.screen==='home'||state.screen==='join')render();
      toast(message);return true;
    }
    if (code === 'unknown_user') {
      // 浏览器缓存里的用户凭证已失效（例如数据被清空）：清掉记住的用户，按昵称重新登录。
      // 若此时用户已经输入新昵称在等登录（pendingAuth），保留它，等新的 logged_in 回来继续。
      clearStaleUser();
      if(pinDialogMode()==='settings'){state.pendingPinChange=null;closePinDialog();}
      if (state.pendingAuth) return true;
      if (state.screen === 'home') renderHome();
      else if (state.screen === 'join') renderJoin();
      else toast('登录已失效，请重新输入昵称');
      return true;
    }
    return false;
  }

  /** @param {string} st */
  function connectionChanged(st) {
    if(st!=='open'&&pinDialogMode())pinDialogError('连接中断，请重新输入 PIN 后重试');
  }
  function clearPinChange() {
    closePinDialog();
    state.pendingPinChange=null;
  }
  return {displayName, userBarHtml, bindUserBar, adoptUser, syncUserPoints, clearStaleUser,
    ensureLogin, handleLoggedIn, handlePinChanged, handleError, connectionChanged, clearPinChange};
}
