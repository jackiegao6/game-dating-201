import { validateServerMessage } from '../web/js/wire-contract.js';
// 端到端冒烟测试：对真实运行中的 party-server 跑一遍
//   五子棋：建房 → 加入 → 落子 → 断线 → 凭 token 重连恢复 → 五连判胜 → 再来一局换色
//   你画我猜：3 人开局 → 选词 → 画笔同步 → 猜错/猜中计分 → 公布答案
//   坦克大战：2 人开局 → 规则设置（模式/击杀目标/地图）→ 约 30Hz 实时帧 → 移动/停住/开火 → 观战 → 离开判胜停帧
//   你画我猜：词库档位（简单=两字词）+ "/" 开头纯聊天不记入猜词
//   用户/积分/战绩：昵称唯一登录与 token 登录、对局积分结算与跨游戏累计、战绩与积分榜/个人战绩
//   同账号多标签页：新连接接管座位，旧连接收到 4001 关闭码（不再自动重连）
//   谁是卧底：4 人开局发词 → 轮流描述 → 投票校验/改票/聊天 → 淘汰平民与卧底 → 平民胜 + 积分 + 战绩 → 6 人再来一局（2 卧底）
//   错误路径：不存在的房间码
// 用法：先启动服务端（默认 http://127.0.0.1:3000），再 `node scripts/smoke.mjs`
// 环境变量：BASE_URL 覆盖服务地址（默认 http://127.0.0.1:3000）

const BASE = process.env.BASE_URL || 'http://127.0.0.1:3000';
const WS_URL = BASE.replace(/^http/, 'ws') + '/ws';

