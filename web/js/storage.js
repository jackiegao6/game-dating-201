// @ts-check
// 浏览器会话与账号缓存，保持旧 key/行为兼容。
const USER_KEY = 'party.user';

// 重连凭证放 sessionStorage：本标签页刷新/断网重连能恢复座位；重新开一个标签页则是新玩家。
/** @returns {import("./controller-types.js").RoomSession|null} */
export function loadSession() {
  try {
    return JSON.parse(sessionStorage.getItem('party.session') || 'null');
  } catch {
    return null;
  }
}
/** @param {import("./controller-types.js").RoomSession|null} s */
export function saveSession(s) {
  try {
    if (s) sessionStorage.setItem('party.session', JSON.stringify(s));
    else sessionStorage.removeItem('party.session');
  } catch { /* ignore */ }
}
export function lastName() {
  try { return localStorage.getItem('party.name') || ''; } catch { return ''; }
}
/** @param {string} n */
export function saveName(n) {
  try { localStorage.setItem('party.name', n); } catch { /* ignore */ }
}
// 记住的用户（浏览器缓存）：下次打开页面自动以该身份登录，不用重新输入昵称。
// 积分跨游戏共用，随登录/房间快照更新；昵称在服务端全局唯一，PIN 从不存入浏览器缓存。
/** @returns {import("./controller-types.js").RememberedUser|null} */
export function loadUser() {
  try {
    const u = JSON.parse(localStorage.getItem(USER_KEY) || 'null');
    return u && u.token && u.nickname ? u : null;
  } catch {
    return null;
  }
}
/** @param {import("./controller-types.js").RememberedUser|null} u */
export function saveUser(u) {
  try {
    if (u) localStorage.setItem(USER_KEY, JSON.stringify(u));
    else localStorage.removeItem(USER_KEY);
  } catch { /* ignore */ }
}
