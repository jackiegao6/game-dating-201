// 端到端冒烟测试：对真实运行中的 party-server 跑一遍
//   五子棋：建房 → 加入 → 落子 → 断线 → 凭 token 重连恢复 → 五连判胜 → 再来一局换色
//   你画我猜：3 人开局 → 选词 → 画笔同步 → 猜错/猜中计分 → 公布答案
//   错误路径：不存在的房间码
// 用法：先启动服务端（默认 http://127.0.0.1:3000），再 `node scripts/smoke.mjs`
// 环境变量：BASE_URL 覆盖服务地址（默认 http://127.0.0.1:3000）

const BASE = process.env.BASE_URL || 'http://127.0.0.1:3000';
const WS_URL = BASE.replace(/^http/, 'ws') + '/ws';

let passed = 0;
function ok(cond, label) {
  if (cond) {
    passed++;
    console.log(`  PASS  ${label}`);
  } else {
    console.error(`  FAIL  ${label}`);
    throw new Error(`断言失败: ${label}`);
  }
}

class Client {
  constructor(tag) {
    this.tag = tag;
    this.msgs = [];
    this.waiters = [];
    this.ws = new WebSocket(WS_URL);
    this.opened = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve());
      this.ws.addEventListener('error', () => reject(new Error(`${tag}: ws error`)));
    });
    this.ws.addEventListener('message', (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      this.msgs.push(m);
      this.pump();
    });
    this.closed = new Promise((resolve) => this.ws.addEventListener('close', () => resolve()));
  }

  pump() {
    // 仅用最新消息判定：已经在队列里的旧消息不再参与匹配，避免被早期同型状态误命中
    const last = this.msgs[this.msgs.length - 1];
    if (!last) return;
    for (const w of [...this.waiters]) {
      let matched = false;
      try { matched = w.pred(last); } catch { matched = false; }
      if (matched) {
        clearTimeout(w.timer);
        this.waiters = this.waiters.filter((x) => x !== w);
        w.resolve(last);
      }
    }
  }

  waitFor(pred, label = '', timeout = 8000) {
    return new Promise((resolve, reject) => {
      const w = { pred, resolve, reject, label };
      const last = this.msgs[this.msgs.length - 1];
      if (last) {
        let matched = false;
        try { matched = pred(last); } catch { matched = false; }
        if (matched) { resolve(last); return; }
      }
      w.timer = setTimeout(() => {
        this.waiters = this.waiters.filter((x) => x !== w);
        reject(new Error(`${this.tag} 等待超时: ${label}`));
      }, timeout);
      this.waiters.push(w);
    });
  }

  send(obj) {
    this.ws.send(JSON.stringify(obj));
  }

  state() {
    for (let i = this.msgs.length - 1; i >= 0; i--) {
      if (this.msgs[i].type === 'room_state') return this.msgs[i].state;
    }
    return null;
  }

  waitState(pred, label, timeout) {
    return this.waitFor((m) => m.type === 'room_state' && pred(m.state), label, timeout);
  }

  /** 请求一份含完整笔画的全量快照（服务端只回给本人），返回该快照的 state。 */
  async syncState() {
    const mark = this.msgs.length;
    this.send({ type: 'sync' });
    const m = await this.waitFor(
      (msg) =>
        msg.type === 'room_state' &&
        msg.state.game &&
        msg.state.game.strokes_complete === true &&
        this.msgs.indexOf(msg) >= mark,
      `${this.tag} sync 完整快照`
    );
    return m.state;
  }

  async create(game, name) {
    this.send({ type: 'create', game, name });
    const w = await this.waitFor((m) => m.type === 'welcome', 'welcome(create)');
    this.room = w.room;
    this.playerId = w.player_id;
    this.token = w.token;
    return w;
  }

  async join(room, name, token = null) {
    this.send({ type: 'join', room, name, token });
    const w = await this.waitFor((m) => m.type === 'welcome', 'welcome(join)');
    this.room = w.room;
    this.playerId = w.player_id;
    this.token = w.token;
    return w;
  }

  action(action) {
    this.send({ type: 'action', action });
  }

  close() {
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 轮询客户端已收到的所有消息（用于乱序/多次到达的断言）。 */
async function until(fn, label, timeout = 4000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (fn()) return true;
    await sleep(25);
  }
  throw new Error(`until 超时: ${label}`);
}

