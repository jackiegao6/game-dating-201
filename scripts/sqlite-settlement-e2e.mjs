// Node 24+: independent server with synthetic legacy SQLite/JSONL data.
// Set SERVER_BIN to a compiled party-server executable. Never uses DATA_DIR
// from the caller or modifies a running service. Test fixture remains in tmp.
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import assert from 'node:assert/strict';

const bin = process.env.SERVER_BIN;
assert.ok(bin, 'Set SERVER_BIN to the test server executable');
const dir = await mkdtemp(join(tmpdir(),'party-sqlite-e2e-'));
const dbPath = join(dir,'party.db');
const old = {ts:1000,game:'gomoku',room:'OLD234',players:['Alice','Bob'],winner:'Alice',
  winner_label:null,points:[{name:'Alice',points:30},{name:'Bob',points:10}],detail:'legacy'};
const bytes = JSON.stringify(old)+'\n';
await writeFile(join(dir,'matches.jsonl.1'),bytes);
await writeFile(join(dir,'matches.jsonl'),bytes);
let db = new DatabaseSync(dbPath);
db.exec("CREATE TABLE users(id TEXT PRIMARY KEY,nickname TEXT NOT NULL UNIQUE COLLATE NOCASE,token TEXT NOT NULL UNIQUE,points INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL);"+
  "INSERT INTO users VALUES('a','Alice','a-token',80,100),('b','Bob','b-token',40,100);");
