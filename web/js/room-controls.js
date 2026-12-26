// @ts-check
// 房间准备、切换游戏和设置同步。UI 输入、服务器快照和连接状态显式传入。
import { esc, gameTitle } from './view-utils.js';
import { gameConfig } from './game-catalog.js';
import { gameFieldsHtml } from './room-settings.js';
import { setText, setMarkup } from './dom-patch.js';

/** @param {import("./controller-types.js").RoomShell} shell @param {import("./protocol.generated.js").RoomView} v @param {string} status */
export function renderReadiness(shell, v, status) {
  const r = v.readiness;
  shell.readyStrip.hidden = !r?.open;
  if (!r?.open) return;
  const mine = v.players.find(p => p.id === v.you);
  const eligible = typeof mine?.ready === 'boolean' && mine.online;
  setText(shell.readySummary,'准备 ' + r.ready_count + ' / ' + r.required + ' 人');
  shell.readySummary.classList.toggle('all-ready', r.all_ready);
  const hostAway = v.players.some(p => p.id === v.host && !p.online);
  setText(shell.readyHint,hostAway ? '房主离线，稍后自动移交'
    : r.required < r.minimum
    ? '至少 ' + r.minimum + ' 人可开局'
    : r.enforced
      ? r.all_ready ? '全员已准备' : '等全员在线并准备后开局'
      : '准备仅作提示，可照常开局');
  shell.readyToggle.hidden = !eligible;
  shell.readyToggle.disabled = status !== 'open';
  shell.readyToggle.classList.toggle('primary', mine?.ready !== true);
  shell.readyToggle.classList.toggle('is-ready', mine?.ready === true);
  shell.readyToggle.setAttribute('aria-pressed', String(mine?.ready === true));
  setText(shell.readyToggle,mine?.ready ? '取消准备' : '我准备好了');
  setMarkup(shell.readyRoster,v.players.filter(p => typeof p.ready === 'boolean').map(p => {
    const ready = p.online && p.ready;
    const status = !p.online ? '离线' : ready ? '已准备' : '未准备';
    return `<span class="ready-mini ${ready ? 'done' : ''}"><b>${esc(p.name)}</b><small>${status}</small></span>`;
  }).join(''));
}

/** @param {import("./controller-types.js").RoomShell} shell @param {import("./protocol.generated.js").RoomView|null} v @param {string} status */
export function updateSwitchButton(shell, v, status) {
  const selected = v?.switch_games?.find(x => x.game_kind === shell.switchSelect.value);
  const count = v?.players?.length || 0;
  const activeCap=selected ? gameConfig(selected.game_kind)?.max_active_players ?? selected.max_players : 0;
  shell.switchSelect.disabled = status !== 'open';
  shell.switchButton.disabled = !selected || status !== 'open' || count > selected.max_players;
  setText(shell.switchHint,!selected ? '仅等待与结算时可切换，原房间链接不变。'
    : count < selected.min_players ? '可先切换，再邀请朋友；至少 ' + selected.min_players + ' 人开局。'
      : activeCap<selected.max_players && count>activeCap ? (activeCap===2?'前两位玩家对弈，其余好友可观战。':'前 '+activeCap+' 位玩家参战，其余好友可观战。')
        : '切换后按新游戏规则重新准备，不会移除任何玩家。');
}

/** @param {import("./controller-types.js").RoomShell} shell @param {import("./protocol.generated.js").RoomView} v @param {string} status */
function renderSwitchGame(shell, v, status) {
  const choices = v.switch_games || [];
  shell.switchForm.hidden = choices.length === 0;
  if (!choices.length) {
    shell.switchKey = '';
    return;
  }
  const key = v.game_kind + ':' + v.players.length + ':' + JSON.stringify(choices);
  if (key !== shell.switchKey) {
    const selected = shell.switchKey.startsWith(v.game_kind + ':') ? shell.switchSelect.value : '';
    shell.switchKey = key;
    shell.switchSelect.innerHTML = '<option value="">选择下一款游戏</option>' + choices.map(g => {
      const full = v.players.length > g.max_players;
      const activeCap=gameConfig(g.game_kind)?.max_active_players ?? g.max_players;
      return '<option value="' + esc(g.game_kind) + '"' + (full ? ' disabled' : '') + '>'
        + esc(gameTitle(g.game_kind)) + ' · ' + (activeCap<g.max_players ? activeCap+' 人对弈 / 可观战' : g.min_players+'–'+g.max_players+' 人') + (full ? '（人数超限）' : '') + '</option>';
    }).join('');
    if (choices.some(g => g.game_kind === selected && v.players.length <= g.max_players)) shell.switchSelect.value = selected;
  }
  updateSwitchButton(shell, v, status);
}

