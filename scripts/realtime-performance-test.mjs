import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {FrameBuffer} from '../web/js/games/frame-buffer.js';
import {validateWire} from '../web/js/wire-contract.js';

function compare(trace){
  const b=new FrameBuffer(),minTransit=Math.min(...trace.map(f=>f.arrival-f.now_ms));
  let next=0,oldHolds=0,newHolds=0,frames=0,lastTarget=-Infinity,maxDelay=0;
  for(let t=trace[0].arrival;t<=trace.at(-1).arrival;t+=1000/60){
    while(next<trace.length&&trace[next].arrival<=t){const f=trace[next++];b.push(f,f.arrival);}
    if(!b.latest)continue;
    const target=b.playoutTime(t,45,t-minTransit);
    assert.ok(target>=lastTarget,'playout target never rewinds');
    lastTarget=target;
    maxDelay=Math.max(maxDelay,b.networkStats(t).delayMs??0);
    if(t<trace[0].arrival+500)continue;
    frames++;
    if(t-minTransit-25>=b.latest.now_ms)oldHolds++;
    if(target>=b.latest.now_ms)newHolds++;
  }
  return {frames,oldHoldPct:100*oldHolds/frames,newHoldPct:100*newHolds/frames,maxDelayMs:maxDelay};
}

// Ordered WebSocket trace under bursts of delay. A late frame cannot overtake
// an earlier one. This deliberately separates delivery jitter from tick size.
let last=-Infinity;
const synthetic=Array.from({length:210},(_,i)=>{
  const now_ms=1000000+i*33,delay=20+([0,3,12,35,5,60,0,15][i%8]);
  const arrival=Math.max(last+.1,i*33+delay);last=arrival;
  return {seq:i+1,now_ms,arrival};
});
const result=compare(synthetic);
assert.ok(result.oldHoldPct>result.newHoldPct,'adaptive playout reduces empty-buffer samples');
assert.ok(result.maxDelayMs<=180,'delay has a hard upper bound');
console.log('CONTROLLED_JITTER '+JSON.stringify(result));
if(process.env.PERF_TRACE_INPUT){
  const trace=JSON.parse(await readFile(process.env.PERF_TRACE_INPUT,'utf8')).trace;
  if(trace.length>20)console.log('MEASURED_TRACE '+JSON.stringify(compare(trace)));
}
const b=new FrameBuffer();b.push({seq:1,now_ms:1000},10);b.push({seq:2,now_ms:1033},43);
assert.equal(b.push({seq:1,now_ms:1000},50),false);
b.push({seq:3,now_ms:800},70);assert.equal(b.length,1,'server clock rollback resets timeline');
b.push({seq:4,now_ms:2000},1500);assert.equal(b.length,1,'long gap resets timeline');
assert.equal(b.networkStats(3100).framesHz,null,'stale stream does not claim live fps');
b.resetTiming();assert.equal(b.length,1,'visibility reset preserves authoritative state');
b.push({seq:5,now_ms:2033},null);assert.equal(b.networkStats(3200).framesHz,null,'background receive is not an arrival sample');
b.push({seq:6,now_ms:2066},3200);assert.equal(b.networkStats(3200).jitterMs,0,'visible arrival starts fresh timing');
assert.equal(validateWire('ServerMsg',{type:'pong'},{strict:true}),null,'legacy pong accepted');
console.log('Realtime performance checks passed');
