// 坦克大战：2–4 人实时对战（30Hz 服务端权威模拟 + 客户端插值）。
// 渲染：Canvas 800×600 逻辑坐标（20×15 格，每格 40px）；操作：方向键/WASD 移动，
// 空格/J 开火；手机端提供虚拟方向键与开火键。收到 tank_tick 实时帧后做约 80ms 插值。

const COLS = 20;
const ROWS = 15;
const CELL = 40;
const W = COLS * CELL;
const H = ROWS * CELL;
const INTERP_MS = 80;
const COLORS = ['#38bdf8', '#fb7185', '#facc15', '#4ade80'];
const DIR_KEYS = {
  ArrowUp: 0, KeyW: 0,
  ArrowRight: 1, KeyD: 1,
  ArrowDown: 2, KeyS: 2,
  ArrowLeft: 3, KeyA: 3,
};
const FIRE_KEYS = new Set(['Space', 'KeyJ']);
const KEY_NAMES = {
  arrowup: 'ArrowUp', w: 'KeyW', arrowright: 'ArrowRight', d: 'KeyD',
  arrowdown: 'ArrowDown', s: 'KeyS', arrowleft: 'ArrowLeft', a: 'KeyA',
  ' ': 'Space', j: 'KeyJ',
};

function keyCodeOf(e) {
  if (e.code && (DIR_KEYS[e.code] !== undefined || FIRE_KEYS.has(e.code))) return e.code;
  const k = String(e.key || '').toLowerCase();
  return KEY_NAMES[k] || e.code || e.key || '';
}