let passed = 0;
let checkedServerMessages = 0;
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
      const contractError=validateServerMessage(m,{strict:true});
      if(contractError)throw new Error(this.tag+': ServerMsg contract mismatch: '+contractError);
      checkedServerMessages++;
      this.msgs.push(m);
      this.pump();
    });
    this.closed = new Promise((resolve) =>
      this.ws.addEventListener('close', (ev) => {
        this.closeInfo = { code: ev.code, reason: ev.reason };
        resolve(ev);
      })
    );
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

  waitFor(pred, label = '', timeout = 12000) {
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

  async create(game, name, waitReady = false) {
    this.send({ type: 'create', game, name, wait_ready: waitReady });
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

async function testFighter(){
  console.log('\n== Fighter realtime and settlement ==');
  const clients=Array.from({length:4},(_,i)=>new Client('F'+i)),[host,p2,p3,p4]=clients;
  const suffix=Date.now().toString(36).slice(-5);
  try {
    await Promise.all(clients.map(c=>c.opened));
    await host.create('fighter','Arena'+suffix);
    await host.waitState(s=>s.game.kind==='fighter'&&s.game.phase==='lobby','fighter lobby');
    for(let i=1;i<4;i++){await clients[i].join(host.room,'Arena'+i+suffix);await host.waitState(s=>s.players.length===i+1,'seat');}
    host.action({type:'set_fighter_rules',secs:60});
    await host.waitState(s=>s.game.secs===60,'rules');
    p2.action({type:'select_fighter',style:'violet'});
    await host.waitState(s=>s.game.selections.some(x=>x.player===p2.playerId&&x.style==='violet'),'selection sync');
    ok(true,'player can select a character and others see it');
    host.action({type:'start'});
    await host.waitState(s=>s.game.phase==='playing'&&s.game.fighters.length===4,'started');
    ok(host.state().game.fighters.find(x=>x.player===p2.playerId).style==='violet','selected style carried into current round');
    p2.action({type:'select_fighter',style:'bamboo'});
    await p2.waitFor(m=>m.type==='error'&&m.code==='wrong_phase','selection lock');
    ok(true,'character cannot be changed mid-round');
    const latest=c=>c.msgs.filter(m=>m.type==='fighter_tick').at(-1)?.tick;
    await until(()=>clients.every(c=>latest(c)?.fighters.length===4),'4 receivers');
    ok(true,'4 clients receive authoritative frames with four fighters');
    const start=latest(host).fighters.find(f=>f.player===host.playerId).x;
    host.send({type:'fighter_input',input:{right:true}});
    await until(()=>latest(host).fighters.find(f=>f.player===host.playerId).x>start+65,'move');
    host.send({type:'fighter_input',input:{}});
    ok(true,'server moves fighter from input');
    // Approach second spawn without holding an attack, then use a real short tap.
    const gap=()=>Math.abs(latest(host).fighters.find(f=>f.player===p2.playerId).x-latest(host).fighters.find(f=>f.player===host.playerId).x);
    const keep=setInterval(()=>host.send({type:'fighter_input',input:{right:true}}),180);
    host.send({type:'fighter_input',input:{right:true}});
    try{await until(()=>gap()<66,'approach opponent',3000);}
    finally{clearInterval(keep);host.send({type:'fighter_input',input:{}});}
    host.send({type:'fighter_input',input:{punch:true}});
    host.send({type:'fighter_input',input:{}});
    await until(()=>latest(host).fighters.find(f=>f.player===p2.playerId).hp<100,'buffered brief hit',3000);
    ok(latest(p2).fighters.find(f=>f.player===p2.playerId).hp<100 || await until(()=>latest(p2).fighters.find(f=>f.player===p2.playerId).hp<100,'remote hp'),'damage synchronizes');
    for(const c of [p2,p3,p4])c.send({type:'leave'});
    await host.waitState(s=>s.game.phase==='finished'&&s.game.winner===host.playerId,'winner');
    ok(true,'remaining player wins and settles');
    host.send({type:'list_matches'});
    const match=await host.waitFor(m=>m.type==='match_list'&&m.matches.some(x=>x.room===host.room&&x.game==='fighter'),'record');
    ok(match.matches.find(x=>x.room===host.room).points.length===4,'settlement includes all four participants');
    host.send({type:'list_player_matches',nickname:'Arena'+suffix,game:'fighter',page:0});
    const archive=await host.waitFor(m=>m.type==='player_matches'&&m.game==='fighter','archive');
    ok(archive.profile.games.find(x=>x.game==='fighter').wins===1,'fighter profile aggregates win');
    host.action({type:'start'});
    const err=await host.waitFor(m=>m.type==='error'&&m.code==='not_enough_players','minimum');
    ok(!!err,'requires two players for rematch');
  }finally{clients.forEach(c=>c.close());}
}

async function testPartySeries(){
  console.log('\n== Friend party multi-game series ==');
  const host=new Client('PartyHost'),guest=new Client('PartyGuest'),outsider=new Client('PartyOut'),suffix=Date.now().toString(36).slice(-5);
  let resumed=null;
  try{
    await Promise.all([host.opened,guest.opened,outsider.opened]);
    const hostName='TourA'+suffix,guestName='TourB'+suffix;
    await host.create('fighter',hostName);
    await host.waitState(s=>s.party_supported,'party support');await guest.join(host.room,guestName);
    await host.waitState(s=>s.players.length===2,'two seats');
    ok(host.state().party_plan.join(',')==='gomoku,tank,fighter','two-player route excludes incompatible games');
    guest.send({type:'start_party',games:['gomoku','fighter']});
    await guest.waitFor(m=>m.type==='error'&&m.code==='not_host','guest cannot start');
    host.send({type:'start_party',games:['undercover','fighter']});
    await host.waitFor(m=>m.type==='error'&&m.code==='party_route','invalid route rejected');
    host.send({type:'start_party',games:['gomoku','fighter']});
    await host.waitState(s=>s.party?.phase==='active'&&s.game_kind==='gomoku','party starts first game');
    ok(host.state().readiness.enforced&&host.state().switch_games.length===0,'party locks manual game switch and requires readiness');
    outsider.send({type:'join',room:host.room,name:'Other'+suffix});
    await outsider.waitFor(m=>m.type==='error'&&m.code==='party_locked','no new seats');
    ok(true,'outsider cannot join active series');
    host.send({type:'set_ready_gate',wait_ready:false});
    await host.waitFor(m=>m.type==='error'&&m.code==='party_ready','readiness locked');
    host.send({type:'ready',ready:true});guest.send({type:'ready',ready:true});
    await host.waitState(s=>s.game.phase==='playing','first round started');
    guest.action({type:'resign'});
    await host.waitState(s=>s.party?.phase==='between','first station scored');
    const after=host.state();
    ok(after.party.rounds.length===1&&after.party.scores.map(x=>x.total).join(',')==='3,1','round award recorded once as 3/1 party points');
    ok(after.players.find(p=>p.id===host.playerId).points===30,'normal account points only');
    host.action({type:'rematch'});
    await host.waitFor(m=>m.type==='error'&&m.code==='party_between','old rematch blocked');
    guest.close();await guest.closed;
    await host.waitState(s=>s.players.some(p=>p.id===guest.playerId&&!p.online),'disconnected');
    resumed=new Client('PartyResumed');await resumed.opened;
    const w=await resumed.join(host.room,guestName,guest.token);
    ok(w.resumed&&w.player_id===guest.playerId,'reconnect preserves party seat');
    await resumed.waitState(s=>s.party?.phase==='between'||s.party?.station===1,'resumed party snapshot');
    await host.waitState(s=>s.party?.station===1&&s.game_kind==='fighter','automatic next station',16000);
    ok(host.state().room===host.room&&host.state().party.rounds.length===1&&host.state().readiness.ready_count===0,'10-second auto transition retains room and resets readiness');
    host.action({type:'set_fighter_rules',secs:30});
    await host.waitState(s=>s.game.secs===30,'short test match');
    host.send({type:'ready',ready:true});resumed.send({type:'ready',ready:true});
    await host.waitState(s=>s.readiness.all_ready,'second ready');
    host.action({type:'start'});
    await host.waitState(s=>s.game.phase==='playing','second started');
    const latest=()=>host.msgs.filter(m=>m.type==='fighter_tick').at(-1)?.tick;
    await until(()=>latest()?.fighters.length===2,'second frames');
    const gap=()=>Math.abs(latest().fighters.find(f=>f.player===host.playerId).x-latest().fighters.find(f=>f.player===guest.playerId).x);
    host.send({type:'fighter_input',input:{right:true}});
    const keep=setInterval(()=>host.send({type:'fighter_input',input:{right:true}}),180);
    try{await until(()=>gap()<62,'approach opponent',4000);}finally{clearInterval(keep);host.send({type:'fighter_input',input:{}});}
    host.send({type:'fighter_input',input:{punch:true}});host.send({type:'fighter_input',input:{}});
    await until(()=>latest().fighters.find(f=>f.player===guest.playerId).hp<100,'second hit');
    await host.waitState(s=>s.party?.phase==='finished','series champion',40000);
    const final=host.state();
    ok(final.party.rounds.length===2&&final.party.scores.map(x=>x.total).join(',')==='6,2'&&final.party.champions[0]===host.playerId,'final champion and accumulated score');
    ok(final.players.find(p=>p.id===host.playerId).points===60&&final.players.find(p=>p.id===guest.playerId).points===20&&!final.readiness.enforced,'exactly two account awards and original readiness restored');
    host.send({type:'list_matches'});
    const m=await host.waitFor(m=>m.type==='match_list'&&m.matches.filter(r=>r.room===host.room).length===2,'exact two ordinary records');
    ok(m.matches.filter(r=>r.room===host.room).length===2,'only normal match history stored, no double awards');
    host.send({type:'start_party',games:['fighter','gomoku']});
    await host.waitState(s=>s.party?.phase==='active'&&s.party?.rounds.length===0,'new party can reset');
    resumed.send({type:'leave'});
    await host.waitState(s=>s.party?.phase==='cancelled','departure cancels series');
    ok(!host.state().readiness.enforced,'departure restores previous room rules');
  }finally{host.close();guest.close();outsider.close();resumed?.close();}
}

async function testFighterArenas(){
  console.log('\n== Fighter arena mechanics and movement ==');
  const host=new Client('ArenaH'),guest=new Client('ArenaG'),suffix=Date.now().toString(36).slice(-5);
  try{
    await Promise.all([host.opened,guest.opened]);await host.create('fighter','Lift'+suffix);
    await host.waitState(s=>s.game.kind==='fighter','room');await guest.join(host.room,'Wind'+suffix);
    await host.waitState(s=>s.players.length===2,'two seats');
    guest.action({type:'set_fighter_arena',arena:'bamboo'});
    await guest.waitFor(m=>m.type==='error'&&m.code==='not_host','guest arena denied');
    host.action({type:'set_fighter_arena',arena:'rooftop'});
    await host.waitState(s=>s.game.arena==='rooftop','arena configured');
    host.action({type:'start'});
    await host.waitState(s=>s.game.phase==='playing'&&s.game.round_arena==='rooftop','roof match');
    host.action({type:'set_fighter_arena',arena:'rain'});
    await host.waitFor(m=>m.type==='error'&&m.code==='wrong_phase','arena locked');
    ok(true,'map host-only and fixed during play');
    const latest=()=>guest.msgs.filter(m=>m.type==='fighter_tick').at(-1)?.tick;
    const mine=()=>latest()?.fighters.find(f=>f.player===host.playerId);
    await until(()=>latest()?.wind===1,'initial roof wind');
    let x=mine().x;
    host.send({type:'fighter_input',input:{dash:true}});host.send({type:'fighter_input',input:{}});
    await until(()=>mine()?.pose==='dash','dash');
    await sleep(230);
    ok(mine().x>x+65&&mine().dash_ready_at_ms>0,'short tap dash and cooldown synchronized');
    host.send({type:'fighter_input',input:{dodge:true}});host.send({type:'fighter_input',input:{}});
    await until(()=>mine()?.pose==='dodge'&&mine()?.evading,'dodge');
    ok(true,'dodge pose and evasion flag synchronized');
    await sleep(280);
    host.send({type:'fighter_input',input:{jump:true,punch:true}});host.send({type:'fighter_input',input:{}});
    await until(()=>mine()?.pose==='air_punch','air attack');
    ok(true,'airborne punch distinct from ground punch');
    await until(()=>latest()?.wind===-1,'wind alternates',8000);
    ok(true,'roof wind changes direction on authoritative time');
    guest.send({type:'leave'});
    await host.waitState(s=>s.game.phase==='finished','end');
    host.action({type:'set_fighter_arena',arena:'rain'});
    await host.waitState(s=>s.game.arena==='rain','next map');
    ok(host.state().game.round_arena==='rooftop','previous round arena retained until rematch');
  }finally{host.close();guest.close();}
}

async function testFighterTeams(){
  console.log('\n== Fighter 2v2 teams ==');
  const clients=Array.from({length:4},(_,i)=>new Client('Team'+i)),[host,p2,p3,p4]=clients;
  const suffix=Date.now().toString(36).slice(-5),names=clients.map((_,i)=>'Team'+i+suffix);
  try{
    await Promise.all(clients.map(c=>c.opened));
    await host.create('fighter',names[0],true);
    await host.waitState(s=>s.game.kind==='fighter','room');
    await p2.join(host.room,names[1]);await host.waitState(s=>s.players.length===2,'two seats');
    p2.action({type:'set_fighter_mode',mode:'teams',team_pattern:0});
    await p2.waitFor(m=>m.type==='error'&&m.code==='not_host','guest cannot set mode');
    host.send({type:'ready',ready:true});await host.waitState(s=>s.readiness.ready_count===1,'ready');
    host.action({type:'set_fighter_mode',mode:'teams',team_pattern:0});
    await host.waitState(s=>s.game.mode==='teams','2v2 mode');
    ok(host.state().readiness.minimum===4&&!host.state().game.can_start&&host.state().readiness.ready_count===0,'2v2 requires four and clears readiness');
    host.action({type:'start'});
    await host.waitFor(m=>m.type==='error'&&m.code==='players_not_ready','early start denied');
    for(let i=2;i<4;i++){await clients[i].join(host.room,names[i]);await host.waitState(s=>s.players.length===i+1,'seat');}
    host.action({type:'set_fighter_mode',mode:'teams',team_pattern:1});
    await host.waitState(s=>s.game.team_pattern===1,'pairing switch');
    ok(host.state().game.selections[1].team==='crimson','host can choose a different partner');
    host.action({type:'set_fighter_mode',mode:'teams',team_pattern:0});
    await host.waitState(s=>s.game.team_pattern===0,'pairing restore');
    for(const c of clients)c.send({type:'ready',ready:true});
    await host.waitState(s=>s.readiness.all_ready,'all four ready');
    host.action({type:'start'});
    await host.waitState(s=>s.game.phase==='playing'&&s.game.fighters.length===4,'team match');
    const teams=host.state().game.fighters.map(f=>f.team);
    ok(JSON.stringify(teams)===JSON.stringify(['crimson','indigo','crimson','indigo']),'2v2 teams assigned and locked');
    host.action({type:'set_fighter_mode',mode:'solo',team_pattern:0});
    await host.waitFor(m=>m.type==='error'&&m.code==='wrong_phase','no switch during match');
    const latest=c=>c.msgs.filter(m=>m.type==='fighter_tick').at(-1)?.tick;
    await until(()=>clients.every(c=>latest(c)?.fighters.length===4),'4 team streams');
    const gap=()=>Math.abs(latest(host).fighters.find(f=>f.player===p3.playerId).x-latest(host).fighters.find(f=>f.player===host.playerId).x);
    host.send({type:'fighter_input',input:{right:true}});
    const keep=setInterval(()=>host.send({type:'fighter_input',input:{right:true}}),180);
    try{await until(()=>gap()<55,'approach ally',3000);}finally{clearInterval(keep);host.send({type:'fighter_input',input:{}});}
    host.send({type:'fighter_input',input:{punch:true}});host.send({type:'fighter_input',input:{}});
    await sleep(400);
    ok(latest(host).fighters.find(f=>f.player===p3.playerId).hp===100&&latest(host).fighters.find(f=>f.player===host.playerId).energy===0,'teammate immune to hits and energy farming');
    p2.send({type:'leave'});
    await host.waitState(s=>s.game.phase==='playing'&&s.game.fighters.find(f=>f.player===p2.playerId)?.hp===0,'one opponent leaves');
    ok(true,'one remaining enemy keeps round alive');
    p4.send({type:'leave'});
    await host.waitState(s=>s.game.phase==='finished'&&s.game.winning_team==='crimson','team victory');
    host.send({type:'list_matches'});
    const records=await host.waitFor(m=>m.type==='match_list'&&m.matches.some(x=>x.room===host.room),'result');
    const rec=records.matches.find(x=>x.room===host.room);
    ok(rec.winner_label==='朱砂队'&&rec.points.map(p=>p.points).join(',')==='30,10,30,10','both teammates earn win, both enemies lose');
    for(const [name,outcome] of [[names[0],'wins'],[names[1],'losses']]){
      host.send({type:'list_player_matches',nickname:name,game:'fighter',page:0});
      const archive=await host.waitFor(m=>m.type==='player_matches'&&m.nickname===name&&m.game==='fighter','team archive');
      ok(archive.profile.games.find(g=>g.game==='fighter')[outcome]===1,'team '+outcome+' in personal archive');
    }
    host.action({type:'set_fighter_mode',mode:'solo',team_pattern:0});
    await host.waitState(s=>s.game.mode==='solo','solo next round');
    ok(host.state().game.winning_team==='crimson'&&host.state().game.round_mode==='teams'&&host.state().readiness.minimum===2,'change next mode preserves previous team result');
  }finally{clients.forEach(c=>c.close());}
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

async function testTank() {
  console.log('\n== 坦克大战：实时帧 / 移动 / 开火 / 观战 / 离开判胜 ==');
  const host = new Client('K1');
  const p2 = new Client('K2');
  await Promise.all([host.opened, p2.opened]);

  await host.create('tank', '坦克甲');
  const lobby = (await host.waitState((s) => s.game.kind === 'tank', '坦克房创建')).state;
  ok(lobby.game.phase === 'lobby', '建房后处于 lobby 阶段');
  ok(lobby.game.map.length === 20 * 15, '视图带 20×15 地图');
  ok(lobby.game.map.every((c) => c === 0 || c === 1 || c === 2), '地图格子只含空/砖墙/钢墙');
  ok(lobby.game.can_start === false, '一人时不能开始');
  ok(lobby.game.you_are_player === false && lobby.game.tanks.length === 0, '未开局没有参战坦克');

  await p2.join(host.room, '坦克乙');
  const ready = (await host.waitState((s) => s.players.length === 2 && s.game.can_start === true, '两人可开始')).state;
  ok(ready.game.kind === 'tank' && ready.game.phase === 'lobby', '两人在大厅等待开始');
  const p2Lobby = (await p2.waitState((s) => s.game.kind === 'tank' && s.players.length === 2, '乙进入大厅')).state;
  ok(p2Lobby.game.can_start === false, '非房主不能开始');

  // 规则设置：默认 3 条命淘汰 / 目标 5 杀 / 随机地图；非房主被拒，房主修改同步双方并写日志
  ok(ready.game.mode === 'elimination' && ready.game.kill_target === 5 && ready.game.map_setting === 0, '默认规则：3 条命淘汰 · 目标 5 杀 · 随机地图');
  ok(ready.game.can_config === true && p2Lobby.game.can_config === false, '只有房主能改规则（can_config）');
  p2.action({ type: 'set_tank_rules', mode: 'kills', kill_target: 3, map: 2 });
  await p2.waitFor((m) => m.type === 'error' && m.code === 'not_host', '非房主改规则被拒');
  host.action({ type: 'set_tank_rules', mode: 'kills', kill_target: 3, map: 2 });
  const ruled = (await host.waitState((s) => s.game.mode === 'kills' && s.game.kill_target === 3 && s.game.map_setting === 2, '房主设置规则生效')).state;
  ok(ruled.log.some((l) => l.text.includes('先到 3 杀') && l.text.includes('地图 2')), '日志记录坦克规则变更');
  await p2.waitState((s) => s.game.mode === 'kills' && s.game.kill_target === 3 && s.game.map_setting === 2, '对手也看到规则变更');
  ok(true, '非房主被拒、房主修改规则同步双方');
  // 改回默认淘汰模式（后续断言按 3 条命淘汰验证）
  host.action({ type: 'set_tank_rules', mode: 'elimination', kill_target: 5, map: 0 });
  const ruledBack = (await host.waitState((s) => s.game.mode === 'elimination' && s.game.kill_target === 5 && s.game.map_setting === 0, '规则改回默认')).state;
  ok(ruledBack.log.some((l) => l.text.includes('每人 3 条命淘汰') && l.text.includes('随机地图')), '日志记录改回淘汰模式');

  // 非房主开局被拒、房主开局成功
  p2.action({ type: 'start' });
  await p2.waitFor((m) => m.type === 'error' && m.code === 'not_host', '非房主开局被拒');
  host.action({ type: 'start' });
  const started = (await host.waitState((s) => s.game.phase === 'playing', '房主开局')).state;
  const g = started.game;
  ok(g.tanks.length === 2 && g.tanks.every((t) => t.lives === 3 && t.alive), '开局 2 辆坦克，各 3 条命');
  ok(g.tanks.every((t) => t.invulnerable === true), '开局处于出生保护');
  ok(g.mode === 'elimination' && g.kill_target === 5 && g.map_setting === 0, '对局视图带当前规则');
  const span = g.deadline_ms - started.now_ms;
  ok(span > 170_000 && span <= 180_000, `总限时 3 分钟（剩余 ${Math.round(span / 1000)}s）`);
  ok(g.you_are_player === true && g.can_start === false, '房主视角：参战中且不可重复开始');
  ok(new Set(g.tanks.map((t) => t.player)).size === 2 && g.tanks.some((t) => t.player === host.playerId), '两辆坦克分属两人');
  const st2 = (await p2.waitState((s) => s.game.phase === 'playing' && s.game.tanks.length === 2, '乙看到开局')).state;
  ok(st2.game.you_are_player === true, '乙也是参战者');
  // 对局中房主也不能改规则（用轮询查历史消息，避免被 30Hz 实时帧挤掉最新消息）
  host.action({ type: 'set_tank_rules', mode: 'kills', kill_target: 3, map: 0 });
  await until(
    () => host.msgs.some((m) => m.type === 'error' && m.code === 'wrong_phase'),
    '对局中改规则被拒'
  );
  ok(true, '对局中改规则被拒（wrong_phase）');

  // 实时帧：约 30Hz、seq 严格递增、帧里有双方坦克
  let frames = [];
  await until(() => {
    frames = host.msgs.filter((m) => m.type === 'tank_tick').map((m) => m.tick);
    return frames.length >= 12;
  }, '收到 12 帧实时帧', 5000);
  const first12 = frames.slice(0, 12);
  ok(first12.every((f, i) => i === 0 || f.seq > first12[i - 1].seq), '实时帧 seq 严格递增');
  ok(first12.every((f, i) => i === 0 || f.now_ms >= first12[i - 1].now_ms), '实时帧时间戳不减');
  ok(
    first12.every((f) => f.tanks.length === 2 && f.tanks.every((t) => Number.isFinite(t.x) && Number.isFinite(t.y))),
    '每帧包含两辆坦克坐标'
  );
  const tickSpan = first12[11].now_ms - first12[0].now_ms;
  ok(tickSpan > 150 && tickSpan < 2500, `实时帧约 30Hz（11 个间隔 ${tickSpan}ms）`);
  ok(p2.msgs.some((m) => m.type === 'tank_tick'), '对手也收到实时帧');

  // 向右按住 0.45 秒：x 增大、y 不变、朝向为右；松开后停住
  const before = first12[11].tanks.find((t) => t.player === host.playerId);
  host.send({ type: 'tank_input', dir: 1, fire: false });
  await sleep(450);
  host.send({ type: 'tank_input', dir: null, fire: false });
  await sleep(120);
  const moveTicks = host.msgs.filter((m) => m.type === 'tank_tick');
  const moved = moveTicks[moveTicks.length - 1].tick.tanks.find((t) => t.player === host.playerId);
  ok(moved.x > before.x + 0.5, `按住右键 0.45s 后 x 增大（${before.x.toFixed(2)} → ${moved.x.toFixed(2)}）`);
  ok(Math.abs(moved.y - before.y) < 0.05, '向右移动时 y 不变');
  ok(moved.dir === 1, '移动后朝向为右');
  await sleep(320);
  const stillTicks = host.msgs.filter((m) => m.type === 'tank_tick');
  const still = stillTicks[stillTicks.length - 1].tick.tanks.find((t) => t.player === host.playerId);
  ok(Math.abs(still.x - moved.x) < 0.02, `松开后停住（x=${still.x.toFixed(3)}）`);
  // 静止时对方位置不应受影响
  const other = stillTicks[stillTicks.length - 1].tick.tanks.find((t) => t.player === p2.playerId);
  ok(Math.abs(other.x - 18) < 0.05 && Math.abs(other.y - 13) < 0.05, '对手坦克停在出生点');

  // 开火：按住 fire 后应看到属于房主的炮弹，且对方帧里也能看到
  host.send({ type: 'tank_input', dir: 1, fire: true });
  let bulletSeen = null;
  await until(() => {
    const ticks = host.msgs.filter((m) => m.type === 'tank_tick');
    for (let i = ticks.length - 1; i >= 0; i--) {
      const b = ticks[i].tick.bullets.find((bl) => bl.owner === host.playerId);
      if (b) {
        bulletSeen = b;
        return true;
      }
    }
    return false;
  }, '看到自己发射的炮弹', 2500);
  host.send({ type: 'tank_input', dir: null, fire: false });
  ok(
    !!bulletSeen && Number.isFinite(bulletSeen.x) && Number.isFinite(bulletSeen.y) && bulletSeen.dir === 1,
    '开火后实时帧出现己方炮弹'
  );
  ok(
    p2.msgs.some((m) => m.type === 'tank_tick' && m.tick.bullets.some((b) => b.owner === host.playerId)),
    '对手帧里也出现该炮弹'
  );

  // 进行中加入的玩家本局为观战：不占坦克位
  const p3 = new Client('K3');
  await p3.opened;
  await p3.join(host.room, '观战丙');
  const spec = (await p3.waitState((s) => s.game.kind === 'tank' && s.game.phase === 'playing', '观战者视角')).state;
  ok(spec.game.you_are_player === false, '中途加入者本局为观战');
  ok(spec.game.tanks.length === 2 && !spec.game.tanks.some((t) => t.player === p3.playerId), '观战者没有坦克');
  const specTick = await p3.waitFor((m) => m.type === 'tank_tick', '观战者也收到实时帧');
  ok(specTick.tick.tanks.length === 2, '观战者实时帧只含参战坦克');
  p3.send({ type: 'leave' });
  // Wait for the authoritative roster before another connection leaves;
  // otherwise the finished snapshot can still contain the spectator.
  await host.waitState(s => s.players.every(p => p.id !== p3.playerId), '观战者已退出');
  p3.close();

  // 乙离开 → 只剩房主一辆存活 → 判房主获胜并停发实时帧
  p2.send({ type: 'leave' });
  const fin = (await host.waitState((s) => s.game.phase === 'finished', '乙离开后对局结束')).state;
  ok(fin.game.winner === host.playerId, '对手离开后房主获胜');
  ok(typeof fin.game.result_text === 'string' && fin.game.result_text.length > 0, `结束文案非空：${fin.game.result_text}`);
  ok(fin.game.deadline_ms === 0 && fin.game.bullets.length === 0, '结束后停表并清空炮弹');
  ok(fin.game.can_start === false, '不足 2 人时不能再开');
  ok(fin.log.some((l) => l.text.includes('获胜')), '日志记录胜负');
  ok(fin.game.you_are_player === true, '结束后仍保留参战标记');
  await sleep(150);
  const n1 = host.msgs.filter((m) => m.type === 'tank_tick').length;
  await sleep(320);
  const n2 = host.msgs.filter((m) => m.type === 'tank_tick').length;
  ok(n1 === n2, `结束后实时帧停止（${n1} → ${n2}）`);
  host.action({ type: 'start' });
  await host.waitFor((m) => m.type === 'error' && m.code === 'not_enough_players', '不足 2 人不能再开');
  host.close();
}

async function testUsersMatches() {
  console.log('\n== 用户 / 跨游戏积分 / 战绩 ==');
  const sfx = Date.now().toString(36).slice(-4);
  const nameA = `积甲${sfx}`;
  const nameB = `积乙${sfx}`;
  const nameC = `积丙${sfx}`;
  const a = new Client('U-A');
  const b = new Client('U-B');
  await Promise.all([a.opened, b.opened]);

  // 1) 按昵称登录/注册：新昵称 0 分；同名再登录回到同一账户；凭 token 登录同一账户
  a.send({ type: 'login', nickname: nameA });
  const la = await a.waitFor((m) => m.type === 'logged_in', '按昵称登录');
  ok(
    la.user.nickname === nameA && la.user.points === 0 && typeof la.token === 'string' && la.token.length === 32,
    `新用户注册 0 分（${nameA}，token ${la.token.length} 位）`
  );
  const uidA = la.user.id;
  const tokA = la.token;
  const markA = a.msgs.length;
  a.send({ type: 'login', nickname: nameA });
  const la2 = await a.waitFor((m) => m.type === 'logged_in' && a.msgs.indexOf(m) >= markA, '同名再次登录');
  ok(la2.user.id === uidA && la2.token === tokA, '同名再登录回到同一用户（昵称唯一，不重复建号）');
  const markA2 = a.msgs.length;
  a.send({ type: 'login', token: tokA });
  const la3 = await a.waitFor((m) => m.type === 'logged_in' && a.msgs.indexOf(m) >= markA2, '凭 token 登录');
  ok(la3.user.id === uidA && la3.user.nickname === nameA && la3.user.points === 0, '凭缓存 token 登录同一用户');

  // 2) 用 user_token 建房：welcome 回带用户资料与凭证；玩家列表带积分
  a.send({ type: 'create', game: 'gomoku', name: nameA, user_token: tokA });
  const wa = await a.waitFor((m) => m.type === 'welcome', 'welcome(用户房主)');
  a.room = wa.room;
  a.playerId = wa.player_id;
  a.token = wa.token;
  ok(wa.user && wa.user.id === uidA && wa.user.points === 0 && wa.user_token === tokA, 'welcome 回带绑定的用户资料与凭证');
  const st1 = (await a.waitState((s) => s.players.length === 1 && s.players[0].points === 0, '房主快照')).state;
  ok(st1.players[0].name === nameA && st1.players[0].points === 0, '快照里玩家名来自用户账户、积分初始为 0');

  // 3) 另一个用户凭 token 加入
  b.send({ type: 'login', nickname: nameB });
  const lb = await b.waitFor((m) => m.type === 'logged_in', '乙登录');
  ok(lb.user.nickname === nameB && lb.user.points === 0, '乙注册 0 分');
  b.send({ type: 'join', room: wa.room, name: nameB, token: null, user_token: lb.token });
  const wb = await b.waitFor((m) => m.type === 'welcome', 'welcome(乙)');
  b.room = wa.room;
  b.playerId = wb.player_id;
  b.token = wb.token;
  ok(wb.user && wb.user.id === lb.user.id && wb.resumed === false && wb.user_token === lb.token, '乙加入后 welcome 带自己的用户资料与凭证');
  const both = (await a.waitState((s) => s.players.length === 2, '两人到齐')).state;
  ok(both.players.every((p) => p.points === 0), '两人积分都为 0');
  ok(both.players.some((p) => p.name === nameA) && both.players.some((p) => p.name === nameB), '玩家昵称来自用户账户');

  // 4) 五子棋：房主（甲）认输 → 乙胜；甲 +10、乙 +30
  a.action({ type: 'resign' });
  const fin1 = await a.waitState((s) => typeof s.game.phase === 'object' && s.game.phase.won, '甲认输后对局结束');
  ok(fin1.state.game.phase.won.winner === b.playerId, '乙（白方）获胜');
  const pA = fin1.state.players.find((p) => p.name === nameA);
  const pB = fin1.state.players.find((p) => p.name === nameB);
  ok(pA.points === 10 && pB.points === 30, `结算后积分：甲 ${pA.points}（负 +10）、乙 ${pB.points}（胜 +30）`);
  const logText = fin1.state.log.map((l) => l.text).join('\n');
  ok(logText.includes('本局积分'), '日志记录本局积分');
  ok(logText.includes(`${nameA} +10`) && logText.includes(`${nameB} +30`), '日志写明每人加减分');
  const finB = await b.waitState(
    (s) => typeof s.game.phase === 'object' && s.game.phase.won && s.players.some((p) => p.name === nameB && p.points === 30),
    '乙视图同步到结算与积分'
  );
  ok(finB.state.players.find((p) => p.name === nameB).points === 30, '乙视图积分同步为 30');

  // 5) 凭 token 再登录：积分已写入用户账户（不是只存在房间内存里）
  const markA3 = a.msgs.length;
  a.send({ type: 'login', token: tokA });
  const la4 = await a.waitFor((m) => m.type === 'logged_in' && a.msgs.indexOf(m) >= markA3, '甲账户积分刷新');
  ok(la4.user.points === 10, `甲的用户账户积分已持久化为 ${la4.user.points}`);
  const markB = b.msgs.length;
  b.send({ type: 'login', token: lb.token });
  const lb2 = await b.waitFor((m) => m.type === 'logged_in' && b.msgs.indexOf(m) >= markB, '乙账户积分刷新');
  ok(lb2.user.points === 30, `乙的用户账户积分已持久化为 ${lb2.user.points}`);

  // 6) 最近战绩：返回本局（时间、游戏、房间、玩家、胜者、积分）
  a.send({ type: 'list_matches' });
  const ml = await a.waitFor(
    (m) => m.type === 'match_list' && m.matches.some((x) => x.room === wa.room && x.game === 'gomoku'),
    '战绩列表包含本局'
  );
  const rec = ml.matches.find((x) => x.room === wa.room && x.game === 'gomoku');
  ok(typeof rec.ts === 'number' && rec.ts > 0, '战绩带时间戳');
  ok(rec.players.includes(nameA) && rec.players.includes(nameB), '战绩记录两位玩家');
  ok(rec.winner === nameB, `战绩记录胜者（${rec.winner}）`);
  ok(
    rec.points.length === 2 &&
      rec.points.some((x) => x.name === nameB && x.points === 30) &&
      rec.points.some((x) => x.name === nameA && x.points === 10),
    '战绩记录每人本局积分'
  );
  ok(ml.matches[0].ts >= rec.ts, '最新战绩排在最前');
  ok(rec.detail === '白方认输' || (typeof rec.detail === 'string' && rec.detail.length > 0), `战绩带结果说明（${rec.detail}）`);

  // 7) 跨游戏累计：离开五子棋房后，甲用同一用户建坦克房；丙离开 → 甲胜 +30，累计 40
  a.send({ type: 'leave' });
  await a.waitFor((m) => m.type === 'notice' && m.text === '已离开房间', '甲离开五子棋房');
  b.send({ type: 'leave' });
  await b.waitFor((m) => m.type === 'notice' && m.text === '已离开房间', '乙离开五子棋房');

  a.send({ type: 'create', game: 'tank', name: nameA, user_token: tokA });
  const wa2 = await a.waitFor((m) => m.type === 'welcome', 'welcome(坦克房)');
  a.room = wa2.room;
  a.playerId = wa2.player_id;
  a.token = wa2.token;
  ok(wa2.user && wa2.user.points === 10, '再次进房时 welcome 带最新积分 10');

  const c = new Client('U-C');
  await c.opened;
  c.send({ type: 'login', nickname: nameC });
  const lc = await c.waitFor((m) => m.type === 'logged_in', '丙登录');
  c.send({ type: 'join', room: wa2.room, name: nameC, token: null, user_token: lc.token });
  const wc = await c.waitFor((m) => m.type === 'welcome', 'welcome(丙)');
  c.room = wa2.room;
  c.playerId = wc.player_id;
  c.token = wc.token;
  await a.waitState((s) => s.players.length === 2 && s.game.kind === 'tank', '坦克房两人');
  a.action({ type: 'start' });
  await a.waitState((s) => s.game.phase === 'playing', '坦克开局');
  c.send({ type: 'leave' });
  const finTank = await a.waitState((s) => s.game.phase === 'finished', '坦克对局结束');
  ok(finTank.state.game.winner === a.playerId, '丙离开后甲获胜');
  const pA2 = finTank.state.players.find((p) => p.name === nameA);
  ok(pA2.points === 40, `跨游戏累计：甲 10 + 30 = ${pA2.points}`);
  ok(finTank.state.log.some((l) => l.text.includes('本局积分') && l.text.includes(`${nameA} +30`)), '坦克局日志记录积分');

  a.send({ type: 'list_matches' });
  const ml2 = await a.waitFor(
    (m) => m.type === 'match_list' && m.matches.some((x) => x.room === wa2.room && x.game === 'tank'),
    '战绩列表包含坦克局'
  );
  ok(ml2.matches[0].game === 'tank' && ml2.matches[0].winner === nameA, '最新战绩为坦克局（甲胜）');
  ok(ml2.matches[0].points.some((x) => x.name === nameA && x.points === 30), '坦克局战绩带积分 +30');

  // 8) 积分榜与个人战绩
  a.send({ type: 'list_leaderboard' });
  const board = await a.waitFor((m) => m.type === 'leaderboard', '积分榜');
  ok(Array.isArray(board.entries) && board.entries.length > 0, '积分榜返回条目');
  ok(board.entries.every((e, i) => i === 0 || board.entries[i - 1].points >= e.points), '积分榜按积分从高到低');
  ok(board.entries.some((e) => e.nickname === nameA && e.points === 40), '积分榜包含甲（40 分）');
  ok(board.entries.some((e) => e.nickname === nameB && e.points === 30), '积分榜包含乙（30 分）');
  ok(!board.entries.some((e) => e.nickname === nameC), '0 分用户（丙）不上榜');
  ok(board.entries.length <= 20, '积分榜最多 20 条');

  a.send({ type: 'list_player_matches', nickname: nameA });
  const pmA = await a.waitFor((m) => m.type === 'player_matches' && m.nickname === nameA, '甲的个人战绩');
  ok(pmA.matches.length === 2 && pmA.matches.every((x) => x.players.includes(nameA)), '甲的个人战绩为 2 局且都包含甲');
  ok(pmA.matches[0].game === 'tank' && pmA.matches[1].game === 'gomoku', '个人战绩最新在前（坦克局 → 五子棋局）');
  ok(pmA.profile.account_points === 40 && pmA.profile.games.length === 5, '档案展示账户积分及五游戏统计');
  const gm = pmA.profile.games.find(g=>g.game==='gomoku');
  const tk = pmA.profile.games.find(g=>g.game==='tank');
  ok(gm.played===1 && gm.losses===1 && tk.played===1 && tk.wins===1, '跨游戏胜负分别统计');
  ok(pmA.results.map(r=>r.outcome).join(',')==='win,loss' && pmA.profile.recent_form.length===2,'最近表现来自已提交战绩');
  const markProfile=a.msgs.length;
  a.send({type:'list_player_matches',nickname:nameA,game:'tank',page:0});
  const onlyTank=await a.waitFor(m=>m.type==='player_matches' && m.game==='tank' && a.msgs.indexOf(m)>=markProfile,'按坦克筛选');
  ok(onlyTank.matches.length===1 && onlyTank.results[0].outcome==='win' && onlyTank.profile.games.find(g=>g.game==='gomoku').played===1,'筛选不改变全量统计');
  ok(!JSON.stringify(pmA.profile).includes('user_token') && !Object.hasOwn(pmA.profile,'id'),'公开档案不返回账号凭证或内部 ID');
  a.send({ type: 'list_player_matches', nickname: nameB });
  const pmB = await a.waitFor((m) => m.type === 'player_matches' && m.nickname === nameB, '乙的个人战绩');
  ok(pmB.matches.length === 1 && pmB.matches[0].winner === nameB, '乙只有五子棋一局（胜者乙）');
  a.send({ type: 'list_player_matches', nickname: '不存在的人' });
  const pmNone = await a.waitFor((m) => m.type === 'player_matches' && m.nickname === '不存在的人', '查无此人');
  ok(pmNone.matches.length === 0, '不存在的玩家返回空战绩');
  ok(pmNone.profile.account_points===null && pmNone.profile.games.every(g=>g.played===0),'历史未知账号不伪造积分和场次');

  // 9) 不带 user_token 的旧路径：服务端按昵称隐式注册并在 welcome 回带凭证
  const d = new Client('U-D');
  await d.opened;
  const implicitName = `隐式${sfx}`;
  d.send({ type: 'create', game: 'gomoku', name: implicitName });
  const wd = await d.waitFor((m) => m.type === 'welcome', 'welcome(隐式用户)');
  ok(
    wd.user && wd.user.nickname === implicitName && typeof wd.user_token === 'string' && wd.user_token.length === 32,
    '不带用户凭证时按昵称自动创建用户并回带凭证'
  );
  const markD = d.msgs.length;
  d.send({ type: 'login', token: wd.user_token });
  const ld = await d.waitFor((m) => m.type === 'logged_in' && d.msgs.indexOf(m) >= markD, '隐式用户凭 token 登录');
  ok(ld.user.id === wd.user.id && ld.user.points === 0, '隐式用户可用 welcome 的凭证自动登录');

  a.close();
  b.close();
  c.close();
  d.close();
}

async function testKickOtherTab() {
  console.log('\n== 同账号多标签页：顶号（关闭码 4001） ==');
  const sfx = Date.now().toString(36).slice(-4);
  const name = `顶号${sfx}`;
  const a = new Client('K-A');
  await a.opened;
  a.send({ type: 'login', nickname: name });
  const la = await a.waitFor((m) => m.type === 'logged_in', '登录');
  a.send({ type: 'create', game: 'gomoku', name, user_token: la.token });
  const wa = await a.waitFor((m) => m.type === 'welcome', '第一个标签页建房');
  a.room = wa.room;
  a.playerId = wa.player_id;
  a.token = wa.token;
  await a.waitState((s) => s.players.length === 1, '房间就绪');

  // 同一用户的新连接（另一个标签页）加入同一房间：复用原座位并顶掉旧连接
  const b = new Client('K-B');
  await b.opened;
  b.send({ type: 'join', room: wa.room, name, token: null, user_token: la.token });
  const wb = await b.waitFor((m) => m.type === 'welcome', '第二个标签页加入');
  b.room = wa.room;
  b.playerId = wb.player_id;
  b.token = wb.token;
  ok(
    wb.resumed === true && wb.room === wa.room && wb.player_id === a.playerId,
    '同账号新标签页接管原座位（resumed=true、同一 player_id）'
  );
  ok(wb.user && wb.user.id === la.user.id, 'welcome 带同一用户资料');
  // 旧连接收到 4001 关闭帧（前端据此不再自动重连，避免两个标签页循环互踢）
  await a.closed;
  await until(() => a.closeInfo, '旧连接 close 事件', 3000);
  ok(a.closeInfo.code === 4001, `被顶替的旧连接收到关闭码 4001（实际 ${a.closeInfo.code} / ${a.closeInfo.reason}）`);
  const st = (await b.waitState((s) => s.players.length === 1 && s.you === b.playerId, '新连接座位')).state;
  ok(st.players.length === 1 && st.players[0].id === b.playerId, '房间仍只有一个座位，新连接接管成功');
  b.send({ type: 'ping' });
  await b.waitFor((m) => m.type === 'pong', '新连接 ping/pong');
  await sleep(400);
  b.send({ type: 'ping' });
  await b.waitFor((m) => m.type === 'pong' && b.msgs.filter((x) => x.type === 'pong').length >= 2, '新连接持续在线');
  ok(true, '旧连接关闭后新连接稳定在线（无循环互踢）');

  // 对照：凭房间 token 换连接（刷新页面）仍是 resumed 恢复，旧连接同样收到 4001
  const c = new Client('K-C');
  await c.opened;
  c.send({ type: 'join', room: wa.room, name, token: b.token, user_token: la.token });
  const wc = await c.waitFor((m) => m.type === 'welcome', '凭房间 token 恢复');
  ok(wc.resumed === true && wc.player_id === b.playerId, '凭房间 token 恢复原座位');
  await b.closed;
  await until(() => b.closeInfo, '被顶替连接 close', 3000);
  ok(b.closeInfo.code === 4001, '凭房间 token 接管时旧连接同样收到 4001');
  c.close();
}

async function testDrawGuessLevelChat() {
  console.log('\n== 你画我猜：词库档位 / 纯聊天 ==');
  const h = new Client('WL-H');
  const a = new Client('WL-A');
  const b = new Client('WL-B');
  await Promise.all([h.opened, a.opened, b.opened]);
  await h.create('draw_guess', '词档主');
  await a.join(h.room, '词档甲');
  await b.join(h.room, '词档乙');
  const lobby = (await h.waitState((s) => s.players.length === 3, '三人到齐')).state;
  ok(lobby.game.word_level === 'mixed', '默认词库档位为标准（mixed）');

  // 非房主不能改；房主切到简单档：日志 + 视图
  a.action({ type: 'set_word_level', level: 'simple' });
  await a.waitFor((m) => m.type === 'error' && m.code === 'not_host', '非房主改词档被拒');
  h.action({ type: 'set_word_level', level: 'simple' });
  const lv = (await h.waitState((s) => s.game.word_level === 'simple', '房主切到简单档')).state;
  ok(lv.log.some((l) => l.text.includes('简单（两字词）')), '日志记录词库档位变更');
  await a.waitState((s) => s.game.word_level === 'simple', '猜者看到新词档');

  // 开始：候选取自两字词
  h.action({ type: 'start' });
  const choosing = (await h.waitState((s) => s.game.phase === 'choosing', '进入选词')).state;
  ok(Array.isArray(choosing.game.candidates) && choosing.game.candidates.length === 3, '给出 3 个候选词');
  ok(choosing.game.candidates.every((w) => w.length === 2), `简单档候选全为两字词（${choosing.game.candidates.join(' / ')}）`);
  // 对局中不能改词档
  h.action({ type: 'set_word_level', level: 'hard' });
  await h.waitFor((m) => m.type === 'error' && m.code === 'wrong_phase', '对局中改词档被拒');

  // 选词进入作画
  h.action({ type: 'pick_word', index: 0 });
  const drawing = (await h.waitState((s) => s.game.phase === 'drawing', '开始作画')).state;
  ok(drawing.game.word.length === 2, `简单档答案也是两字词（${drawing.game.word}）`);

  // 纯聊天：/ 开头 → 进日志，不进猜词记录、不算猜错；画手也能发
  const before = drawing.game.guesses.length;
  a.send({ type: 'guess', text: '/画得真好' });
  await h.waitState((s) => s.log.some((l) => l.text.includes('词档甲：画得真好')), '猜者聊天进入日志');
  await sleep(300);
  h.send({ type: 'guess', text: '/我慢慢画' });
  const afterChat = (await a.waitState((s) => s.log.some((l) => l.text.includes('词档主：我慢慢画')), '画手聊天进入日志')).state;
  ok(afterChat.game.guesses.length === before, '聊天不进入猜词记录');
  ok(!afterChat.game.guesses.some((g) => (g.text || '').includes('画得真好')), '猜词记录不含聊天内容');
  ok(afterChat.log.some((l) => l.text.includes('词档甲：画得真好')), '日志里有猜者与画手的聊天');
  ok(afterChat.game.phase === 'drawing', '聊天不影响作画阶段');
  // 对照：普通错误猜测仍进猜词记录
  await sleep(300);
  b.send({ type: 'guess', text: '肯定不对' });
  const afterWrong = (await a.waitState((s) => s.game.guesses.length === before + 1, '错误猜测进入猜词记录', 4000)).state;
  const lastGuess = afterWrong.game.guesses[afterWrong.game.guesses.length - 1];
  ok(lastGuess.text === '肯定不对' && lastGuess.correct === false, '普通猜测仍按猜词记录');

  h.close();
  a.close();
  b.close();
}

async function testUndercover() {
  console.log('\n== 谁是卧底：发词 / 轮流描述 / 投票淘汰 / 积分与战绩 ==');
  const sfx = Date.now().toString(36).slice(-4);
  const names = ['卧底甲', '卧底乙', '卧底丙', '卧底丁'].map((n) => n + sfx);
  const a = new Client('UC-A');
  const b = new Client('UC-B');
  const c = new Client('UC-C');
  const d = new Client('UC-D');
  const e = new Client('UC-E');
  const f = new Client('UC-F');
  await Promise.all([a.opened, b.opened, c.opened, d.opened, e.opened, f.opened]);

  const wa = await a.create('undercover', names[0]);
  const room = wa.room;
  ok(wa.user && wa.user.points === 0 && typeof wa.user_token === 'string', '建房欢迎信息带用户资料与凭证（0 积分）');
  const st0 = (await a.waitState((s) => s.game_kind === 'undercover' && s.game.phase === 'lobby', '卧底大厅')).state;
  ok(st0.game.participants.length === 0 && st0.game.alive.length === 0 && st0.game.your_word === null, '大厅未开局：没有参赛者也没有词');
  ok(st0.game.can_start === false, '不足 4 人房主不能开始');
  ok(st0.game.undercover_count === 1 && st0.game.speaker === null && st0.game.roles.length === 0, '大厅按人数预估卧底数，无发言者与身份');

  await b.join(room, names[1]);
  await c.join(room, names[2]);
  await d.join(room, names[3]);
  const ready = (await a.waitState((s) => s.players.length === 4 && s.game.can_start === true, '四人到齐可开始')).state;
  ok(ready.players.every((p) => p.points === 0), '四名玩家初始积分为 0');
  const dv = (await d.waitState((s) => s.players.length === 4, '丁看到四人')).state;
  ok(dv.game.can_start === false, '非房主不能开始');
  b.action({ type: 'start' });
  const toy = await b.waitFor((m) => m.type === 'error' && m.code === 'not_host', '非房主开局被拒');
  ok(toy.code === 'not_host', '非房主开始被拒（not_host）');

  // 房主开局：先看词（6 秒，不能发言），再进入 4 人轮流描述
  a.action({ type: 'start' });
  const reveal = (await a.waitState((s) => s.game.phase === 'reveal', '甲看到看词阶段')).state;
  ok(reveal.game.speaker === null && reveal.game.deadline_ms > reveal.now_ms, '开局先进入看词阶段并倒计时');
  ok(reveal.game.you_are_player === true && reveal.game.your_word, '看词阶段已拿到自己的词');
  ok(reveal.game.round_descriptions.length === 0, '看词阶段还没有描述');
  a.send({ type: 'guess', text: '我准备好了' });
  const revealErr = await a.waitFor((m) => m.type === 'error' && m.code === 'wrong_phase', '看词阶段不能发言');
  ok(revealErr.code === 'wrong_phase', '看词阶段发言被拒（wrong_phase）');
  const stA = (await a.waitState((s) => s.game.phase === 'describe', '看词结束进入描述阶段', 12000)).state;
  const gA = stA.game;
  ok(stA.log.some((l) => l.text.includes('第 1 轮描述开始') && l.text.includes(names[0])), '看词结束日志记录第 1 轮描述开始与首位发言者');
  ok(gA.round === 1 && gA.participants.length === 4 && gA.alive.length === 4, '开局：第 1 轮，4 人全部参战');
  ok(gA.speaker === a.playerId, '按座位顺序房主先描述');
  ok(gA.you_are_player === true && gA.you_alive === true && gA.your_role === null, '开局只知道自己是否参战，不公开身份');
  ok(gA.roles.length === 0 && gA.last_vote === null, '进行中不公开任何身份，也没有历史投票');

  // 收集四人的词：3 个平民词 + 1 个卧底词
  const plist = [[a, names[0]], [b, names[1]], [c, names[2]], [d, names[3]]];
  const words = {};
  const nameByPid = {};
  const clientByPid = {};
  for (const [cl, name] of plist) {
    const v = (await cl.waitState((s) => s.game.phase === 'describe', `${name} 拿到词`)).state.game;
    words[cl.playerId] = v.your_word;
    nameByPid[cl.playerId] = name;
    clientByPid[cl.playerId] = cl;
    ok(typeof v.your_word === 'string' && [...v.your_word].length >= 2, `${name} 拿到自己的词（${v.your_word}）`);
    ok(v.your_role === null && v.roles.length === 0, `${name} 看不到自己或他人的身份`);
  }
  const wcounts = {};
  for (const w of Object.values(words)) wcounts[w] = (wcounts[w] || 0) + 1;
  const wdistinct = Object.keys(wcounts);
  ok(wdistinct.length === 2, `4 人局出现两个不同的词（${wdistinct.join(' / ')}）`);
  ok(wdistinct.some((w) => wcounts[w] === 3) && wdistinct.some((w) => wcounts[w] === 1), '3 人拿平民词、1 人拿卧底词');
  const ucWord = wdistinct.find((w) => wcounts[w] === 1);
  const civWord = wdistinct.find((w) => w !== ucWord);
  const ucPid = Object.keys(words).find((pid) => words[pid] === ucWord);
  ok(gA.undercover_count === 1, '4 人局卧底人数为 1');
  // 隐私：每个人收到的原始快照里只有自己的词，绝不出现另一个词
  for (const [cl] of plist) {
    const raw = JSON.stringify(cl.state());
    if (cl.playerId === ucPid) {
      ok(raw.includes(ucWord) && !raw.includes(civWord), '卧底视图只含卧底词、不含平民词');
    } else {
      ok(raw.includes(civWord) && !raw.includes(ucWord), '平民视图只含平民词、不含卧底词');
    }
  }

  // 中途加入者观战：拿不到词、不能发言/投票
  await e.join(room, `观战${sfx}`);
  const ev = (await e.waitState((s) => s.game.phase === 'describe' && s.players.length === 5, '观战者视图')).state;
  ok(ev.game.you_are_player === false && ev.game.you_alive === false && ev.game.your_word === null && ev.game.your_role === null, '中途加入者观战：拿不到词、不公开身份');
  ok(ev.game.participants.length === 4 && !ev.game.participants.includes(e.playerId), '观战者不在本局参赛名单里');
  e.send({ type: 'guess', text: '我也来一句' });
  const eErr = await e.waitFor((m) => m.type === 'error' && m.code === 'not_alive', '观战者不能发言');
  ok(eErr.code === 'not_alive', '观战者发言被拒（not_alive）');

  // 描述顺序：非当前发言者、旁观者都被拒
  b.send({ type: 'guess', text: '抢答' });
  const bErr = await b.waitFor((m) => m.type === 'error' && m.code === 'not_your_turn', '非发言者不能描述');
  ok(bErr.code === 'not_your_turn', '非当前发言者不能描述（not_your_turn）');

  a.send({ type: 'guess', text: '是一种常见的东西' });
  const afterA = (await b.waitState((s) => s.game.speaker === b.playerId, '轮到乙')).state;
  ok(afterA.game.phase === 'describe', '描述完仍处于描述阶段');
  ok(afterA.game.speaker === b.playerId, '描述后自动轮到下一位');
  ok(afterA.log.some((l) => l.text.includes(`${names[0]} 描述：是一种常见的东西`)), '描述进入房间日志（显示昵称）');
  ok(afterA.game.round_descriptions.length === 1 && afterA.game.round_descriptions[0].text === '是一种常见的东西', '视图带本轮描述回顾（含发言者与内容）');
  ok(!afterA.log.some((l) => l.text.includes(`轮到 ${names[1]} 描述`)), '日志不再逐条写「轮到谁」，由界面展示当前发言者');
  await sleep(300);
  a.send({ type: 'guess', text: '补一句' });
  const aErr = await a.waitFor((m) => m.type === 'error' && m.code === 'not_your_turn', '描述过不能再发言');
  ok(aErr.code === 'not_your_turn', '已描述过的人不能重复发言');

  b.send({ type: 'guess', text: '我也是' });
  await c.waitState((s) => s.game.speaker === c.playerId, '轮到丙');
  c.send({ type: 'guess', text: '我也有一个' });
  await d.waitState((s) => s.game.speaker === d.playerId, '轮到丁');
  d.send({ type: 'guess', text: '大家都有' });
  const voting = (await a.waitState((s) => s.game.phase === 'voting', '进入投票阶段')).state;
  ok(voting.game.speaker === null && voting.game.deadline_ms > voting.now_ms, '全员描述完进入投票阶段并开始倒计时');
  ok(voting.log.some((l) => l.text.includes('进入投票阶段')), '日志宣布进入投票阶段');
  ok(voting.game.votes.length === 0 && voting.game.voted_count === 0, '投票阶段初始没有票');
  ok(voting.game.round_descriptions.length === 4, '投票阶段可回顾本轮 4 条描述');
  ok(voting.game.blind_vote === false, '默认是公开实时票型');

  // 投票校验：不能投自己 / 目标非法 / 观战者不能投
  a.action({ type: 'vote', target: a.playerId });
  const selfErr = await a.waitFor((m) => m.type === 'error' && m.code === 'self_vote', '不能投自己');
  ok(selfErr.code === 'self_vote', '不能投自己（self_vote）');
  a.action({ type: 'vote', target: 'p99' });
  const badT = await a.waitFor((m) => m.type === 'error' && m.code === 'bad_target', '目标非法');
  ok(badT.code === 'bad_target', '只能投给在场玩家（bad_target）');
  e.action({ type: 'vote', target: a.playerId });
  const spErr = await e.waitFor((m) => m.type === 'error' && m.code === 'not_alive', '观战不能投');
  ok(spErr.code === 'not_alive', '观战者不能投票（not_alive）');

  // 改票：甲先投乙，再改投丙；只保留最新一票
  a.action({ type: 'vote', target: b.playerId });
  await c.waitState((s) => s.game.votes.some((v) => v.voter === a.playerId && v.target === b.playerId), '甲投乙');
  ok(true, '投票写入公开票型（甲→乙）');
  a.action({ type: 'vote', target: c.playerId });
  const chg = (await a.waitState((s) => s.game.votes.length === 1 && s.game.votes[0].target === c.playerId, '甲改投丙')).state;
  ok(chg.log.some((l) => l.text.includes('改投')), '改票写入日志');

  // 投票阶段可以普通聊天（进日志，不影响票型）
  await sleep(300);
  a.send({ type: 'guess', text: '我怀疑丙' });
  const chatV = await b.waitFor(
    (m) => m.type === 'room_state' && m.state.log.some((l) => l.text.includes(`${names[0]}：我怀疑丙`)),
    '投票阶段聊天进日志'
  );
  ok(chatV.state.game.votes.length === 1, '投票阶段聊天不改变票型');

  // 第一轮：全员投一名平民 → 淘汰平民并公开身份，进入第 2 轮
  const pids = Object.keys(words);
  const civs = pids.filter((pid) => pid !== ucPid);
  const civ1 = civs[0];
  const civOther = pids.find((pid) => pid !== civ1);
  for (const pid of pids) {
    clientByPid[pid].action({ type: 'vote', target: pid === civ1 ? civOther : civ1 });
  }
  const r2 = (await a.waitState((s) => s.game.phase === 'describe' && s.game.round === 2, '淘汰平民后进入第 2 轮')).state;
  ok(r2.game.alive.length === 3 && !r2.game.alive.includes(civ1), '平民被淘汰，剩 3 人进入第 2 轮');
  const lv1 = r2.game.last_vote;
  ok(lv1 && lv1.round === 1 && lv1.eliminated === civ1 && lv1.role === 'civilian' && lv1.tie === false, '最近投票公开淘汰者及身份（平民）');
  ok(lv1.votes.length === 4 && lv1.votes.every((v) => v.voter !== v.target), '记录全部 4 票且无自投票');
  ok(r2.log.some((l) => l.text.includes('被淘汰') && l.text.includes('身份是平民')), '日志写明淘汰与身份');
  ok(r2.log.some((l) => l.text.includes(`第 1 轮描述开始`)), '日志保留各轮开始记录');
  const deadView = (await clientByPid[civ1].waitState((s) => s.game.round === 2 && s.game.you_alive === false, '被淘汰者视图')).state.game;
  ok(deadView.you_alive === false && deadView.your_role === 'civilian', '被淘汰者看到自己已出局及身份');
  ok(deadView.your_word === civWord, '被淘汰者仍保留自己的词');
  await sleep(300);
  clientByPid[civ1].send({ type: 'guess', text: '我还能说话吗' });
  const deadGuess = await clientByPid[civ1].waitFor((m) => m.type === 'error' && m.code === 'not_alive', '出局者再次发言被拒');
  ok(deadGuess.code === 'not_alive', '出局者不能再描述（not_alive）');

  // 第 2 轮：存活 3 人轮流描述 → 投票淘汰卧底 → 平民阵营获胜
  const alive2 = r2.game.alive;
  for (const pid of alive2) {
    await clientByPid[pid].waitState((s) => s.game.phase === 'describe' && s.game.speaker === pid, `第 2 轮轮到 ${nameByPid[pid]}`);
    await sleep(300);
    clientByPid[pid].send({ type: 'guess', text: `${nameByPid[pid]} 第二轮描述` });
  }
  const voting2 = (await a.waitState((s) => s.game.phase === 'voting' && s.game.round === 2, '第 2 轮进入投票')).state;
  ok(voting2.game.alive.length === 3 && voting2.game.votes.length === 0, '第 2 轮投票只有 3 名存活玩家');
  const otherAlive = alive2.find((pid) => pid !== ucPid);
  for (const pid of alive2) {
    clientByPid[pid].action({ type: 'vote', target: pid === ucPid ? otherAlive : ucPid });
  }
  const fin = (await a.waitState((s) => s.game.phase === 'finished', '卧底被淘汰后结算')).state;
  const fg = fin.game;
  ok(fg.winner === 'civilians', '卧底被淘汰 → 平民阵营获胜');
  ok(fg.result_text.includes('平民阵营获胜'), '结算文案写明平民阵营获胜');
  ok(fg.roles.length === 4, '结算公开全部 4 人的身份');
  const ucRole = fg.roles.find((r) => r.player === ucPid);
  ok(ucRole && ucRole.role === 'undercover' && ucRole.alive === false, '卧底身份公开且已出局');
  ok(fg.roles.filter((r) => r.role === 'undercover').length === 1, '全员身份里恰有 1 名卧底');
  ok(fg.alive.length === 2 && fg.roles.filter((r) => r.role === 'civilian' && r.alive).length === 2, '幸存 2 名平民');
  const ucName = nameByPid[ucPid];
  ok(fin.log.some((l) => l.text.includes('游戏结束') && l.text.includes('平民阵营获胜') && l.text.includes(ucName)), '日志写明胜方与卧底昵称');
  const lv2 = fg.last_vote;
  ok(lv2 && lv2.round === 2 && lv2.eliminated === ucPid && lv2.role === 'undercover' && lv2.votes.length === 3, '第 2 轮投票公开淘汰卧底');

  // 积分：平民 +30 / 卧底 +10；写入用户账户
  const ptsOf = (pid) => fin.players.find((p) => p.id === pid)?.points;
  ok(pids.every((pid) => ptsOf(pid) === (pid === ucPid ? 10 : 30)), '房间快照积分：平民 +30、卧底 +10');
  ok(fin.players.find((p) => p.id === e.playerId).points === 0, '观战者不参与积分结算');
  await sleep(300);
  a.send({ type: 'login', token: wa.user_token });
  const ownPts = await a.waitFor((m) => m.type === 'logged_in', '房主账户积分回读');
  ok(ownPts.user.points === (a.playerId === ucPid ? 10 : 30), `房主账户积分持久化（${ownPts.user.points}）`);

  // 战绩：阵营胜方记 winner_label，个人 winner 为 null；只记参赛者
  a.send({ type: 'list_matches' });
  const ml = await a.waitFor(
    (m) => m.type === 'match_list' && m.matches.some((x) => x.room === room && x.game === 'undercover'),
    '战绩包含谁是卧底'
  );
  const rec = ml.matches.find((x) => x.room === room && x.game === 'undercover');
  ok(rec.players.length === 4 && !rec.players.includes(`观战${sfx}`), '战绩只记 4 名参赛者，不含观战者');
  ok(rec.winner === null && rec.winner_label === '平民阵营', '战绩记录阵营胜方（winner_label=平民阵营）');
  ok(rec.points.length === 4 && rec.points.find((x) => x.name === ucName)?.points === 10 && rec.points.filter((x) => x.points === 30).length === 3, '战绩记录每人本局积分（3×30 + 1×10）');
  ok(typeof rec.detail === 'string' && rec.detail.includes('平民阵营获胜'), '战绩带结果说明');

  // 投票方式设置：非房主被拒；房主可在结算阶段切换为「盲投」，下一局生效
  b.action({ type: 'set_undercover_rules', blind_vote: true });
  const ruleErr = await b.waitFor((m) => m.type === 'error' && m.code === 'not_host', '非房主改投票方式被拒');
  ok(ruleErr.code === 'not_host', '非房主不能修改投票方式（not_host）');
  a.action({ type: 'set_undercover_rules', blind_vote: true });
  const ruleSet = (await a.waitState((s) => s.game.blind_vote === true, '房主切到盲投')).state;
  ok(ruleSet.game.blind_vote === true && ruleSet.game.can_config === true, '结算阶段房主可改投票方式（can_config）');
  ok(ruleSet.log.some((l) => l.text.includes('盲投')), '日志记录投票方式变更（盲投）');
  const ruleGuest = (await b.waitState((s) => s.game.blind_vote === true, '乙同步到盲投')).state;
  ok(ruleGuest.game.can_config === false, '非房主只有文案不能配置');

  // 再来一局：新加入的观战者参战；6 人局 2 名卧底（4 平民词 / 2 卧底词）
  await f.join(room, `观战二${sfx}`);
  const six = (await a.waitState((s) => s.players.length === 6 && s.game.phase === 'finished', '六人到齐（结算阶段）')).state;
  ok(six.game.can_start === true, '结算后房主可以再来一局（含中途加入者）');
  const fView = (await f.waitState((s) => s.game.phase === 'finished', '新加入者结算视图')).state.game;
  ok(fView.you_are_player === false && fView.your_word === null, '结算阶段加入者仍是观战视角');
  a.action({ type: 'start' });
  const g2r = (await a.waitState((s) => s.game.phase === 'reveal', '再来一局先看词')).state;
  ok(g2r.game.participants.length === 6 && g2r.game.alive.length === 6, '再来一局 6 人全部参战（含原观战者）');
  ok(g2r.game.undercover_count === 2, '6 人局卧底人数为 2');
  ok(g2r.game.last_vote === null && g2r.game.roles.length === 0, '新一局清空上局投票与身份');
  ok(g2r.game.blind_vote === true, '盲投设置沿用新一局');
  const g2 = (await a.waitState((s) => s.game.phase === 'describe' && s.game.round === 1, '看词结束开始第 1 轮', 12000)).state;
  const sixClients = [a, b, c, d, e, f];
  const g2Words = {};
  for (const cl of sixClients) {
    const v = (await cl.waitState((s) => s.game.phase === 'describe' && s.game.round === 1 && s.game.you_are_player === true, '6 人局词')).state.game;
    g2Words[cl.playerId] = v.your_word;
    ok(typeof v.your_word === 'string', `6 人局每人都有词（${v.your_word}）`);
  }
  const c2 = {};
  for (const w of Object.values(g2Words)) c2[w] = (c2[w] || 0) + 1;
  const dist2 = Object.keys(c2);
  ok(dist2.length === 2 && dist2.some((w) => c2[w] === 4) && dist2.some((w) => c2[w] === 2), '6 人局词分布 4 平民 + 2 卧底');
  ok(g2.game.speaker === a.playerId, '新一局从房主开始描述');

  // 6 人局盲投：每人只看到自己的票，voted_count 统计真实已投人数；全部投完后 last_vote 公开完整票型
  for (let i = 0; i < sixClients.length; i++) {
    const cl = sixClients[i];
    await cl.waitState((s) => s.game.phase === 'describe' && s.game.speaker === cl.playerId, `6 人局轮到 ${i + 1}`);
    await sleep(300);
    cl.send({ type: 'guess', text: `六人局描述${i + 1}` });
  }
  await a.waitState((s) => s.game.phase === 'voting' && s.game.round === 1, '6 人局进入盲投');
  await sleep(150);
  a.action({ type: 'vote', target: b.playerId });
  const blindA = (await a.waitState((s) => s.game.votes.some((v) => v.voter === a.playerId), '甲盲投一票')).state;
  ok(blindA.game.votes.length === 1 && blindA.game.votes[0].target === b.playerId && blindA.game.voted_count === 1, '盲投：自己能看到自己的票与已投人数');
  const blindB = (await b.waitState((s) => s.game.voted_count === 1, '乙同步已投人数')).state;
  ok(blindB.game.votes.length === 0 && blindB.game.voted_count === 1, '盲投：别人看不到甲投给了谁，只知道已投 1 人');
  const bMark = b.msgs.length;
  a.action({ type: 'vote', target: c.playerId });
  const blindChg = (await a.waitState((s) => s.game.votes.length === 1 && s.game.votes[0].target === c.playerId, '甲盲投改票')).state;
  ok(JSON.stringify(blindChg.log) === JSON.stringify(blindA.log), '盲投改票不写公开日志');
  const afterChange = await b.waitFor(m => m.type === 'room_state' && b.msgs.indexOf(m) >= bMark && m.state.game.voted_count === 1, '乙同步盲投改票后的快照');
  ok(afterChange.state.game.votes.length === 0 && JSON.stringify(afterChange.state.log) === JSON.stringify(blindB.log), '其他玩家的快照和日志都不泄露改票');
  // 其余 5 人投甲（甲已投丙）→ 甲 5 票被淘汰，计票后公开全部 6 票
  for (const cl of sixClients) {
    if (cl === a) continue;
    cl.action({ type: 'vote', target: a.playerId });
  }
  const afterBlind = (await a.waitState((s) => s.game.last_vote && s.game.last_vote.round === 1 && s.game.last_vote.votes.length === 6, '盲投计票后公开完整票型', 8000)).state;
  ok(afterBlind.game.last_vote.eliminated === a.playerId, '盲投计票结果：甲被淘汰');
  ok(afterBlind.game.last_vote.votes.length === 6, '计票后 last_vote 公开全部 6 票');
  ok(afterBlind.game.votes.length === 0 && afterBlind.game.voted_count === 0, '计票后清空当前票与已投计数');

  for (const cl of sixClients) cl.close();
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


async function testPlayerReadiness() {
  console.log('\n== Room preparation / ready gate ==');
  const stamp = Date.now().toString(36).slice(-5);
  for (const [game, minimum] of [['gomoku', 2], ['draw_guess', 3], ['tank', 2], ['undercover', 4], ['fighter',2]]) {
    const clients = [];
    try {
      const host = new Client(`ready-${game}-host`); clients.push(host);
      await host.opened;
      await host.create(game, `R${game[0]}${stamp}0`, true);
      for (let i = 1; i < minimum; i++) {
        const guest = new Client(`ready-${game}-${i}`); clients.push(guest);
        await guest.opened;
        await guest.join(host.room, `R${game[0]}${stamp}${i}`);
      }
      const state = () => host.state()?.readiness;
      await until(() => state()?.open && state().required === minimum, `${game} room waiting`);
      ok(state().enforced && state().ready_count === 0, `${game} starts unready`);
      host.action({type:'start'});
      await host.waitFor(m => m.type === 'error' && m.code === 'players_not_ready', `${game} server blocks early start`);
      ok(true, `${game} server blocks early start`);

      host.send({type:'ready', ready:true});
      await until(() => state()?.ready_count === 1, `${game} host ready`);
      host.send({type:'ready', ready:true});
      await sleep(100);
      ok(state().ready_count === 1, `${game} idempotent ready`);
      host.send({type:'ready', ready:false});
      await until(() => state()?.ready_count === 0, `${game} cancel ready`);
      ok(true, `${game} undo readiness`);

      if (game === 'gomoku') {
        const spectator = new Client('ready-spectator'); clients.push(spectator);
        await spectator.opened;
        await spectator.join(host.room, `Spec${stamp}`);
        await until(() => host.state()?.players.length === 3, 'spectator joined');
        ok(state().required === 2, 'Gomoku readiness excludes spectator');
        spectator.send({type:'ready',ready:true});
        await spectator.waitFor(m => m.type === 'error' && m.code === 'spectator', 'spectator rejected');
        const departing = clients[1];
        departing.send({type:'ready', ready:true});
        await until(() => state().ready_count === 1, 'guest ready before disconnect');
        departing.close(); await departing.closed;
        await until(() => host.state()?.players.some(p => p.id === departing.playerId && !p.online), 'guest offline');
        ok(state().ready_count === 0, 'disconnect cancels ready');
        const resumed = new Client('ready-resumed'); clients[1] = resumed;
        await resumed.opened;
        const welcome = await resumed.join(host.room, `R${game[0]}${stamp}1`, departing.token);
        ok(welcome.resumed, 'ready seat reconnects');
        await until(() => host.state()?.players.find(p => p.id === departing.playerId)?.online === true, 'guest returned');
        ok(state().ready_count === 0, 'reconnect does not auto-ready');
      }
      for (const p of clients.slice(0,minimum)) { p.send({type:'ready',ready:true}); }
      if (game === 'gomoku') {
        await until(() => host.state()?.game.phase === 'playing', 'Gomoku auto start');
      } else {
        await until(() => state()?.all_ready === true, `${game} all ready`);
        const g = host.state().game;
        ok(['lobby', 'finished'].includes(g.phase), `${game} waits for host`);
        host.action({type:'start'});
        await until(() => host.state()?.readiness?.open === false, `${game} host starts`);
      }
      ok(state().open === false && state().ready_count === 0, `${game} clears readiness on start`);
      host.send({type:'ready',ready:true});
      await host.waitFor(m => m.type === 'error' && m.code === 'wrong_phase', 'active game cannot ready');
      ok(true, `${game} rejects readiness in active game`);
    } finally { for (const c of clients) c.close(); }
  }
}

async function testSwitchGame() {
  console.log('\n== Switch game in the same room ==');
  const stamp = Date.now().toString(36).slice(-5);
  const clients = Array.from({length: 5}, (_, i) => new Client('switch-' + i));
  const [host, guest, third, fourth, fifth] = clients;
  const sendSwitch = (c, from, game) => c.send({type:'switch_game',from,game});
  const expectError = async (c, code) => {
    await c.waitFor(m => m.type === 'error' && m.code === code, code);
    ok(true, 'switch rejects ' + code);
  };
  try {
    await Promise.all(clients.map(c => c.opened));
    const welcome = await host.create('undercover', 'SwitchH' + stamp, true);
    for (let i = 1; i < clients.length; i++) await clients[i].join(welcome.room, 'Switch' + i + stamp);
    await until(() => host.state()?.players.length === 5, 'five members');
    const ids = host.state().players.map(p => p.id).join(',');
    ok(host.state().switch_games.length === 4 && guest.state().switch_games.length === 0, 'only host sees switching choices');
    sendSwitch(guest, 'undercover', 'gomoku'); await expectError(guest, 'not_host');
    sendSwitch(host, 'undercover', 'tank'); await expectError(host, 'switch_capacity');
    ok(host.state().game_kind === 'undercover' && host.state().players.length === 5, 'capacity rejection never removes seats');
    host.send({type:'guess', text:'Same table'});
    await host.waitState(s => s.log.some(x => x.text.includes('Same table')), 'room log before switch');
    host.send({type:'ready',ready:true});
    await host.waitState(s => s.readiness.ready_count === 1, 'host ready before switch');
    sendSwitch(host, 'undercover', 'draw_guess');
    const dg = (await host.waitState(s => s.game_kind === 'draw_guess', 'draw guess selected')).state;
    await guest.waitState(s => s.game_kind === 'draw_guess', 'guest switched');
    ok(dg.room === welcome.room && dg.players.map(p => p.id).join(',') === ids && dg.host === host.playerId, 'room, host and all seats retained');
    ok(dg.readiness.enforced && dg.readiness.ready_count === 0 && dg.log.some(x => x.text.includes('Same table')), 'switch resets readiness but preserves gate and chat');
    ok(dg.game.strokes_complete === true, 'switch invalidates canvas sync revision');
    sendSwitch(host, 'undercover', 'gomoku'); await expectError(host, 'stale_game');
    sendSwitch(host, 'draw_guess', 'gomoku');
    await host.waitState(s => s.game_kind === 'gomoku' && s.game.phase === 'waiting', 'gomoku waits');
    ok(host.state().readiness.required === 2, 'gomoku switching respects spectator seats');
    host.send({type:'ready',ready:true}); guest.send({type:'ready',ready:true});
    await host.waitState(s => s.game.phase === 'playing', 'both ready starts gomoku');
    ok(host.state().switch_games.length === 0, 'active game has no switch choices');
    sendSwitch(host, 'gomoku', 'draw_guess'); await expectError(host, 'wrong_phase');
    host.action({type:'resign'});
    const ended = (await host.waitState(s => s.game_kind === 'gomoku' && typeof s.game.phase === 'object', 'gomoku settled')).state;
    const score = ended.players.find(p => p.id === guest.playerId).points;
    ok(score >= 30, 'finished gomoku settled before switching');
    fifth.send({type:'leave'});
    await host.waitState(s => s.players.length === 4, 'fifth leaves');
    sendSwitch(host,'gomoku','tank');
    const tank = (await host.waitState(s => s.game_kind === 'tank', 'switch after settlement')).state;
    ok(tank.players.length === 4 && tank.players.find(p => p.id === guest.playerId).points === score, 'switch after settlement preserves points and seats');
    guest.close(); await guest.closed;
    await host.waitState(s => s.players.some(p => p.id === guest.playerId && !p.online), 'guest disconnected');
    const resumed = new Client('switch-resumed'); clients[1] = resumed;
    await resumed.opened;
    const w = await resumed.join(welcome.room, 'Switch1' + stamp, guest.token);
    ok(w.resumed && w.player_id === guest.playerId, 'same reconnect token works after game switch');
    const rv = (await resumed.waitState(s => s.game_kind === 'tank', 'resumed tank')).state;
    ok(rv.players.find(p => p.id === guest.playerId).points === score, 'reconnect keeps points');
    host.send({type:'list_rooms'});
    const list = await host.waitFor(m => m.type === 'room_list', 'room list');
    ok(list.rooms.some(r => r.room === welcome.room && r.game_kind === 'tank' && r.players === 4), 'hall lists the new game');
  } finally { for (const c of clients) c.close(); }

  const a = new Client('switch-manual-a'), b = new Client('switch-manual-b');
  try {
    await Promise.all([a.opened, b.opened]);
    await a.create('tank', 'SwitchMA' + stamp);
    await b.join(a.room, 'SwitchMB' + stamp);
    await a.waitState(s => s.players.length === 2, 'manual room joined');
    sendSwitch(a, 'tank', 'gomoku');
    const g = (await a.waitState(s => s.game_kind === 'gomoku', 'manual gomoku')).state;
    await b.waitState(s => s.game_kind === 'gomoku', 'guest manual gomoku');
    ok(g.game.phase === 'waiting' && g.game.manual_start && !g.readiness.enforced, 'ordinary room waits for host after switching to gomoku');
    b.action({type:'start'}); await expectError(b,'not_host');
    a.action({type:'start'});
    await a.waitState(s => s.game.phase === 'playing', 'manual gomoku starts');
    ok(true, 'host explicitly starts switched gomoku');
  } finally { a.close(); b.close(); }
}

async function testRoomManagement({waitForHandoff=true}={}) {
  console.log('\n== Room management and lobby filtering ==');
  const stamp = Date.now().toString(36).slice(-5);
  const host = new Client('manage-host'), b = new Client('manage-b'), c = new Client('manage-c'), finder = new Client('manage-finder');
  const clients = [host,b,c,finder];
  async function reject(cl, request, code) {
    const mark = cl.msgs.length;
    cl.send(request);
    await cl.waitFor(m => m.type === 'error' && m.code === code && cl.msgs.indexOf(m) >= mark, code);
    ok(true, 'management rejects ' + code);
  }
  try {
    await Promise.all(clients.map(cl => cl.opened));
    await host.create('tank','ManageH' + stamp);
    await b.join(host.room,'ManageB' + stamp);
    await c.join(host.room,'ManageC' + stamp);
    await host.waitState(s => s.players.length === 3, 'three seats');
    ok(host.state().can_manage_room && !b.state().can_manage_room, 'only host receives management permission');
    await reject(b,{type:'set_ready_gate',wait_ready:true},'not_host');
    await reject(b,{type:'transfer_host',target:c.playerId},'not_host');
    await reject(b,{type:'remove_offline',target:c.playerId},'not_host');
    host.send({type:'ready',ready:true});
    await host.waitState(s => s.readiness.ready_count === 1,'ready before gate changes');
    host.send({type:'set_ready_gate',wait_ready:true});
    const gated = (await host.waitState(s => s.readiness.enforced,'gate enabled')).state;
    ok(gated.readiness.ready_count === 0, 'changing gate resets readiness');
    await reject(host,{type:'remove_offline',target:c.playerId},'target_online');
    c.close(); await c.closed;
    await host.waitState(s => s.players.some(p => p.id === c.playerId && !p.online),'third seat offline');
    finder.send({type:'list_rooms',game:'tank'});
    const list = await finder.waitFor(m => m.type === 'room_list' && m.game === 'tank','filtered tank rooms');
    const listed = list.rooms.find(r => r.room === host.room);
    ok(list.rooms.every(r => r.game_kind === 'tank') && listed.players === 3 && listed.online_players === 2, 'filtered lobby shows occupied and online counts');
    ok(listed.readiness.enforced && listed.readiness.required === 3, 'lobby shows ready rule and occupied seats');
    finder.send({type:'list_rooms',game:'gomoku'});
    const other = await finder.waitFor(m => m.type === 'room_list' && m.game === 'gomoku','filtered gomoku rooms');
    ok(!other.rooms.some(r => r.room === host.room), 'other game excludes tank room');
    await reject(host,{type:'transfer_host',target:c.playerId},'target_offline');
    host.send({type:'transfer_host',target:b.playerId});
    const transferred = (await b.waitState(s => s.host === b.playerId && s.can_manage_room,'new host')).state;
    await host.waitState(s => s.host === b.playerId && !s.can_manage_room,'old host loses controls');
    ok(transferred.players.length === 3, 'transfer preserves seats');
    await reject(host,{type:'set_ready_gate',wait_ready:false},'not_host');
    b.send({type:'remove_offline',target:c.playerId});
    const removed = (await b.waitState(s => s.players.length === 2,'offline seat released')).state;
    ok(removed.players.every(p => p.id !== c.playerId) && removed.readiness.required === 2, 'offline seat removal unblocks readiness');
    const rejoin = new Client('manage-rejoin'); clients.push(rejoin);
    await rejoin.opened;
    const w = await rejoin.join(host.room,'ManageC' + stamp,c.token);
    ok(!w.resumed && w.player_id !== c.playerId, 'released player can rejoin as new seat');
    rejoin.send({type:'leave'});
    await b.waitState(s => s.players.length === 2,'guest leaves again');
    b.send({type:'set_ready_gate',wait_ready:false});
    await b.waitState(s => !s.readiness.enforced,'disable gate');
    b.action({type:'start'});
    await b.waitState(s => s.game.phase === 'playing','host starts');
    await reject(b,{type:'set_ready_gate',wait_ready:true},'wrong_phase');
    await reject(b,{type:'set_host_grace',secs:90},'wrong_phase');
    await reject(b,{type:'transfer_host',target:host.playerId},'wrong_phase');
    await reject(b,{type:'remove_offline',target:host.playerId},'wrong_phase');
  } finally { for (const cl of clients) cl.close(); }

  // Test real cleanup loop, not just a direct method call. A disconnected host
  // retains the seat/token, while management is handed off after the grace.
  const a = new Client('grace-host'), next = new Client('grace-next');
  let resumed, early;
  try {
    await Promise.all([a.opened,next.opened]);
    await a.create('draw_guess','GraceA' + stamp);
    await next.join(a.room,'GraceB' + stamp);
    await next.waitState(s => s.players.length === 2,'grace seats');
    ok(next.state().host_grace_secs === 60, 'default grace is 60 seconds');
    await reject(next,{type:'set_host_grace',secs:90},'not_host');
    await reject(a,{type:'set_host_grace',secs:121},'bad_host_grace');
    a.send({type:'set_host_grace',secs:30});
    await next.waitState(s => s.host_grace_secs === 30,'grace synced');
    a.close(); await a.closed;
    const initial = (await next.waitState(s => s.players.some(p => p.id === a.playerId && !p.online),'original host offline')).state;
    ok(initial.host === a.playerId, 'short disconnect preserves host during grace');
    early = new Client('grace-early'); await early.opened;
    const earlyWelcome = await early.join(a.room,'GraceA' + stamp,a.token);
    await next.waitState(s=>s.host===a.playerId && s.players.some(p=>p.id===a.playerId && p.online),'host reconnects within grace');
    ok(earlyWelcome.resumed && earlyWelcome.player_id===a.playerId,'early reconnect retains original host');
    if (!waitForHandoff) return; // 精简分发回归无需等待自动移交计时。
    early.close(); await early.closed;
    await next.waitState(s=>s.players.some(p=>p.id===a.playerId && !p.online),'host disconnected again');
    await sleep(16000);
    ok(next.state().host===a.playerId,'host remains after old 15-second grace');
    const takeover = (await next.waitState(s => s.host === next.playerId && s.can_manage_room,'automatic host handoff',25000)).state;
    ok(takeover.players.length === 2, 'automatic handoff preserves offline seat');
    resumed = new Client('grace-resumed'); await resumed.opened;
    const w = await resumed.join(a.room,'GraceA' + stamp,a.token);
    await resumed.waitState(s => s.host === next.playerId,'old host reconnected');
    ok(w.resumed && w.player_id === a.playerId && !resumed.state().can_manage_room, 'old host can reconnect without reclaiming ownership');
  } finally {a.close();next.close();early?.close();resumed?.close();}
}

async function testUndercoverRunoffReplay() {
  console.log('\n== Undercover blind runoff and final replay ==');
  const stamp = Date.now().toString(36).slice(-5);
  const clients = Array.from({length:5},(_,i)=>new Client('replay-'+i));
  const [a,b,c,d,spectator] = clients;
  const participants = clients.slice(0,4);
  try {
    await Promise.all(clients.map(c=>c.opened));
    await a.create('undercover','ReplayA'+stamp);
    for (let i=1;i<4;i++) await clients[i].join(a.room,'Replay'+i+stamp);
    await a.waitState(s=>s.players.length===4,'4 players');
    b.action({type:'set_undercover_runoff',enabled:true});
    await b.waitFor(m=>m.type==='error' && m.code==='not_host','guest cannot set runoff');
    a.action({type:'set_undercover_runoff',enabled:true});
    await b.waitState(s=>s.game.runoff_enabled,'runoff settings synced');
    a.action({type:'set_undercover_rules',blind_vote:true});
    await a.waitState(s=>s.game.blind_vote,'blind configured');
    a.action({type:'start'});
    const words = new Map();
    for (const cl of participants) {
      const v = (await cl.waitState(s=>s.game.phase==='reveal','word')).state;
      words.set(cl,v.game.your_word);
      ok(!v.game.replay && v.replay_names.length===0,'no replay or roster archive during game');
    }
    await spectator.join(a.room,'ReplaySpec'+stamp);
    const spec = (await spectator.waitState(s=>s.game.phase==='reveal','spectator reveal')).state;
    ok(!spec.game.your_word && !spec.game.replay,'spectator cannot see words or replay');
    const uc = participants.find(cl=>participants.filter(x=>words.get(x)===words.get(cl)).length===1);
    const civ = participants.find(cl=>cl!==uc);
    const others = participants.filter(cl=>cl!==uc && cl!==civ);
    for (let i=0;i<participants.length;i++) {
      const cl = participants[i];
      await cl.waitState(s=>s.game.phase==='describe'&&s.game.speaker===cl.playerId,'describe');
      cl.send({type:'guess',text:'Replay description '+i});
    }
    await a.waitState(s=>s.game.phase==='voting','first vote');
    for(const [cl,target] of [[uc,civ],[civ,uc],[others[0],uc],[others[1],civ]]) cl.action({type:'vote',target:target.playerId});
    const v = (await a.waitState(s=>s.game.runoff_candidates.length===2,'runoff')).state;
    ok(v.game.round===1 && v.game.phase==='voting' && v.game.last_vote.votes.length===4 && v.game.round_descriptions.length===4,'first tie keeps round, shows first tally and keeps descriptions');
    ok(!v.game.replay && v.game.votes.length===0,'runoff begins blind, replay still secret');
    uc.action({type:'vote',target:others[0].playerId});
    await uc.waitFor(m=>m.type==='error'&&m.code==='runoff_target','outside candidates rejected');
    ok(true,'runoff accepts only tied targets');
    spectator.send({type:'guess',text:'spectator secret'});
    await spectator.waitFor(m=>m.type==='error'&&m.code==='not_alive','spectator cannot discuss');
    ok(true,'spectator cannot influence voting chat');
    civ.action({type:'vote',target:uc.playerId});
    const privateView = (await others[0].waitState(s=>s.game.voted_count===1,'one runoff vote')).state;
    ok(privateView.game.votes.length===0 && !privateView.game.replay,'blind runoff hides votes from other players');
    for(const cl of participants.filter(cl=>cl!==civ)) cl.action({type:'vote',target:(cl===uc?civ:uc).playerId});
    const fin = (await a.waitState(s=>s.game.phase==='finished','runoff finished')).state;
    const rp = fin.game.replay;
    ok(rp.civilian_word===words.get(civ) && rp.undercover_word===words.get(uc),'both words revealed only at finish');
    ok(rp.rounds.length===1 && rp.rounds[0].descriptions.length===4 && rp.rounds[0].attempts.length===2,'replay includes descriptions and both tallies');
    ok(rp.rounds[0].attempts[1].runoff && rp.rounds[0].attempts[1].eliminated===uc.playerId,'runoff result recorded');
    const spectatorEnd = (await spectator.waitState(s=>s.game.phase==='finished','spectator replay')).state;
    ok(spectatorEnd.game.replay.undercover_word===rp.undercover_word && fin.replay_names.length===4,'finished replay accessible to observers with original names');
    // Player leaving after completion does not erase their replay name or role.
    const leaving = participants.find(cl=>cl!==a);
    leaving.send({type:'leave'});
    const after = (await a.waitState(s=>s.players.length===4,'player leaves after game')).state;
    ok(after.replay_names.some(n=>n.player===leaving.playerId) && after.game.replay.roles.some(r=>r.player===leaving.playerId && !r.left),'finished replay survives departed seat');
    a.action({type:'start'});
    const next = (await a.waitState(s=>s.game.phase==='reveal','next game')).state;
    ok(!next.game.replay && next.replay_names.length===0 && next.game.runoff_enabled,'new game clears old replay and keeps rules');
  } finally {for(const c of clients)c.close();}
}

async function testAccountPin(){
  console.log('\n== Optional account PIN / credential rotation / protected room resume ==');
  const suffix=Date.now().toString(36).slice(-5), name='PinOwner'+suffix;
  const host=new Client('pin-host'), other=new Client('pin-other'), settings=new Client('pin-settings'), attacker=new Client('pin-attacker'), resumed=new Client('pin-resume');
  const clients=[host,other,settings,attacker,resumed];
  const request=async(c,m,type,pred=()=>true)=>{
    const start=c.msgs.length;c.send(m);
    return c.waitFor(x=>x.type===type&&pred(x)&&c.msgs.indexOf(x)>=start,type,20000);
  };
  const reject=async(c,m,code)=>{await request(c,m,'error',x=>x.code===code);ok(true,'PIN rejects '+code+' via '+m.type);};
  try{
    await Promise.all(clients.map(c=>c.opened));
    const w=await host.create('gomoku',name);
    await other.join(w.room,'PinFriend'+suffix);
    await host.waitState(s=>s.game.phase==='playing','gomoku before protection');
    host.action({type:'resign'});
    await host.waitState(s=>s.players.find(p=>p.id===host.playerId)?.points===10,'points before PIN');
    ok(w.user.pin_enabled===false,'old nickname path stays unprotected');
    const initial=w.user_token;
    await reject(settings,{type:'set_account_pin',token:'bad-token',new_pin:'48392175',disable:false},'auth_revoked');
    await reject(settings,{type:'set_account_pin',token:initial,new_pin:'123456',disable:false},'invalid_pin');
    const protectedUser=await request(settings,{type:'set_account_pin',token:initial,new_pin:'48392175',disable:false},'account_pin_changed');
    ok(protectedUser.user.pin_enabled&&protectedUser.user.id===w.user.id&&protectedUser.user.points===10,'PIN preserves account identity and points');
    ok(protectedUser.token!==initial,'enabling PIN rotates bearer token');
    await Promise.race([host.closed,sleep(10000).then(()=>{throw new Error('old playing socket was not closed')})]);
    ok(host.closeInfo.code===4002,'old room socket revoked');
    await other.waitState(s=>s.players.some(p=>p.id===w.player_id&&!p.online),'revoked player offline');
    ok(other.state().players.length===2,'revoked seat retained for authenticated reconnect');
    await reject(attacker,{type:'login',nickname:name},'pin_required');
    await reject(attacker,{type:'login',token:initial},'unknown_user');
    await reject(attacker,{type:'create',game:'tank',name},'pin_required');
    await reject(attacker,{type:'join',room:w.room,name:'Fake',token:w.token},'pin_required');
    await reject(attacker,{type:'join',room:w.room,name,token:w.token,user_token:initial},'pin_required');
    await reject(attacker,{type:'quick_join',name},'pin_required');
    await reject(attacker,{type:'login',nickname:name,pin:'48392176'},'bad_pin');
    const logged=await request(resumed,{type:'login',nickname:name.toLowerCase(),pin:'48392175'},'logged_in');
    ok(logged.user.id===w.user.id&&logged.user.points===10&&logged.token===protectedUser.token,'PIN restores original case-insensitive account');
    const ret=await request(resumed,{type:'join',room:w.room,name,token:w.token,user_token:logged.token},'welcome');
    ok(ret.resumed&&ret.player_id===w.player_id&&ret.token!==w.token,'authorized resume preserves seat and rotates old room token');
    ok(ret.user.pin_enabled&&!JSON.stringify(ret.user).includes('48392175'),'public user profile never carries PIN');
    await reject(settings,{type:'set_account_pin',token:logged.token,current_pin:'48392176',new_pin:'73928164',disable:false},'bad_pin');
    await reject(settings,{type:'set_account_pin',token:logged.token,current_pin:'48392175',disable:false},'invalid_pin');
    const changed=await request(settings,{type:'set_account_pin',token:logged.token,current_pin:'48392175',new_pin:'73928164',disable:false},'account_pin_changed');
    ok(changed.token!==logged.token&&changed.user.points===10,'change PIN rotates token without changing points');
    await reject(attacker,{type:'login',nickname:name,pin:'48392175'},'bad_pin');
    const changedLogin=await request(attacker,{type:'login',nickname:name,pin:'73928164'},'logged_in');
    ok(changedLogin.token===changed.token,'changed PIN authenticates');
    await reject(settings,{type:'set_account_pin',token:changed.token,disable:true},'pin_required');
    const off=await request(settings,{type:'set_account_pin',token:changed.token,current_pin:'73928164',disable:true},'account_pin_changed');
    ok(!off.user.pin_enabled&&off.token!==changed.token,'explicit disable rotates token and restores nickname login');
    const unprotected=await request(attacker,{type:'login',nickname:name},'logged_in');
    ok(unprotected.user.points===10&&unprotected.user.id===w.user.id&&unprotected.token===off.token,'disabling retains account and score');
  }finally{for(const c of clients)c.close();}
}

try {
  if(process.env.RUNTIME_ONLY==='1'){
    await testSwitchGame();
    await testKickOtherTab();
    await testPlayerReadiness();
    await testDrawGuess();
    await testTank();
    await testFighter();
    await testUndercover();
    console.log('Game runtime WS checks passed: '+passed);process.exit(0);
  }
  if(process.env.ROOM_CORE_ONLY==='1'){
    await testAccountPin();
    await testRoomManagement({waitForHandoff:false});
    await testSwitchGame();
    await testDrawGuess();
    await testTank();
    await testUsersMatches();
    console.log('Validated '+checkedServerMessages+' real ServerMsg frames against Rust contract');
    console.log('Room core checks passed: '+passed);process.exit(0);
  }
  if(process.env.PARTY_ONLY==='1'){await testPartySeries();console.log('Party WS checks passed: '+passed);process.exit(0);}
  if(process.env.FIGHTER_ARENA_ONLY==='1'){await testFighterArenas();console.log('Fighter arena WS checks passed: '+passed);process.exit(0);}
  if(process.env.FIGHTER_TEAM_ONLY==='1'){await testFighterTeams();console.log('Fighter teams WS checks passed: '+passed);process.exit(0);}
  if(process.env.FIGHTER_ONLY==='1'){await testFighter();console.log('Fighter WS checks passed: '+passed);process.exit(0);}
  if(process.env.WS_HANDLERS_ONLY==='1'){
    await testRoomsAndPassword();
    await testAccountPin();
    await testRoomManagement({waitForHandoff:false});
    await testSwitchGame();
    await testDrawGuess();
    await testTank();
    await testUsersMatches();
    await testErrors();
    console.log('Validated '+checkedServerMessages+' real ServerMsg frames against Rust contract');
    console.log('WebSocket handler checks passed: '+passed);process.exit(0);
  }
  await testAccountPin();
  if(process.env.PIN_ONLY==='1'){console.log('PIN checks passed: '+passed);process.exit(0);}
  await testUndercoverRunoffReplay();
  if (process.env.REPLAY_ONLY==='1') {
    console.log('Replay checks passed: '+passed);
    process.exit(0);
  }
  await testRoomManagement();
  if (process.env.MANAGEMENT_ONLY === '1') {
    console.log('Room management checks passed: ' + passed);
    process.exit(0);
  }
  await testSwitchGame();
  if (process.env.SWITCH_ONLY === '1') {
    console.log('Switch checks passed: ' + passed);
    process.exit(0);
  }
  await testPlayerReadiness();
  if (process.env.READY_ONLY === '1') {
    console.log(`\nReadiness checks passed: ${passed}`);
    process.exit(0);
  }
  await testStaticHeaders();
  await testRoomsAndPassword();
  await testGomoku();
  await testDrawGuess();
  await testDrawGuessExtras();
  await testDrawRounds();
  await testWordBankNoRepeat();
  await testTimeControl();
  await testTank();
  await testDrawGuessLevelChat();
  await testUsersMatches();
  await testKickOtherTab();
  await testUndercover();
  await testFighter();
  await testFighterTeams();
  await testFighterArenas();
  await testPartySeries();
  await testErrors();
  console.log("Validated "+checkedServerMessages+" real ServerMsg frames against Rust contract");
  console.log(`\n全部通过（${passed} 项断言）`);
  process.exit(0);
} catch (e) {
  console.error('\n冒烟测试失败:', e.message);
  process.exit(1);
}
