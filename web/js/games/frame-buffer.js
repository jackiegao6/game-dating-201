/** Small, ordered server-time timeline shared by realtime game renderers. */
export class FrameBuffer {
  constructor(capacity = 8) {
    this.capacity = capacity;
    this.frames = [];
  }
  get length() { return this.frames.length; }
  get latest() { return this.frames.at(-1); }
  clear() { this.frames.length = 0; }
  push(frame) {
    if (this.latest && frame.seq <= this.latest.seq) return false;
    // A server clock correction (or snapshot seed slightly ahead of the first
    // live frame) must not freeze the scene: start a fresh time span.
    if (this.latest && frame.now_ms < this.latest.now_ms) this.clear();
    this.frames.push(frame);
    while (this.frames.length > this.capacity) this.frames.shift();
    return true;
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