async function testRoomsAndPassword() {
  console.log('\n== 房间发现：公开列表 / 快速加入 / 房间密码 ==');
  const hostA = new Client('R1');
  const hostB = new Client('R2');
  const guest = new Client('R3');
  await Promise.all([hostA.opened, hostB.opened, guest.opened]);

  // 一个公开的等待中五子棋房 + 一个带密码的你画我猜房
  const wa = await hostA.create('gomoku', '房主甲');
  const roomPub = wa.room;
  hostB.send({ type: 'create', game: 'draw_guess', name: '锁房主', password: 'p@ss' });
  const wb = await hostB.waitFor((m) => m.type === 'welcome', 'welcome(locked)');
  const roomLock = wb.room;
  await hostA.waitState((s) => s.game.phase === 'waiting', '公开房等待中');

  // 公开房间列表
  guest.send({ type: 'list_rooms' });
  const listMsg = await guest.waitFor((m) => m.type === 'room_list' && m.rooms.some((r) => r.room === roomPub), 'room_list');
  const list = listMsg.rooms;
  const pub = list.find((r) => r.room === roomPub);
  const lock = list.find((r) => r.room === roomLock);
  ok(!!pub && !!lock, '列表里能看到公开房与带锁房');
  ok(pub.game_kind === 'gomoku' && pub.locked === false && pub.players === 1 && pub.host === '房主甲', '公开房摘要正确');
  ok(pub.phase === 'waiting' && pub.max_players === 8, '摘要包含阶段与人数上限');
  ok(lock.locked === true && lock.game_kind === 'draw_guess' && lock.players === 1, '带锁房带 locked 标记');
  ok(!JSON.stringify(listMsg).includes('p@ss'), '列表不下发明文密码');

  // 带锁房间：不给密码 / 给错密码都被拒，给对密码才能进
  guest.send({ type: 'join', room: roomLock, name: '访客', token: null });
  await guest.waitFor((m) => m.type === 'error' && m.code === 'bad_password', '无密码进锁房被拒');
  guest.send({ type: 'join', room: roomLock, name: '访客', token: null, password: 'wrong' });
  await guest.waitFor(
    (m) => m.type === 'error' && m.code === 'bad_password' && guest.msgs.filter((x) => x.code === 'bad_password').length >= 2,
    '错误密码被拒'
  );
  guest.send({ type: 'join', room: roomLock, name: '访客', token: null, password: 'p@ss' });
  const wg = await guest.waitFor((m) => m.type === 'welcome', 'welcome(guest)');
  ok(wg.room === roomLock && wg.resumed === false, '正确密码进入带锁房');
  const gState = (await guest.waitState((s) => s.players.length === 2, '锁房两人')).state;
  ok(gState.players.some((p) => p.name === '访客'), '进入后出现在玩家列表');
  // 凭 token 恢复座位不需要密码
  guest.close();
  await guest.closed;
  const guest2 = new Client('R3b');
  await guest2.opened;
  const wr = await guest2.join(roomLock, '访客', wg.token);
  ok(wr.resumed === true && wr.room === roomLock, '带锁房凭 token 重连无需密码');

  // 快速加入：跳过带锁房，进入公开的等待中五子棋房
  const quick = new Client('R4');
  await quick.opened;
  quick.send({ type: 'quick_join', name: '快进客', game: 'gomoku' });
  const wq = await quick.waitFor((m) => m.type === 'welcome', 'welcome(quick)');
  ok(wq.room === roomPub, `快速加入进入了公开的等待中房间（${wq.room}）`);
  const qs = (await quick.waitState((s) => s.game.phase === 'playing' && s.players.length === 2, '快进后直接开局')).state;
  ok(qs.players.some((p) => p.name === '快进客'), '快速加入后落座并开局');

  hostA.close();
  hostB.close();
  quick.close();
  guest2.close();
}

