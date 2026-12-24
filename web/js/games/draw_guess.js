// 你画我猜：Canvas 画板（归一化坐标）+ 选词/计分/猜词记录面板。
// 画手本地即时绘制，同时把笔画分片发给服务端（同一笔的多个分片共享 sid，支持整笔撤销）；
// 其他人通过 room_state / draw（stroke / undo / clear）消息重绘。

const COLORS = ['#111111', '#e11d48', '#ea580c', '#eab308', '#16a34a', '#0ea5e9', '#7c3aed', '#92400e'];
const SIZES = [3, 7, 14];
// 橡皮擦：用白色笔迹覆盖（画板底色为白）。走同一套 strokes 历史，所以撤销/重放/快照都一致。
const ERASER_COLOR = '#ffffff';
const ERASER_SIZES = [16, 28, 48];
// 调色盘预设：7 列 × 7 行（灰阶 + 红/橙、黄、绿、青蓝、蓝紫、粉棕）。
const PALETTE = [
  '#000000', '#374151', '#6b7280', '#9ca3af', '#d1d5db', '#e5e7eb', '#ffffff',
  '#7f1d1d', '#dc2626', '#ef4444', '#f97316', '#fb923c', '#fdba74', '#fecaca',
  '#713f12', '#ca8a04', '#eab308', '#facc15', '#fde047', '#fef08a', '#fef9c3',
  '#14532d', '#15803d', '#22c55e', '#4ade80', '#86efac', '#dcfce7', '#ecfdf5',
  '#134e4a', '#0d9488', '#06b6d4', '#0ea5e9', '#38bdf8', '#bae6fd', '#e0f2fe',
  '#1e3a8a', '#3b82f6', '#6366f1', '#8b5cf6', '#a855f7', '#d8b4fe', '#ede9fe',
  '#831843', '#db2777', '#ec4899', '#f472b6', '#92400e', '#b45309', '#fda4af',
];

