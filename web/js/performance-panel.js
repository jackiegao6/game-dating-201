// @ts-check
import { setText } from './dom-patch.js';
const KEY='party.performance-panel';

/** @param {number|null|undefined} value @param {string} unit */
function fmt(value,unit=''){
  return typeof value==='number'&&Number.isFinite(value)?(Math.abs(value)<10?value.toFixed(1):Math.round(value).toString())+unit:'—';
}

/** @param {import('./net.js').Connection} conn @param {()=>import('./controller-types.js').GameController|null} game */
export function createPerformancePanel(conn,game){
  /** @type {HTMLElement|null} */ let panel=null;
  /** @type {HTMLInputElement|null} */ let toggle=null;
  /** @type {ReturnType<typeof setInterval>|null} */ let timer=null;
  /** @type {Record<string,HTMLElement|null>} */ let nodes={};
  function write(key,value){const el=nodes[key];if(el)setText(el,value);}
  function refresh(){
    if(!panel||panel.hidden)return;
    const net=conn.getPerformance(),local=game()?.performance?.(),server=net?.server;
    const rtt=net?.rtt;
    write('rtt',fmt(rtt,' ms'));
    write('rttHint',net?'抖动 '+fmt(net.jitter,' ms'):(conn.isOpen?'正在采样':'已断开'));
    const fps=local?.paused?'暂停':local?.running?fmt(local.fps,' FPS'):local?'未开局':'非实时游戏';
    write('fps',fps);
    write('frames',local?.running?fmt(local.framesHz,' Hz'):'—');
    write('frameHint',local?.running?'抖动 '+fmt(local.jitterMs,' ms')+' · 等待 '+fmt(local.holdPct,'%'):'实时帧流');
    const delay=local?.delayMs,from=local?.localDelayMs;
    write('delay',local?.running&&delay!=null?(from!=null&&Math.round(from)!==Math.round(delay)?Math.round(from)+'–'+Math.round(delay)+' ms':fmt(delay,' ms')):'—');
    write('tick',server?((server.sync_hz??0)>0?fmt(server.tick_hz)+' / '+fmt(server.sync_hz,' Hz'):fmt(server.tick_hz,' Hz')):'—');
    write('tickHint',server?'耗时 '+fmt(server.tick_p95_ms,' ms')+' P95 · 均值 '+fmt(server.tick_avg_ms,' ms'):(net?'当前服务端未提供':'正在采样'));
    write('fanout',server?server.encoded_frames+' → '+server.frame_recipients:'—');
    write('fanoutHint',server?'近 '+(server.window_ms/1000).toFixed(1)+' 秒 · '+server.active_rooms+' 房间':'编码 → 投递');
    panel.dataset.rtt=typeof rtt==='number'?String(rtt):'';
    panel.dataset.fps=local?.fps==null?'':String(local.fps);
    panel.dataset.tick=server?String(server.tick_hz):'';
    panel.dataset.sync=server?.sync_hz?String(server.sync_hz):'';
    panel.dataset.delay=delay==null?'':String(delay);
    panel.dataset.overruns=server?String(server.over_budget_ticks):'';
  }
  function apply(enabled){
    if(!panel)return;
    panel.hidden=!enabled;
    conn.setPerformanceEnabled(enabled);
    if(timer!==null){clearInterval(timer);timer=null;}
    if(enabled){refresh();timer=setInterval(refresh,500);}
  }
  function changed(){
    const enabled=!!toggle?.checked;
    try{localStorage.setItem(KEY,enabled?'1':'0');}catch{}
    apply(enabled);
  }
  function clear(){
    if(timer!==null){clearInterval(timer);timer=null;}
    toggle?.removeEventListener('change',changed);
    conn.setPerformanceEnabled(false);
    panel=null;toggle=null;nodes={};
  }
  /** @param {HTMLElement} root @param {HTMLInputElement} checkbox */
  function bind(root,checkbox){
    clear();panel=root;toggle=checkbox;
    for(const node of root.querySelectorAll('[data-perf]')){
      if(node instanceof HTMLElement&&node.dataset.perf)nodes[node.dataset.perf]=node;
    }
    let enabled=false;
    try{enabled=localStorage.getItem(KEY)==='1';}catch{}
    checkbox.checked=enabled;
    checkbox.addEventListener('change',changed);
    apply(enabled);
  }
  return {bind,clear,refresh};
}
