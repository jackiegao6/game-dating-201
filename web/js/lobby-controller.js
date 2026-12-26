// @ts-check
import { MAX_NAME_LEN, ROOM_CODE_LEN, GOMOKU_DEFAULT_TOTAL_SECS, GOMOKU_DEFAULT_MOVE_SECS } from './protocol.generated.js';
import { GAME_CATALOG, GAME_KINDS, gameConfig, needsRuntimeCheck } from './game-catalog.js';
import { gameCardArt } from './game-art.js';
import { saveName } from './storage.js';
import { esc, gameTitle } from './view-utils.js';
import { matchesListHtml, leaderboardHtml, playerPanelShellHtml, playerPanelParts, roomsListHtml } from './lobby-views.js';
import { findElement, requireElement } from './dom-types.js';
import { isGameKind } from './wire-contract.js';
import { gameCompatibilityError } from './server-capabilities.js';
import { setMarkup, setText, setAnchoredMarkup } from './dom-patch.js';

/** @param {string} field @param {string} prefix */
function homeTimeOptions(field,prefix) {
  const spec=gameConfig('gomoku')?.rules.find(r=>r.view_field===field);
  return (spec?.choices??[]).map(c=>'<option value="'+esc(c.value)+'"'+(c.wire_value===spec?.default_value?' selected':'')+'>'+esc(prefix+(c.label==='不限'?'':' ')+c.label)+'</option>').join('');
}