async function testGomoku() {
  console.log('\n== 五子棋 ==');
  const a = new Client('A');
  const b = new Client('B');
  await Promise.all([a.opened, b.opened]);

  const wa = await a.create('gomoku', '阿明');
  ok(a.room.length === 6, `房间码 6 位: ${a.room}`);
  ok(wa.resumed === false && a.token.length >= 16, '创建者拿到 token');

  await a.waitState((s) => s.game.phase === 'waiting', 'A 看到等待状态');
  ok(a.state().game.your_stone === 1, '第一位玩家执黑（座位 0）');

  await b.join(a.room, '小美');
  await a.waitState((s) => s.game.phase === 'playing', 'A 看到对局开始');
  const sb = (await b.waitState((s) => s.players.length === 2, 'B 看到两人')).state;
  ok(sb.game.your_stone === 2, '第二位玩家执白');
  ok(sb.game.turn === 1 && sb.game.can_place === false, '开局轮到黑棋，白方不能落子');
  const sa = a.state();
  ok(sa.game.can_place === true && sa.game.board[7 * 15 + 7] === 0, '黑方可以落子，棋盘为空');

  // 悔棋（同意）：A 落 (3,3)、B 落 (4,4)，A 申请 → B 同意 → 撤回最近两手，仍轮到 A
  a.action({ type: 'place', r: 3, c: 3 });
  await b.waitState((s) => s.game.board[3 * 15 + 3] === 1, 'B 看到 A 落子 (3,3)');
  b.action({ type: 'place', r: 4, c: 4 });
  await a.waitState((s) => s.game.board[4 * 15 + 4] === 2, 'A 看到 B 落子 (4,4)');
  ok(a.state().game.can_place === true, '两手后轮到 A');
  a.action({ type: 'undo_request' });
  const pendA = (await a.waitState((s) => s.game.undo_request === a.playerId, 'A 看到悔棋请求待回应')).state;
  ok(pendA.game.can_place === false, '悔棋等待回应期间不能落子');
  await b.waitState((s) => s.game.undo_request === a.playerId, 'B 看到对手申请悔棋');
  ok(b.state().game.undo_request === a.playerId, '对手视图里有悔棋发起人');
  a.action({ type: 'place', r: 5, c: 5 });
  await a.waitFor((m) => m.type === 'error' && m.code === 'undo_pending', '悔棋待回应时落子被拒');
  ok(true, '等待回应期间落子返回 undo_pending');
  b.action({ type: 'undo_answer', accept: true });
  const undone = (await a.waitState(
    (s) => s.game.undo_request === null && s.game.board[3 * 15 + 3] === 0 && s.game.board[4 * 15 + 4] === 0,
    '悔棋生效，两手撤回'
  )).state;
  ok(undone.game.board.every((x) => x === 0), '同意悔棋后撤回最近两手');
  ok(undone.game.turn === 1 && undone.game.can_place === true, '悔棋后仍由申请方 A 落子');
  ok(undone.log.some((l) => l.text.includes('同意悔棋')), '日志记录同意悔棋');
  await b.waitState((s) => s.game.board[3 * 15 + 3] === 0 && s.game.undo_request === null, 'B 也看到悔棋生效');

  // 悔棋（拒绝）：A(3,3) B(4,4) 后 A 申请，B 拒绝 → 棋盘不变，轮到 A
  a.action({ type: 'place', r: 3, c: 3 });
  await b.waitState((s) => s.game.board[3 * 15 + 3] === 1, 'A 重新落子 (3,3)');
  b.action({ type: 'place', r: 4, c: 4 });
  await a.waitState((s) => s.game.board[4 * 15 + 4] === 2, 'B 重新落子 (4,4)');
  a.action({ type: 'undo_request' });
  await b.waitState((s) => s.game.undo_request === a.playerId, 'B 再次收到悔棋请求');
  b.action({ type: 'undo_answer', accept: false });
  const rejected = (await b.waitState((s) => s.game.undo_request === null && s.game.board[4 * 15 + 4] === 2, '悔棋被拒，棋盘不变')).state;
  ok(rejected.game.board[3 * 15 + 3] === 1 && rejected.game.board[4 * 15 + 4] === 2, '拒绝悔棋后棋盘不变');
  ok(rejected.game.can_place === false, '拒绝后仍轮到 A');
  ok(rejected.log.some((l) => l.text.includes('拒绝')), '日志记录拒绝悔棋');
  await a.waitState((s) => s.game.undo_request === null && s.game.board[4 * 15 + 4] === 2, 'A 看到悔棋被拒');

  // 落子：A(7,7) B(8,8) ... A 在 7 行连成 5 子
  const moves = [
    [a, 7, 7], [b, 8, 8],
    [a, 7, 8], [b, 8, 9],
    [a, 7, 9], [b, 8, 10],
    [a, 7, 10], [b, 8, 11],
  ];
  for (let i = 0; i < moves.length; i++) {
    const [c, r, col] = moves[i];
    const other = c === a ? b : a;
    c.action({ type: 'place', r, c: col });
    await c.waitState((s) => s.game.board[r * 15 + col] !== 0, `落子 (${r},${col}) 回显`);
    const so = (await other.waitState((s) => s.game.board[r * 15 + col] !== 0, `对手看到落子 (${r},${col})`)).state;
    ok(so.game.can_place === true, `落子 (${r},${col}) 后轮到对方`);
  }

  // 非法落子：B 现在不该走
  b.action({ type: 'place', r: 0, c: 0 });
  const err = await b.waitFor((m) => m.type === 'error' && m.code === 'not_your_turn', '拒绝越权落子');
  ok(!!err, '非本方回合落子被拒绝');

  // 断线重连：B 断开 → A 看到 B 离线 → B 用 token 重连 → 座位/棋盘保留
  const bToken = b.token;
  const bPid = b.playerId;
  b.close();
  await b.closed;
  await a.waitState((s) => s.players.some((p) => p.id === bPid && p.online === false), 'A 看到 B 离线');
  ok(true, '断线后房间标记离线');

  const b2 = new Client('B2');
  await b2.opened;
  const wr = await b2.join(a.room, '小美', bToken);
  ok(wr.resumed === true && wr.player_id === bPid, '凭 token 恢复原座位');
  const sb2 = (await b2.waitState((s) => s.game.your_stone === 2, 'B2 恢复视图')).state;
  ok(sb2.game.board[7 * 15 + 7] === 1 && sb2.game.board[8 * 15 + 8] === 2, '重连后棋盘状态完整');
  ok(sb2.players.find((p) => p.id === bPid).online === true, '重连后在线状态恢复');

  // 轮到 A（一直在等）落子，A 在 (7,11) 五连获胜
  a.action({ type: 'place', r: 7, c: 11 });
  const winA = await a.waitState((s) => typeof s.game.phase === 'object' && s.game.phase.won, 'A 五连获胜');
  ok(winA.state.game.phase.won.winner === a.playerId, '黑方五连判胜');
  ok(winA.state.game.phase.won.line.length === 5, '获胜连线返回 5 个坐标');
  const winB = (await b2.waitState((s) => typeof s.game.phase === 'object' && s.game.phase.won, 'B 也收到胜利')).state;
  ok(winB.game.result_text && winB.game.result_text.includes('五连'), '结果文案存在');

  // 再来一局：双方都点，换色重开
  b2.action({ type: 'rematch' });
  await a.waitState((s) => s.game.rematch.length === 1, '看到对手请求再来一局');
  a.action({ type: 'rematch' });
  const re = (await a.waitState((s) => s.game.phase === 'playing' && s.game.board.every((x) => x === 0), '重开新局')).state;
  ok(re.game.your_stone === 2 && re.game.turn === 1, '重开后黑白互换，黑先');
  const reB = (await b2.waitState((s) => s.game.phase === 'playing' && s.game.your_stone === 1, 'B2 变黑方')).state;
  ok(reB.game.your_stone === 1, '对手视角同步换色');

  // 聊天节流：同一连接 250ms 内连发两条，第二条被拒且不入日志；歇一下恢复
  a.send({ type: 'guess', text: '第一条聊天' });
  a.send({ type: 'guess', text: '第二条聊天' });
  await until(() => a.msgs.some((m) => m.type === 'error' && m.code === 'throttled'), '连发第二条被节流');
  await until(
    () => a.msgs.some((m) => m.type === 'room_state' && m.state.log.some((l) => l.text.includes('第一条聊天'))),
    '第一条进入日志'
  );
  ok(
    !a.msgs.some((m) => m.type === 'room_state' && m.state.log.some((l) => l.text.includes('第二条聊天'))),
    '被节流的消息不进入日志/广播'
  );
  await sleep(320);
  a.send({ type: 'guess', text: '第三条聊天' });
  await a.waitState((s) => s.log.some((l) => l.text.includes('第三条聊天')), '间隔足够后恢复');

  a.close();
  b2.close();
}

