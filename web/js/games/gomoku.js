// 五子棋棋盘渲染与交互。棋盘状态完全来自服务端视图（view.board），局部只保存悬停高亮。

const SIZE = 15;

const TOTAL_OPTS = [
  [0, '总限时 不限'],
  [300, '总限时 5 分钟'],
  [600, '总限时 10 分钟'],
  [900, '总限时 15 分钟'],
  [1800, '总限时 30 分钟'],
];
const MOVE_OPTS = [
  [0, '每步 不限'],
  [15, '每步 15 秒'],
  [30, '每步 30 秒'],
  [60, '每步 60 秒'],
];

function limitLabel(secs) {
  if (!secs) return '不限';
  if (secs >= 120 && secs % 60 === 0) return `${secs / 60} 分钟`;
  return `${secs} 秒`;
}

function fmtClock(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const sec = total % 60;
  return `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

export function createGomoku(stage, ctx) {
  stage.innerHTML = `
    <div class="gomoku-wrap">
      <div class="gomoku-status" id="gm-status"></div>
      <div class="board-box" id="gm-box"><canvas id="gm-canvas"></canvas></div>
      <div id="gm-actions"></div>
      <div class="gm-settings" id="gm-settings"></div>
    </div>`;

  const box = stage.querySelector('#gm-box');
  const canvas = stage.querySelector('#gm-canvas');
  const statusEl = stage.querySelector('#gm-status');
  const actionsEl = stage.querySelector('#gm-actions');
  const settingsEl = stage.querySelector('#gm-settings');
  const g = canvas.getContext('2d');

  let view = null;
  let hover = null; // {r, c}
  let pauseRemain = null; // 悔棋暂停期间冻结显示的剩余毫秒 {total, move}
  let dpr = window.devicePixelRatio || 1;
  let size = 0;

  const ro = new ResizeObserver(() => {
    resize();
    draw();
  });
  ro.observe(box);

  function resize() {
    const rect = box.getBoundingClientRect();
    const s = Math.max(120, Math.floor(rect.width));
    if (s === size) return;
    size = s;
    dpr = window.devicePixelRatio || 1;
    canvas.width = Math.floor(size * dpr);
    canvas.height = Math.floor(size * dpr);
  }

  function cellPos(r, c) {
    const cell = size / SIZE;
    return [cell * (c + 0.5), cell * (r + 0.5)];
  }

  function drawStone(r, c, stone, alpha = 1) {
    const cell = size / SIZE;
    const [x, y] = cellPos(r, c);
    const rad = cell * 0.42;
    g.save();
    g.globalAlpha = alpha;
    g.beginPath();
    g.arc(x + rad * 0.1, y + rad * 0.16, rad, 0, Math.PI * 2);
    g.fillStyle = 'rgba(0,0,0,.22)';
    g.fill();
    const grad = g.createRadialGradient(x - rad * 0.35, y - rad * 0.35, rad * 0.1, x, y, rad);
    if (stone === 1) {
      grad.addColorStop(0, '#7a7a7a');
      grad.addColorStop(0.45, '#1d1d1d');
      grad.addColorStop(1, '#050505');
    } else {
      grad.addColorStop(0, '#ffffff');
      grad.addColorStop(0.6, '#efefef');
      grad.addColorStop(1, '#c2c2c2');
    }
    g.beginPath();
    g.arc(x, y, rad, 0, Math.PI * 2);
    g.fillStyle = grad;
    g.fill();
    g.lineWidth = 1;
    g.strokeStyle = stone === 1 ? 'rgba(0,0,0,.8)' : 'rgba(140,140,140,.8)';
    g.stroke();
    g.restore();
  }

  function draw() {
    if (!view) return;
    resize();
    const s = size;
    const cell = s / SIZE;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, s, s);

    // 棋盘底色
    g.fillStyle = '#d9b77f';
    g.beginPath();
    g.roundRect(0, 0, s, s, Math.min(12, s * 0.02));
    g.fill();

    // 网格
    g.strokeStyle = 'rgba(70, 48, 20, .75)';
    g.lineWidth = Math.max(0.6, s / 750);
    for (let i = 0; i < SIZE; i++) {
      const p = cell * (i + 0.5);
      g.beginPath();
      g.moveTo(cell * 0.5, p);
      g.lineTo(s - cell * 0.5, p);
      g.stroke();
      g.beginPath();
      g.moveTo(p, cell * 0.5);
      g.lineTo(p, s - cell * 0.5);
      g.stroke();
    }
    // 星位
    g.fillStyle = 'rgba(70, 48, 20, .85)';
    for (const [r, c] of [[3, 3], [3, 11], [11, 3], [11, 11], [7, 7]]) {
      const [x, y] = cellPos(r, c);
      g.beginPath();
      g.arc(x, y, Math.max(1.6, cell * 0.09), 0, Math.PI * 2);
      g.fill();
    }

    // 棋子
    for (let i = 0; i < view.board.length; i++) {
      const v = view.board[i];
      if (v) drawStone(Math.floor(i / SIZE), i % SIZE, v);
    }

    // 最后一手
    if (view.last_move !== null && view.last_move !== undefined) {
      const i = view.last_move;
      const [x, y] = cellPos(Math.floor(i / SIZE), i % SIZE);
      g.beginPath();
      g.arc(x, y, cell * 0.14, 0, Math.PI * 2);
      g.fillStyle = '#ef4444';
      g.fill();
    }

    // 获胜连线
    if (view.phase && typeof view.phase === 'object' && view.phase.won) {
      const line = view.phase.won.line || [];
      for (const i of line) {
        const [x, y] = cellPos(Math.floor(i / SIZE), i % SIZE);
        g.beginPath();
        g.arc(x, y, cell * 0.46, 0, Math.PI * 2);
        g.lineWidth = Math.max(2, cell * 0.08);
        g.strokeStyle = '#ef4444';
        g.stroke();
      }
    }

    // 悬停预览
    if (hover && view.can_place && view.board[hover.r * SIZE + hover.c] === 0) {
      drawStone(hover.r, hover.c, view.your_stone, 0.35);
    }
  }

  function hit(ev) {
    const rect = canvas.getBoundingClientRect();
    const cell = rect.width / SIZE;
    const x = ev.clientX - rect.left;
    const y = ev.clientY - rect.top;
    const c = Math.round(x / cell - 0.5);
    const r = Math.round(y / cell - 0.5);
    if (r < 0 || r >= SIZE || c < 0 || c >= SIZE) return null;
    const ix = (c + 0.5) * cell;
    const iy = (r + 0.5) * cell;
    if (Math.hypot(x - ix, y - iy) > cell * 0.55) return null;
    return { r, c };
  }

  canvas.addEventListener('pointermove', (ev) => {
    if (!view || !view.can_place) {
      hover = null;
      return;
    }
    const p = hit(ev);
    if ((p?.r ?? -1) !== (hover?.r ?? -1) || (p?.c ?? -1) !== (hover?.c ?? -1)) {
      hover = p;
      draw();
    }
  });
  canvas.addEventListener('pointerleave', () => {
    if (hover) {
      hover = null;
      draw();
    }
  });
  canvas.addEventListener('pointerdown', (ev) => {
    if (!view) return;
    if (!view.can_place) {
      if (view.phase === 'playing') {
        if (view.your_stone === 0) ctx.toast('观战中，不能落子');
        else if (view.undo_request) ctx.toast('请先处理悔棋请求');
        else ctx.toast('还没轮到你');
      }
      return;
    }
    const p = hit(ev);
    if (!p) return;
    if (view.board[p.r * SIZE + p.c] !== 0) {
      ctx.toast('这里已经有棋子了');
      return;
    }
    hover = null;
    ctx.send({ type: 'action', action: { type: 'place', r: p.r, c: p.c } });
  });

  actionsEl.addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-act]');
    if (!btn || !view) return;
    const act = btn.dataset.act;
    if (act === 'resign') {
      if (confirm('确定要认输吗？')) ctx.send({ type: 'action', action: { type: 'resign' } });
    } else if (act === 'undo_request') {
      ctx.send({ type: 'action', action: { type: 'undo_request' } });
    } else if (act === 'undo_yes') {
      ctx.send({ type: 'action', action: { type: 'undo_answer', accept: true } });
    } else if (act === 'undo_no') {
      ctx.send({ type: 'action', action: { type: 'undo_answer', accept: false } });
    } else if (act === 'rematch') {
      ctx.send({ type: 'action', action: { type: 'rematch' } });
    } else if (act === 'start') {
      ctx.send({ type: 'action', action: { type: 'start' } });
    }
  });

  function renderStatus(v) {
    const meId = ctx.me();
    const name = (id) => ctx.nameOf(id);
    let html = '';
    if (v.phase === 'waiting' && ctx.view()?.readiness?.enforced && (ctx.view()?.players?.length || 0) >= 2) {
      html = `<span class="turn-pill">等待双方准备，准备完成自动开局</span>`
        + `<span class="turn-pill muted">总限时 ${limitLabel(v.total_secs)} / 每步 ${limitLabel(v.move_secs)}</span>`;
    } else if (v.phase === 'waiting' && v.manual_start && (ctx.view()?.players?.length || 0) >= 2) {
      html = '<span class="turn-pill">等待房主开始游戏</span>'
        + '<span class="turn-pill muted">总限时 ' + limitLabel(v.total_secs) + ' · 每步 ' + limitLabel(v.move_secs) + '</span>';
    } else if (v.phase === 'waiting') {
      html = `<span class="turn-pill">等待另一位玩家加入（把链接发给朋友）</span>`
        + `<span class="turn-pill muted">总限时 ${limitLabel(v.total_secs)} · 每步 ${limitLabel(v.move_secs)}</span>`;
    } else if (v.phase === 'playing') {
      const isBlackTurn = v.turn === 1;
      const dot = `<span class="stone-dot ${isBlackTurn ? 'black' : 'white'}"></span>`;
      if (v.your_stone === 0) {
        html = `<span class="turn-pill">${dot} 轮到${isBlackTurn ? '黑棋' : '白棋'}（${esc(name(v.black))} / ${esc(name(v.white))}）</span><span class="turn-pill">观战中</span>`;
      } else if (v.turn === v.your_stone) {
        html = `<span class="turn-pill">${dot} 轮到你了，你执${v.your_stone === 1 ? '黑' : '白'}棋</span>`;
      } else {
        html = `<span class="turn-pill">${dot} 等待对手落子（你执${v.your_stone === 1 ? '黑' : '白'}棋）</span>`;
      }
      html += clocksHtml(v);
    } else {
      const won = v.phase && typeof v.phase === 'object' ? v.phase.won : null;
      let title;
      if (won) {
        if (won.winner === meId) title = '你赢了！';
        else if (v.your_stone === 0) title = `${esc(name(won.winner))} 获胜`;
        else title = '你输了';
      } else {
        title = '和棋';
      }
      const detail = v.result_text ? ` · ${esc(v.result_text)}` : '';
      html = `<div class="result-banner"><strong>${title}</strong><span class="muted">${detail}</span></div>`;
    }
    statusEl.innerHTML = html;
  }

  function clocksHtml(v) {
    let html = '';
    if (v.total_deadline_ms > 0) {
      const frozen = v.time_paused && pauseRemain && pauseRemain.total !== null ? fmtClock(pauseRemain.total) : '--:--';
      html += `<span class="gm-clock" data-clock="total"><span class="k">总限时</span><span class="v">${frozen}</span></span>`;
    }
    if (v.move_deadline_ms > 0) {
      const frozen = v.time_paused && pauseRemain && pauseRemain.move !== null ? fmtClock(pauseRemain.move) : '--:--';
      const label = v.turn === v.your_stone && v.your_stone !== 0 ? '你的本步' : '本步';
      html += `<span class="gm-clock" data-clock="move"><span class="k">${label}</span><span class="v">${frozen}</span></span>`;
    }
    if (v.time_paused) html += `<span class="turn-pill muted">悔棋等待中，计时暂停</span>`;
    return html;
  }

  function updateClocks() {
    if (!view || view.phase !== 'playing') return;
    const now = ctx.serverNow();
    for (const [key, deadline] of [['total', view.total_deadline_ms], ['move', view.move_deadline_ms]]) {
      if (!deadline) continue;
      const el = statusEl.querySelector(`[data-clock="${key}"]`);
      if (!el) continue;
      const vEl = el.querySelector('.v');
      let remain;
      if (view.time_paused) {
        remain = pauseRemain && pauseRemain[key] !== null ? pauseRemain[key] : 0;
      } else {
        remain = Math.max(0, deadline - now);
      }
      if (vEl) vEl.textContent = fmtClock(remain);
      el.classList.toggle('low', remain <= 10000);
    }
  }

  function renderSettings(v) {
    const isHost = ctx.view()?.host === ctx.me();
    const ended = typeof v.phase === 'object' || v.phase === 'draw';
    const editable = isHost && (v.phase === 'waiting' || ended);
    if (!editable) {
      settingsEl.innerHTML = '';
      return;
    }
    const opts = (list, cur, label) => {
      const arr = list.some(([val]) => val === cur) ? list : [...list, [cur, `${label} ${cur} 秒`]];
      return arr
        .map(([val, text]) => `<option value="${val}"${val === cur ? ' selected' : ''}>${text}</option>`)
        .join('');
    };
    settingsEl.innerHTML = `<span class="muted">限时设置（房主）</span>
      <select id="gm-set-total" aria-label="总限时">${opts(TOTAL_OPTS, v.total_secs, '总限时')}</select>
      <select id="gm-set-move" aria-label="每步限时">${opts(MOVE_OPTS, v.move_secs, '每步')}</select>`;
  }

  settingsEl.addEventListener('change', (ev) => {
    const t = ev.target;
    if (!t || !t.id || !t.id.startsWith('gm-set-') || !view) return;
    const totalEl = settingsEl.querySelector('#gm-set-total');
    const moveEl = settingsEl.querySelector('#gm-set-move');
    const total = Number(totalEl ? totalEl.value : view.total_secs);
    const move = Number(moveEl ? moveEl.value : view.move_secs);
    ctx.send({ type: 'action', action: { type: 'set_time_control', total_secs: total, move_secs: move } });
  });

  function renderActions(v) {
    const ended = (typeof v.phase === 'object' && v.phase !== null) || v.phase === 'draw';
    if (v.phase === 'playing' && v.your_stone !== 0) {
      if (v.undo_request) {
        if (v.undo_request === ctx.me()) {
          actionsEl.innerHTML = `<span class="turn-pill">已申请悔棋，等待对手回应…</span><button class="btn small" data-act="undo_no" type="button">取消</button>`;
        } else {
          actionsEl.innerHTML = `<span class="turn-pill">对手申请悔棋，是否同意？</span><button class="btn small primary" data-act="undo_yes" type="button">同意</button><button class="btn small" data-act="undo_no" type="button">拒绝</button>`;
        }
      } else {
        const stones = v.board.reduce((a, x) => a + (x ? 1 : 0), 0);
        const canUndo = v.turn === v.your_stone && stones >= 2;
        actionsEl.innerHTML = `<button class="btn small" data-act="resign" type="button">认输</button><button class="btn small" data-act="undo_request" type="button" ${canUndo ? '' : 'disabled'} title="撤回最近两手，需要对手同意；只能在自己的回合申请">悔棋</button>`;
      }
    } else if (v.phase === 'waiting' && v.manual_start && !ctx.view()?.readiness?.enforced
        && ctx.view()?.host === ctx.me() && (ctx.view()?.players?.length || 0) >= 2) {
      actionsEl.innerHTML = '<button class="btn primary" data-act="start" type="button">开始游戏</button>';
    } else if (ended && v.your_stone !== 0) {
      const asked = (v.rematch || []).includes(ctx.me());
      actionsEl.innerHTML = asked
        ? `<span class="turn-pill">已请求再来一局，等待对手…</span>`
        : `<button class="btn primary" data-act="rematch" type="button">再来一局</button>`;
    } else {
      actionsEl.innerHTML = '';
    }
  }

  function update(v) {
    view = v;
    if (v.time_paused) {
      if (!pauseRemain) {
        pauseRemain = {
          total: v.total_deadline_ms ? Math.max(0, v.total_deadline_ms - ctx.serverNow()) : null,
          move: v.move_deadline_ms ? Math.max(0, v.move_deadline_ms - ctx.serverNow()) : null,
        };
      }
    } else {
      pauseRemain = null;
    }
    renderStatus(v);
    renderActions(v);
    renderSettings(v);
    resize();
    draw();
    updateClocks();
  }

  const clockTimer = setInterval(updateClocks, 200);

  function destroy() {
    clearInterval(clockTimer);
    ro.disconnect();
    stage.innerHTML = '';
  }

  return { update, destroy };
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
