// @ts-check
// WebSocket 连接管理：自动重连（指数退避，上限 5s）、状态回调、发送队列。
// 主动心跳：连接静默 25s 后发应用层 ping；发出 ping 后 10s 内没有任何消息（含 pong）
// 就判定为半开连接并立即重连，不干等 TCP 超时。

import { isMessageEnvelope, validateClientMessage } from './wire-contract.js';

/** @typedef {import('./protocol.generated.js').ClientMsg} ClientMsg */
/** @typedef {import('./protocol.generated.js').ServerMsg} ServerMsg */
/** @typedef {{onMessage?:(message:ServerMsg)=>void,onStatus?:(status:string)=>void,onOpen?:()=>void,onKicked?:(code:number)=>void}} ConnectionCallbacks */

const SILENT_MS = 25000;
const PONG_TIMEOUT_MS = 10000;
const WATCHDOG_MS = 5000;

export class Connection {
  /** @param {ConnectionCallbacks} callbacks */
  constructor({ onMessage, onStatus, onOpen, onKicked }) {
    this.onMessage = onMessage;
    this.onStatus = onStatus;
    this.onOpen = onOpen;
    // 关闭码 4001：被同一账号的另一个连接顶替（服务端不会再让本连接占座），不自动重连
    this.onKicked = onKicked;
    this.ws = null;
    this.timer = null;
    this.attempt = 0;
    this.intentional = false;
    this.backoff = [400, 800, 1600, 3000, 5000];
    this.lastMessageAt = 0;
    this.pingSentAt = 0;
    this.performanceEnabled = false;
    /** @type {ReturnType<typeof setInterval>|null} */
    this.performanceTimer = null;
    /** @type {number|null} */
    this.probeSentAt = null;
    /** @type {{rtt:number,jitter:number,receivedAt:number,server:import('./protocol.generated.js').RealtimePerformance|null}|null} */
    this.performanceStats = null;
    this.watchdog = setInterval(() => this.checkAlive(), WATCHDOG_MS);
  }

  get isOpen() {
    return !!this.ws && this.ws.readyState === WebSocket.OPEN;
  }

  ensureOpen() {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;
    this.intentional = false;
    this.open();
  }

  open() {
    if (this.ws) return;
    this.onStatus && this.onStatus('connecting');
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    let ws;
    try {
      ws = new WebSocket(`${proto}://${location.host}/ws`);
    } catch (e) {
      this.onStatus && this.onStatus('closed');
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.attempt = 0;
      this.lastMessageAt = Date.now();
      this.pingSentAt = 0;
      this.probeSentAt = null;
      this.performanceStats = null;
      this.onStatus && this.onStatus('open');
      this.onOpen && this.onOpen();
      if(this.performanceEnabled)this.sendPing();
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this.lastMessageAt = Date.now();
      this.pingSentAt = 0;
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch (e) {
        console.warn('bad message', e);
        return;
      }
      if (!isMessageEnvelope(msg)) { console.warn("invalid protocol envelope"); return; }
      if(msg.type==='pong')this.acceptPong(msg);
      this.onMessage && this.onMessage(msg);
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.probeSentAt = null;
      this.performanceStats = null;
      const code = ev && typeof ev.code === 'number' ? ev.code : 0;
      this.onStatus && this.onStatus('closed');
      if (code === 4001 || code === 4002) {
        // 被同账号的另一个连接顶替：停止自动重连，交给上层退出房间并提示（避免两个标签页互相顶号循环）
        this.intentional = true;
        this.onKicked && this.onKicked(code);
        return;
      }
      if (!this.intentional) this.scheduleReconnect();
    };
    ws.onerror = () => {};
  }

  scheduleReconnect() {
    if (this.timer || this.intentional) return;
    const delay = this.backoff[Math.min(this.attempt, this.backoff.length - 1)];
    this.attempt++;
    this.onStatus && this.onStatus('connecting');
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.intentional) this.open();
    }, delay);
  }

  /** 看门狗：定期检查连接是否还活着。 */
  checkAlive() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const now = Date.now();
    if (this.pingSentAt) {
      // 已经发过 ping 且在等回音：超过 10s 仍没有任何消息 → 半开连接，主动重连
      if (now - this.pingSentAt >= PONG_TIMEOUT_MS) this.forceReconnect();
      return;
    }
    if (now - this.lastMessageAt >= SILENT_MS) {
      if (!this.sendPing()) this.forceReconnect();
    }
  }

  /** Toggle lightweight probes without changing the liveness watchdog. */
  setPerformanceEnabled(enabled) {
    if(this.performanceEnabled===enabled)return;
    this.performanceEnabled=enabled;
    this.performanceStats=null;
    if(this.performanceTimer!==null){clearInterval(this.performanceTimer);this.performanceTimer=null;}
    if(enabled){
      if(this.isOpen)this.sendPing();
      this.performanceTimer=setInterval(()=>{if(this.isOpen)this.sendPing();},2000);
    }
  }

  sendPing(){
    const at=performance.now();
    if(this.probeSentAt!==null&&at-this.probeSentAt<PONG_TIMEOUT_MS)return true;
    if(!this.isOpen)return false;
    this.probeSentAt=at;
    this.pingSentAt=Date.now();
    if(this.send({type:'ping'}))return true;
    this.probeSentAt=null;
    this.pingSentAt=0;
    return false;
  }

  /** @param {{performance?:import('./protocol.generated.js').RealtimePerformance|null}} msg */
  acceptPong(msg){
    if(this.probeSentAt===null)return;
    const at=performance.now(),rtt=at-this.probeSentAt;
    this.probeSentAt=null;
    if(!this.performanceEnabled)return;
    const old=this.performanceStats;
    this.performanceStats={rtt,jitter:old?old.jitter*.75+Math.abs(rtt-old.rtt)*.25:0,
      receivedAt:at,server:msg.performance??null};
  }

  getPerformance(){
    const stats=this.performanceStats;
    return this.isOpen&&this.performanceEnabled&&stats&&performance.now()-stats.receivedAt<6000?stats:null;
  }

  /** 丢弃当前 socket 并立即重连（旧 socket 的 onclose 会被忽略，不走延迟重连）。 */
  forceReconnect() {
    this.pingSentAt = 0;
    this.probeSentAt = null;
    this.performanceStats = null;
    const ws = this.ws;
    this.ws = null;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (ws) {
      try { ws.close(); } catch (e) { /* ignore */ }
    }
    if (this.intentional) return;
    this.attempt = 0;
    this.open();
  }

  /** @param {ClientMsg} obj */
  send(obj) {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    const error = validateClientMessage(obj);
    if (error) {
      console.warn("invalid client protocol: " + error);
      return false;
    }
    try {
      ws.send(JSON.stringify(obj));
      return true;
    } catch (e) {
      return false;
    }
  }

  disconnect() {
    this.intentional = true;
    this.setPerformanceEnabled(false);
    this.probeSentAt = null;
    this.pingSentAt = 0;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try { ws.close(); } catch (e) { /* ignore */ }
    }
    this.onStatus && this.onStatus('idle');
  }
}
