// 谁是卧底：词卡、轮流描述、投票淘汰、上轮投票与身份揭晓。
// 只渲染服务端下发的裁剪视图（UndercoverView）：自己的词/身份、当前发言者、公开票型与最近投票结果。

const DESCRIBE_MS = 25000;
const VOTE_MS = 25000;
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
      <div class="uc-grid">
        <div class="uc-left">
          <div class="panel" id="uc-word"></div>
          <div class="panel" id="uc-play"></div>
        </div>
        <div class="uc-right">
          <div class="panel"><h3>场上玩家</h3><div id="uc-roster"></div></div>
          <div class="panel" id="uc-last-panel" hidden><h3>最近投票</h3><div id="uc-last"></div></div>
        </div>
      </div>
    </div>`;

  const $root = stage.querySelector('#uc-root');
  const $round = stage.querySelector('#uc-round');
  const $phase = stage.querySelector('#uc-phase');
  const $fill = stage.querySelector('#uc-timer-fill');
  const $time = stage.querySelector('#uc-timer-text');
  const $word = stage.querySelector('#uc-word');
  const $play = stage.querySelector('#uc-play');
  const $roster = stage.querySelector('#uc-roster');
  const $lastPanel = stage.querySelector('#uc-last-panel');
  const $last = stage.querySelector('#uc-last');

  let view = null;

  $root.addEventListener('click', (ev) => {
    const start = ev.target.closest('[data-uc-start]');
    if (start) {
      ctx.send({ type: 'action', action: { type: 'start' } });
      return;
    }
    const vote = ev.target.closest('[data-vote]');
    if (vote && !vote.disabled) {
      ctx.send({ type: 'action', action: { type: 'vote', target: vote.dataset.vote } });
    }
  });

  function updateTimer() {
    if (!view) return;
    const g = view;
    const active = (g.phase === 'describe' || g.phase === 'voting') && g.deadline_ms > 0;
    if (!active) {
      $fill.style.width = '0%';
      $time.textContent = '';
      return;
    }
    const remain = Math.max(0, g.deadline_ms - ctx.serverNow());
    $time.textContent = `${Math.ceil(remain / 1000)}s`;
    const total = g.phase === 'describe' ? DESCRIBE_MS : VOTE_MS;
    $fill.style.width = Math.max(0, Math.min(100, (remain / total) * 100)) + '%';
    $fill.classList.toggle('low', remain <= 8000);
  }

  function renderBanner(g) {
    $round.textContent = g.round > 0 ? `第 ${g.round} 轮` : '';
    let phaseText = '';
    if (g.phase === 'lobby') phaseText = '等待开始';
    else if (g.phase === 'describe') {
      phaseText = g.speaker === ctx.me() ? '轮到你描述' : `${ctx.nameOf(g.speaker)} 描述中`;
    } else if (g.phase === 'voting') phaseText = '投票阶段';
    else if (g.phase === 'finished') phaseText = '本局结束';
    $phase.textContent = phaseText;
    updateTimer();
  }

  function renderWord(g) {
    if (g.phase === 'lobby') {
      $word.innerHTML = `<h3>玩法</h3>
        <p class="uc-rule">平民拿到同一个词，卧底拿到一个相近的词。存活玩家按顺序用一句话描述自己的词（不能直接说出词），然后投票淘汰最可疑的人。</p>
        <p class="uc-rule" style="margin-top:6px">卧底全部出局 → 平民胜；卧底人数不少于平民 → 卧底胜。</p>`;
      return;
    }
    if (!g.you_are_player) {
      $word.innerHTML = `<h3>你的身份</h3>
        <div class="uc-word-box spectator"><div class="uc-big">观战中</div>
        <p class="muted uc-note">本局中途加入，下一局开始就能参战</p></div>`;
      return;
    }
    const role = g.your_role
      ? `<span class="uc-role ${g.your_role}">${ROLE_LABEL[g.your_role] || g.your_role}</span>`
      : '';
    const note = g.your_role
      ? '身份已公开。'
      : '平民和卧底拿到的词很接近：描述时别直接说出词，也别暴露得太明显。';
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

  function renderPlay(g) {
    const room = ctx.view();
    const isHost = room && room.host === ctx.me();
    const seats = room?.players?.length || 0;

    if (g.phase === 'lobby') {
      $play.innerHTML = `<h3>准备开始</h3>
        <ul class="uc-rules">
          <li>4–8 人：4–5 人 1 名卧底，6–8 人 2 名卧底（当前 ${seats} 人 → ${g.undercover_count} 名卧底）。</li>
          <li>描述阶段：存活玩家轮流用一句话描述自己的词，每人 ${DESCRIBE_MS / 1000} 秒；不能直接说出词。</li>
          <li>投票阶段：每人 1 票投给最可疑的人（不能投自己，可改票）；得票最多者出局并公开身份，平票则无人出局。</li>
          <li>卧底全部出局 → 平民阵营胜；卧底人数 ≥ 平民人数 → 卧底阵营胜。</li>
        </ul>
        ${isHost
          ? g.can_start
            ? `<button class="btn primary" data-uc-start type="button" style="width:100%;margin-top:10px">开始游戏</button>`
            : `<p class="muted uc-note">至少 4 人才能开始（当前 ${seats} 人），把房间链接发给朋友吧。</p>`
          : `<p class="muted uc-note">人齐后由房主开始游戏（至少 4 人）。</p>`}`;
      return;
    }

    if (g.phase === 'describe') {
      const idx = g.alive.indexOf(g.speaker);
      const doneCount = idx < 0 ? 0 : idx;
      if (g.you_are_player && g.you_alive) {
        const mine = g.speaker === ctx.me();
        $play.innerHTML = `<h3>描述阶段</h3>
          <div class="uc-turn ${mine ? 'mine' : ''}">
            ${mine
              ? `轮到你描述！在右侧输入框发一句话描述你的词（${DESCRIBE_MS / 1000} 秒内）`
              : `等待 <b>${esc(ctx.nameOf(g.speaker))}</b> 描述…`}
          </div>
          <div class="uc-progress muted">已描述 ${doneCount} / ${g.alive.length}</div>`;
      } else {
        const why = g.you_are_player ? '你已出局，观战中' : '观战中';
        $play.innerHTML = `<h3>描述阶段</h3>
          <div class="uc-turn">${why} · 等待 <b>${esc(ctx.nameOf(g.speaker))}</b> 描述…</div>
          <div class="uc-progress muted">已描述 ${doneCount} / ${g.alive.length}</div>`;
      }
      return;
    }

    if (g.phase === 'voting') {
      const votes = g.votes || [];
      const counts = new Map();
      for (const v of votes) counts.set(v.target, (counts.get(v.target) || 0) + 1);
      const myVote = votes.find((v) => v.voter === ctx.me())?.target || '';
      const canVote = g.you_are_player && g.you_alive;
      const rows = g.alive
        .map((pid) => {
          const isMe = pid === ctx.me();
          const picked = myVote === pid;
          const cnt = counts.get(pid) || 0;
          return `<button class="uc-vote${picked ? ' picked' : ''}" data-vote="${esc(pid)}" type="button" ${canVote && !isMe ? '' : 'disabled'}>
            <span class="uc-vote-name">${esc(ctx.nameOf(pid))}${isMe ? '（你）' : ''}</span>
            <span class="uc-vote-cnt">${cnt} 票</span>
            ${picked ? '<span class="uc-vote-mark">已投</span>' : ''}
          </button>`;
        })
        .join('');
      $play.innerHTML = `<h3>投票阶段</h3>
        <p class="muted uc-note">${canVote
          ? '投给你认为是卧底的人（不能投自己，可改票）；全部投完或倒计时结束自动计票。'
          : '你已出局或观战，不能投票；等待存活玩家投票。'}</p>
        <div class="uc-votes">${rows || '<p class="muted">场上无人</p>'}</div>
        <div class="uc-progress muted">已投 ${votes.length} / ${g.alive.length}</div>`;
      return;
    }

    // finished
    const win = TEAM_LABEL[g.winner] || '本局结束';
    const roles = (g.roles || [])
      .map((r) => `<div class="uc-role-row ${r.role}">
        <span class="uc-role-name">${esc(ctx.nameOf(r.player))}</span>
        <span class="uc-role-tag">${ROLE_LABEL[r.role] || r.role}</span>
        <span class="uc-role-state">${r.alive ? '存活' : '出局'}</span>
      </div>`)
      .join('');
    let tail;
    if (g.can_start) {
      tail = `<button class="btn primary" data-uc-start type="button" style="width:100%;margin-top:12px">再来一局</button>`;
    } else if (g.phase === 'finished' && g.you_are_player) {
      tail = `<p class="muted uc-note" style="margin-top:10px">等待房主 ${esc(ctx.nameOf(room?.host))} 开始下一局</p>`;
    } else {
      tail = `<p class="muted uc-note" style="margin-top:10px">下一局开始后就能参战</p>`;
    }
    $play.innerHTML = `<h3>本局结束</h3>
      <div class="uc-winner ${g.winner || ''}">${esc(win)}</div>
      <p class="uc-reason">${esc(g.result_text || '')}</p>
      <h3 style="margin-top:12px">身份揭晓</h3>
      <div class="uc-roles">${roles || '<p class="muted">暂无</p>'}</div>
      ${tail}`;
  }

  function renderRoster(g) {
    const room = ctx.view();
    const players = room?.players || [];
    if (g.phase === 'lobby') {
      $roster.innerHTML = players
        .map((p) => `<div class="uc-prow">
          <span class="uc-pname">${esc(p.name)}</span>
          ${p.id === room.you ? '<span class="uc-mini me">你</span>' : ''}
          ${p.is_host ? '<span class="uc-mini host">房主</span>' : ''}
        </div>`)
        .join('') || '<p class="muted">暂无</p>';
      return;
    }
    const alive = new Set(g.alive || []);
    const described = new Set();
    if (g.phase === 'describe') {
      const idx = (g.alive || []).indexOf(g.speaker);
      if (idx > 0) for (const p of g.alive.slice(0, idx)) described.add(p);
    }
    const voted = new Map((g.votes || []).map((v) => [v.voter, v.target]));
    let html = (g.participants || [])
      .map((pid) => {
        const dead = !alive.has(pid);
        const tags = [];
        if (pid === ctx.me()) tags.push('<span class="uc-mini me">你</span>');
        if (g.phase === 'describe') {
          if (g.speaker === pid) tags.push('<span class="uc-mini turn">发言中</span>');
          else if (described.has(pid)) tags.push('<span class="uc-mini done">已描述</span>');
        }
        if (g.phase === 'voting' && !dead) {
          if (voted.has(pid)) tags.push('<span class="uc-mini done">已投</span>');
          else tags.push('<span class="uc-mini">未投</span>');
        }
        if (dead) tags.push('<span class="uc-mini out">出局</span>');
        if (g.phase === 'finished') {
          const r = (g.roles || []).find((x) => x.player === pid);
          if (r) tags.push(`<span class="uc-mini role ${r.role}">${ROLE_LABEL[r.role] || r.role}</span>`);
        }
        return `<div class="uc-prow${dead ? ' dead' : ''}${g.speaker === pid ? ' speaking' : ''}">
          <span class="uc-pname">${esc(ctx.nameOf(pid))}</span>${tags.join('')}
        </div>`;
      })
      .join('');
    // 观战者（本局中途加入、不在参赛名单里的房间玩家）
    const participants = new Set(g.participants || []);
    const spectators = players.filter((p) => !participants.has(p.id));
    if (spectators.length) {
      html += `<div class="uc-spec">观战：${spectators.map((p) => esc(p.name)).join('、')}</div>`;
    }
    $roster.innerHTML = html || '<p class="muted">暂无</p>';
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
      head = `第 ${lv.round} 轮：平票，无人淘汰`;
    } else {
      const role = lv.role ? `（${ROLE_LABEL[lv.role] || lv.role}）` : '';
      head = `第 ${lv.round} 轮：${esc(ctx.nameOf(lv.eliminated))} 被淘汰${role}`;
    }
    const cls = lv.tie ? 'tie' : lv.role === 'undercover' ? 'good' : 'bad';
    const rows = (lv.votes || [])
      .map((v) => `<div class="uc-vrow">${esc(ctx.nameOf(v.voter))} → ${esc(ctx.nameOf(v.target))}</div>`)
      .join('');
    $last.innerHTML = `<div class="uc-last-head ${cls}">${head}</div>
      <div class="uc-vote-list">${rows || '<div class="muted" style="font-size:12px">无人投票</div>'}</div>`;
  }

  function update(g) {
    view = g;
    renderBanner(g);
    renderWord(g);
    renderPlay(g);
    renderRoster(g);
    renderLast(g);
  }

  const timer = setInterval(updateTimer, 200);

  function destroy() {
    clearInterval(timer);
    stage.innerHTML = '';
  }

  return { update, destroy };
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