async function testDrawGuess() {
  console.log('\n== 你画我猜 ==');
  const host = new Client('Host');
  const p2 = new Client('P2');
  const p3 = new Client('P3');
  await Promise.all([host.opened, p2.opened, p3.opened]);

  await host.create('draw_guess', '房主');
  await p2.join(host.room, '同学甲');
  await p3.join(host.room, '同学乙');
  await host.waitState((s) => s.players.length === 3, '三人到齐');
  ok(host.state().game.phase === 'lobby' && host.state().game.can_start === true, '房主可以开始');
  ok(p2.state().game.can_start === false, '非房主不能开始');

  // 非房主开始被拒
  p2.action({ type: 'start' });
  await p2.waitFor((m) => m.type === 'error' && m.code === 'not_host', '非房主开局被拒');

  host.action({ type: 'start' });
  const choosing = (await host.waitState((s) => s.game.phase === 'choosing', '进入选词')).state;
  ok(choosing.game.drawer === host.playerId, '第一轮房主先画');
  ok(choosing.game.candidates && choosing.game.candidates.length === 3, '画手拿到 3 个候选词');
  await p2.waitState((s) => s.game.phase === 'choosing', 'P2 看到选词阶段');
  ok(p2.state().game.candidates === null, '猜者看不到候选词');

  // 非画手选词被拒
  p2.action({ type: 'pick_word', index: 0 });
  await p2.waitFor((m) => m.type === 'error' && m.code === 'not_drawer', '非画手选词被拒');

  host.action({ type: 'pick_word', index: 1 });
  const drawing = (await host.waitState((s) => s.game.phase === 'drawing', '进入作画')).state;
  const word = drawing.game.word;
  ok(typeof word === 'string' && word.length > 0, `画手能看到词: ${word}`);
  await p2.waitState((s) => s.game.phase === 'drawing', 'P2 看到作画阶段');
  const v2 = p2.state().game;
  ok(v2.word === null, '猜者视图不含答案词');
  ok(v2.word_len === [...word].length, '猜者只看到字数提示');
  ok(v2.you_are_drawer === false && v2.candidates === null, '猜者无候选/非画手');

  // 画笔同步
  p2.send({ type: 'draw', clear: false, stroke: { points: [[0.1, 0.2], [0.5, 0.6]], color: '#ff0000', width: 4 } });
  await sleep(120);
  ok(!p3.msgs.some((m) => m.type === 'draw'), '非画手的 draw 消息被忽略');

  host.send({ type: 'draw', clear: false, stroke: { points: [[0.1, 0.1], [0.5, 0.5]], color: '#ff0000', width: 5 } });
  const drawn = await p2.waitFor((m) => m.type === 'draw', 'P2 收到画笔增量');
  ok(drawn.event.stroke.points.length === 2 && drawn.event.stroke.color === '#ff0000', '画笔增量内容正确');

  // 画手不能猜
  host.send({ type: 'guess', text: word });
  await host.waitFor((m) => m.type === 'error' && m.code === 'drawer_cannot_guess', '画手猜词被拒');

  // 猜错
  p2.send({ type: 'guess', text: '肯定不对' });
  const wrong = (await p2.waitState((s) => s.game.guesses.some((g) => g.text === '肯定不对'), '猜错进记录')).state;
  ok(wrong.game.guesses.find((g) => g.text === '肯定不对').correct === false, '错误猜测记为不正确');

  // 第一个猜中：+100，画手 +30（与上一条间隔 > 250ms 节流窗口）
  await sleep(300);
  p2.send({ type: 'guess', text: word });
  const g1 = (await p2.waitState((s) => s.game.you_guessed === true, 'P2 猜中')).state;
  ok(g1.game.scores.find((s) => s.player === p2.playerId).score === 100, '首猜得 100 分');
  ok(g1.game.scores.find((s) => s.player === host.playerId).score === 30, '画手得 30 分');
  ok(g1.game.guesses.find((g) => g.correct).text === word, '猜中者可以看到答案原文');
  const g1p3 = (await p3.waitState((s) => s.game.you_guessed === false && s.game.scores.some((x) => x.score === 100), 'P3 看到别人猜中')).state;
  ok(g1p3.game.guesses.find((g) => g.correct).text === null, '未猜中者看不到猜中的词');
  ok(g1p3.game.word === null, '未猜中者仍看不到答案');

  // 第二个猜中：+80，画手再 +30，全部猜中 → Reveal
  p3.send({ type: 'guess', text: word });
  const rev = (await p3.waitState((s) => s.game.phase === 'reveal', '进入公布答案')).state;
  ok(rev.game.word === word, '公布阶段所有人可见答案');
  ok(rev.game.scores.find((s) => s.player === p3.playerId).score === 80, '第二猜得 80 分');
  ok(rev.game.scores.find((s) => s.player === host.playerId).score === 60, '画手两次被猜中共 60 分');

  // 5 秒后自动进入下一轮，画手换人
  const next = (await host.waitState((s) => s.game.phase === 'choosing' && s.game.round === 2, '自动进入第 2 轮', 8000)).state;
  ok(next.game.drawer === p2.playerId, '第 2 轮换下一位画手');

  host.close();
  p2.close();
  p3.close();
}

