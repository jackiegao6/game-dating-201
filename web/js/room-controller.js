import { MAX_CHAT_LEN } from './protocol.generated.js';
import { saveSession, lastName } from './storage.js';
import { gameTitle } from './view-utils.js';
import { buildPlayersHtml, chatMode, updateLog } from './room-views.js';
import { renderReadiness, renderSettings, updateSwitchButton, updateManagementButtons } from './room-controls.js';
import { gameFields, gameRuleAction } from './room-settings.js';
import { createGomoku } from './games/gomoku.js';
import { createDrawGuess } from './games/draw_guess.js';
import { createTank } from './games/tank.js';
import { createUndercover } from './games/undercover.js';

// 房间控制器：会话进入/离开、快照、游戏挂载、房间 UI 与实时帧。
// 只依赖传入的连接、渲染器及账号方法；协议与游戏实现不变。
export function createRoomController({state, app, conn, ctx, account, sendOrQueue, render, go, toast, resetProfile}) {
  const {adoptUser, syncUserPoints} = account;

  function createGame(kind, stage, ctx) {
    if (kind === 'gomoku') return createGomoku(stage, ctx);
    if (kind === 'draw_guess') return createDrawGuess(stage, ctx);
    if (kind === 'tank') return createTank(stage, ctx);
    if (kind === 'undercover') return createUndercover(stage, ctx);
    return createDrawGuess(stage, ctx);
  }

  const FATAL_ERRORS = new Set([
    'room_not_found',
    'room_full',
    'bad_name',
    'already_in_room',
    'bad_password',
    'no_room',
  ]);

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
      updateConnBadge();
      if (state.roomShell?.readyToggle) state.roomShell.readyToggle.disabled = state.status !== 'open';
      if (state.roomShell?.switchSelect) updateSwitchButton(state.roomShell, state.view, state.status);
      if (state.roomShell?.manageRoom && state.view) renderSettings(state.roomShell, state.view, state.status);
  }
  function handleDraw(event) {
    if (state.game && state.game.onDraw) state.game.onDraw(event);
  }
  function handleTankTick(tick) {
    if (state.game && state.game.onTick) state.game.onTick(tick);
  }
  return {renderRoom, enterRoomPath, clearGame, leaveToHomeLocal, failJoin, handleWelcome,
    handleRoomState, handleDraw, handleTankTick, handleError, connectionChanged};
}