/** @param {import("./controller-types.js").RoomShell} shell @param {import("./protocol.generated.js").RoomView|null} v @param {string} status */
export function updateManagementButtons(shell, v, status) {
  const enabled = status === 'open' && !!v?.can_manage_room;
  const transfer = v?.players.find(p => p.id === shell.manageTransfer.value);
  const remove = v?.players.find(p => p.id === shell.manageRemove.value);
  shell.manageGate.disabled = !enabled;
  shell.manageTransfer.disabled = !enabled || shell.manageTransfer.options.length < 2;
  shell.manageRemove.disabled = !enabled || shell.manageRemove.options.length < 2;
  shell.manageTransferButton.disabled = !enabled || !transfer?.online || transfer.id === v?.host;
  shell.manageRemoveButton.disabled = !enabled || !remove || remove.online || remove.id === v?.host;
}

/** @param {import("./controller-types.js").RoomShell} shell @param {import("./protocol.generated.js").RoomView} v @param {string} status */
function renderManagement(shell, v, status) {
  shell.manageRoom.hidden = !v.can_manage_room;
  shell.manageGate.checked = !!v.readiness?.enforced;
  shell.manageGate.disabled = !v.can_manage_room || status !== 'open';
  if (!v.can_manage_room) {
    shell.manageKey = '';
    return;
  }
  const key = v.host + ':' + JSON.stringify(v.players.map(p => [p.id, p.name, p.online]));
  if (key !== shell.manageKey) {
    shell.manageKey = key;
    /** @param {HTMLSelectElement} el @param {import("./protocol.generated.js").PlayerView[]} players @param {string} empty */
    const options = (el, players, empty) => {
      const selected = el.value;
      el.innerHTML = '<option value="">' + esc(players.length ? '请选择玩家' : empty) + '</option>' +
        players.map(p => '<option value="' + esc(p.id) + '">' + esc(p.name) + '</option>').join('');
      if (players.some(p => p.id === selected)) el.value = selected;
    };
    const others = v.players.filter(p => p.id !== v.host);
    options(shell.manageTransfer, others.filter(p => p.online), '暂无其他在线玩家');
    options(shell.manageRemove, others.filter(p => !p.online), '暂无离线座位');
  }
  updateManagementButtons(shell, v, status);
}

/** @param {import("./controller-types.js").RoomShell} shell @param {import("./protocol.generated.js").RoomView} v @param {string} status */
export function renderSettings(shell, v, status) {
  const editable = !!v.can_manage_room && status === 'open';
  const phase = shell.room.dataset.phase ?? '';
  const playing = !['waiting','lobby','finished','draw'].includes(phase);
  if (playing && shell.settingsPhase && shell.settingsPhase !== 'playing' && shell.settingsDialog.open) shell.settingsDialog.close();
  shell.settingsPhase = playing ? 'playing' : 'idle';
  shell.settingsButton.disabled = false;
  setText(shell.settingsAccess,status !== 'open' ? '连接中断 · 规则暂不可修改'
    : editable ? '房主可编辑 · 修改即时同步给全桌好友'
      : v.host === v.you ? '对局进行中 · 规则只读' : '查看当前规则 · 仅房主可修改');
  setText(shell.settingsGameName,gameTitle(v.game_kind) + '规则');
  const html = gameFieldsHtml(v, editable);
  if (html !== shell.gameSettingsKey) {
    const active = document.activeElement;
    const focus = active && shell.settingsGameFields.contains(active) ? active.id : '';
    shell.gameSettingsKey = html;
    shell.settingsGameFields.innerHTML = html;
    if (focus && shell.settingsDialog.open) {
      (document.getElementById(focus) || document.getElementById('settings-close'))?.focus({preventScroll:true});
    }
  }
  const max = v.host_grace_max_secs;
  const current = v.host_grace_secs;
  const hasGrace = typeof max==='number' && typeof current==='number' && Number.isInteger(max) && Number.isInteger(current);
  shell.settingsGraceRow.hidden = !hasGrace;
  setText(shell.settingsGraceHint,hasGrace ? '设为 ' + current + ' 秒；座位保留时间独立由服务端决定。主动离开仍立即移交。' : '当前服务端版本暂不支持调整移交时间。');
  if (hasGrace) {
    const vals = [...new Set([30,60,90,120,max,current].filter(n=>n<=max && n>=Math.min(30,max)))].sort((a,b)=>a-b);
    const key = vals.join(',');
    if (shell.graceKey !== key) {
      shell.graceKey = key;
      shell.settingsGrace.innerHTML = vals.map(n => '<option value="'+n+'">'+n+' 秒'+(n===60?'（推荐）':'')+'</option>').join('');
    }
    if(shell.settingsGrace.value!==String(current))shell.settingsGrace.value = String(current);
    shell.settingsGrace.disabled = !editable || vals.length<2;
  }
  renderSwitchGame(shell,v,status);
  renderManagement(shell,v,status);
}
