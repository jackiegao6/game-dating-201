// 共享的无状态格式化函数。
export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function fmtTs(ts) {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function gameTitle(kind) {
  return kind === 'gomoku' ? '五子棋' : kind === 'draw_guess' ? '你画我猜' : kind === 'tank' ? '坦克大战' : kind === 'undercover' ? '谁是卧底' : kind === 'fighter' ? '纸上擂台' : '游戏';
}
