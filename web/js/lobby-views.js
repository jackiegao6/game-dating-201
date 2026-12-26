// 无状态大厅视图：输入数据与筛选条件，不读取 app 的可变 state。
import { esc, gameTitle } from './view-utils.js';
import { gameConfig } from './game-catalog.js';
import { avatarHtml, overviewHtml, personalResultHtml, archiveFiltersHtml } from './player-profile.js';

function fmtMatchTime(ts) {
  const d = new Date(ts);
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const sameDay =
    d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  return sameDay ? `${hh}:${mm}` : `${d.getMonth() + 1}-${d.getDate()} ${hh}:${mm}`;
}

/** 可点击的玩家昵称（点击查看其最近战绩）。 */
function playerLink(name) {
  return `<button class="player-link" data-player="${esc(name)}" type="button">${esc(name)}</button>`;
}

function matchRowHtml(m, personal=null) {
  const players = (m.players || []).map(playerLink).join('<span class="muted vs">vs</span>');
  const win = m.winner ? `胜者 ${playerLink(m.winner)}` : m.winner_label ? `${esc(m.winner_label)}获胜` : '平局';
  const pts = (m.points || []).map((x) => `${esc(x.name)} ${x.points >= 0 ? '+' : ''}${x.points}`).join(' · ');
  return `<div class="match-row" data-game="${esc(m.game)}">
    <span class="mono mr-time">${fmtMatchTime(m.ts)}</span>
    <strong class="mr-game">${esc(gameTitle(m.game))}</strong>
    <span class="mono muted mr-room">${esc(m.room)}</span>
    <span class="mr-players">${players}</span>
    <span class="mr-winner${m.winner || m.winner_label ? '' : ' draw'}">${win}</span>
    ${personalResultHtml(personal)}
    ${pts ? `<span class="muted mr-pts">本局积分：${pts}</span>` : ''}
  </div>`;
}

export function matchesListHtml(matches) {
  if (!matches) return '<div class="muted rooms-empty">加载中…</div>';
  if (!matches.length) return '<div class="muted rooms-empty">还没有战绩，开一局吧</div>';
  return matches.map(m=>matchRowHtml(m)).join('');
}

export function leaderboardHtml(entries, me) {
  if (!entries) return '<div class="muted rooms-empty">加载中…</div>';
  if (!entries.length) return '<div class="muted rooms-empty">还没有人得分，赢一局就能上榜</div>';
  return entries
    .map((e, i) => {
      const meCls = me && e.nickname === me ? ' me' : '';
      return `<div class="lb-row${meCls}">
        <span class="lb-rank r${i + 1}">${i + 1}</span>
        ${avatarHtml(e.nickname)}${playerLink(e.nickname)}
        <span class="grow"></span>
        <span class="points-badge"><span class="pb-label">积分</span><b class="pb-num">${Number(e.points) || 0}</b></span>
      </div>`;
    })
    .join('');
}

// Mount the native dialog and its scroll region once. Updates patch only
// the small content subregions; pagination never replaces the scroller.
export function playerPanelShellHtml() {
  return `
    <header class="profile-head">
      <span id="profile-avatar" class="profile-avatar-slot"></span>
      <div class="profile-heading"><span class="profile-kicker">PLAYER NOTEBOOK · 桌游档案</span><h2 id="profile-title"></h2><span id="profile-subtitle" class="muted"></span></div>
      <button class="btn small profile-close" id="player-panel-close" type="button" aria-label="关闭个人档案" autofocus>×</button>
    </header>
    <div class="profile-scroll">
      <div id="profile-overview"></div>
      <section class="profile-section profile-history">
        <div class="profile-history-head"><h3>历史战绩</h3><button id="profile-refresh" class="btn small ghost" type="button">刷新</button></div>
        <div id="profile-filters"></div>
        <p id="profile-load-status" class="profile-load-status muted" role="status" aria-live="polite"></p>
        <div id="player-matches" class="profile-matches" aria-busy="false"></div>
        <div class="profile-pages" id="profile-pages" hidden><button id="profile-prev" class="btn small ghost" type="button">上一页</button><span id="profile-page-label"></span><button id="profile-next" class="btn small ghost" type="button">下一页</button></div>
      </section>
    </div>`;
}