async function testDrawGuessExtras() {
  console.log('\n== 你画我猜：撤销一笔 / 宽松规则 / 首字提示 / 本轮得分明细 ==');
  const h = new Client('X1');
  const a = new Client('X2');
  const b = new Client('X3');
  await Promise.all([h.opened, a.opened, b.opened]);
  await h.create('draw_guess', '画手X');
  await a.join(h.room, '猜者甲');
  await b.join(h.room, '猜者乙');
  await h.waitState((s) => s.players.length === 3, '三人到齐');

  // 猜词规则：非房主不能改；房主开宽松规则
  a.action({ type: 'set_guess_mode', loose: true });
  await a.waitFor((m) => m.type === 'error' && m.code === 'not_host', '非房主改规则被拒');
  h.action({ type: 'set_guess_mode', loose: true });
  await h.waitState((s) => s.game.loose_matching === true, '房主开启宽松规则');
  await a.waitState((s) => s.game.loose_matching === true, '猜者看到宽松规则');
  ok(h.state().log.some((l) => l.text.includes('猜词规则')), '日志记录猜词规则变更');

  h.action({ type: 'start' });
  await h.waitState((s) => s.game.phase === 'choosing' && s.game.round === 1, '进入选词');
  h.action({ type: 'pick_word', index: 0 });
  const drawing = (await h.waitState((s) => s.game.phase === 'drawing', '进入作画')).state;
  const word = drawing.game.word;
  const wordLen = [...word].length;
  const hintEnabled = wordLen >= 3;
  ok(drawing.game.hint_enabled === hintEnabled, `首字提示开关与答案字数一致（${wordLen} 字 → ${hintEnabled}）`);
  const wrongCount = () => a.msgs.filter((m) => m.type === 'room_state').length;

  // 撤销一笔：画手发两笔（第一笔分两个分片 sid=1，第二笔 sid=2），再撤销
  const drawEvent = (stroke, extra = {}) => ({ type: 'draw', clear: false, undo: false, stroke, ...extra });
  h.send(drawEvent({ points: [[0.1, 0.1], [0.2, 0.2]], color: '#111111', width: 4, sid: 1 }));
  h.send(drawEvent({ points: [[0.2, 0.2], [0.3, 0.3]], color: '#111111', width: 4, sid: 1 }));
  h.send(drawEvent({ points: [[0.5, 0.5], [0.6, 0.6]], color: '#e11d48', width: 4, sid: 2 }));
  await until(() => a.msgs.filter((m) => m.type === 'draw' && m.event.stroke).length >= 3, '猜者收到 3 个笔画分片');
  const sids = a.msgs.filter((m) => m.type === 'draw' && m.event.stroke).map((m) => m.event.stroke.sid);
  ok(sids.join(',') === '1,1,2', `分片带 sid 传给猜者（${sids.join(',')}）`);

  h.send({ type: 'draw', clear: false, undo: true, stroke: null });
  await until(() => a.msgs.some((m) => m.type === 'draw' && m.event.undo), '猜者收到撤销事件');
  // 用一次错误猜测触发全量快照，检查服务端剩下的笔画
  a.send({ type: 'guess', text: '不会吧' });
  const st1 = (await a.waitState((s) => s.game.guesses.some((g) => g.text === '不会吧'), '错误猜测进入视图')).state;
  ok(st1.game.strokes.length === 0 && st1.game.strokes_complete === false, '常规快照不带笔画（strokes_complete=false）');
  const snap1 = await a.syncState();
  ok(snap1.game.strokes.length === 2 && snap1.game.strokes.every((s) => s.sid === 1), 'Sync 完整快照：撤销 sid=2 后只剩 sid=1 的两个分片');
  ok(st1.game.hint_first_char === null, '第一次猜错还没到提示阈值');
  ok(st1.game.guesser_total === 2 && st1.game.round_scores.length === 0, '作画阶段：猜者人数正确、得分明细为空');

  // 再撤一次：sid=1 的两个分片作为一笔一起消失
  h.send({ type: 'draw', clear: false, undo: true, stroke: null });
  await until(() => a.msgs.filter((m) => m.type === 'draw' && m.event.undo).length >= 2, '猜者收到第二次撤销');
  await sleep(270); // 与上一条猜测间隔超过 250ms 节流窗口
  a.send({ type: 'guess', text: '不对呀' });
  await a.waitState((s) => s.game.guesses.some((g) => g.text === '不对呀'), '第二次猜错');
  const snap2 = await a.syncState();
  ok(snap2.game.strokes.length === 0, '同一 sid 的分片整笔撤销');
  // 画手重新画最后一笔（sid=3），留到公布阶段展示完整画作
  h.send(drawEvent({ points: [[0.3, 0.3], [0.4, 0.4], [0.5, 0.5]], color: '#0ea5e9', width: 7, sid: 3 }));
  await until(() => a.msgs.filter((m) => m.type === 'draw' && m.event.stroke).length >= 4, '猜者收到重画的笔画');

  // 橡皮擦 = 白色宽笔画：画手发一笔白色（#ffffff、width 28）→ 正常转发给猜者并进入快照
  h.send(drawEvent({ points: [[0.7, 0.7], [0.72, 0.72]], color: '#ffffff', width: 28, sid: 4 }));
  await until(() => a.msgs.filter((m) => m.type === 'draw' && m.event.stroke).length >= 5, '猜者收到橡皮擦笔画');
  const eraserEv = a.msgs.filter((m) => m.type === 'draw' && m.event.stroke)[4].event.stroke;
  ok(eraserEv.color === '#ffffff' && eraserEv.width === 28 && eraserEv.sid === 4, '橡皮擦作为白色宽笔画转发给猜者');

  // 首字提示：三字及以上答案猜错 6 次触发；两字词（hintEnabled=false）永不提示
  const firstChar = [...word][0];
  for (let i = 3; i <= 5; i++) {
    await sleep(270); // 避开 250ms 聊天节流
    a.send({ type: 'guess', text: `乱猜${i}` });
    await a.waitState((s) => s.game.guesses.filter((g) => !g.correct).length >= i, `第 ${i} 次猜错`);
  }
  ok(a.state().game.hint_first_char === null, '猜错 5 次尚未提示');
  const snapE = await a.syncState();
  ok(
    snapE.game.strokes.some((s) => s.sid === 4 && s.color === '#ffffff' && s.width === 28),
    '全量快照里保留橡皮擦笔画（白色宽笔画）'
  );
  await sleep(270);
  a.send({ type: 'guess', text: '乱猜6' });
  if (hintEnabled) {
    const hinted = (await a.waitState((s) => s.game.hint_first_char === firstChar, '第 6 次猜错触发首字提示')).state;
    ok(hinted.game.word === null, '提示只给首字，不泄露完整答案');
    ok(hinted.log.some((l) => l.text.includes('第一个字')), '日志给出首字提示');
  } else {
    const noHint = (await a.waitState((s) => s.game.guesses.some((g) => g.text === '乱猜6'), '两字词第 6 次猜错入记录')).state;
    ok(noHint.game.hint_enabled === false && noHint.game.hint_first_char === null, '两字词猜错 6 次也不提示首字');
    ok(!noHint.log.some((l) => l.text.includes('第一个字')), '两字词不产生提示日志');
    ok(noHint.game.word === null, '两字词仍不泄露答案');
  }
  const drawerView = h.state().game;
  ok(drawerView.hint_first_char === null && drawerView.word === word, '画手视图：完整词可见，提示字段为空');

  // 宽松规则：单字猜词不参与“包含”判定（防止猜「子」命中「桌子」）
  await sleep(270);
  const single = [...word][0];
  a.send({ type: 'guess', text: single });
  const singleWrong = (await a.waitState(
    (s) => s.game.guesses.some((g) => g.text === single && !g.correct),
    '单字猜测入记录'
  )).state;
  ok(singleWrong.game.you_guessed === false && singleWrong.game.guessed.length === 0, '宽松规则下单字猜测不算命中');

  // 宽松规则：猜「答案+呀」也算中（精确模式下不算）
  await sleep(270);
  a.send({ type: 'guess', text: `${word}呀` });
  const g1 = (await a.waitState((s) => s.game.you_guessed === true, '宽松规则下包含答案算中')).state;
  ok(g1.game.scores.find((x) => x.player === a.playerId).score === 100, '宽松规则命中也计 100 分');
  await sleep(270);
  b.send({ type: 'guess', text: word });
  const rev = (await b.waitState((s) => s.game.phase === 'reveal', '进入公布阶段')).state;
  const rows = Object.fromEntries(rev.game.round_scores.map((r) => [r.player, r]));
  ok(rev.game.round_scores.length === 3, '公布阶段给出本轮得分明细（每人一行）');
  ok(rows[h.playerId].is_drawer === true && rows[h.playerId].gained === 60 && rows[h.playerId].guess_order === null, '画手明细：被猜中两次 +60');
  ok(rows[a.playerId].gained === 100 && rows[a.playerId].guess_order === 1, '首猜明细：+100、第 1 个猜中');
  ok(rows[b.playerId].gained === 80 && rows[b.playerId].guess_order === 2, '次猜明细：+80、第 2 个猜中');
  ok(rev.game.strokes_complete === false && rev.game.strokes.length === 0, '公布阶段常规快照仍为轻量（不带画作）');
  const revSnap = await b.syncState();
  ok(revSnap.game.strokes.length === 2 && revSnap.game.strokes[0].sid === 3 && revSnap.game.strokes[1].sid === 4, '公布阶段 Sync 可见完整画作（含橡皮擦笔画）');

  h.close();
  a.close();
  b.close();
}