db.close(); db = null;
const pause = ms => new Promise(r=>setTimeout(r,ms));
let passed=0;
function ok(condition,label) { assert.ok(condition,label); passed++; console.log('PASS '+label); }
async function wait(fn,label,ms=8000) {
  const deadline=Date.now()+ms;
  while(Date.now()<deadline){const v=await fn(); if(v)return v; await pause(80);}
  throw new Error('Timeout: '+label);
}
async function unusedPort() {
  const s=createServer().listen(0,'127.0.0.1');
  await once(s,'listening'); const port=s.address().port;
  s.close(); await once(s,'close'); return port;
}
let child, base, logs='';
const clients=[];
async function start() {
  const port=await unusedPort(); base='http://127.0.0.1:'+port;
  child=spawn(resolve(bin),[],{windowsHide:true,env:{...process.env,DATA_DIR:dir,PORT:String(port),WEB_DIR:resolve('web'),OFFLINE_KEEP:'180'},stdio:['ignore','pipe','pipe']});
  logs='';
  for(const stream of [child.stdout,child.stderr])stream.on('data',data=>{logs=(logs+data.toString()).slice(-20000);});
  await wait(async()=>{if(child.exitCode!==null)throw new Error('Server stopped: '+logs); try{return (await fetch(base+'/healthz')).ok;}catch{return false;}},'server start',15000);
}
async function stop() {
  for(const c of clients.splice(0))c.ws.close();
  if(child && child.exitCode===null){const exited=once(child,'exit');child.kill();await exited;}
  child=null;
}
async function client() {
  const ws=new WebSocket(base.replace('http','ws')+'/ws');
  const msgs=[];
  ws.addEventListener('message',e=>msgs.push(JSON.parse(e.data)));
  await wait(()=>ws.readyState===WebSocket.OPEN,'socket open');
  const c={ws,msgs,send:m=>ws.send(JSON.stringify(m)),
    state:()=>msgs.findLast(m=>m.type==='room_state')?.state,
    request:async (m,type)=>{const mark=msgs.length;ws.send(JSON.stringify(m));return wait(()=>msgs.slice(mark).find(x=>x.type===type),type);}};
  clients.push(c);return c;
}
async function balance(c,token){return (await c.request({type:'login',token},'logged_in')).user.points;}
async function history(c){return (await c.request({type:'list_matches'},'match_list')).matches;}
const points=(c,name)=>c.state()?.players.find(p=>p.name===name)?.points;
const inject=()=>db.exec("CREATE TRIGGER test_failure BEFORE UPDATE OF points ON users WHEN OLD.nickname='Bob' BEGIN SELECT RAISE(ABORT,'test failure'); END;");
const recover=()=>db.exec("DROP TRIGGER test_failure;");
try {
  await start();
  const lobby=await client(), a=await client(), b=await client(), other=await client();
  ok(await balance(lobby,'a-token')===80 && await balance(lobby,'b-token')===40,'legacy credentials and totals preserved');
  ok((await history(lobby)).length===2,'both identical archived/main matches imported');
  const welcome=await a.request({type:'create',game:'gomoku',name:'Alice',user_token:'a-token'},'welcome');
  await b.request({type:'join',room:welcome.room,name:'Bob',user_token:'b-token'},'welcome');
  await other.request({type:'create',game:'undercover',name:'Alice',user_token:'a-token'},'welcome');
  await wait(()=>a.state()?.game.phase==='playing' && b.state()?.game.phase==='playing','gomoku started');
  db=new DatabaseSync(dbPath);db.exec('PRAGMA busy_timeout=3000');
  inject();
  a.send({type:'action',action:{type:'resign'}});
  await wait(()=>a.state()?.settlement_pending && b.state()?.settlement_pending,'persistent failure exposed');
  ok(points(a,'Alice')===80 && points(b,'Bob')===40,'failed write shows previous committed balances');
  ok((await history(lobby)).length===2,'no partial history record');
  ok(a.state().log.some(l=>l.text.includes('暂未入账')) && !a.state().log.some(l=>l.text.includes('本局积分：')),'no fabricated award log');
  recover();
  await wait(()=>a.state()?.settlement_pending===false && points(a,'Alice')===90 && points(b,'Bob')===70,'automatic settlement retry',16000);
  ok((await history(lobby)).length===3,'recovered transaction stores exactly one new match');
  await wait(()=>points(other,'Alice')===90,'other room balance refreshes',16000);
  ok(true,'cross-room cumulative points synchronized');
  // A second failed result must survive explicit departure of everyone.
  a.send({type:'action',action:{type:'rematch'}});
  b.send({type:'action',action:{type:'rematch'}});
  await wait(()=>a.state()?.game.phase==='playing' && b.state()?.game.phase==='playing','rematch started');
  inject(); b.send({type:'action',action:{type:'resign'}});
  await wait(()=>a.state()?.settlement_pending,'second failed result');
  await a.request({type:'leave'},'notice'); await b.request({type:'leave'},'notice');
  ok((await history(lobby)).length===3,'empty room does not publish failed result');
  const probe=await client();
  ok((await probe.request({type:'join',room:welcome.room,name:'Probe'},'error')).code==='room_not_found','pending empty room is not joinable');
  recover();
  await wait(async()=>(await history(lobby)).length===4,'empty room retry commits',16000);
  ok(await balance(lobby,'a-token')===120 && await balance(lobby,'b-token')===80,'empty room settlement retained and applied once');
  const personal=await lobby.request({type:'list_player_matches',nickname:'alice'},'player_matches');
  ok(personal.matches.length===4,'personal history contains legacy and new games');
  const leaderboard=(await lobby.request({type:'list_leaderboard'},'leaderboard')).entries;
  ok(leaderboard[0].nickname==='Alice' && leaderboard[0].points===120 && leaderboard[1].points===80,'leaderboard matches committed balances');
  db.close();db=null;
  await stop();await start();
  const re=await client();
  ok(await balance(re,'a-token')===120 && await balance(re,'b-token')===80,'restart does not re-award legacy or new points');
  ok((await history(re)).length===4,'restart retains exactly four records');
  const copies=(await readdir(dir)).filter(n=>n.startsWith('backup-before-matches-'));
  ok(copies.length===1,'migration backup produced exactly once');
  ok(await readFile(join(dir,'matches.jsonl'),'utf8')===bytes && await readFile(join(dir,'matches.jsonl.1'),'utf8')===bytes,'legacy sources unchanged');
  db=new DatabaseSync(dbPath);
  ok(db.prepare('PRAGMA integrity_check').get().integrity_check==='ok','SQLite integrity check');
  ok(db.prepare('PRAGMA foreign_key_check').all().length===0,'foreign keys intact');
  ok(db.prepare('SELECT COUNT(*) AS n FROM match_players').get().n===8,'all participant rows retained');
  db.close();db=null;
  console.log('SQLite end-to-end checks passed: '+passed+'; fixture: '+dir);
} catch(error) {
  console.error(error,logs);process.exitCode=1;
} finally {
  db?.close();await stop();
}