/** @param {import('./controller-types.js').PlayerPanel} p @param {string|undefined} me */
export function playerPanelParts(p,me) {
  const display=p.profile?.nickname||p.nickname;
  const body=p.matches!==null
    ? p.matches.length ? p.matches.map((m,i)=>matchRowHtml(m,p.results?.[i])).join('') : '<div class="muted rooms-empty">暂无此类战绩，开一局吧</div>'
    : p.loading ? '<div class="muted rooms-empty">加载中…</div>' : '<div class="muted rooms-empty">暂时无法显示战绩</div>';
  return {
    display, subtitle:'公开游戏记录 · '+(display===me?'我的档案':'好友档案'),
    avatar:avatarHtml(display,'large'),
    overview:p.profile?overviewHtml(p.profile):p.loading||p.error?'':overviewHtml(null),
    filters:archiveFiltersHtml(p),
    body,
    status:p.loading ? (p.matches!==null?'正在更新… 暂时保留上次记录':'正在加载档案…') : p.error || '',
    page:'第 '+(p.page+1)+' 页 · 每页 20 局',
  };
}

function phaseLabel(phase) {
  if (phase === 'waiting') return '等待中';
  if (phase === 'ended') return '已结束';
  return '进行中';
}

export function roomsListHtml(rooms, pending, filter) {
  if (pending) return '<div class="muted rooms-empty">同步房间中…</div>';
  if (!rooms.length) return '<div class="muted rooms-empty">暂时没有' + (filter ? esc(gameTitle(filter)) : '公开') + '房间，建一个吧</div>';
  return rooms.map(r => {
    const count = Number(r.players) || 0;
    const max = Number(r.max_players) || 0;
    const spaces = Math.max(0, max - count);
    const online = Number(r.online_players ?? count);
    const active = r.phase === 'playing';
    const activeCap=gameConfig(r.game_kind)?.max_active_players ?? max;
    const spectatorSeats=activeCap<max;
    const spectate=active || (spectatorSeats && count>=activeCap);
    const seatText = r.party_active?'派对赛进行中 · 原玩家可重连':spaces === 0 ? '已满' : spectate ? '剩 ' + spaces + ' 座位 · 可观战或候补'
      : spectatorSeats ? '剩 ' + Math.max(0, activeCap-count) + ' 对弈位'
        : '剩 ' + spaces + ' 参战位';
    const ready = r.readiness?.open && r.readiness?.enforced
      ? '<span class="room-seat-badge">准备 ' + r.readiness.ready_count + '/' + r.readiness.required + '</span>' : '';
    const pwInput = r.locked
      ? '<input class="input small pw-input" type="password" maxlength="32" placeholder="房间密码" data-pw="' + esc(r.room) + '" aria-label="房间密码">'
      : '';
    return '<div class="room-row" data-room="' + esc(r.room) + '" data-game-kind="' + esc(r.game_kind) + '">' +
      '<div class="rr-main"><strong>' + esc(gameTitle(r.game_kind)) + '</strong><span class="mono">' + esc(r.room) + '</span>' +
      '<span class="muted rr-meta">房主 ' + esc(r.host || '—') + ' · ' + count + '/' + max + ' 人 · ' + online + ' 在线 · ' + phaseLabel(r.phase) + '</span>' +
      '<span class="room-seat-badge ' + (spaces&&!r.party_active ? 'available' : 'full') + '">' + esc(seatText) + '</span>' + ready +
      (r.locked ? '<span class="lock-tag">需密码</span>' : '') + '</div>' +
      '<div class="rr-actions">' + pwInput + '<button class="btn small" type="button" data-join-room="' + esc(r.room) + '">' + (spaces&&!r.party_active ? '加入' : '进入/重连') + '</button></div></div>';
  }).join('');
}