async function testDrawRounds() {
  console.log('\n== 你画我猜：轮数可设置（1–5 / 每人画一次） ==');
  const h = new Client('RD1');
  const a = new Client('RD2');
  const b = new Client('RD3');
  const c = new Client('RD4');
  await Promise.all([h.opened, a.opened, b.opened, c.opened]);
  await h.create('draw_guess', '房主轮');
  await a.join(h.room, '轮甲');
  await b.join(h.room, '轮乙');
  await c.join(h.room, '轮丙');
  await h.waitState((s) => s.players.length === 4, '4 人到齐');

  const v0 = h.state().game;
  ok(v0.rounds_setting === 3 && v0.max_rounds === 3, '默认每局 3 轮');
  a.action({ type: 'set_rounds', rounds: 2 });
  await a.waitFor((m) => m.type === 'error' && m.code === 'not_host', '非房主改轮数被拒');

  // 「每人画一次」：4 人 → 4 轮
  h.action({ type: 'set_rounds', rounds: 0 });
  const per = (await h.waitState((s) => s.game.rounds_setting === 0 && s.game.max_rounds === 4, '设为每人画一次')).state;
  ok(per.log.some((l) => l.text.includes('每人画一次')), '日志记录轮数设置（每人画一次）');
  await a.waitState((s) => s.game.rounds_setting === 0 && s.game.max_rounds === 4, '其他玩家也看到 4 轮');

  // 固定 2 轮 → 两轮后自动结算
  h.action({ type: 'set_rounds', rounds: 2 });
  const fixed = (await h.waitState((s) => s.game.rounds_setting === 2 && s.game.max_rounds === 2, '改为固定 2 轮')).state;
  ok(fixed.log.some((l) => l.text.includes('共 2 轮')), '日志记录轮数设置（共 2 轮）');
  h.action({ type: 'start' });
  const started = (await h.waitState(
    (s) => s.game.phase === 'choosing' && s.game.round === 1 && s.game.max_rounds === 2,
    '开局锁定 2 轮'
  )).state;
  h.action({ type: 'set_rounds', rounds: 3 });
  await h.waitFor((m) => m.type === 'error' && m.code === 'wrong_phase', '对局中改轮数被拒');

  const clients = [h, a, b, c];
  let st = started;
  for (let round = 1; round <= 2; round++) {
    if (round > 1) {
      st = (await h.waitState(
        (s) => s.game.phase === 'choosing' && s.game.round === round,
        `第 ${round} 轮选词`,
        9000
      )).state;
    }
    const drawer = clients.find((cl) => cl.playerId === st.game.drawer);
    drawer.action({ type: 'pick_word', index: 0 });
    const dstate = (await drawer.waitState((s) => s.game.phase === 'drawing', `第 ${round} 轮作画`)).state;
    const word = dstate.game.word;
    for (const cl of clients) {
      if (cl !== drawer) cl.send({ type: 'guess', text: word });
    }
    await h.waitState((s) => s.game.phase === 'reveal', `第 ${round} 轮公布`, 6000);
    if (round === 1) {
      await h.waitState((s) => s.game.phase === 'choosing' && s.game.round === 2, '第 2 轮开始', 9000);
    }
  }
  const done = (await h.waitState((s) => s.game.phase === 'finished', '两轮后结算', 9000)).state;
  ok(done.game.round === 2, '固定 2 轮：两轮后结束（不是默认的第 3 轮）');

  h.close();
  a.close();
  b.close();
  c.close();
}