export function createTank(stage, ctx) {
  stage.innerHTML = `
    <div class="tk">
      <div class="tk-left">
        <div class="tk-hud" id="tk-hud">
          <span class="tk-phase" id="tk-phase-label"></span>
          <span class="tk-score" id="tk-score"></span>
          <span class="tk-timer" id="tk-timer"></span>
        </div>
        <div class="tk-wrap" id="tk-wrap">
          <canvas id="tk-canvas"></canvas>
          <div class="tk-overlay" id="tk-overlay" hidden></div>
        </div>
        <div class="tk-touch" id="tk-touch">
          <div class="tk-dpad">
            <button class="tk-dbtn up" data-dir="0" type="button" aria-label="上">▲</button>
            <button class="tk-dbtn left" data-dir="3" type="button" aria-label="左">◀</button>
            <button class="tk-dbtn right" data-dir="1" type="button" aria-label="右">▶</button>
            <button class="tk-dbtn down" data-dir="2" type="button" aria-label="下">▼</button>
          </div>
          <button class="tk-fire-btn" id="tk-fire" type="button">开火</button>
        </div>
      </div>
      <div class="tk-right">
        <div class="panel" id="tk-panel"></div>
        <div class="panel"><h3>参战坦克</h3><div id="tk-board" class="tk-board"></div></div>
      </div>
    </div>`;

  const $wrap = stage.querySelector('#tk-wrap');
  const $canvas = stage.querySelector('#tk-canvas');
  const $overlay = stage.querySelector('#tk-overlay');
  const $hudPhase = stage.querySelector('#tk-phase-label');
  const $hudScore = stage.querySelector('#tk-score');
  const $hudTimer = stage.querySelector('#tk-timer');
  const $panel = stage.querySelector('#tk-panel');
  const $board = stage.querySelector('#tk-board');
  const g2d = $canvas.getContext('2d');

  let view = null;
  let map = new Array(COLS * ROWS).fill(0);
  let buffer = []; // 最近几帧 { t: 服务端时间(ms 近似), d: TankTick }
  let flash = []; // 爆炸特效 { x, y, t0 }
  let colorOf = new Map();
  let raf = 0;
  let cw = 0;
  let ch = 0;
  let lastBoardAt = 0;
  let lastTimerText = '';
  let prevPhase = null;

  // 输入状态
  const heldDirs = []; // 键盘按下的方向（后按的优先）
  const heldFire = new Set(); // 键盘开火键
  let touchDir = null;
  let touchFire = false;
  let sentDir = null;
  let sentFire = false;

  // ------------------------------------------------------------------ 尺寸与循环
  function resize() {
    const rect = $wrap.getBoundingClientRect();
    const w = Math.max(80, Math.floor(rect.width));
    const h = Math.max(60, Math.floor(rect.height));
    const dpr = window.devicePixelRatio || 1;
    const bw = Math.round(w * dpr);
    const bh = Math.round(h * dpr);
    if (bw === cw && bh === ch) return false;
    cw = bw;
    ch = bh;
    $canvas.width = cw;
    $canvas.height = ch;
    return true;
  }
  const ro = new ResizeObserver(() => resize());
  ro.observe($wrap);

  function loop() {
    drawFrame();
    maybeUpdateBoard();
    raf = requestAnimationFrame(loop);
  }

  // ------------------------------------------------------------------ 插值取样
  function sampleTicks() {
    if (buffer.length === 0) return null;
    const rt = ctx.serverNow() - INTERP_MS;
    const last = buffer[buffer.length - 1];
    if (rt >= last.t) return last.d;
    let a = buffer[0];
    let b = last;
    for (let i = buffer.length - 1; i > 0; i--) {
      if (buffer[i - 1].t <= rt && rt <= buffer[i].t) {
        a = buffer[i - 1];
        b = buffer[i];
        break;
      }
    }
    if (a === b) return b.d;
    const span = Math.max(1, b.t - a.t);
    const k = Math.min(1, Math.max(0, (rt - a.t) / span));
    const tankA = new Map((a.d.tanks || []).map((t) => [t.player, t]));
    const tanks = (b.d.tanks || []).map((tb) => {
      const ta = tankA.get(tb.player);
      if (!ta || !ta.alive || !tb.alive) return tb;
      return { ...tb, x: ta.x + (tb.x - ta.x) * k, y: ta.y + (tb.y - ta.y) * k };
    });
    const bulletA = new Map((a.d.bullets || []).map((bl) => [bl.id, bl]));
    const bullets = (b.d.bullets || []).map((bb) => {
      const ba = bulletA.get(bb.id);
      if (!ba) return bb;
      return { ...bb, x: ba.x + (bb.x - ba.x) * k, y: ba.y + (bb.y - ba.y) * k };
    });
    return { ...b.d, tanks, bullets };
  }

  // ------------------------------------------------------------------ 绘制
  function drawMap() {
    g2d.fillStyle = '#0f1520';
    g2d.fillRect(0, 0, W, H);
    // 细网格
    g2d.strokeStyle = 'rgba(255,255,255,0.035)';
    g2d.lineWidth = 1;
    for (let x = 1; x < COLS; x++) {
      g2d.beginPath();
      g2d.moveTo(x * CELL + 0.5, 0);
      g2d.lineTo(x * CELL + 0.5, H);
      g2d.stroke();
    }
    for (let y = 1; y < ROWS; y++) {
      g2d.beginPath();
      g2d.moveTo(0, y * CELL + 0.5);
      g2d.lineTo(W, y * CELL + 0.5);
      g2d.stroke();
    }
    for (let i = 0; i < map.length; i++) {
      const c = map[i];
      if (!c) continue;
      const x = (i % COLS) * CELL;
      const y = Math.floor(i / COLS) * CELL;
      if (c === 1) {
        g2d.fillStyle = '#9a4a2c';
        g2d.fillRect(x + 1, y + 1, CELL - 2, CELL - 2);
        g2d.strokeStyle = 'rgba(0,0,0,0.35)';
        g2d.lineWidth = 1.5;
        g2d.beginPath();
        g2d.moveTo(x + 1, y + CELL / 2);
        g2d.lineTo(x + CELL - 1, y + CELL / 2);
        g2d.moveTo(x + CELL / 2, y + 1);
        g2d.lineTo(x + CELL / 2, y + CELL / 2);
        g2d.moveTo(x + CELL / 4, y + CELL / 2);
        g2d.lineTo(x + CELL / 4, y + CELL - 1);
        g2d.moveTo(x + (CELL * 3) / 4, y + CELL / 2);
        g2d.lineTo(x + (CELL * 3) / 4, y + CELL - 1);
        g2d.moveTo(x + 1, y + (CELL * 3) / 4);
        g2d.lineTo(x + CELL / 2, y + (CELL * 3) / 4);
        g2d.stroke();
      } else if (c === 2) {
        g2d.fillStyle = '#64748b';
        g2d.fillRect(x + 1, y + 1, CELL - 2, CELL - 2);
        g2d.strokeStyle = 'rgba(255,255,255,0.28)';
        g2d.lineWidth = 2;
        g2d.strokeRect(x + 4, y + 4, CELL - 8, CELL - 8);
      }
    }
  }

  function drawTank(t) {
    const color = colorOf.get(t.player) || '#38bdf8';
    const px = t.x * CELL;
    const py = t.y * CELL;
    const half = 0.36 * CELL;
    g2d.save();
    g2d.translate(px, py);
    g2d.rotate((t.dir || 0) * (Math.PI / 2));
    // 车体
    g2d.fillStyle = color;
    g2d.beginPath();
    const r = 4;
    g2d.roundRect(-half + 4, -half, (half - 4) * 2, half * 2, r);
    g2d.fill();
    // 履带
    g2d.fillStyle = 'rgba(0,0,0,0.42)';
    g2d.fillRect(-half, -half + 2, 5, half * 2 - 4);
    g2d.fillRect(half - 5, -half + 2, 5, half * 2 - 4);
    // 炮塔
    g2d.fillStyle = 'rgba(255,255,255,0.85)';
    g2d.beginPath();
    g2d.arc(0, 0, half * 0.5, 0, Math.PI * 2);
    g2d.fill();
    // 炮管（朝上）
    g2d.fillStyle = color;
    g2d.fillRect(-2.5, -half - 6, 5, half + 2);
    g2d.restore();
    // 无敌护盾
    if (t.invulnerable) {
      const a = 0.45 + 0.35 * Math.sin(performance.now() / 90);
      g2d.strokeStyle = `rgba(125, 211, 252, ${a.toFixed(3)})`;
      g2d.lineWidth = 2.5;
      g2d.beginPath();
      g2d.arc(px, py, half + 4, 0, Math.PI * 2);
      g2d.stroke();
    }
  }

  function drawFrame() {
    if (!cw || !ch) resize();
    if (cw > 0 && ch > 0) {
      g2d.setTransform(cw / W, 0, 0, ch / H, 0, 0);
    } else {
      g2d.setTransform(1, 0, 0, 1, 0, 0);
    }
    drawMap();

    const snap = view && view.phase === 'playing' ? sampleTicks() : null;
    const tanks = snap ? snap.tanks || [] : (view && view.tanks) || [];
    const bullets = snap ? snap.bullets || [] : (view && view.bullets) || [];

    // 炮弹
    for (const b of bullets) {
      const px = b.x * CELL;
      const py = b.y * CELL;
      g2d.fillStyle = 'rgba(253, 224, 71, 0.35)';
      g2d.beginPath();
      g2d.arc(px, py, 7, 0, Math.PI * 2);
      g2d.fill();
      g2d.fillStyle = '#fef08a';
      g2d.beginPath();
      g2d.arc(px, py, 3.6, 0, Math.PI * 2);
      g2d.fill();
    }

    // 坦克（先画别人再画自己，自己叠在最上面）
    const me = ctx.me();
    const ordered = tanks.filter((t) => t.alive).slice().sort((a, b) => Number(a.player === me) - Number(b.player === me));
    for (const t of ordered) drawTank(t);

    // 爆炸粒子
    const now = performance.now();
    flash = flash.filter((f) => now - f.t0 < 420);
    for (const f of flash) {
      const k = (now - f.t0) / 420;
      const px = f.x * CELL;
      const py = f.y * CELL;
      g2d.strokeStyle = `rgba(251, 146, 60, ${(1 - k).toFixed(3)})`;
      g2d.lineWidth = 3 * (1 - k) + 1;
      g2d.beginPath();
      g2d.arc(px, py, 6 + k * 30, 0, Math.PI * 2);
      g2d.stroke();
      g2d.fillStyle = `rgba(254, 240, 138, ${(0.9 * (1 - k)).toFixed(3)})`;
      g2d.beginPath();
      g2d.arc(px, py, 9 * (1 - k) + 2, 0, Math.PI * 2);
      g2d.fill();
    }

    // 顶部 HUD 计时
    let timerText = '';
    if (view && view.phase === 'playing' && view.deadline_ms > 0) {
      const remain = Math.max(0, view.deadline_ms - ctx.serverNow());
      const total = Math.ceil(remain / 1000);
      const m = Math.floor(total / 60);
      const s = total % 60;
      timerText = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    }
    if (timerText !== lastTimerText) {
      lastTimerText = timerText;
      $hudTimer.textContent = timerText;
      const remain = view && view.phase === 'playing' && view.deadline_ms > 0 ? view.deadline_ms - ctx.serverNow() : Infinity;
      $hudTimer.classList.toggle('low', remain <= 20000);
    }
  }

  // ------------------------------------------------------------------ 输入
  function currentDir() {
    if (touchDir !== null) return touchDir;
    return heldDirs.length ? heldDirs[heldDirs.length - 1] : null;
  }

  function currentFire() {
    return touchFire || heldFire.size > 0;
  }

  function syncInput() {
    const dir = currentDir();
    const fire = currentFire();
    if (dir === sentDir && fire === sentFire) return;
    sentDir = dir;
    sentFire = fire;
    if (view && view.phase === 'playing') {
      ctx.send({ type: 'tank_input', dir, fire });
    }
  }

  function clearLocalInputs() {
    heldDirs.length = 0;
    heldFire.clear();
    touchDir = null;
    touchFire = false;
    sentDir = null;
    sentFire = false;
  }

  function onKeyDown(e) {
    const code = keyCodeOf(e);
    const dir = DIR_KEYS[code];
    const isFire = FIRE_KEYS.has(code);
    if (dir === undefined && !isFire) return;
    const tag = (document.activeElement && document.activeElement.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (stage.offsetParent === null) return; // 不在房间页面
    if (e.preventDefault) e.preventDefault();
    if (!view || view.phase !== 'playing') return;
    if (dir !== undefined) {
      const i = heldDirs.indexOf(dir);
      if (i !== -1) heldDirs.splice(i, 1);
      heldDirs.push(dir);
    }
    if (isFire) heldFire.add(code);
    syncInput();
  }

  function onKeyUp(e) {
    const code = keyCodeOf(e);
    const dir = DIR_KEYS[code];
    if (dir !== undefined) {
      const i = heldDirs.indexOf(dir);
      if (i !== -1) heldDirs.splice(i, 1);
    }
    if (FIRE_KEYS.has(code)) heldFire.delete(code);
    syncInput();
  }

  function onBlur() {
    if (heldDirs.length || heldFire.size) {
      heldDirs.length = 0;
      heldFire.clear();
      syncInput();
    }
  }

  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  window.addEventListener('blur', onBlur);
  document.addEventListener('visibilitychange', onBlur);

  // 触屏：方向键与开火键按住生效
  const $touch = stage.querySelector('#tk-touch');
  $touch.addEventListener('pointerdown', (ev) => {
    const btn = ev.target.closest('button');
    if (!btn || !view || view.phase !== 'playing') return;
    ev.preventDefault();
    if (btn.dataset.dir !== undefined) {
      touchDir = Number(btn.dataset.dir);
      try { btn.setPointerCapture(ev.pointerId); } catch { /* ignore */ }
    } else if (btn.id === 'tk-fire') {
      touchFire = true;
      try { btn.setPointerCapture(ev.pointerId); } catch { /* ignore */ }
    }
    syncInput();
  });
  const releaseTouch = (ev) => {
    const btn = ev.target.closest ? ev.target.closest('button') : null;
    if (btn && btn.dataset.dir !== undefined) touchDir = null;
    if (btn && btn.id === 'tk-fire') touchFire = false;
    syncInput();
  };
  $touch.addEventListener('pointerup', releaseTouch);
  $touch.addEventListener('pointercancel', releaseTouch);
  $touch.addEventListener('lostpointercapture', releaseTouch);

  // ------------------------------------------------------------------ HUD / 面板 / 榜单
  function renderOverlay(g) {
    if (g.phase === 'playing') {
      $overlay.hidden = true;
      $overlay.innerHTML = '';
      return;
    }
    const room = ctx.view();
    const host = room && room.host === ctx.me();
    const online = (room?.players || []).filter((p) => p.online).length;
    $overlay.hidden = false;
    if (g.phase === 'lobby') {
      const ready = host && (room?.players?.length || 0) >= 2;
      const ruleLine = g.mode === 'kills' ? `先到 ${g.kill_target} 杀获胜 · 无限重生` : '每人 3 条命 · 最后存活获胜';
      $overlay.innerHTML = `
        <div class="tk-ov-card">
          <h2>坦克大战</h2>
          <p>2–4 人实时对战 · ${esc(ruleLine)}</p>
          <p class="muted">${host ? (ready ? '人齐了，开始吧' : '至少 2 人才能开始（当前 ' + (room?.players?.length || 0) + ' 人）') : '等待房主开始对局…'}</p>
          <p class="muted tk-keys">方向键 / WASD 移动，空格 / J 开火；朝向即炮口方向</p>
          ${ready ? '<button class="btn primary tk-btn" data-tk-start type="button">开始对局</button>' : ''}
        </div>`;
    } else {
      const me = ctx.me();
      const winnerName = g.winner ? ctx.nameOf(g.winner) : '';
      let title;
      if (g.winner) title = g.winner === me ? '你赢了！' : `${winnerName} 获胜`;
      else title = '平局';
      const sub = g.result_text ? ` · ${g.result_text}` : '';
      $overlay.innerHTML = `
        <div class="tk-ov-card">
          <h2 class="tk-winner">${esc(title)}</h2>
          <p class="muted">${esc(sub)}</p>
          ${host ? '<button class="btn primary tk-btn" data-tk-start type="button">再来一局</button>' : '<p class="muted">等待房主开始新一局…</p>'}
        </div>`;
    }
  }

  $overlay.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-tk-start]');
    if (!btn) return;
    ctx.send({ type: 'action', action: { type: 'start' } });
  });

  function ruleSummary(g) {
    if (g.mode === 'kills') return `先到 ${g.kill_target} 杀获胜（被击毁后 1.5 秒重生，不扣命）`;
    return '每人 3 条命，最后存活获胜';
  }

  function mapSettingLabel(v) {
    return v === 1 ? '地图 1' : v === 2 ? '地图 2' : v === 3 ? '地图 3' : '随机地图';
  }

  /** 房主在大厅/结算阶段可改规则（模式 / 击杀目标 / 地图）；其他人只看到文字说明。 */
  function rulesEditorHtml(g) {
    if (!g.can_config) {
      return `<p class="muted tk-hint">当前规则：${esc(ruleSummary(g))} · ${esc(mapSettingLabel(g.map_setting))}</p>`;
    }
    const targets = [3, 5, 7, 10, 15, 20];
    if (!targets.includes(g.kill_target)) targets.push(g.kill_target);
    targets.sort((a, b) => a - b);
    const targetOpts = targets
      .map((n) => `<option value="${n}"${n === g.kill_target ? ' selected' : ''}>先到 ${n} 杀</option>`)
      .join('');
    const mapOpts = [
      [0, '随机地图'],
      [1, '地图 1'],
      [2, '地图 2'],
      [3, '地图 3'],
    ]
      .map(([v, l]) => `<option value="${v}"${v === g.map_setting ? ' selected' : ''}>${l}</option>`)
      .join('');
    return `<div class="tk-rule-editor">
      <div class="rule-row"><span class="muted">胜负模式</span>
        <select id="tk-mode" aria-label="胜负模式">
          <option value="elimination"${g.mode === 'elimination' ? ' selected' : ''}>每人 3 条命淘汰</option>
          <option value="kills"${g.mode === 'kills' ? ' selected' : ''}>先到 N 杀（无限重生）</option>
        </select>
      </div>
      ${g.mode === 'kills' ? `<div class="rule-row"><span class="muted">击杀目标</span><select id="tk-kills" aria-label="击杀目标">${targetOpts}</select></div>` : ''}
      <div class="rule-row"><span class="muted">地图</span><select id="tk-map" aria-label="地图">${mapOpts}</select></div>
      <p class="muted tk-hint" style="margin:4px 0 0">规则修改后下一局生效。</p>
    </div>`;
  }

  // 房主改规则：三处控件任意一处变化都整组提交（未显示的击杀目标沿用当前值）
  $panel.addEventListener('change', (ev) => {
    const t = ev.target;
    if (!t || !view || !['tk-mode', 'tk-kills', 'tk-map'].includes(t.id)) return;
    const mode = $panel.querySelector('#tk-mode')?.value || view.mode;
    const killTarget = Number($panel.querySelector('#tk-kills')?.value || view.kill_target);
    const map = Number($panel.querySelector('#tk-map')?.value ?? view.map_setting);
    ctx.send({ type: 'action', action: { type: 'set_tank_rules', mode, kill_target: killTarget, map } });
  });

  function renderPanel(g) {
    if (g.phase === 'lobby') {
      $panel.innerHTML = `<h3>怎么玩</h3>
        <p class="muted tk-hint">${esc(ruleSummary(g))}。</p>
        <p class="muted tk-hint">砖墙能被炮弹打碎，钢墙不能；场地限时 3 分钟，到点按规则判定。</p>
        <p class="muted tk-hint">方向键 / WASD 移动（朝向即炮口），空格 / J 开火；手机用屏幕下方虚拟按键。</p>
        ${rulesEditorHtml(g)}`;
      return;
    }
    if (g.phase === 'playing') {
      const hint = g.mode === 'kills'
        ? (g.you_are_player ? `你已参战：先完成 ${g.kill_target} 次击毁就赢了。` : '本局你是观战，下一局开始前加入即可参战。')
        : (g.you_are_player ? '你已参战：打光对手的 3 条命就赢了。' : '本局你是观战，下一局开始前加入即可参战。');
      $panel.innerHTML = `<h3>对局中</h3>
        <p class="muted tk-hint">${esc(hint)}</p>
        <p class="muted tk-hint">方向键 / WASD 移动，空格 / J 开火；回到本页按方向键即可操作。</p>`;
      return;
    }
    $panel.innerHTML = `<h3>本局结束</h3>
      <p class="muted tk-hint">房主可以直接点「再来一局」重置地图、命数与击毁数重新开打。</p>
      ${rulesEditorHtml(g)}`;
  }

  function tintOf(pid) {
    return colorOf.get(pid) || '#38bdf8';
  }

  function renderBoard(tanks) {
    if (!view) return;
    const list = view.tanks || [];
    const killsMode = view.mode === 'kills';
    const target = view.kill_target || 5;
    $board.innerHTML = list
      .map((vt) => {
        const t = (tanks || []).find((x) => x.player === vt.player) || vt;
        const me = t.player === ctx.me();
        let state = '参战中';
        let cls = '';
        if (t.lives === 0) {
          state = '已淘汰';
          cls = 'dead';
        } else if (!t.alive && t.respawn_at_ms > 0) {
          const remain = Math.max(0, t.respawn_at_ms - ctx.serverNow());
          state = `复活 ${Math.ceil(remain / 1000)}s`;
          cls = 'wait';
        } else if (t.invulnerable) {
          state = '无敌';
        } else if (me) {
          state = '你';
        }
        return `<div class="tk-row ${cls}">
          <span class="tk-dot" style="background:${tintOf(t.player)}"></span>
          <span class="tk-name">${esc(ctx.nameOf(t.player))}</span>
          <span class="tk-lives">${killsMode ? '∞' : '♥'.repeat(Math.max(0, t.lives)) + '♡'.repeat(Math.max(0, 3 - t.lives))}</span>
          <span class="tk-kills">${killsMode ? `击毁 ${t.kills} / ${target}` : `击毁 ${t.kills}`}</span>
          <span class="tk-state">${esc(state)}</span>
        </div>`;
      })
      .join('');
  }

  function maybeUpdateBoard() {
    const now = performance.now();
    if (now - lastBoardAt < 200) return;
    lastBoardAt = now;
    let tanks;
    if (view && view.phase === 'playing') {
      const snap = sampleTicks();
      tanks = snap ? snap.tanks : view.tanks;
    } else if (view) {
      tanks = view.tanks;
    }
    renderBoard(tanks);
    // 自己状态简报
    if (view && view.phase === 'playing') {
      const own = (tanks || []).find((t) => t.player === ctx.me());
      const scoreText = !own
        ? ''
        : view.mode === 'kills'
          ? `你：击毁 ${own.kills} / ${view.kill_target}${own.alive ? '' : ' · 重生中'}`
          : `你：${own.lives} 命 · 击毁 ${own.kills}`;
      if ($hudScore.textContent !== scoreText) $hudScore.textContent = scoreText;
    } else if ($hudScore.textContent) {
      $hudScore.textContent = '';
    }
  }

  // ------------------------------------------------------------------ 消息入口
  function update(g) {
    const phase = g.phase;
    const prev = prevPhase;
    prevPhase = phase;
    view = g;
    map = (g.map || []).slice();
    // 颜色按参战顺序分配（跨对局稳定：按 view.tanks 顺序；大厅没有 tanks 时按玩家顺序）
    colorOf = new Map();
    const ids = (g.tanks || []).map((t) => t.player);
    if (ids.length === 0) {
      for (const p of ctx.view()?.players || []) ids.push(p.id);
    }
    ids.forEach((pid, i) => colorOf.set(pid, COLORS[i % COLORS.length]));

    if (phase !== 'playing') {
      buffer = [];
      flash = [];
    }
    if (prev === 'playing' && phase !== 'playing') {
      clearLocalInputs();
    }
    if (phase !== prev || (phase === 'playing' && buffer.length === 0)) {
      buffer = [];
      if (phase === 'playing') {
        buffer.push({
          t: ctx.serverNow(),
          d: { seq: g.seq, now_ms: ctx.serverNow(), tanks: g.tanks || [], bullets: g.bullets || [], broken: [], blasts: [] },
        });
      }
    }
    $wrap.dataset.phase = phase;

    $hudPhase.textContent = phase === 'playing' ? '对局中' : phase === 'lobby' ? '准备中' : '已结束';
    if (phase !== 'playing') {
      lastTimerText = '';
      $hudTimer.textContent = '';
    }
    renderOverlay(g);
    renderPanel(g);
    lastBoardAt = 0; // 立即刷新榜单
    resize();
    if (!raf) raf = requestAnimationFrame(loop);
  }

  function onTick(tick) {
    if (!view || view.phase !== 'playing') return;
    if (tick.broken && tick.broken.length) {
      for (const idx of tick.broken) {
        if (idx >= 0 && idx < map.length) map[idx] = 0;
      }
    }
    if (tick.blasts && tick.blasts.length) {
      const t0 = performance.now();
      for (const b of tick.blasts) flash.push({ x: b[0], y: b[1], t0 });
      if (flash.length > 40) flash = flash.slice(-40);
    }
    buffer.push({ t: ctx.serverNow(), d: tick });
    while (buffer.length > 8) buffer.shift();
    $wrap.dataset.seq = String(tick.seq);
  }

  function destroy() {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    ro.disconnect();
    window.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('keyup', onKeyUp);
    window.removeEventListener('blur', onBlur);
    document.removeEventListener('visibilitychange', onBlur);
    stage.innerHTML = '';
  }

  raf = requestAnimationFrame(loop);
  return { update, onTick, destroy };
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
