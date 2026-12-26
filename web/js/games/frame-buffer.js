/** Server-time timeline and bounded adaptive playout shared by realtime games. */
export class FrameBuffer {
  constructor(capacity = 12) {
    this.capacity = capacity;
    this.frames = [];
    this.arrivals = [];
    this.targets = new Map();
    this.delays = new Map();
    this.holds = new Map();
    this.minTransit = null;
    this.gapP90 = 33;
    this.jitter = 0;
    this.excessP90 = 0;
    this.lastEstimate = -Infinity;
  }
  get length() { return this.frames.length; }
  get latest() { return this.frames.at(-1); }
  clear() {
    this.frames.length = 0;
    this.resetTiming();
  }
  // Browser background scheduling is not network jitter. Retain received state
  // but restart arrival estimates when the page becomes visible.
  resetTiming() {
    this.arrivals.length = 0;
    this.targets.clear();
    this.delays.clear();
    this.holds.clear();
    this.minTransit = null;
    this.gapP90 = 33;
    this.jitter = 0;
    this.excessP90 = 0;
    this.lastEstimate = -Infinity;
  }
  /** receivedAt=null is a room snapshot seed, not a live arrival sample. */
  push(frame, receivedAt = performance.now()) {
    if (this.latest && frame.seq <= this.latest.seq) return false;
    const prior=this.arrivals.at(-1);
    if ((this.latest && frame.now_ms < this.latest.now_ms) ||
        (prior && receivedAt!==null && receivedAt-prior.at>1000)) this.clear();
    this.frames.push(frame);
    while (this.frames.length > this.capacity) this.frames.shift();
    if (receivedAt!==null) {
      const prev=this.arrivals.at(-1);
      const transit=receivedAt-frame.now_ms;
      if(prev){
        const variation=Math.abs((receivedAt-prev.at)-(frame.now_ms-prev.server));
        this.jitter=this.jitter*.85+variation*.15;
      }
      this.arrivals.push({at:receivedAt,server:frame.now_ms,transit});
      while(this.arrivals.length>90||receivedAt-this.arrivals[0].at>3000)this.arrivals.shift();
      // Re-estimate at most four times per second; never sort on the render path.
      if(receivedAt-this.lastEstimate>=250 || this.minTransit===null){
        this.lastEstimate=receivedAt;
        this.minTransit=Math.min(...this.arrivals.map(a=>a.transit));
        const percentile=xs=>{xs.sort((a,b)=>a-b);return xs[Math.max(0,Math.ceil(xs.length*.9)-1)]??0;};
        this.excessP90=percentile(this.arrivals.map(a=>Math.max(0,a.transit-this.minTransit)));
        this.gapP90=percentile(this.arrivals.slice(1).map((a,i)=>Math.max(0,a.at-this.arrivals[i].at)))||33;
      }
    }
    return true;
  }
  /** A separate target for each delay (local avatar vs remote). Never rewind. */
  playoutTime(localNow, baseDelay, fallbackServerNow) {
    const delay=Math.min(180,Math.max(baseDelay,this.gapP90+8+Math.min(80,this.jitter*2+this.excessP90)));
    // Reduce accumulated delay slowly; increase promptly when jitter rises.
    const previous=this.delays.get(baseDelay);
    const smooth=previous===undefined?delay:delay>=previous?delay:Math.max(delay,previous-0.5);
    this.delays.set(baseDelay,smooth);
    const serverNow=this.minTransit===null?fallbackServerNow:localNow-this.minTransit;
    const desired=serverNow-smooth;
    const target=Math.max(this.targets.get(baseDelay)??-Infinity,desired);
    this.targets.set(baseDelay,target);
    if(this.latest){
      const h=this.holds.get(baseDelay)??{start:localNow,n:0,holds:0,ratio:null};
      h.n++;if(target>=this.latest.now_ms)h.holds++;
      if(localNow-h.start>=1000){h.ratio=h.holds/h.n*100;h.start=localNow;h.n=0;h.holds=0;}
      this.holds.set(baseDelay,h);
    }
    return target;
  }
  networkStats(now=performance.now()) {
    const newest=this.arrivals.at(-1);
    if(!newest||now-newest.at>1500)return {framesHz:null,jitterMs:null,delayMs:null,localDelayMs:null,holdPct:null};
    const recent=this.arrivals.filter(a=>now-a.at<=1500);
    const span=recent.at(-1)?.at-recent[0]?.at;
    const delays=[...this.delays.values()];
    const holds=[...this.holds.values()].map(h=>h.ratio).filter(v=>v!==null);
    return {framesHz:recent.length>1&&span>0?(recent.length-1)*1000/span:null,
      jitterMs:this.jitter,delayMs:delays.length?Math.max(...delays):null,localDelayMs:delays.length?Math.min(...delays):null,holdPct:holds.length?Math.max(...holds):null};
  }
  sample(time) {
    const first = this.frames[0], last = this.latest;
    if (!first) return null;
    if (time <= first.now_ms) return { before:first, after:first, ratio:0 };
    if (time >= last.now_ms) return { before:last, after:last, ratio:0 };
    for (let i = 1; i < this.frames.length; i++) {
      const before = this.frames[i-1], after = this.frames[i];
      if (time <= after.now_ms) {
        return { before, after, ratio: Math.max(0, Math.min(1,
          (time-before.now_ms)/Math.max(1,after.now_ms-before.now_ms))) };
      }
    }
    return { before:last, after:last, ratio:0 };
  }
}