async function testStaticHeaders() {
  console.log('\n== 静态资源缓存头（刷新即生效） ==');
  const js = await fetch(BASE + '/js/app.js');
  const cc = js.headers.get('cache-control') || '';
  ok(js.ok && cc.includes('no-cache'), `JS 带 Cache-Control: no-cache（实际 "${cc}"）`);
  const idx = await fetch(BASE + '/');
  const cc2 = idx.headers.get('cache-control') || '';
  ok(idx.ok && cc2.includes('no-cache'), `首页带 Cache-Control: no-cache（实际 "${cc2}"）`);
  const css = await fetch(BASE + '/style.css');
  ok((css.headers.get('cache-control') || '').includes('no-cache'), 'CSS 带 no-cache');
}

async function testWordBankNoRepeat() {
  console.log('\n== 你画我猜：词库与一局内不重复 ==');
  const host = new Client('W1');
  const p2 = new Client('W2');
  const p3 = new Client('W3');
  await Promise.all([host.opened, p2.opened, p3.opened]);
  await host.create('draw_guess', '词库甲');
  await p2.join(host.room, '词库乙');
  await p3.join(host.room, '词库丙');
  await host.waitState((s) => s.players.length === 3, '三人到齐');
  host.action({ type: 'start' });

  const seen = new Set();
  for (let round = 1; round <= 3; round++) {
    const st = (await host.waitState(
      (s) => s.game.phase === 'choosing' && s.game.round === round,
      `第 ${round} 轮选词`,
      8000
    )).state;
    const drawer = st.game.drawer;
    const drawerClient = [host, p2, p3].find((c) => c.playerId === drawer);
    // 候选词只发给画手，猜者视图里是 null
    ok(st.game.candidates === null || drawer === host.playerId, '非画手视图看不到候选词');
    const dst = (await drawerClient.waitState(
      (s) => s.game.phase === 'choosing' && s.game.round === round,
      `第 ${round} 轮画手拿到候选`
    )).state;
    const cands = dst.game.candidates;
    ok(Array.isArray(cands) && cands.length === 3, `第 ${round} 轮给出 3 个候选词`);
    let repeated = false;
    for (const w of cands) {
      if (seen.has(w)) repeated = true;
      seen.add(w);
    }
    ok(!repeated, `第 ${round} 轮候选「${cands.join(' / ')}」此前均未出现`);
    drawerClient.action({ type: 'pick_word', index: 0 });
    const drawing = (await drawerClient.waitState((s) => s.game.phase === 'drawing', `第 ${round} 轮开始作画`)).state;
    const word = drawing.game.word;
    ok(typeof word === 'string' && seen.has(word), `第 ${round} 轮答案「${word}」来自本轮候选`);
    for (const c of [host, p2, p3]) {
      if (c !== drawerClient) c.send({ type: 'guess', text: word });
    }
    await host.waitState((s) => s.game.phase === 'reveal', `第 ${round} 轮公布答案`, 6000);
  }
  ok(seen.size === 9, `三局共 9 个候选词互不重复（实际 ${seen.size} 个）`);
  host.close();
  p2.close();
  p3.close();
}

