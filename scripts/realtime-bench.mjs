// Run only against an isolated test server with a temporary DATA_DIR.
// BASE_URL and PERF_ROOMS, PERF_SECONDS control the synthetic local workload.
import {writeFile} from 'node:fs/promises';
const base=process.env.BASE_URL;
if(!base || !/^http:\/\/127\.0\.0\.1:\d+/.test(base) || new URL(base).port==='8080')throw Error('Use a separate localhost test port, not production 8080');
const rooms=Number(process.env.PERF_ROOMS||6),seconds=Number(process.env.PERF_SECONDS||6);
if(!Number.isInteger(rooms)||rooms<1||rooms>24||seconds<3||seconds>30)throw Error('Invalid benchmark workload');
const players=4,all=[],runId=Date.now().toString(36).slice(-5),sleep=ms=>new Promise(r=>setTimeout(r,ms));
let recording=false;
const quantile=(values,p)=>{const s=[...values].sort((a,b)=>a-b);return s.length?Number(s[Math.min(s.length-1,Math.ceil(s.length*p)-1)].toFixed(2)):null;};
class Client{
  constructor(){
    this.ws=new WebSocket(base.replace(/^http/,'ws')+'/ws');
    this.events=[];this.frames=[];this.rtts=[];this.perf=null;this.sent=0;this.last=null;this.gaps=0;this.trace=[];this.count=0;this.bytes=0;
    this.open=new Promise((resolve,reject)=>{this.ws.addEventListener('open',resolve,{once:true});this.ws.addEventListener('error',reject,{once:true});});
    this.ws.addEventListener('message',e=>{
      const m=JSON.parse(e.data),t=performance.now();
      if(m.type==='fighter_tick'){
        if(recording){
          if(this.last){this.frames.push(t-this.last.at);this.gaps+=Math.max(0,m.tick.seq-this.last.seq-1);}
          this.last={at:t,seq:m.tick.seq};this.count++;this.bytes+=Buffer.byteLength(e.data);this.trace.push({arrival:t,seq:m.tick.seq,now_ms:m.tick.now_ms});
        }
      }else if(m.type==='pong'){
        if(recording&&this.sent)this.rtts.push(t-this.sent);
        this.sent=0;if(m.performance)this.perf=m.performance;
      }else{
        this.events.push(m);if(this.events.length>80)this.events.shift();
      }
    });
  }
  send(m){this.ws.send(JSON.stringify(m));}
  async wait(pred){const deadline=performance.now()+8000;while(performance.now()<deadline){const i=this.events.findIndex(pred);if(i>=0)return this.events.splice(i,1)[0];await sleep(20);}throw Error('Timed out awaiting test room event');}
  async join(room,name){await this.open;this.send(room?{type:'join',room,name}:{type:'create',game:'fighter',name});return await this.wait(m=>m.type==='welcome');}
}
try{
  const groups=[];
  for(let i=0;i<rooms;i++){
    const a=new Client();all.push(a);const w=await a.join(null,'B'+runId+i+'A');const group=[a];
    for(let j=1;j<players;j++){const b=new Client();all.push(b);await b.join(w.room,'B'+runId+i+j);group.push(b);}
    await a.wait(m=>m.type==='room_state'&&m.state.players.length===players);groups.push(group);
  }
  for(const group of groups){group[0].send({type:'action',action:{type:'start'}});await group[0].wait(m=>m.type==='room_state'&&m.state.game.phase==='playing');}
  await sleep(1000);recording=true;
  const start=performance.now();
  const pulse=setInterval(()=>{
    for(const c of all){if(c.ws.readyState!==WebSocket.OPEN)continue;if(!c.sent){c.sent=performance.now();c.send({type:'ping'});}}
  },500);
  await sleep(seconds*1000);recording=false;clearInterval(pulse);
  const duration=(performance.now()-start)/1000;
  const frameCount=all.reduce((n,c)=>n+c.count,0);
  const report={rooms,clients:all.length,seconds:duration,frameCount,frameHzPerClient:Number((frameCount/duration/all.length).toFixed(2)),
    payloadBytes:all.reduce((n,c)=>n+c.bytes,0),payloadBytesPerSecondPerClient:Math.round(all.reduce((n,c)=>n+c.bytes,0)/duration/all.length),
    expectedRecipientCopies:frameCount,interval_p50_ms:quantile(all.flatMap(c=>c.frames),.5),interval_p95_ms:quantile(all.flatMap(c=>c.frames),.95),
    rtt_p50_ms:quantile(all.flatMap(c=>c.rtts),.5),rtt_p95_ms:quantile(all.flatMap(c=>c.rtts),.95),sequenceGaps:all.reduce((n,c)=>n+c.gaps,0),
    server:all.find(c=>c.perf)?.perf??null};
  console.log(JSON.stringify(report));
  if(process.env.PERF_TRACE_OUT)await writeFile(process.env.PERF_TRACE_OUT,JSON.stringify({report,trace:all[0].trace},null,2));
  if(frameCount<all.length*duration*15)throw Error('Realtime stream below half nominal rate');
  if(process.env.PERF_EXPECT_SIM_HZ){
    const hz=Number(process.env.PERF_EXPECT_SIM_HZ),m=report.server;
    if(!m||m.simulation_target_hz!==hz||m.sync_target_hz!==30)throw Error('unexpected target rates');
    if(Math.abs(m.tick_hz-hz)>hz*.15||Math.abs(m.sync_hz-30)>4)throw Error('actual scheduler rates outside tolerance');
    if(Math.abs(report.frameHzPerClient-30)>4||report.sequenceGaps!==0)throw Error('network frame rate or sequence continuity regression');
    const ratio=m.simulation_steps/m.encoded_frames;
    if(Math.abs(ratio-hz/30)>.3)throw Error('unexpected simulation-to-encode ratio');
  }
}finally{for(const c of all){try{c.ws.close();}catch{}}}
