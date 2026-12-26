// @ts-check
import { MAX_CHAT_LEN } from './protocol.generated.js';
import { saveSession, lastName } from './storage.js';
import { gameTitle } from './view-utils.js';
import { buildPlayersHtml, chatMode, updateLog } from './room-views.js';
import { renderReadiness, renderSettings, updateSwitchButton, updateManagementButtons } from './room-controls.js';
import { gameFields, gameRuleAction } from './room-settings.js';
import { requireElement } from './dom-types.js';
import { createGame } from './game-registry.js';
import { createTurnReminder } from './turn-reminder.js';
import { createPartyController } from './party-controller.js';
import { createPerformancePanel } from './performance-panel.js';
import { setMarkup, setText, setAnchoredMarkup } from './dom-patch.js';

// 房间控制器：会话进入/离开、快照、游戏挂载、房间 UI 与实时帧。
// 只依赖传入的连接、渲染器及账号方法；协议与游戏实现不变。
/** @param {import("./controller-types.js").RoomDeps} deps */
export function createRoomController({state, app, conn, ctx, account, sendOrQueue, render, go, toast, resetProfile}) {
  const {adoptUser, syncUserPoints} = account;
  const reminder = createTurnReminder();
  const party = createPartyController(ctx);
  const perf = createPerformancePanel(conn,()=>state.game);

  const FATAL_ERRORS = new Set([
    'room_not_found',
    'room_full',
    'party_locked',
    'bad_name',
    'already_in_room',
    'bad_password',
    'no_room',
  ]);

  /** @param {string} message */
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

  function destroyGame() {
    if (state.game) {
      try { state.game.destroy(); } catch { /* ignore */ }
    }
    state.game = null;
    state.gameKey = null;
  }

  function clearGame() {
    party.clear();
    reminder.clear();
    perf.clear();
    destroyGame();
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

  function buildRoomShell() {
    app.innerHTML = `
      <div class="room" id="room-shell">
        <div class="topbar">
          <div class="title"><span class="room-title-mark" aria-hidden="true"><svg viewBox="0 0 28 28" fill="none"><rect x="4" y="4" width="20" height="20" rx="5" stroke="currentColor" stroke-width="1.8"/><circle cx="9" cy="9" r="1.7" fill="currentColor"/><circle cx="19" cy="19" r="1.7" fill="currentColor"/><circle cx="14" cy="14" r="1.7" fill="currentColor"/></svg></span><span id="game-title">房间</span></div>
          <div class="roomcode"><span id="room-code">------</span><button id="copy-btn" class="btn small ghost" type="button">复制链接</button></div>
          <div class="spacer"></div>
          <span id="points-chip" class="points-badge" title="我的累计积分（所有游戏通用）"></span>
          <span id="conn-badge" class="conn-badge"></span>
          <button id="room-settings-btn" class="btn small settings-trigger" type="button" aria-haspopup="dialog" disabled><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M3 6h18M3 12h18M3 18h18" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><circle cx="8" cy="6" r="2.5" fill="var(--paper-light)" stroke="currentColor" stroke-width="1.5"/><circle cx="16" cy="12" r="2.5" fill="var(--paper-light)" stroke="currentColor" stroke-width="1.5"/><circle cx="10" cy="18" r="2.5" fill="var(--paper-light)" stroke="currentColor" stroke-width="1.5"/></svg>设置</button>
          <button id="leave-btn" class="btn small" type="button">离开</button>
        </div>
        <div id="turn-cue" class="turn-cue" role="status" aria-live="polite" aria-atomic="true" hidden>
          <span class="turn-cue-stamp" aria-hidden="true">
            <svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round">
              <path d="M15 20c0-7 4-11 9-11s10 4 10 11l1 7 4 5H9l5-5z" fill="#f8d78a"/>
              <path d="M20 34q4 7 8 0M24 6v3M8 10l4 4M39 10l-4 4M5 23h4m30 0h4"/>
              <path d="M17 20c0-4 2-7 5-8" stroke="#fff6da"/>
            </svg>
          </span>
          <div class="turn-cue-copy"><span class="turn-cue-kicker">TABLE SIGNAL · 桌边提醒</span><strong id="turn-cue-label"></strong></div>
          <span id="turn-cue-detail" class="turn-cue-detail"></span>
        </div>
        <div id="ready-strip" class="ready-strip" hidden>
          <div class="ready-strip-copy">
            <strong id="ready-summary"></strong>
            <span id="ready-hint" class="muted"></span>
          </div>
          <button id="ready-toggle" class="btn primary" type="button" aria-pressed="false" hidden></button>
          <div id="ready-roster" class="ready-roster" aria-label="&#x53C2;&#x6218;&#x73A9;&#x5BB6;&#x51C6;&#x5907;&#x72B6;&#x6001;"></div>
        </div>
        <section id="party-panel" class="party-sheet" aria-label="好友派对赛" hidden></section>
        <section id="perf-panel" class="perf-panel" aria-label="联机性能诊断" hidden>
          <div class="perf-heading"><strong>桌边性能记录</strong><small>实时采样 · 仅自己可见</small></div>
          <div class="perf-grid">
            <div class="perf-metric"><small>网络往返 RTT</small><b data-perf="rtt">—</b><em data-perf="rttHint">正在采样</em></div>
            <div class="perf-metric"><small>游戏渲染</small><b data-perf="fps">—</b><em>真实绘制帧率</em></div>
            <div class="perf-metric"><small>接收帧率</small><b data-perf="frames">—</b><em data-perf="frameHint">实时帧流</em></div>
            <div class="perf-metric"><small>自适应插值</small><b data-perf="delay">—</b><em>本地 / 远端缓冲</em></div>
            <div class="perf-metric"><small>服务端模拟 / 同步</small><b data-perf="tick">—</b><em data-perf="tickHint">正在采样</em></div>
            <div class="perf-metric"><small>共享帧编码 → 投递</small><b data-perf="fanout">—</b><em data-perf="fanoutHint">近 2 秒</em></div>
          </div>
        </section>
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
            <section id="party-settings" class="settings-card" hidden></section>
            <section id="manage-room" class="settings-card manage-room" aria-labelledby="settings-manage-title" hidden>
              <h3 id="settings-manage-title"><span>04</span> 房主管理</h3>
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
            <section class="settings-card reminder-settings" aria-labelledby="settings-reminder-title">
              <h3 id="settings-reminder-title"><span>05</span> 我的提醒</h3>
              <p class="muted settings-note">仅本浏览器生效，不改变房间规则。音效与震动默认关闭。</p>
              <label class="setting-row" for="reminder-visual"><span><strong>桌边纸签动效</strong><small>轮到自己操作时出现手绘提示。</small></span><input type="checkbox" role="switch" id="reminder-visual"></label>
              <label class="setting-row" for="reminder-title"><span><strong>后台标签页提醒</strong><small>切换到其他标签页时显示当前任务。</small></span><input type="checkbox" role="switch" id="reminder-title"></label>
              <label class="setting-row" for="reminder-sound"><span><strong>轻声提示</strong><small>仅在新回合到来时响一下。</small></span><input type="checkbox" role="switch" id="reminder-sound"></label>
              <label class="setting-row" for="reminder-vibrate"><span><strong>轻微震动</strong><small>支持的移动设备上提醒一次。</small></span><input type="checkbox" role="switch" id="reminder-vibrate"></label>
            </section>
            <section class="settings-card" aria-labelledby="settings-perf-title">
              <h3 id="settings-perf-title"><span>06</span> 联机性能</h3>
              <label class="setting-row" for="perf-toggle"><span><strong>显示性能诊断</strong><small>显示网络延迟、真实帧率、自适应插值与服务端 Tick 耗时。仅本机生效。</small></span><input type="checkbox" role="switch" id="perf-toggle"></label>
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
              <button id="chat-send" class="btn primary" type="submit">发送</button>
            </form>
          </aside>
        </div>
      </div>`;

    /** @type {import("./controller-types.js").RoomShell} */
    const shell = {
      title: requireElement('game-title',HTMLElement),
      code: requireElement('room-code',HTMLElement),
      copy: requireElement('copy-btn',HTMLButtonElement),
      badge: requireElement('conn-badge',HTMLElement),
      points: requireElement('points-chip',HTMLElement),
      leave: requireElement('leave-btn',HTMLButtonElement),
      stage: requireElement('stage',HTMLElement),
      players: requireElement('players',HTMLElement),
      playerCount: requireElement('room-player-count',HTMLElement),
      room: requireElement('room-shell',HTMLElement),
      readyStrip: requireElement('ready-strip',HTMLElement),
      readySummary: requireElement('ready-summary',HTMLElement),
      readyHint: requireElement('ready-hint',HTMLElement),
      readyToggle: requireElement('ready-toggle',HTMLButtonElement),
      readyRoster: requireElement('ready-roster',HTMLElement),
      switchForm: requireElement('switch-game-form',HTMLFormElement),
      switchSelect: requireElement('switch-game',HTMLSelectElement),
      switchButton: requireElement('switch-game-btn',HTMLButtonElement),
      switchHint: requireElement('switch-game-hint',HTMLElement),
      switchKey: '',
      settingsButton: requireElement('room-settings-btn',HTMLButtonElement),
      settingsDialog: requireElement('room-settings',HTMLDialogElement),
      settingsFeedback: requireElement('settings-feedback',HTMLElement),
      settingsAccess: requireElement('settings-access',HTMLElement),
      settingsGameName: requireElement('settings-game-name',HTMLElement),
      settingsGameFields: requireElement('settings-game-fields',HTMLElement),
      gameSettingsKey: '',
      settingsGraceRow: requireElement('settings-grace-row',HTMLElement),
      settingsGrace: requireElement('settings-grace',HTMLSelectElement),
      settingsGraceHint: requireElement('settings-grace-hint',HTMLElement),
      graceKey: '',
      settingsPhase: '',
      manageRoom: requireElement('manage-room',HTMLElement),
      manageGate: requireElement('manage-ready-gate',HTMLInputElement),
      manageTransfer: requireElement('manage-transfer',HTMLSelectElement),
      manageTransferButton: requireElement('manage-transfer-btn',HTMLButtonElement),
      manageRemove: requireElement('manage-remove',HTMLSelectElement),
      manageRemoveButton: requireElement('manage-remove-btn',HTMLButtonElement),
      manageKey: '',
      log: requireElement('log',HTMLElement),
      form: requireElement('chat-form',HTMLFormElement),
      input: requireElement('chat-input',HTMLInputElement),
      send: requireElement('chat-send',HTMLButtonElement),
      logKey: '',
    };
    state.roomShell = shell;
    reminder.bind();
    party.bind(requireElement('party-panel',HTMLElement),requireElement('party-settings',HTMLElement),shell.settingsDialog);
    perf.bind(requireElement('perf-panel',HTMLElement),requireElement('perf-toggle',HTMLInputElement));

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
    requireElement('settings-close',HTMLButtonElement).addEventListener('click', closeSettings);
    requireElement('settings-done',HTMLButtonElement).addEventListener('click', closeSettings);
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
      const target=e.target;
      if (!v?.can_manage_room || state.status !== 'open' || !(target instanceof HTMLSelectElement)) return;
      const action = gameRuleAction(v,target.id,target.value);
      if (action) {
        ctx.send({type:'action',action});
        const current = gameFields(v).find(f => f.id === target.id);
        if (current) target.value = String(current.value);
      }
    });
    shell.switchSelect.addEventListener('change', () => updateSwitchButton(shell, state.view, state.status));
    shell.switchForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const v = state.view;
      const game = shell.switchSelect.value;
      const option = v?.switch_games?.find(x => x.game_kind === game);
      if (!v || !option || v.players.length > option.max_players || shell.switchButton.disabled) return;
      ctx.send({ type: 'switch_game', from: v.game_kind, game: option.game_kind });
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
    return shell;
  }

  /** 顶栏积分组件：显示当前用户的累计积分（随房间快照更新）。 */
  /** @param {import("./protocol.generated.js").RoomView|null} v */
  function updatePointsBadge(v) {
    const el = state.roomShell?.points;
    if (!el) return;
    const mine = v?.players?.find((p) => p.id === v.you);
    const pts = mine ? mine.points : state.user?.points;
    if (pts === undefined || pts === null) {
      setMarkup(el,'');
      el.hidden = true;
      return;
    }
    el.hidden = false;
    el.title = v?.settlement_pending ? "有对局积分等待入账，当前显示已提交积分" : "我的累计积分（所有游戏通用）";
    el.classList.toggle("pending", !!v?.settlement_pending);
    setMarkup(el,`<span class="pb-label">${v?.settlement_pending ? "待同步" : "积分"}</span><b class="pb-num">${Number(pts) || 0}</b>`);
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
    const shell = state.roomShell || buildRoomShell();
    const v = state.view;
    if (!v) {
      shell.stage.innerHTML = `<div class="waiting-panel"><div class="spinner"></div><div>正在连接房间…</div></div>`;
      updatePointsBadge(null);
      reminder.update(null,state.status);
      return;
    }
    setText(shell.title,gameTitle(v.game_kind));
    shell.room.dataset.gameKind = v.game_kind;
    shell.room.dataset.phase = typeof v.game.phase === 'object' ? 'finished' : v.game.phase;
    const online = v.players.filter(p => p.online).length;
    setText(shell.playerCount,`${online}/${v.players.length} 在线`);
    setText(shell.code,v.room);
    const playersHtml = buildPlayersHtml(v);
    if (shell.playersHtml !== playersHtml) {
      shell.playersHtml = playersHtml;
      setAnchoredMarkup(shell.players,playersHtml);
    }
    renderReadiness(shell, v, state.status);
    renderSettings(shell, v, state.status);
    shell.room.dataset.partyPhase=v.party?.phase||'';
    if(v.party?.phase==='active'||v.party?.phase==='between')shell.manageGate.disabled=true;
    party.update(v,state.status);
    updatePointsBadge(v);
    updateLog(shell, v);

    const mode = chatMode(v, ctx.nameOf);
    shell.input.disabled = !mode.enabled;
    shell.send.disabled = !mode.enabled;
    shell.input.placeholder = mode.placeholder;

    if (state.gameKey !== v.game_kind || !state.game) {
      if (state.game) {
        shell.input.value = '';
        toast((v.party?.phase==='active'?(v.party.station===0?'派对赛开始：':'派对赛下一站：'):'房主已切换为') + gameTitle(v.game_kind));
        destroyGame();
      }
      state.game = createGame(v.game_kind, shell.stage, ctx);
      state.gameKey = v.game_kind;
    }
    state.game.update(v.game, v);
    reminder.update(v,state.status);
    if(v.party?.phase==='between'){
      for(const btn of shell.stage.querySelectorAll('[data-game-start],[data-game-rematch]'))if(btn instanceof HTMLButtonElement)btn.disabled=true;
    }
    if (v.readiness?.enforced && v.readiness.open) {
      for (const btn of shell.stage.querySelectorAll('[data-game-start]')) {
        if (!(btn instanceof HTMLButtonElement)) continue;
        btn.disabled = !v.readiness.all_ready;
        btn.title = btn.disabled ? '等全员在线并准备' : '';
      }
    }
  }

  /** @param {string} code */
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
      /** @type {Extract<import('./protocol.generated.js').ClientMsg,{type:'join'}>} */
      const msg = { type: 'join', room: code, name: s.name || lastName() || '玩家', token: s.token };
      if (state.user?.token) msg.user_token = state.user.token;
      sendOrQueue(msg);
    } else {
      state.screen = 'join';
      clearGame();
      render();
    }
  }

  /** @param {import("./controller-types.js").MessageOf<"welcome">} msg */
  function handleWelcome(msg) {
    // 服务端在 welcome 里回传座位绑定的用户资料与凭证（浏览器缓存里还没有用户时也能记住）
    if (msg.user && msg.user_token) adoptUser(msg.user, msg.user_token);
    const name = msg.user?.nickname || state.pendingName || state.session?.name || lastName() || '玩家';
    state.session = { room: msg.room, token: msg.token, playerId: msg.player_id, name };
    saveSession(state.session);
    state.code = msg.room;
    if (state.screen !== 'room') {
      resetProfile();
      state.screen = 'room';
      state.roomShell = null;
    }
    go('/r/' + msg.room);
    if (!state.roomShell) render();
  }

  /** @param {import("./controller-types.js").MessageOf<"room_state">} msg */
  function handleRoomState(msg) {
    const v = msg.state;
    state.view = v;
    state.clockOffset = Date.now() - v.now_ms;
    const mine = v.players?.find((p) => p.id === v.you);
    if (mine) syncUserPoints(mine.points);
    if (state.screen !== 'room') {
      resetProfile();
      state.screen = 'room';
      state.roomShell = null;
    }
    if (!state.code) state.code = v.room;
    render();
  }

  /** @param {string} code @param {string} message */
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


  function connectionChanged() {
      if(state.status!=='open')reminder.suspend();
      state.game?.connectionChanged?.(state.status==='open');
      perf.refresh();
      updateConnBadge();
      if (state.roomShell?.readyToggle) state.roomShell.readyToggle.disabled = state.status !== 'open';
      if (state.roomShell?.switchSelect) updateSwitchButton(state.roomShell, state.view, state.status);
      if (state.roomShell?.manageRoom && state.view) {renderSettings(state.roomShell, state.view, state.status);
        if(state.view.party?.phase==='active'||state.view.party?.phase==='between')state.roomShell.manageGate.disabled=true;
        party.update(state.view,state.status);
      }
  }
  /** @param {import("./controller-types.js").GameEvent} msg */
  function handleGameMessage(msg) {
    state.game?.onMessage?.(msg);
  }
  return {renderRoom, enterRoomPath, clearGame, leaveToHomeLocal, failJoin, handleWelcome,
    handleRoomState, handleGameMessage, handleError, connectionChanged};
}