// 大厅与加入页控制器：房间入口、列表请求、公开档案与事件绑定。
/** @param {import("./controller-types.js").LobbyDeps} deps */
export function createLobbyController({state, app, conn, account, sendOrQueue, render, clearGame, leaveToHomeLocal, go}) {
  const {displayName, userBarHtml, bindUserBar, ensureLogin, syncUserPoints} = account;

  let checkingCompatibility=false;
  /** @param {string} message */
  function reportVersionError(message){
    state.homeError=message;
    const el=document.getElementById('home-err');
    if(el)setText(el,message);
  }
  /** @param {import("./protocol.generated.js").GameKind} game */
  async function createRoom(game) {
    if(needsRuntimeCheck(game)){
      if(checkingCompatibility)return;
      checkingCompatibility=true;
      const error=await gameCompatibilityError(game);
      checkingCompatibility=false;
      if(state.screen!=='home')return;
      if(error){reportVersionError(error);return;}
    }
    const input = findElement('name-input',HTMLInputElement);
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
    const defaults=gameConfig(game)?.create_time;
    const time=defaults ? {
      total_secs:Number(findElement('home-total',HTMLSelectElement)?.value ?? defaults.total_secs ?? GOMOKU_DEFAULT_TOTAL_SECS),
      move_secs:Number(findElement('home-move',HTMLSelectElement)?.value ?? defaults.move_secs ?? GOMOKU_DEFAULT_MOVE_SECS),
    } : null;
    const password = (findElement('home-password',HTMLInputElement)?.value || '').trim();
    const waitReady = findElement('home-wait-ready',HTMLInputElement)?.checked === true;
    ensureLogin(name, (user) => {
      /** @type {Extract<import('./protocol.generated.js').ClientMsg,{type:'create'}>} */
    const msg = { type: 'create', game, name, user_token: user.token, wait_ready: waitReady };
      if (time) msg.time = time;
      if (password) msg.password = password;
      sendOrQueue(msg);
    });
  }

  function joinByCode() {
    const nameInput = findElement('name-input',HTMLInputElement);
    const codeInput = findElement('code-input',HTMLInputElement);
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
  /** @param {string} code @param {string} password @param {string} nameFromInput */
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
      /** @type {Extract<import('./protocol.generated.js').ClientMsg,{type:'join'}>} */
    const msg = { type: 'join', room: code, name, token: null, user_token: user.token };
      if (password && password.trim()) msg.password = password.trim();
      sendOrQueue(msg);
    });
  }

  /** 快速加入：让服务端挑一个可加入的公开房间。 */
  async function quickJoin() {
    const selected=state.roomFilter;
    if(needsRuntimeCheck(selected)){const error=await gameCompatibilityError(selected);if(state.screen!=='home'||state.roomFilter!==selected)return;if(error){reportVersionError(error);return;}}
    const name = (findElement('name-input',HTMLInputElement)?.value || '').trim();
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

  async function requestRoomList() {
    const selected=state.roomFilter;
    if(needsRuntimeCheck(selected)){
      const error=await gameCompatibilityError(selected);
      if(state.screen!=='home'||state.roomFilter!==selected)return;
      if(error){
        state.roomFilter='';state.roomList=null;
        const select=findElement('room-filter',HTMLSelectElement);if(select)select.value='';
        reportVersionError(error);renderRoomList();
      }
    }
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

  /** @param {string} nickname @param {import("./controller-types.js").GameFilter|null} game @param {number} page */
  async function requestPlayerMatches(nickname, game=null, page=0) {
    if(needsRuntimeCheck(game)){
      const error=await gameCompatibilityError(game);
      const p=state.playerPanel;
      if(!p||p.nickname!==nickname||p.page!==page||p.game!==game)return;
      if(error){handleProfileError('store_error',error);return;}
    }
    if (conn.isOpen) {
      conn.send({ type: 'list_player_matches', nickname, game:game||null, page });
    } else {
      conn.ensureOpen();
    }
  }

  /** 公开个人档案：原生对话框保持键盘焦点及独立滚动。 */
  /** @type {HTMLElement|null} */
  let profileReturnFocus = null;
  /** @type {WeakMap<HTMLElement,string>} */
  const roomMarkup = new WeakMap();
  function closePlayerPanel() {
    state.playerPanel=null;
    const dialog=findElement('player-panel',HTMLDialogElement);
    if(dialog?.open) dialog.close();
    dialog?.remove();
    if(profileReturnFocus?.isConnected) profileReturnFocus.focus({preventScroll:true});
    else document.getElementById('user-nick')?.focus({preventScroll:true});
    profileReturnFocus=null;
    renderCommunityLists();
    renderRoomList();
    requestRoomList();
  }

  function renderPlayerPanel() {
    const slot=document.getElementById('player-panel-slot');
    const p=state.playerPanel;
    if(!slot||!p) return;
    let dialog=findElement('player-panel',HTMLDialogElement);
    if(!dialog) {
      dialog=document.createElement('dialog');
      dialog.id='player-panel';
      dialog.className='player-panel profile-dialog';
      dialog.setAttribute('aria-labelledby','profile-title');
      dialog.innerHTML=playerPanelShellHtml();
      dialog.addEventListener('cancel',e=>{e.preventDefault();closePlayerPanel();});
      slot.append(dialog);
    }
    const active = document.activeElement;
    const focused=active && dialog.contains(active)?active.id:'';
    const parts=playerPanelParts(p,state.user?.nickname);
    setMarkup(requireElement('profile-avatar',HTMLElement),parts.avatar);
    setText(requireElement('profile-title',HTMLElement),parts.display);
    setText(requireElement('profile-subtitle',HTMLElement),parts.subtitle);
    setMarkup(requireElement('profile-overview',HTMLElement),parts.overview);
    setMarkup(requireElement('profile-filters',HTMLElement),parts.filters);
    setText(requireElement('profile-load-status',HTMLElement),parts.status);
    const rows=requireElement('player-matches',HTMLElement);
    rows.setAttribute('aria-busy',String(p.loading));
    // Old rows remain physically mounted during a request. Never collapse
    // the scroll range to a loading placeholder on pagination or refresh.
    rows.inert=p.loading&&p.matches!==null;
    setMarkup(rows,parts.body);
    requireElement('profile-pages',HTMLElement).hidden=!p.profile;
    setText(requireElement('profile-page-label',HTMLElement),parts.page);
    requireElement('profile-prev',HTMLButtonElement).disabled=p.loading||p.page===0;
    requireElement('profile-next',HTMLButtonElement).disabled=p.loading||!p.hasMore;
    requireElement('profile-refresh',HTMLButtonElement).disabled=p.loading;
    if(!dialog.open)dialog.showModal();
    if(focused&&!active?.isConnected)(document.getElementById(focused)||document.getElementById('player-panel-close'))?.focus({preventScroll:true});
  }

  /** @param {string} nickname @param {HTMLElement|null} trigger */
  function openPlayer(nickname, trigger) {
    if (!nickname || state.screen!=='home') return;
    const previous=state.playerPanel;
    if(previous&&(previous.nickname===nickname||previous.profile?.nickname===nickname))return;
    if (!previous) profileReturnFocus=trigger||(document.activeElement instanceof HTMLElement ? document.activeElement : null);
    state.playerPanel = {nickname,game:'',page:0,loading:true,matches:null,profile:null,results:[],hasMore:false,error:'',loadedGame:null,loadedPage:null};
    renderPlayerPanel();
    const scroller=document.querySelector('#player-panel .profile-scroll');
    if(scroller)scroller.scrollTop=0;
    requestPlayerMatches(nickname,'',0);
  }

  /** @param {import("./controller-types.js").GameFilter} game @param {number} page @param {boolean} [force] */
  function changeProfilePage(game,page,force=false) {
    const p=state.playerPanel;
    if(!p || (p.game===game&&p.page===page&&(p.loading||(!force&&!p.error)))) return;
    state.playerPanel={...p,game,page,loading:true,error:''};
    renderPlayerPanel();
    requestPlayerMatches(p.nickname,game,page);
  }

  function renderCommunityLists(){
    const matches=document.getElementById('matches-list');
    const leaderboard=document.getElementById('leaderboard-list');
    if(matches){
      matches.setAttribute('aria-busy','false');
      setAnchoredMarkup(matches,matchesListHtml(state.matches));
    }
    if(leaderboard){
      leaderboard.setAttribute('aria-busy','false');
      setAnchoredMarkup(leaderboard,leaderboardHtml(state.leaderboard,state.user?.nickname));
    }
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
    if (roomMarkup.get(box) !== markup) {
      const passwordInputs = () => [...box.querySelectorAll('input')].filter(el => el.hasAttribute('data-pw'));
      const drafts = new Map(passwordInputs().map(el => [el.dataset.pw, el.value]));
      const active = document.activeElement instanceof HTMLInputElement ? document.activeElement : null;
      const focusKey = active && box.contains(active) ? active.dataset.pw : null;
      const selection = focusKey && active ? [active.selectionStart, active.selectionEnd] : null;
      const scroll = box.scrollTop;
      box.innerHTML = markup;
      roomMarkup.set(box,markup);
      for (const el of passwordInputs()) {
        const draft = drafts.get(el.dataset.pw);
        if (draft !== undefined) el.value = draft;
        if (focusKey === el.dataset.pw) {
          el.focus({ preventScroll: true });
          if (selection) el.setSelectionRange(selection[0],selection[1]);
        }
      }
      box.scrollTop = scroll;
    }
    const status = document.getElementById('rooms-live-status');
    if (status) status.textContent = state.roomList === null ? '正在同步' : rooms.length + ' 个房间 · 每 4 秒更新';
  }

  function renderHome() {
    if(state.playerPanel&&findElement('player-panel',HTMLDialogElement)?.open){
      const bar=document.getElementById('user-bar');
      if(bar){bar.outerHTML=userBarHtml();bindUserBar();}
      renderPlayerPanel();
      return;
    }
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
                  ${GAME_CATALOG.map(g=>'<button class="pick-btn" data-create="'+esc(g.kind)+'" type="button">'+gameCardArt(g.kind)+'<strong>'+esc(g.title)+'</strong><span>'+esc(g.description)+'</span></button>').join('')}
                </div>
                <div class="time-opts">
                  <span class="time-opts-title">五子棋限时</span>
                  <select id="home-total" aria-label="总限时">
                    ${homeTimeOptions('total_secs','总限时')}
                  </select>
                  <select id="home-move" aria-label="每步限时">
                    ${homeTimeOptions('move_secs','每步')}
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
                  <select id="room-filter" aria-label="筛选房间游戏">${['', ...GAME_KINDS].map(g => '<option value="' + g + '"' + (g === state.roomFilter ? ' selected' : '') + '>' + (g ? gameTitle(g) : '全部游戏') + '</option>').join('')}</select>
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

    app.querySelectorAll('button[data-create]').forEach(btn => {
      if (!(btn instanceof HTMLButtonElement)) return;
      btn.addEventListener('click', () => { const game=btn.dataset.create; if (isGameKind(game)) createRoom(game); });
    });
    requireElement('join-btn',HTMLElement).addEventListener('click', joinByCode);
    requireElement('code-input',HTMLInputElement).addEventListener('keydown', (e) => {
      if (e.key === 'Enter') joinByCode();
    });
    requireElement('name-input',HTMLInputElement).addEventListener('keydown', (e) => {
      if (e.key === 'Enter') findElement('code-input',HTMLInputElement)?.focus();
    });
    requireElement('quick-join',HTMLElement).addEventListener('click', quickJoin);
    requireElement('matches-refresh',HTMLElement).addEventListener('click', () => {
      const box = document.getElementById('matches-list');
      if (box) box.setAttribute('aria-busy','true');
      requestMatches();
    });
    requireElement('leaderboard-refresh',HTMLElement).addEventListener('click', () => {
      const box = document.getElementById('leaderboard-list');
      if (box) box.setAttribute('aria-busy','true');
      requestLeaderboard();
    });
    bindUserBar();
    requireElement('rooms-refresh',HTMLElement).addEventListener('click', () => {
      requestRoomList();
    });
    const roomFilter = requireElement('room-filter',HTMLSelectElement);
    roomFilter.addEventListener('change', async () => {
      const game=roomFilter.value;
      if (game !== '' && !isGameKind(game)) return;
      if(needsRuntimeCheck(game)){
        const error=await gameCompatibilityError(game);
        if(!roomFilter.isConnected||roomFilter.value!==game)return;
        if(error){roomFilter.value=state.roomFilter;reportVersionError(error);return;}
      }
      state.roomFilter = game;
      state.roomList = null;
      renderRoomList();
      requestRoomList();
    });
    renderRoomList();
    // 公开房间列表：点击行内「加入」（有锁的房间读同行密码框）
    const listBox = requireElement('rooms-list',HTMLElement);
    listBox.addEventListener('click', (e) => {
      const btn = e.target instanceof Element ? e.target.closest('[data-join-room]') : null;
      if (!(btn instanceof HTMLButtonElement) || !btn.dataset.joinRoom) return;
      const room = btn.dataset.joinRoom;
      const row = btn.closest('.room-row');
      const pwInput = row?.querySelector('[data-pw]');
      const pw = pwInput instanceof HTMLInputElement ? pwInput.value : '';
      const name = (findElement('name-input',HTMLInputElement)?.value || '').trim();
      if (!name) {
        state.homeError = '先起个昵称吧';
        const err = document.getElementById('home-err');
        if (err) err.textContent = state.homeError;
        findElement('name-input',HTMLInputElement)?.focus();
        return;
      }
      state.joinFrom = 'home';
      joinRoomByCode(room, pw, name);
    });
    listBox.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      const pwInput = e.target instanceof Element ? e.target.closest('[data-pw]') : null;
      if (!pwInput) return;
      const btn = pwInput.closest('.room-row')?.querySelector('[data-join-room]');
      if (btn instanceof HTMLButtonElement) btn.click();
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
      const name = (findElement('join-name',HTMLInputElement)?.value || '').trim();
      if (!name) {
        state.joinError = '先起个昵称吧';
        render();
        return;
      }
      const password = (findElement('join-password',HTMLInputElement)?.value || '').trim();
      state.joinFrom = 'join';
      joinRoomByCode(state.code, password, name);
    };
    requireElement('join-go',HTMLElement).addEventListener('click', go2);
    requireElement('join-name',HTMLInputElement).addEventListener('keydown', (e) => {
      if (e.key === 'Enter') go2();
    });
    requireElement('join-password',HTMLInputElement).addEventListener('keydown', (e) => {
      if (e.key === 'Enter') go2();
    });
    requireElement('back-home',HTMLElement).addEventListener('click', (e) => {
      e.preventDefault();
      leaveToHomeLocal('');
    });
    bindUserBar();
    requireElement('join-name',HTMLInputElement).focus();
  }

  /** @param {import("./controller-types.js").LobbyMessage} msg */
  function handleMessage(msg) {
    switch (msg.type) {
      case 'match_list': {
        state.matches = msg.matches || [];
        if (state.screen === 'home' && !state.playerPanel) {
          const box = document.getElementById('matches-list');
          if (box) {box.setAttribute('aria-busy','false');setAnchoredMarkup(box,matchesListHtml(state.matches));}
        }
        break;
      }
      case 'leaderboard': {
        state.leaderboard = msg.entries || [];
        if (state.screen === 'home' && !state.playerPanel) {
          const box = document.getElementById('leaderboard-list');
          if (box) {box.setAttribute('aria-busy','false');setAnchoredMarkup(box,leaderboardHtml(state.leaderboard,state.user?.nickname));}
        }
        break;
      }
      case 'player_matches': {
        const p = state.playerPanel;
        // Ignore stale player/filter/page responses; old servers still return default recent history.
        if (p && state.screen === 'home' && p.nickname === msg.nickname && (p.game || '') === (msg.game || '') && p.page === (msg.page ?? 0)) {
          state.playerPanel = { ...p, loading:false, error:'', matches:msg.matches||[], profile:msg.profile||null, results:msg.results||[], hasMore:!!msg.has_more,loadedGame:p.game,loadedPage:p.page };
          if (state.user && msg.profile?.nickname === state.user.nickname && Number.isFinite(msg.profile.account_points)) {
            syncUserPoints(msg.profile.account_points);
            const badge=document.querySelector('#user-bar .pb-num');
            if (badge) setText(badge,String(state.user.points));
          }
          renderPlayerPanel();
        }
        break;
      }
      case 'room_list': {
        // 快速切换筛选时忽略上一个筛选的迟到响应。兼容旧服务器没有 game 字段的列表。
        if (msg.game !== undefined && (msg.game || '') !== state.roomFilter) break;
        state.roomList = msg.rooms || [];
        if (state.screen === 'home' && !state.playerPanel) renderRoomList();
        break;
      }
    }
  }


  /** @param {string} code @param {string} message */
  function handleProfileError(code, message) {
    if (code === 'store_error' && state.screen === 'home' && state.playerPanel?.loading) {
      const p=state.playerPanel;
      p.loading=false;
      if(p.loadedPage!==null&&p.loadedGame!==null){p.page=p.loadedPage;p.game=p.loadedGame;}
      p.error=message || '档案加载失败';
      renderPlayerPanel();
      return true;
    }
    if(code==='store_error'){document.getElementById('matches-list')?.setAttribute('aria-busy','false');document.getElementById('leaderboard-list')?.setAttribute('aria-busy','false');}
    return false;
  }

  function resetProfile() {
    state.playerPanel = null;
    profileReturnFocus = null;
  }

  /** @param {string} st */
  function connectionChanged(st) {
    if (state.screen === 'home' && st !== 'open') {
      const live = document.getElementById('rooms-live-status');
      if (live) live.textContent = '连接中 · 等待同步';
    }
  }

  function bindProfileActions() {
    // 首页：点击玩家昵称（积分榜 / 最近战绩 / 个人面板内）查看其最近战绩；关闭面板
    app.addEventListener('click', (e) => {
      if (!(e.target instanceof Element)) return;
      const pl = e.target.closest('.player-link');
      if (pl instanceof HTMLElement && pl.dataset.player) {
        openPlayer(pl.dataset.player, pl);
        return;
      }
      if (e.target.closest('#player-panel-close')) { closePlayerPanel(); return; }
      const filter=e.target.closest('button[data-profile-game]');
      const p=state.playerPanel;
      if(!p)return;
      if(filter instanceof HTMLElement) { const game=filter.dataset.profileGame; if (game === '' || isGameKind(game)) changeProfilePage(game,0); return; }
      if(e.target.closest('#profile-prev') && p.page>0 && !p.loading) changeProfilePage(p.game,p.page-1);
      if(e.target.closest('#profile-next') && p.hasMore && !p.loading) changeProfilePage(p.game,p.page+1);
      if(e.target.closest('#profile-refresh')) changeProfilePage(p.game,p.page,true);
    });
  }

  function refreshVisibleLobby() {
      if (!document.hidden && state.screen === 'home' && !state.playerPanel) requestRoomList();
  }
  return {renderHome, renderJoin, requestPlayerMatches, requestRoomList, handleMessage,
    handleProfileError, resetProfile, connectionChanged, bindProfileActions, refreshVisibleLobby};
}
