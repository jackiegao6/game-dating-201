// 玩家席、聊天可用状态与日志渲染，不读取 app 的全局状态。
import { UNDERCOVER_DESCRIBE_MS } from "./protocol.generated.js";
import { esc, fmtTs } from './view-utils.js';
import { avatarHtml } from './player-profile.js';

/** 谁是卧底的局内状态标记（显示在右侧玩家席的 chip 上，不再在舞台里重复一份名单）。 */
function gameStatusTag(v, p) {
  if (v.game_kind !== 'undercover') return '';
  const g = v.game;
  if (!g || g.phase === 'lobby') return '';
  const participants = g.participants || [];
  const alive = g.alive || [];
  if (!participants.includes(p.id)) return '<span class="game-tag">观战</span>';
  if (g.phase === 'finished') {
    const r = (g.roles || []).find((x) => x.player === p.id);
    if (!r) return '';
    return `<span class="game-tag role ${r.role}">${r.role === 'undercover' ? '卧底' : '平民'}</span>`;
  }
  if (!alive.includes(p.id)) return '<span class="game-tag out">出局</span>';
  if (g.phase === 'reveal') return '<span class="game-tag">看词</span>';
  if (g.phase === 'describe') {
    if (g.speaker === p.id) return '<span class="game-tag turn">发言中</span>';
    const idx = alive.indexOf(g.speaker);
    if (idx > 0 && alive.slice(0, idx).includes(p.id)) return '<span class="game-tag done">已描述</span>';
    return '';
  }
  if (g.phase === 'voting') {
    const hasVoted = (g.votes || []).some((x) => x.voter === p.id);
    // 盲投时看不到别人是否已投，只标出自己的状态
    if (g.blind_vote) {
      if (p.id !== v.you) return '';
      return hasVoted ? '<span class="game-tag done">已投</span>' : '<span class="game-tag">未投</span>';
    }
    return hasVoted ? '<span class="game-tag done">已投</span>' : '<span class="game-tag">未投</span>';
  }
  return '';
}

export function buildPlayersHtml(v) {
  return v.players
    .map((p) => {
      const cls = ['chip', p.online ? '' : 'off', p.id === v.you ? 'me' : '', p.ready === true ? 'is-ready' : ''].filter(Boolean).join(' ');
      const readiness = v.readiness;
      const badge = !p.online
        ? '<span class="ready-tag offline">离线</span>'
        : readiness?.open && typeof p.ready === 'boolean'
          ? '<span class="ready-tag ' + (p.ready ? 'ready">已准备' : 'pending">未准备') + '</span>'
          : readiness?.open && v.game_kind === 'gomoku'
            ? '<span class="ready-tag spectator">观战</span>'
            : '';
      const status = gameStatusTag(v, p);
      return `<span class="${cls}"><span class="dot"></span>${avatarHtml(p.name)}<span class="name">${esc(p.name)}</span><span class="pts" title="累计积分">${Number(p.points) || 0}</span>${badge}${status}${p.is_host ? '<span class="crown">房主</span>' : ''}</span>`;
    })
    .join('');
}

export function chatMode(v, nameOf) {
  if (v.game_kind === 'gomoku' || v.game_kind === 'tank') return { enabled: true, placeholder: '说点什么…' };
  if (v.game_kind === 'undercover') {
    const g = v.game;
    if (g.phase === 'reveal') return { enabled: false, placeholder: '看词阶段：先记住自己的词…' };
    if (g.phase === 'describe') {
      if (g.speaker && g.speaker === v.you) {
        return { enabled: true, placeholder: '轮到你描述：发一句话，别直接说出自己的词（'+UNDERCOVER_DESCRIBE_MS/1000+' 秒）' };
      }
      return { enabled: false, placeholder: `等待 ${g.speaker ? nameOf(g.speaker) : '下一位'} 描述…` };
    }
    if (g.phase === 'voting') {
      if (!g.you_alive) return { enabled: false, placeholder: '出局或观战中，等待存活玩家投票…' };
      return {
        enabled: true,
        placeholder: g.blind_vote ? '讨论一下；盲投期间看不到别人的选择' : '讨论一下，投票点上面的投票按钮',
      };
    }
    if (g.phase === 'lobby') return { enabled: true, placeholder: '说点什么…' };
    return { enabled: true, placeholder: '本局结束，聊聊吧' };
  }
  const g = v.game;
  if (g.phase === 'drawing') {
    if (g.you_are_drawer) return { enabled: true, placeholder: '你在作画；/ 开头可发聊天' };
    if (g.you_guessed) return { enabled: false, placeholder: '已猜中，等其他人…' };
    if (!g.you_are_player) return { enabled: false, placeholder: '本轮观战中，下一轮参与…' };
    return { enabled: true, placeholder: '输入你猜的词（/ 开头为聊天），回车发送' };
  }
  if (g.phase === 'choosing') return { enabled: false, placeholder: '画手正在选词…' };
  if (g.phase === 'reveal') return { enabled: false, placeholder: '本轮结束…' };
  return { enabled: false, placeholder: g.phase === 'finished' ? '本局结束' : '等待开始…' };
}

/** 玩家发言/描述（日志卡片），其余为系统消息（小字单行）。 */
function logTone(text, players) {
  for (const p of players) {
    if (!p.name) continue;
    if (text.startsWith(p.name + ' 描述：') || text.startsWith(p.name + '：')) return 'say';
  }
  return 'sys';
}

export function updateLog(shell, v) {
  const log = v.log || [];
  const last = log.length ? `${log.length}|${log[log.length - 1].ts}|${log[log.length - 1].text}` : '0';
  if (shell.logKey === last) return;
  shell.logKey = last;
  const players = v.players || [];
  shell.log.innerHTML = log
    .map((e) => {
      const tone = logTone(e.text, players);
      return `<div class="log-line ${tone}"><span class="ts">${fmtTs(e.ts)}</span>${esc(e.text)}</div>`;
    })
    .join('');
  shell.log.scrollTop = shell.log.scrollHeight;
}