export function createDrawGuess(stage, ctx) {
  stage.innerHTML = `
    <div class="dg">
      <div class="dg-left">
        <div class="dg-banner" id="dg-banner"></div>
        <div class="dg-canvas-wrap" id="dg-wrap">
          <canvas id="dg-canvas"></canvas>
          <div class="dg-art-tag" id="dg-art-tag">本轮画作</div>
        </div>
        <div class="dg-tools" id="dg-tools"></div>
      </div>
      <div class="dg-right">
        <div class="panel" id="dg-word"></div>
        <div class="panel"><h3>计分板</h3><div id="dg-scores"></div></div>
        <div class="panel"><h3>猜词记录</h3><div class="guess-feed" id="dg-feed"></div></div>
        <div class="panel" id="dg-last-panel" hidden>
          <h3>上一轮画作</h3>
          <canvas id="dg-last-canvas" width="480" height="360"></canvas>
          <p class="last-art-word" id="dg-last-word"></p>
        </div>
      </div>
    </div>`;

  const $banner = stage.querySelector('#dg-banner');
  const $wrap = stage.querySelector('#dg-wrap');
  const $canvas = stage.querySelector('#dg-canvas');
  const $tools = stage.querySelector('#dg-tools');
  const $word = stage.querySelector('#dg-word');
  const $scores = stage.querySelector('#dg-scores');
  const $feed = stage.querySelector('#dg-feed');
  const $lastPanel = stage.querySelector('#dg-last-panel');
  const $lastCanvas = stage.querySelector('#dg-last-canvas');
  const $lastWord = stage.querySelector('#dg-last-word');
  const $lastCtx = $lastCanvas.getContext('2d');
  const g2d = $canvas.getContext('2d');

  let view = null;
  let strokes = []; // [{points:[[x,y]...], color, width, sid}]
  let cur = null; // 正在画的笔画 {points, color, width, sent, sid}
  let color = COLORS[0];
  let tool = 'pen'; // 'pen' | 'eraser'
  let sizeIdx = 1;
  let paletteOpen = false;
  let nextSid = 1;
  let cw = 0;
  let ch = 0;
  let dpr = window.devicePixelRatio || 1;
  let flushTimer = 0;
  let tickTimer = 0;
  let replayTimer = 0;
  let lastArt = null; // { strokes, word }：进入公布阶段时留存的画作快照
  let renderedLast = null; // 已画到缩略图上的 lastArt 引用，避免每次更新重绘

  // ------------------------------------------------------------------ 画布尺寸
  function resize() {
    const rect = $wrap.getBoundingClientRect();
    const w = Math.max(100, Math.floor(rect.width));
    const h = Math.max(80, Math.floor(rect.height));
    if (w === cw && h === ch) return false;
    cw = w;
    ch = h;
    dpr = window.devicePixelRatio || 1;
    $canvas.width = Math.floor(cw * dpr);
    $canvas.height = Math.floor(ch * dpr);
    return true;
  }
  const ro = new ResizeObserver(() => {
    if (resize()) redraw();
  });
  ro.observe($wrap);

  function canDraw() {
    return !!(view && view.phase === 'drawing' && view.you_are_drawer);
  }

  // ------------------------------------------------------------------ 绘制
  /** 在任意 2d 上下文上按归一化坐标画一段笔画（w/h 为画布逻辑宽高）。 */
  function paintStroke(ctx2, w, h, s) {
    if (!s || !s.points || s.points.length === 0) return;
    const scale = Math.min(w, h) / 520;
    const lw = Math.max(1, (s.width || 4) * Math.max(0.6, scale));
    ctx2.strokeStyle = s.color || '#111111';
    ctx2.fillStyle = s.color || '#111111';
    ctx2.lineWidth = lw;
    ctx2.lineCap = 'round';
    ctx2.lineJoin = 'round';
    if (s.points.length === 1) {
      const [x, y] = s.points[0];
      ctx2.beginPath();
      ctx2.arc(x * w, y * h, lw / 2, 0, Math.PI * 2);
      ctx2.fill();
      return;
    }
    ctx2.beginPath();
    ctx2.moveTo(s.points[0][0] * w, s.points[0][1] * h);
    for (let i = 1; i < s.points.length; i++) {
      ctx2.lineTo(s.points[i][0] * w, s.points[i][1] * h);
    }
    ctx2.stroke();
  }

  /** 白底 + 依次画完 list 里的全部笔画。 */
  function paintAll(ctx2, w, h, list) {
    ctx2.fillStyle = '#ffffff';
    ctx2.fillRect(0, 0, w, h);
    for (const s of list) paintStroke(ctx2, w, h, s);
  }

  function redraw() {
    g2d.setTransform(dpr, 0, 0, dpr, 0, 0);
    paintAll(g2d, cw, ch, strokes);
  }

  function fromServer(s) {
    return { points: s.points.map((p) => [p[0], p[1]]), color: s.color, width: s.width, sid: s.sid || 0 };
  }

  function adoptServerStrokes(g) {
    if (g.you_are_drawer && g.phase === 'drawing' && strokes.length > 0) return; // 画手本地为准
    strokes = (g.strokes || []).map(fromServer);
    redraw();
  }

  /** 本地撤销最近一笔：同一 sid 的分片一起删掉。返回是否真的删了。 */
  function undoLocalStroke() {
    if (strokes.length === 0) return false;
    const last = strokes[strokes.length - 1];
    const lastSid = last.sid || 0;
    if (!lastSid) {
      strokes.pop();
    } else {
      while (strokes.length > 0 && (strokes[strokes.length - 1].sid || 0) === lastSid) {
        strokes.pop();
      }
    }
    return true;
  }

  // ------------------------------------------------------------------ 画笔输入
  function pointOf(ev) {
    const rect = $canvas.getBoundingClientRect();
    const x = Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width));
    const y = Math.min(1, Math.max(0, (ev.clientY - rect.top) / rect.height));
    return [x, y];
  }

  function flushChunk(force) {
    if (!cur) return;
    const pending = cur.points.length - cur.sent;
    if (pending <= 0) return;
    if (!force && pending < 6) return;
    const start = Math.max(0, cur.sent - 1);
    const chunk = cur.points.slice(start);
    cur.sent = cur.points.length;
    ctx.send({
      type: 'draw',
      clear: false,
      stroke: { points: chunk, color: cur.color, width: cur.width, sid: cur.sid },
    });
  }

  $canvas.addEventListener('pointerdown', (ev) => {
    if (!canDraw()) return;
    ev.preventDefault();
    if (paletteOpen) {
      paletteOpen = false;
      renderTools();
    }
    resize();
    try { $canvas.setPointerCapture(ev.pointerId); } catch { /* ignore */ }
    const penColor = tool === 'eraser' ? ERASER_COLOR : color;
    const penWidth = tool === 'eraser' ? ERASER_SIZES[sizeIdx] : SIZES[sizeIdx];
    cur = { points: [pointOf(ev)], color: penColor, width: penWidth, sent: 0, sid: nextSid++ };
    strokes.push(cur);
    redraw();
  });
  $canvas.addEventListener('pointermove', (ev) => {
    if (!cur) return;
    ev.preventDefault();
    const p = pointOf(ev);
    const last = cur.points[cur.points.length - 1];
    if (Math.hypot(p[0] - last[0], p[1] - last[1]) < 0.0025) return;
    cur.points.push(p);
    paintStroke(g2d, cw, ch, { points: [last, p], color: cur.color, width: cur.width });
    flushChunk(false);
  });
  function endStroke() {
    if (!cur) return;
    flushChunk(true);
    cur = null;
  }
  $canvas.addEventListener('pointerup', endStroke);
  $canvas.addEventListener('pointercancel', endStroke);
  $canvas.addEventListener('pointerleave', endStroke);

  // ------------------------------------------------------------------ 工具栏
  function renderTools() {
    const show = canDraw();
    $tools.style.display = show ? 'flex' : 'none';
    $canvas.style.cursor = show ? (tool === 'eraser' ? 'cell' : 'crosshair') : 'default';
    if (!show) {
      paletteOpen = false;
      return;
    }
    const activeColor = tool === 'eraser' ? ERASER_COLOR : color;
    const quick = COLORS.map(
      (c) => `<button class="color-btn ${tool === 'pen' && c === color ? 'active' : ''}" data-color="${c}" style="background:${c}" title="颜色 ${c}" type="button"></button>`
    ).join('');
    const sizes = SIZES.map(
      (sz, i) => `<button class="size-btn ${i === sizeIdx ? 'active' : ''}" data-size-idx="${i}" title="${tool === 'eraser' ? '橡皮擦大小' : '笔宽'}" type="button"><i style="width:${Math.min(16, sz + 4)}px;height:${Math.min(16, sz + 4)}px"></i></button>`
    ).join('');
    const pop = paletteOpen
      ? `<div class="pal-pop" id="dg-pal-pop">
          <div class="pal-head">
            <span>调色盘</span>
            <span class="pal-cur-wrap"><b class="pal-cur" style="background:${activeColor}"></b><span class="muted">${activeColor.toUpperCase()}</span></span>
          </div>
          <div class="pal-grid">${PALETTE.map(
            (c) => `<button class="pal-cell ${tool === 'pen' && c === color ? 'active' : ''}" data-pal-color="${c}" style="background:${c}" title="${c}" type="button"></button>`
          ).join('')}</div>
          <label class="pal-custom" for="dg-color-custom">
            <span>自定义颜色</span>
            <input type="color" id="dg-color-custom" value="${color}" aria-label="自定义颜色">
            <span class="muted">点这里任选颜色</span>
          </label>
        </div>`
      : '';
    $tools.innerHTML = `
      ${quick}
      <button class="pal-btn ${paletteOpen ? 'active' : ''}" data-pal-open style="--cur:${color}" title="调色盘（更多颜色 / 自定义颜色）" type="button"></button>
      <button class="tool-btn ${tool === 'eraser' ? 'active' : ''}" data-tool="eraser" title="橡皮擦（白色覆盖，可撤销）" type="button">橡皮擦</button>
      <span style="flex:1"></span>
      ${sizes}
      <button class="btn small" data-act="undo" type="button">撤销一笔</button>
      <button class="btn small" data-act="clear" type="button">清空</button>
      <button class="btn small" data-act="skip" type="button">跳过本轮</button>
      ${pop}`;
  }

  $tools.addEventListener('click', (ev) => {
    const t = ev.target.closest('button');
    if (!t) return;
    if (t.dataset.color) {
      color = t.dataset.color;
      tool = 'pen';
      paletteOpen = false;
      renderTools();
    } else if (t.dataset.palColor) {
      color = t.dataset.palColor;
      tool = 'pen';
      paletteOpen = false;
      renderTools();
    } else if (t.dataset.palOpen !== undefined) {
      paletteOpen = !paletteOpen;
      renderTools();
    } else if (t.dataset.tool === 'eraser') {
      tool = tool === 'eraser' ? 'pen' : 'eraser';
      paletteOpen = false;
      renderTools();
    } else if (t.dataset.sizeIdx !== undefined) {
      sizeIdx = Number(t.dataset.sizeIdx);
      renderTools();
    } else if (t.dataset.act === 'undo') {
      if (cur) return; // 正在画的一笔没结束时不撤
      if (!undoLocalStroke()) return;
      redraw();
      ctx.send({ type: 'draw', clear: false, undo: true, stroke: null });
    } else if (t.dataset.act === 'clear') {
      strokes = [];
      if (cur) cur = null;
      redraw();
      ctx.send({ type: 'draw', clear: true, stroke: null });
    } else if (t.dataset.act === 'skip') {
      if (confirm('跳过本轮？')) ctx.send({ type: 'action', action: { type: 'skip_round' } });
    }
  });

  // 调色盘的原生取色器：拖动时只更新色块，不重绘整个工具栏（否则会关掉取色器）；确认后再收起面板。
  $tools.addEventListener('input', (ev) => {
    const t = ev.target;
    if (!t || t.id !== 'dg-color-custom') return;
    const v = String(t.value || '').toLowerCase();
    if (!/^#[0-9a-f]{6}$/.test(v)) return;
    color = v;
    tool = 'pen';
    const curEl = $tools.querySelector('.pal-cur');
    if (curEl) curEl.style.background = v;
    const btn = $tools.querySelector('.pal-btn');
    if (btn) btn.style.setProperty('--cur', v);
  });
  $tools.addEventListener('change', (ev) => {
    const t = ev.target;
    if (!t || t.id !== 'dg-color-custom') return;
    const v = String(t.value || '').toLowerCase();
    if (/^#[0-9a-f]{6}$/.test(v)) color = v;
    tool = 'pen';
    paletteOpen = false;
    renderTools();
  });

  $word.addEventListener('click', (ev) => {
    const t = ev.target.closest('button[data-pick], button[data-start], #dg-replay, #dg-save');
    if (!t || !view) return;
    if (t.id === 'dg-replay') {
      replayOnCanvas(strokes);
      return;
    }
    if (t.id === 'dg-save') {
      saveArt();
      return;
    }
    if (t.dataset.pick !== undefined) {
      ctx.send({ type: 'action', action: { type: 'pick_word', index: Number(t.dataset.pick) } });
    } else if (t.dataset.start !== undefined) {
      ctx.send({ type: 'action', action: { type: 'start' } });
    }
  });
  $word.addEventListener('change', (ev) => {
    const t = ev.target;
    if (!t) return;
    if (t.id === 'dg-mode') {
      ctx.send({ type: 'action', action: { type: 'set_guess_mode', loose: t.value === 'loose' } });
    } else if (t.id === 'dg-rounds') {
      ctx.send({ type: 'action', action: { type: 'set_rounds', rounds: Number(t.value) } });
    } else if (t.id === 'dg-level') {
      ctx.send({ type: 'action', action: { type: 'set_word_level', level: t.value } });
    }
  });

  /** 把当前画布导出为 PNG（白底 + 画作 + 底部答案/画手脚注），触发浏览器下载。公布 / 结算阶段可用。 */
  function saveArt() {
    if (!view) return;
    const src = $canvas;
    if (!src.width || !src.height) return;
    const word = view.word || lastArt?.word || '';
    const drawerName = view.drawer ? ctx.nameOf(view.drawer) : '';
    const outW = 960;
    const outH = Math.round((outW * src.height) / src.width);
    const footer = 52;
    const c = document.createElement('canvas');
    c.width = outW;
    c.height = outH + footer;
    const g = c.getContext('2d');
    g.fillStyle = '#ffffff';
    g.fillRect(0, 0, c.width, c.height);
    g.drawImage(src, 0, 0, outW, outH);
    g.fillStyle = '#e2e8f0';
    g.fillRect(0, outH, outW, 1);
    g.textBaseline = 'middle';
    g.fillStyle = '#1e293b';
    g.font = 'bold 24px system-ui, "Microsoft YaHei", sans-serif';
    g.fillText(`答案：${word || '—'}  ·  画手：${drawerName || '—'}`, 24, outH + footer / 2 + 1);
    g.textAlign = 'right';
    g.fillStyle = '#94a3b8';
    g.font = '16px system-ui, "Microsoft YaHei", sans-serif';
    g.fillText('联机小游戏厅 · 你画我猜', outW - 24, outH + footer / 2 + 2);
    const dataUrl = c.toDataURL('image/png');
    const safeWord = (word || '画作').replace(/[\\/:*?"<>|\s]+/g, '_');
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
    const filename = `你画我猜-${safeWord}-${stamp}.png`;
    // 记录最近一次导出（测试 / 调试用）
    window.__dgLastSave = { filename, dataUrl, width: c.width, height: c.height, word };
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    ctx.toast('画作已保存为 PNG');
  }

  // ------------------------------------------------------------------ 外部 draw 增量
  function onDraw(event) {
    if (!view) return;
    if (event.clear) {
      if (view.you_are_drawer && cur) cur = null;
      strokes = [];
      redraw();
      return;
    }
    if (event.undo) {
      if (view.you_are_drawer) return; // 画手本地已经撤过
      if (undoLocalStroke()) redraw();
      return;
    }
    if (event.stroke) {
      if (view.you_are_drawer) return; // 画手本地已有
      const s = fromServer(event.stroke);
      strokes.push(s);
      paintStroke(g2d, cw, ch, s);
    }
  }

  // ------------------------------------------------------------------ 重播
  function stopReplay() {
    if (replayTimer) {
      clearInterval(replayTimer);
      replayTimer = 0;
    }
  }

  /** 在主画布上逐笔重放 list（公布阶段「重播画作」）。 */
  function replayOnCanvas(list) {
    stopReplay();
    if (!list || list.length === 0) {
      redraw();
      return;
    }
    const total = list.length;
    const duration = Math.min(4000, Math.max(900, total * 28));
    const t0 = performance.now();
    const paintPartial = () => {
      const t = Math.min(1, (performance.now() - t0) / duration);
      const count = Math.max(1, Math.floor(total * t));
      g2d.setTransform(dpr, 0, 0, dpr, 0, 0);
      paintAll(g2d, cw, ch, list.slice(0, count));
      if (t >= 1) stopReplay();
    };
    paintPartial();
    replayTimer = setInterval(paintPartial, 30);
  }

  // ------------------------------------------------------------------ 面板渲染
  const PHASE_LABEL = {
    lobby: '等待开始',
    choosing: '画手选词中',
    drawing: '作画中',
    reveal: '公布答案 · 查看画作与得分',
    finished: '本局结束',
  };

  function renderBanner(g) {
    const drawerName = g.drawer ? ctx.nameOf(g.drawer) : '';
    let phaseText = PHASE_LABEL[g.phase] || '';
    if (g.phase === 'choosing' && g.you_are_drawer) phaseText = '你去选词';
    if (g.phase === 'drawing' && g.drawer) phaseText = `${g.you_are_drawer ? '你在画' : drawerName + ' 在画'}`;
    const ruleTag = g.loose_matching ? `<span class="dg-rule-tag" title="猜词包含答案或答案包含猜词都算中">宽松规则</span>` : '';
    $banner.innerHTML = `
      <span class="dg-round">${g.round > 0 ? `第 ${g.round} / ${g.max_rounds} 轮` : ''}</span>
      <span class="dg-phase">${esc(phaseText)}</span>
      ${ruleTag}
      <div class="timer-bar"><div class="timer-fill" id="dg-timer-fill"></div></div>
      <span class="timer-text" id="dg-timer-text"></span>`;
    updateTimer();
  }

  function updateTimer() {
    const fill = stage.querySelector('#dg-timer-fill');
    const text = stage.querySelector('#dg-timer-text');
    if (!fill || !text || !view) return;
    const g = view;
    if (!g.deadline_ms || g.deadline_ms <= 0 || !['choosing', 'drawing', 'reveal'].includes(g.phase)) {
      fill.style.width = '0%';
      text.textContent = '';
      return;
    }
    const remain = Math.max(0, g.deadline_ms - ctx.serverNow());
    text.textContent = `${Math.ceil(remain / 1000)}s`;
    const total = g.phase === 'choosing' ? 15000 : g.phase === 'drawing' ? 90000 : 5000;
    const pct = Math.max(0, Math.min(100, (remain / total) * 100));
    fill.style.width = pct + '%';
    fill.classList.toggle('low', remain <= 10000);
  }

  function ruleRow(g, editable) {
    if (editable) {
      return `<div class="rule-row"><span class="muted">猜词规则</span>
        <select id="dg-mode" aria-label="猜词规则">
          <option value="exact"${g.loose_matching ? '' : ' selected'}>精确（同词 / 常见别名）</option>
          <option value="loose"${g.loose_matching ? ' selected' : ''}>宽松（包含答案也算）</option>
        </select>
      </div>`;
    }
    return `<p class="rule-text muted">猜词规则：${g.loose_matching ? '宽松（包含答案也算）' : '精确（同词 / 常见别名）'}</p>`;
  }

  function roundsRow(g, editable) {
    const cur = g.rounds_setting ?? 3;
    if (editable) {
      const list = [
        [0, '每人画一次（按人数）'],
        [1, '1 轮'],
        [2, '2 轮'],
        [3, '3 轮'],
        [4, '4 轮'],
        [5, '5 轮'],
      ];
      const opts = list
        .map(([v, label]) => `<option value="${v}"${v === cur ? ' selected' : ''}>${label}</option>`)
        .join('');
      return `<div class="rule-row"><span class="muted">每局轮数</span><select id="dg-rounds" aria-label="每局轮数">${opts}</select></div>`;
    }
    const label = cur === 0 ? '每人画一次（按开局人数）' : `${cur} 轮`;
    return `<p class="rule-text muted">每局轮数：${label}</p>`;
  }

  function levelRow(g, editable) {
    const cur = g.word_level || 'mixed';
    if (editable) {
      return `<div class="rule-row"><span class="muted">词库难度</span>
        <select id="dg-level" aria-label="词库难度">
          <option value="simple"${cur === 'simple' ? ' selected' : ''}>简单（两字词）</option>
          <option value="mixed"${cur === 'mixed' ? ' selected' : ''}>标准（全部词库）</option>
          <option value="hard"${cur === 'hard' ? ' selected' : ''}>进阶（三字 / 四字）</option>
        </select>
      </div>`;
    }
    const label = cur === 'simple' ? '简单（两字词）' : cur === 'hard' ? '进阶（三字 / 四字）' : '标准（全部词库）';
    return `<p class="rule-text muted">词库难度：${label}</p>`;
  }

  function isHostNow() {
    const room = ctx.view();
    return !!room && room.host === ctx.me();
  }

  function progressText(g) {
    return `已猜中 ${(g.guessed || []).length} / ${g.guesser_total || 0} 人`;
  }

  function renderWordPanel(g) {
    if (g.phase === 'lobby') {
      const host = isHostNow();
      if (g.can_start) {
        $word.innerHTML = `<h3>开始游戏</h3>
          <p class="muted" style="font-size:13px;margin:0 0 8px">人齐了（至少 3 人），你是房主，可以开始了。</p>
          ${ruleRow(g, true)}
          ${roundsRow(g, true)}
          ${levelRow(g, true)}
          <button class="btn primary" data-start type="button" style="width:100%;margin-top:8px">开始你画我猜</button>`;
      } else {
        const onlineCount = (ctx.view()?.players || []).filter((p) => p.online).length;
        const hostName = ctx.nameOf(ctx.view()?.host || '');
        $word.innerHTML = `<h3>等待开始</h3>
          <p class="muted" style="font-size:13px;margin:0 0 8px">等待房主 ${esc(hostName)} 开始游戏。当前 ${onlineCount} 人在线，至少 3 人；把房间链接发给朋友吧。</p>
          ${host ? ruleRow(g, true) : ruleRow(g, false)}
          ${host ? roundsRow(g, true) : roundsRow(g, false)}
          ${host ? levelRow(g, true) : levelRow(g, false)}`;
      }
      return;
    }
    if (g.phase === 'choosing') {
      if (g.you_are_drawer && g.candidates) {
        $word.innerHTML = `<h3>选一个词来画</h3><div class="cand-list">${g.candidates
          .map((w, i) => `<button class="btn cand-btn" data-pick="${i}" type="button">${esc(w)}</button>`)
          .join('')}</div>`;
      } else {
        $word.innerHTML = `<h3>${g.you_are_drawer ? '选词' : '选词中'}</h3><p class="muted" style="font-size:13px;margin:0">等待 ${esc(ctx.nameOf(g.drawer))} 选词…</p>`;
      }
      return;
    }
    if (g.phase === 'drawing') {
      if (g.you_are_drawer) {
        $word.innerHTML = `<h3>你要画的词</h3><div class="word-reveal"><div class="w">${esc(g.word || '')}</div>
          <p class="muted" style="font-size:12px;margin:6px 0 0">不能写字、不能说出词。</p>
          <p class="progress-line">${progressText(g)}</p></div>`;
      } else if (g.word) {
        $word.innerHTML = `<h3>答案</h3><div class="word-reveal"><div class="w">${esc(g.word)}</div></div>`;
      } else {
        const n = g.word_len || 0;
        const first = g.hint_first_char || '';
        let mask;
        if (n > 0) mask = first + '＿'.repeat(Math.max(0, n - first.length));
        else mask = '？';
        let hint;
        if (g.you_guessed) hint = '<span style="color:var(--good)">你已猜中，等其他人</span>';
        else if (!g.you_are_player) hint = '本轮观战中，下一轮参与计分';
        else hint = '在下方输入你猜的词';
        const hintEnabled = g.hint_enabled !== false && n >= 3;
        const hintLine = !hintEnabled
          ? '<p class="muted" style="font-size:12px;margin:4px 0 0">两字词不提供首字提示</p>'
          : first
            ? `<p class="hint-line">提示：第一个字是「${esc(first)}」</p>`
            : '<p class="muted" style="font-size:12px;margin:4px 0 0">作画过半或猜错多次后会揭示第一个字</p>';
        $word.innerHTML = `<h3>猜词提示（${n} 个字）</h3><div class="word-reveal">
          <div class="w masked">${esc(mask)}</div>
          ${hintLine}
          <p class="progress-line">${progressText(g)}</p>
          <p class="muted" style="font-size:13px;margin:4px 0 0">${hint}</p>
        </div>`;
      }
      return;
    }
    if (g.phase === 'reveal') {
      const rows = (g.round_scores || [])
        .slice()
        .sort((a, b) => b.gained - a.gained)
        .map((r) => {
          let tag = '未猜中';
          if (r.is_drawer) tag = '画手';
          else if (r.guess_order) tag = `第 ${r.guess_order} 个猜中`;
          return `<div class="round-row"><span class="r-name">${esc(ctx.nameOf(r.player))}</span><span class="r-tag">${tag}</span><span class="r-gain${r.gained > 0 ? '' : ' zero'}">+${r.gained}</span></div>`;
        })
        .join('');
      $word.innerHTML = `<h3>本轮答案</h3>
        <div class="word-reveal"><div class="w">${esc(g.word || '')}</div></div>
        <h3 style="margin-top:10px">本轮得分明细</h3>
        <div class="round-detail">${rows || '<p class="muted">暂无</p>'}</div>
        <div style="margin-top:8px;display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn small" id="dg-replay" type="button">重播画作</button>
          <button class="btn small" id="dg-save" type="button">保存画作</button>
        </div>
        <p class="muted" style="font-size:12px;margin:8px 0 0">马上进入下一轮…</p>`;
      return;
    }
    // finished
    const rows = (g.ranking || [])
      .map((r, i) => `<div class="rank-row"><span class="r-no">${i + 1}</span><span class="r-name">${esc(ctx.nameOf(r.player))}</span><span class="r-score">${r.score}</span></div>`)
      .join('');
    const host = isHostNow();
    const btn = g.can_start ? `<button class="btn primary" data-start type="button" style="width:100%;margin-top:10px">再来一局</button>` : '';
    $word.innerHTML = `<h3>最终排名</h3>${rows || '<p class="muted">暂无数据</p>'}
      ${host ? ruleRow(g, true) : ruleRow(g, false)}
      ${host ? roundsRow(g, true) : roundsRow(g, false)}
      ${host ? levelRow(g, true) : levelRow(g, false)}
      <button class="btn small" id="dg-save" type="button" style="margin-top:8px;width:100%">保存画作</button>${btn}
      ${host ? '' : '<p class="muted" style="font-size:12px;margin:8px 0 0">等待房主开始新一局</p>'}`;
  }

  function renderScores(g) {
    const guessed = new Set(g.guessed || []);
    $scores.innerHTML = (g.scores || [])
      .slice()
      .sort((a, b) => b.score - a.score)
      .map((s) => {
        const cls = ['score-row'];
        if (s.player === g.drawer) cls.push('drawer');
        else if (guessed.has(s.player)) cls.push('done');
        return `<div class="${cls.join(' ')}"><span class="s-name">${esc(ctx.nameOf(s.player))}</span><span class="s-score">${s.score}</span></div>`;
      })
      .join('');
  }

  function renderFeed(g) {
    const items = g.guesses || [];
    if (!items.length) {
      $feed.innerHTML = `<span class="muted" style="font-size:12px">还没有人猜</span>`;
      return;
    }
    $feed.innerHTML = items
      .map((it) => {
        const name = esc(ctx.nameOf(it.player));
        if (it.correct) {
          const shown = it.text || (view && view.phase === 'reveal' && view.word ? view.word : '') || '猜中了！';
          return `<div class="guess-item ok"><span class="g-name">${name}</span>${esc(shown)}</div>`;
        }
        return `<div class="guess-item"><span class="g-name">${name}：</span>${esc(it.text || '')}</div>`;
      })
      .join('');
    $feed.scrollTop = $feed.scrollHeight;
  }

  function renderLastArt(g) {
    const show = !!lastArt && ['choosing', 'drawing', 'finished'].includes(g.phase);
    $lastPanel.hidden = !show;
    if (!show) {
      renderedLast = null;
      return;
    }
    if (renderedLast === lastArt) return;
    renderedLast = lastArt;
    paintAll($lastCtx, $lastCanvas.width, $lastCanvas.height, lastArt.strokes);
    $lastWord.textContent = lastArt.word ? `答案：${lastArt.word}` : '答案：—';
  }

  // ------------------------------------------------------------------ 更新入口
  function update(g) {
    const prevPhase = view && view.phase;
    const prevDrawer = view && view.drawer;
    const prevRound = view && view.round;
    view = g;
    const roundChanged = prevPhase !== g.phase || prevDrawer !== g.drawer || prevRound !== g.round;
    if (roundChanged) {
      stopReplay();
      if (g.phase !== 'drawing') {
        cur = null;
        paletteOpen = false;
      }
      // 新开一局（第 1 轮选词）或回到大厅：清掉上一局的留存画作
      if ((g.phase === 'choosing' && g.round <= 1) || g.phase === 'lobby') lastArt = null;
    }
    // 服务端仅在需要时下发完整笔画（加入 / 重连 / 换轮清空 / 回滚校准 / 主动 Sync）：
    // strokes_complete=true 时以快照为准；否则保留本地经 draw 增量同步过的画布。
    if (g.strokes_complete) {
      cur = null;
      strokes = (g.strokes || []).map(fromServer);
      redraw();
    }
    if (g.phase === 'reveal' && prevPhase !== 'reveal' && strokes.length > 0) {
      // 进入公布阶段时留存画作快照：供「重播画作」与下一轮「上一轮画作」缩略图使用
      lastArt = { strokes: strokes.map((s) => ({ ...s, points: s.points })), word: g.word || '' };
    }
    $wrap.classList.toggle('reveal', g.phase === 'reveal');
    renderBanner(g);
    renderTools();
    renderWordPanel(g);
    renderScores(g);
    renderFeed(g);
    renderLastArt(g);
  }

  flushTimer = setInterval(() => {
    if (cur) flushChunk(false);
  }, 60);
  tickTimer = setInterval(() => updateTimer(), 200);

  function destroy() {
    clearInterval(flushTimer);
    clearInterval(tickTimer);
    stopReplay();
    ro.disconnect();
    stage.innerHTML = '';
  }

  return { update, onDraw, destroy };
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