async function testTimeControl() {
  console.log('\n== 限时（每步 / 总限时，可设置） ==');
  const a = new Client('T-A');
  const b = new Client('T-B');
  await Promise.all([a.opened, b.opened]);

  // 用「每步 1 秒、总限时不限」建房（动作接口允许自定义秒数，界面用预设值）
  a.send({ type: 'create', game: 'gomoku', name: '计时甲', time: { total_secs: 0, move_secs: 1 } });
  const w = await a.waitFor((m) => m.type === 'welcome', 'welcome(time)');
  a.room = w.room;
  a.playerId = w.player_id;
  a.token = w.token;
  await a.waitState((s) => s.game.phase === 'waiting', '限时房等待');
  const v0 = a.state().game;
  ok(v0.move_secs === 1 && v0.total_secs === 0, '建房参数写入限时设置');
  ok(v0.move_deadline_ms === 0 && v0.total_deadline_ms === 0, '未开局不起表');

  await b.join(a.room, '计时乙');
  const st = (await a.waitState((s) => s.game.phase === 'playing' && s.game.move_deadline_ms > 0, '开局起表')).state;
  ok(st.game.move_secs === 1 && st.game.total_secs === 0, '开局视图带上限时设置');
  ok(st.game.total_deadline_ms === 0, '总限时不限时没有截止时间');
  ok(st.game.move_deadline_ms > st.now_ms, '每步限时截止时间在未来');

  // 非房主改限时被拒；对局中房主也不能改
  b.action({ type: 'set_time_control', total_secs: 300, move_secs: 15 });
  await b.waitFor((m) => m.type === 'error' && m.code === 'not_host', '非房主改限时被拒');
  a.action({ type: 'set_time_control', total_secs: 300, move_secs: 15 });
  await a.waitFor((m) => m.type === 'error' && m.code === 'wrong_phase', '对局中改限时被拒');

  // A 落子 (7,7)，轮到 B；B 不动 → 每步 1 秒到，B 超时判负
  a.action({ type: 'place', r: 7, c: 7 });
  const afterMove = (await b.waitState((s) => s.game.board[7 * 15 + 7] === 1, 'B 看到落子')).state;
  ok(afterMove.game.move_deadline_ms > afterMove.now_ms, '换手后每步计时重新开始');
  const timeoutA = (await a.waitState(
    (s) => typeof s.game.phase === 'object' && s.game.phase.won,
    'A 等来对手超时判胜',
    8000
  )).state;
  ok(timeoutA.game.phase.won.winner === a.playerId, '轮到 B 超时，A 获胜');
  ok(
    timeoutA.game.result_text.includes('超时') && timeoutA.game.result_text.includes('白方'),
    `结果文案为超时判负: ${timeoutA.game.result_text}`
  );
  ok(timeoutA.game.move_deadline_ms === 0 && timeoutA.game.total_deadline_ms === 0, '结束后停表');
  ok(timeoutA.log.some((l) => l.text.includes('超时')), '日志记录超时');
  await b.waitState((s) => typeof s.game.phase === 'object' && s.game.phase.won, 'B 也看到超时结果');

  // 结束后房主可改限时（总 5 分钟 / 每步 15 秒），下一局生效
  a.action({ type: 'set_time_control', total_secs: 300, move_secs: 15 });
  const upd = (await a.waitState((s) => s.game.total_secs === 300 && s.game.move_secs === 15, '房主更新限时')).state;
  ok(upd.game.total_deadline_ms === 0, '未开局时改限时不立刻起表');
  ok(upd.log.some((l) => l.text.includes('房主更新限时')), '日志记录限时变更');
  await b.waitState((s) => s.game.move_secs === 15, '对手也看到新限时');

  a.action({ type: 'rematch' });
  b.action({ type: 'rematch' });
  const re = (await a.waitState(
    (s) => s.game.phase === 'playing' && s.game.move_deadline_ms > 0 && s.game.total_deadline_ms > 0,
    '新局按新限时起表'
  )).state;
  const totalSpan = re.game.total_deadline_ms - re.now_ms;
  const moveSpan = re.game.move_deadline_ms - re.now_ms;
  ok(totalSpan > 290_000 && totalSpan <= 300_000, `总限时截止约 5 分钟后（剩余 ${Math.round(totalSpan / 1000)}s）`);
  ok(moveSpan > 14_000 && moveSpan <= 15_000, `每步截止约 15 秒后（剩余 ${Math.round(moveSpan / 1000)}s）`);

  a.close();
  b.close();
}

async function testErrors() {
  console.log('\n== 错误路径 ==');
  const c = new Client('E');
  await c.opened;
  c.send({ type: 'join', room: 'ZZZZZZ', name: '路人', token: null });
  const e = await c.waitFor((m) => m.type === 'error', '不存在的房间');
  ok(e.code === 'room_not_found', '不存在的房间码返回 room_not_found');
  c.send({ type: 'join', room: 'abc12', name: '路人' });
  const e2 = await c.waitFor((m) => m.type === 'error' && m.code === 'room_not_found' && c.msgs.filter((x) => x.type === 'error').length >= 2, '非法房间码');
  ok(e2.code === 'room_not_found', '房间码格式不合法也返回 room_not_found');
  c.send({ type: 'join', room: 'ZZZZZZ', name: '   ' });
  const e3 = await c.waitFor((m) => m.type === 'error' && m.code === 'bad_name', '空昵称');
  ok(e3.code === 'bad_name', '空昵称被拒绝');
  c.send({ type: 'action', action: { type: 'resign' } });
  const e4 = await c.waitFor((m) => m.type === 'error' && m.code === 'not_in_room', '未进房操作');
  ok(e4.code === 'not_in_room', '未加入房间时操作被拒绝');
  c.send({ type: 'ping' });
  await c.waitFor((m) => m.type === 'pong', 'ping/pong');
  ok(true, 'ping / pong 正常');

  // 超大消息（> 512KB）被服务端直接断开连接，且不影响其他连接。
  // 只在直连时验证：经隧道测试时，CLOSE 帧/大帧会被隧道缓冲，断言不可靠。
  const isDirect = /^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(BASE);
  if (isDirect) {
    const big = new Client('BIG');
    await big.opened;
    big.send({ type: 'guess', text: 'x'.repeat(600 * 1024) });
    const closed = await Promise.race([big.closed.then(() => true), sleep(3000).then(() => false)]);
    ok(closed === true, '超过 512KB 的消息导致该连接被断开');
    c.send({ type: 'ping' });
    await until(() => c.msgs.filter((m) => m.type === 'pong').length >= 2, '服务仍可用');
    ok(true, '断开超大消息连接后其他连接不受影响');
  } else {
    console.log('  SKIP  超大消息断开断言（经隧道时关闭帧会被缓冲，改为直连时验证）');
  }
  c.close();
}

try {
  await testStaticHeaders();
  await testRoomsAndPassword();
  await testGomoku();
  await testDrawGuess();
  await testDrawGuessExtras();
  await testDrawRounds();
  await testWordBankNoRepeat();
  await testTimeControl();
  await testErrors();
  console.log(`\n全部通过（${passed} 项断言）`);
  process.exit(0);
} catch (e) {
  console.error('\n冒烟测试失败:', e.message);
  process.exit(1);
}
