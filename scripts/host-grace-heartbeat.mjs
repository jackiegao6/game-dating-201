// Exercise the server's native WebSocket heartbeat, rather than simulating
// an app-message blackout (normal browser sockets automatically answer Pong).
// Run against a local test server: BASE_URL=http://127.0.0.1:3000 node scripts/host-grace-heartbeat.mjs
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';

const base = new URL(process.env.BASE_URL || 'http://127.0.0.1:3000');
assert.equal(base.protocol,'http:','Use a local unencrypted test server');
const wsUrl = new URL('/ws',base);
wsUrl.protocol='ws:';
const pause = ms => new Promise(resolve => setTimeout(resolve,ms));
async function wait(fn,label,timeout=8000) {
  const deadline=Date.now()+timeout;
  while(Date.now()<deadline) {
    const v=fn(); if(v) return v;
    await pause(50);
  }
  throw new Error('Timed out: '+label);
}
function frame(json) {
  const payload=Buffer.from(JSON.stringify(json));
  assert.ok(payload.length<126);
  const mask=randomBytes(4);
  return Buffer.concat([Buffer.from([0x81,0x80|payload.length]),mask,Buffer.from(payload.map((v,i)=>v^mask[i%4]))]);
}
function normal() {
  const sock=new WebSocket(wsUrl);
  const messages=[];
  sock.addEventListener('message',e=>messages.push(JSON.parse(e.data)));
  return {sock,messages,opened:wait(()=>sock.readyState===WebSocket.OPEN,'normal socket')};
}
function latestState(c) { return c.messages.findLast(m=>m.type==='room_state')?.state; }

let host,guest,resumed;
try {
  host=net.connect(Number(base.port||80),base.hostname);
  const messages=[];
  let input=Buffer.alloc(0), upgraded=false, pingCount=0;
  host.on('data',chunk=>{
    input=Buffer.concat([input,chunk]);
    if(!upgraded) {
      const i=input.indexOf(Buffer.from([13,10,13,10]));
      if(i<0) return;
      assert.match(input.subarray(0,i).toString(),/^HTTP\/1\.1 101/);
      input=input.subarray(i+4); upgraded=true;
    }
    while(input.length>=2) {
      const op=input[0]&15;
      let len=input[1]&127,off=2;
      if(len===126) { if(input.length<4)return; len=input.readUInt16BE(2);off=4; }
      else if(len===127) { if(input.length<10)return; len=Number(input.readBigUInt64BE(2));off=10; }
      if(input.length<off+len)return;
      const body=input.subarray(off,off+len);input=input.subarray(off+len);
      if(op===1) messages.push(JSON.parse(body.toString()));
      if(op===9) pingCount++; // Deliberately never write a Pong.
    }
  });
  host.on('error',()=>{}); // Closing a half-open fixture may reset the TCP stream.
  await new Promise(resolve=>host.once('connect',resolve));
  const key=randomBytes(16).toString('base64');
  host.write(['GET /ws HTTP/1.1','Host: '+base.host,'Upgrade: websocket','Connection: Upgrade','Sec-WebSocket-Version: 13','Sec-WebSocket-Key: '+key,'',''].join(String.fromCharCode(13,10)));
  await wait(()=>upgraded,'raw socket upgrade');
  const stamp=Date.now().toString(36).slice(-5);
  const name='HalfOpen'+stamp;
  const started=Date.now();
  host.write(frame({type:'create',game:'draw_guess',name}));
  const welcome=await wait(()=>messages.find(m=>m.type==='welcome'),'raw host creates room');
  guest=normal(); await guest.opened;
  guest.sock.send(JSON.stringify({type:'join',room:welcome.room,name:'Online'+stamp}));
  await wait(()=>latestState(guest)?.players.length===2,'guest joins');
  assert.equal(latestState(guest).host_grace_secs,60);
  await pause(20000);
  assert.ok(pingCount>=1,'native Ping was received and deliberately unanswered');
  assert.ok(latestState(guest).players.find(p=>p.id===welcome.player_id)?.online,'not offline prematurely');
  assert.equal(latestState(guest).host,welcome.player_id);
  const offline=await wait(()=>{
    const state=latestState(guest);
    return state?.players.some(p=>p.id===welcome.player_id&&!p.online) && state;
  },'server identifies missing heartbeat',50000);
  const elapsed=Date.now()-started;
  assert.ok(elapsed>=44000 && elapsed<=70000,'heartbeat cutoff elapsed '+elapsed);
  assert.equal(offline.host,welcome.player_id,'grace starts only after offline is confirmed');
  console.log('PASS native Ping/Pong timeout distinguished from host grace ('+Math.round(elapsed/1000)+'s)');
  resumed=normal(); await resumed.opened;
  resumed.sock.send(JSON.stringify({type:'join',room:welcome.room,name,token:welcome.token}));
  const restored=await wait(()=>resumed.messages.find(m=>m.type==='welcome'),'resume half-open host');
  assert.equal(restored.player_id,welcome.player_id);
  await wait(()=>latestState(guest)?.players.some(p=>p.id===welcome.player_id&&p.online),'guest sees host online');
  assert.equal(latestState(guest).host,welcome.player_id);
  assert.equal(latestState(guest).players.length,2);
  console.log('PASS heartbeat reconnect retains the original host and seat');
} finally {
  host?.destroy(); guest?.sock.close(); resumed?.sock.close();
}
