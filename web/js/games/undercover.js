// 谁是卧底：词卡、看词、轮流描述、投票淘汰、本轮描述回顾、最近投票与身份揭晓。
// 只渲染服务端下发的裁剪视图（UndercoverView）：自己的词/身份、当前发言者、公开或自己的票、
// 本轮描述回顾、最近一次计票结果与各阶段倒计时。

const REVEAL_MS = 6000;
const DESCRIBE_MS = 25000;
const VOTE_MS = 25000;
const RUNOFF_MS = 15000;
const ROLE_LABEL = { civilian: '平民', undercover: '卧底' };
const TEAM_LABEL = { civilians: '平民阵营获胜', undercover: '卧底阵营获胜' };

export function createUndercover(stage, ctx) {
  stage.innerHTML = `
    <div class="uc" id="uc-root">
      <div class="uc-banner" id="uc-banner">
        <span class="uc-round" id="uc-round"></span>
        <span class="uc-phase" id="uc-phase"></span>
        <div class="timer-bar"><div class="timer-fill" id="uc-timer-fill"></div></div>
        <span class="timer-text" id="uc-timer-text"></span>
      </div>
      <div class="uc-stack">
        <div class="panel" id="uc-word"></div>
        <div class="panel" id="uc-play"></div>
        <div class="panel" id="uc-last-panel" hidden><h3>最近投票</h3><div id="uc-last"></div></div>
        <div class="panel" id="uc-replay-panel" hidden><h3>整局复盘</h3><div id="uc-replay"></div></div>
      </div>
    </div>`;

  const $root = stage.querySelector('#uc-root');
  const $round = stage.querySelector('#uc-round');
  const $phase = stage.querySelector('#uc-phase');
  const $fill = stage.querySelector('#uc-timer-fill');
  const $time = stage.querySelector('#uc-timer-text');
  const $word = stage.querySelector('#uc-word');
  const $play = stage.querySelector('#uc-play');
  const $lastPanel = stage.querySelector('#uc-last-panel');
  const $last = stage.querySelector('#uc-last');
  const $replayPanel = stage.querySelector('#uc-replay-panel');
  const $replay = stage.querySelector('#uc-replay');
  let replayKey = '';

  let view = null;
  let turnKey = '';
  let flashTimer = 0;
  let titleBeforeFlash = '';

  $root.addEventListener('click', (ev) => {
    const start = ev.target.closest('[data-uc-start]');
    if (start) {
      if (!start.disabled) ctx.send({ type: 'action', action: { type: 'start' } });
      return;
    }
    const vote = ev.target.closest('[data-vote]');
    if (vote && !vote.disabled) {
      ctx.send({ type: 'action', action: { type: 'vote', target: vote.dataset.vote } });
    }
  });
  $root.addEventListener('change', (ev) => {
    if (ev.target.id === 'uc-vote-mode') {
      ctx.send({ type: 'action', action: { type: 'set_undercover_rules', blind_vote: ev.target.value === 'blind' } });
    } else if (ev.target.id === 'uc-runoff-mode') {
      ctx.send({ type: 'action', action: { type: 'set_undercover_runoff', enabled: ev.target.value === 'on' } });
    }
  });

  function updateTimer() {
    if (!view) return;
    const g = view;
    const active =
      (g.phase === 'reveal' || g.phase === 'describe' || g.phase === 'voting') && g.deadline_ms > 0;
    if (!active) {
      $fill.style.width = '0%';
      $time.textContent = '';
      return;
    }
    const remain = Math.max(0, g.deadline_ms - ctx.serverNow());
    $time.textContent = `${Math.ceil(remain / 1000)}s`;
    const total = g.phase === 'reveal' ? REVEAL_MS : g.phase === 'describe' ? DESCRIBE_MS : g.runoff_candidates?.length ? RUNOFF_MS : VOTE_MS;
    $fill.style.width = Math.max(0, Math.min(100, (remain / total) * 100)) + '%';
    const lowAt = g.phase === 'reveal' ? 2000 : 8000;
    $fill.classList.toggle('low', remain <= lowAt);
  }

  function renderBanner(g) {
    $round.textContent = g.round > 0 ? `第 ${g.round} 轮` : '';
    let phaseText = '';
    if (g.phase === 'lobby') phaseText = '等待开始';
    else if (g.phase === 'reveal') phaseText = '看词阶段';
    else if (g.phase === 'describe') {
      phaseText = g.speaker === ctx.me() ? '轮到你描述' : `${ctx.nameOf(g.speaker)} 描述中`;
    } else if (g.phase === 'voting') phaseText = g.runoff_candidates?.length ? '平票加赛' : '投票阶段';
    else if (g.phase === 'finished') phaseText = '本局结束';
    $phase.textContent = phaseText;
    updateTimer();
  }

  function renderWord(g) {
    if (g.phase === 'lobby') {
      $word.hidden = true;
      return;
    }
    $word.hidden = false;
    if (!g.you_are_player) {
      $word.innerHTML = `<h3>你的身份</h3>
        <div class="uc-word-box spectator"><div class="uc-big">观战中</div>
        <p class="muted uc-note">本局中途加入，下一局开始就能参战</p></div>`;
      return;
    }
    const role = g.your_role
      ? `<span class="uc-role ${g.your_role}">${ROLE_LABEL[g.your_role] || g.your_role}</span>`
      : '';
    let note = '平民和卧底拿到的词很接近：描述时别直接说出词，也别暴露得太明显。';
    if (g.phase === 'reveal') note = '先记住你的词；看词结束后从当前玩家开始轮流描述。';
    else if (g.your_role) note = '身份已公开。';
    const out = g.you_are_player && !g.you_alive && g.phase !== 'finished'
      ? `<p class="uc-out">你已被淘汰，继续观战等待本局结束</p>`
      : '';
    $word.innerHTML = `<h3>你的词 ${role}</h3>
      <div class="uc-word-box">
        <div class="uc-big" id="uc-your-word">${esc(g.your_word || '—')}</div>
        <p class="muted uc-note">${note}</p>
        ${out}
      </div>`;
  }

  /** 本轮描述回顾：名字 + 说过的内容（描述阶段随提交累积，投票阶段用于投票前回顾）。 */
  function descriptionsHtml(g) {
    const list = g.round_descriptions || [];
    if (!list.length) return '';
    const items = list
      .map((d) => `<div class="uc-desc-item">
        <span class="uc-desc-name">${esc(ctx.nameOf(d.player))}</span>
        <span class="uc-desc-text">${esc(d.text)}</span>
      </div>`)
      .join('');
    return `<div class="uc-desc-block"><h3>本轮描述</h3><div class="uc-desc-list">${items}</div></div>`;
  }

  function ruleControls(g) {
    const modeText = g.blind_vote ? '盲投（全部投完再亮票）' : '公开实时票型';
    const modeRow = g.can_config
        ? `<div class="uc-rule-row">
            <label for="uc-vote-mode">投票方式</label>
            <select id="uc-vote-mode" aria-label="投票方式">
              <option value="public"${g.blind_vote ? '' : ' selected'}>公开实时票型（默认）</option>
              <option value="blind"${g.blind_vote ? ' selected' : ''}>盲投（全部投完再亮票）</option>
            </select>
          </div>`
        : `<p class="uc-rule"><b>投票方式：</b>${modeText}（由房主设置）</p>`;
    const runoffRow = typeof g.runoff_enabled !== 'boolean' ? '' : g.can_config
      ? '<div class="uc-rule-row"><label for="uc-runoff-mode">平票处理</label><select id="uc-runoff-mode" aria-label="平票处理">' +
        '<option value="off"' + (!g.runoff_enabled ? ' selected' : '') + '>无人淘汰（默认）</option>' +
        '<option value="on"' + (g.runoff_enabled ? ' selected' : '') + '>一次加赛（15 秒）</option></select></div>'
      : '<p class="uc-rule"><b>平票处理：</b>' + (g.runoff_enabled ? '一次加赛（15 秒）' : '无人淘汰') + '（由房主设置）</p>';
    return modeRow + runoffRow;
  }

  function renderPlay(g) {
    const room = ctx.view();
    const isHost = room && room.host === ctx.me();
    const seats = room?.players?.length || 0;
    const readies = room?.readiness;
    const needReady = !!(readies?.enforced && readies.open && !readies.all_ready);

    if (g.phase === 'lobby') {
      const startArea = isHost
        ? g.can_start
          ? `<button class="btn primary" data-uc-start type="button" style="width:100%;margin-top:10px">开始游戏</button>`
          : `<p class="muted uc-note">至少 4 人才能开始（当前 ${seats} 人），把房间链接发给朋友吧。</p>`
        : `<p class="muted uc-note">人齐后由房主开始游戏（至少 4 人）。</p>`;
      $play.innerHTML = `<h3>怎么玩</h3>
        <ul class="uc-rules">
          <li>4–8 人：4–5 人 1 名卧底，6–8 人 2 名卧底（当前 ${seats} 人 → ${g.undercover_count} 名卧底）。</li>
          <li>开局先看词 ${REVEAL_MS / 1000} 秒；随后存活玩家按顺序各用一句话描述自己的词（每人 ${DESCRIBE_MS / 1000} 秒，不能直接说出词）。</li>
          <li>投票：每人 1 票，不能投自己，可改票；全部投完或 ${VOTE_MS / 1000} 秒到计票；最高票出局并公开身份；平票时按房主选择处理。</li>
          <li>卧底全部出局 → 平民阵营胜；卧底人数 ≥ 平民人数 → 卧底阵营胜。</li>
        </ul>
        ${ruleControls(g)}
        ${isHost && g.can_start && needReady ? '<p class="muted uc-note">等待所有参战玩家在线并准备就绪后开始。</p>' : ''}
        ${startArea}`;
      return;
    }

    if (g.phase === 'reveal') {
      const mine = g.you_are_player;
      $play.innerHTML = `<h3>看词阶段</h3>
        <div class="uc-turn${mine ? ' mine' : ''}">
          ${mine ? `记住你的词，马上开始描述（${REVEAL_MS / 1000} 秒后自动进入第 1 轮）` : `观战中 · 等待玩家看词（${REVEAL_MS / 1000} 秒）`}
        </div>`;
      return;
    }

    if (g.phase === 'describe') {
      const idx = g.alive.indexOf(g.speaker);
      const doneCount = idx < 0 ? 0 : idx;
      const mine = g.speaker === ctx.me();
      let turnHtml;
      if (g.you_are_player && g.you_alive) {
        turnHtml = mine
          ? `<div class="uc-turn mine">轮到你描述！在输入框发一句话描述自己的词（${DESCRIBE_MS / 1000} 秒内），别直接说出词。</div>`
          : `<div class="uc-turn">等待 <b>${esc(ctx.nameOf(g.speaker))}</b> 描述…</div>`;
      } else {
        const why = g.you_are_player ? '你已出局，观战中' : '观战中';
        turnHtml = `<div class="uc-turn">${why} · 等待 <b>${esc(ctx.nameOf(g.speaker))}</b> 描述…</div>`;
      }
      $play.innerHTML = `<h3>描述阶段</h3>
        ${turnHtml}
        ${descriptionsHtml(g)}
        <div class="uc-progress muted">已描述 ${doneCount} / ${g.alive.length}</div>`;
      return;
    }

    if (g.phase === 'voting') {
      const blind = !!g.blind_vote;
      const votes = g.votes || [];
      const counts = new Map();
      if (!blind) for (const v of votes) counts.set(v.target, (counts.get(v.target) || 0) + 1);
      const myVote = votes.find((v) => v.voter === ctx.me())?.target || '';
      const canVote = g.you_are_player && g.you_alive;
      const runoff = g.runoff_candidates || [];
      const isRunoff = runoff.length > 0;
      const rows = (isRunoff ? runoff : g.alive)
        .map((pid) => {
          const isMe = pid === ctx.me();
          const picked = myVote === pid;
          const cnt = blind ? '' : `<span class="uc-vote-cnt">${counts.get(pid) || 0} 票</span>`;
          return `<button class="uc-vote${picked ? ' picked' : ''}" data-vote="${esc(pid)}" type="button" ${canVote && !isMe ? '' : 'disabled'}>
            <span class="uc-vote-name">${esc(ctx.nameOf(pid))}${isMe ? '（你）' : ''}</span>
            ${cnt}
            ${picked ? '<span class="uc-vote-mark">已投</span>' : ''}
          </button>`;
        })
        .join('');
      const votedCount = typeof g.voted_count === 'number' ? g.voted_count : votes.length;
      const lead = blind
        ? '盲投中：看不到别人的选择，全部投完统一亮票；不能投自己，可改票。'
        : '投给你认为是卧底的人（不能投自己，可改票）；全部投完或倒计时结束自动计票。';
      const hint = canVote ? (isRunoff ? '加赛限时 15 秒，仅能投平票候选人；再次平票时无人淘汰。' + (blind ? ' 仍为盲投。' : '') : lead)
        : '你已出局或观战，不能投票；等待存活玩家投票。';
      $play.innerHTML = `<h3>${isRunoff ? '平票加赛' : '投票阶段'}</h3>
        <p class="muted uc-note">${hint}</p>
        ${descriptionsHtml(g)}
        <div class="uc-votes">${rows || '<p class="muted">场上无人</p>'}</div>
        <div class="uc-progress muted">已投 ${votedCount} / ${g.alive.length}${blind ? '（盲投）' : ''}</div>`;
      return;
    }

    // finished
    const win = TEAM_LABEL[g.winner] || '本局结束';
    const roles = (g.replay?.roles || g.roles || [])
      .map((r) => `<div class="uc-role-row ${r.role}">
        <span class="uc-role-name">${esc(ctx.nameOf(r.player))}</span>
        <span class="uc-role-tag">${ROLE_LABEL[r.role] || r.role}</span>
        <span class="uc-role-state">${r.left ? '已离场' : r.alive ? '存活' : '出局'}</span>
      </div>`)
      .join('');
    let tail;
    if (g.can_start) {
      tail = `<button class="btn primary" data-uc-start type="button" style="width:100%;margin-top:12px">再来一局</button>`;
    } else if (g.you_are_player) {
      tail = `<p class="muted uc-note" style="margin-top:10px">等待房主 ${esc(ctx.nameOf(room?.host))} 开始下一局</p>`;
    } else {
      tail = `<p class="muted uc-note" style="margin-top:10px">下一局开始后就能参战</p>`;
    }
    $play.innerHTML = `<h3>本局结束</h3>
      <div class="uc-winner ${g.winner || ''}">${esc(win)}</div>
      <p class="uc-reason">${esc(g.result_text || '')}</p>
      ${g.replay ? '<div class="uc-reveal-pair"><div><small>平民词</small><strong>' + esc(g.replay.civilian_word) + '</strong></div><div><small>卧底词</small><strong>' + esc(g.replay.undercover_word) + '</strong></div></div>' : ''}
      <h3 style="margin-top:12px">身份揭晓</h3>
      <div class="uc-roles">${roles || '<p class="muted">暂无</p>'}</div>
      ${ruleControls(g)}
      ${tail}`;
  }

  function renderLast(g) {
    const lv = g.last_vote;
    $lastPanel.hidden = !lv;
    if (!lv) {
      $last.innerHTML = '';
      return;
    }
    let head;
    if (lv.tie) {
      head = '第 ' + lv.round + ' 轮' + (lv.runoff ? '加赛' : '') + '：' + (lv.votes?.length ? '平票' : '无人投票') + (g.runoff_candidates?.length ? '，进入加赛' : '，无人淘汰');
    } else {
      const role = lv.role ? `（${ROLE_LABEL[lv.role] || lv.role}）` : '';
      head = `第 ${lv.round} 轮：${esc(ctx.nameOf(lv.eliminated))} 被淘汰${role}`;
    }
    if (lv.runoff && !lv.tie) head = head.replace('轮：', '轮加赛：');
    const cls = lv.tie ? 'tie' : lv.role === 'undercover' ? 'good' : 'bad';
    const rows = (lv.votes || [])
      .map((v) => `<div class="uc-vrow">${esc(ctx.nameOf(v.voter))} → ${esc(ctx.nameOf(v.target))}</div>`)
      .join('');
    $last.innerHTML = `<div class="uc-last-head ${cls}">${head}</div>
      <div class="uc-vote-list">${rows || '<div class="muted" style="font-size:12px">无人投票</div>'}</div>`;
  }

  function renderReplay(g) {
    const replay = g.phase === 'finished' ? g.replay : null;
    $replayPanel.hidden = !replay;
    if (!replay) {
      replayKey = '';
      $replay.innerHTML = '';
      return;
    }
    const key = JSON.stringify(replay);
    if (key === replayKey) return;
    replayKey = key;
    const rounds = replay.rounds || [];
    const describe = r => (r.descriptions || []).map(d =>
      '<div class="uc-desc-item"><span class="uc-desc-name">' + esc(ctx.nameOf(d.player)) + '</span><span class="uc-desc-text">' + esc(d.text) + '</span></div>').join('') +
      (r.skipped || []).map(pid => '<div class="muted">' + esc(ctx.nameOf(pid)) + ' · 超时跳过</div>').join('');
    const attempt = a => {
      const label = a.runoff ? '加赛票型' : '首轮票型';
      const result = a.eliminated ? esc(ctx.nameOf(a.eliminated)) + ' 出局（' + (ROLE_LABEL[a.role] || '未知') + '）'
        : (a.votes?.length ? '平票' : '无人投票');
      const rows = (a.votes || []).map(v => '<div class="uc-vrow">' + esc(ctx.nameOf(v.voter)) + ' → ' + esc(ctx.nameOf(v.target)) + '</div>').join('');
      return '<div class="uc-replay-attempt"><strong>' + label + ' · ' + result + '</strong><div class="uc-vote-list">' + (rows || '<span class="muted">无人投票</span>') + '</div></div>';
    };
    $replay.innerHTML = (replay.omitted_rounds ? '<p class="muted">本局过长，前 ' + replay.omitted_rounds + ' 轮已省略。</p>' : '') +
      rounds.map((r,i) => {
        const last = r.attempts?.at(-1);
        const summary = !r.completed ? '未完成' : last?.eliminated ? esc(ctx.nameOf(last.eliminated)) + ' 出局' : '无人淘汰';
        return '<details class="uc-replay-round"' + (i === rounds.length-1 ? ' open' : '') + '><summary>第 ' + r.round + ' 轮 <small>' + summary + '</small></summary>' +
          '<div class="uc-replay-detail"><strong>描述回顾</strong>' + (describe(r) || '<p class="muted">本轮暂无描述</p>') +
          (r.attempts || []).map(attempt).join('') + (!r.completed ? '<p class="muted">本轮因游戏提前结束，尚未完成计票。</p>' : '') + '</div></details>';
      }).join('');
  }

  function stopFlash() {
    if (!flashTimer) return;
    clearInterval(flashTimer);
    flashTimer = 0;
    document.title = titleBeforeFlash || document.title;
  }
  function startFlash() {
    if (flashTimer) return;
    titleBeforeFlash = document.title;
    let on = false;
    flashTimer = setInterval(() => {
      on = !on;
      document.title = on ? '轮到你描述 · 谁是卧底' : titleBeforeFlash;
    }, 900);
  }
  function onVisibility() {
    if (!document.hidden) stopFlash();
  }
  document.addEventListener('visibilitychange', onVisibility);

  /** 轮到自己描述：震动 + 桌面自动聚焦输入框 + 标签页在后台时闪烁标题。 */
  function alertMyTurn() {
    try {
      navigator.vibrate?.(120);
    } catch { /* ignore */ }
    const input = document.getElementById('chat-input');
    if (input && !input.disabled) {
      const fine = window.matchMedia?.('(hover: hover) and (pointer: fine)').matches;
      if (fine) {
        try { input.focus(); } catch { /* ignore */ }
      } else {
        try { input.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch { /* ignore */ }
      }
    }
    if (document.hidden) startFlash();
  }

  function update(g) {
    const myTurn = g.phase === 'describe' && g.speaker === ctx.me();
    const key = myTurn ? `d:${g.round}:${g.speaker}` : '';
    view = g;
    renderBanner(g);
    renderWord(g);
    renderPlay(g);
    renderLast(g);
    renderReplay(g);
    if (myTurn && key !== turnKey) alertMyTurn();
    if (!myTurn) stopFlash();
    turnKey = key;
  }

  const timer = setInterval(updateTimer, 200);

  function destroy() {
    clearInterval(timer);
    stopFlash();
    document.removeEventListener('visibilitychange', onVisibility);
    stage.innerHTML = '';
  }

  return { update, destroy };
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
