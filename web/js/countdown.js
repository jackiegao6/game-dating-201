// @ts-check
// All four games share the same authoritative last-ten-seconds presentation.
// Values are milliseconds remaining, calculated from the server deadline.
/** @param {number|null|undefined} remainMs @param {boolean} [paused] @returns {{seconds:number|null,urgent:boolean,pulse:boolean}} */
export function countdownState(remainMs,paused=false){
  if(typeof remainMs!=='number'||!Number.isFinite(remainMs))return {seconds:null,urgent:false,pulse:false};
  const ms=Math.max(0,remainMs);
  const urgent=ms<=10000;
  return {seconds:Math.ceil(ms/1000),urgent,pulse:urgent&&ms>0&&!paused};
}
/** @param {number} seconds @returns {string} */
export function formatClock(seconds){
  return String(Math.floor(seconds/60)).padStart(2,'0')+':'+String(seconds%60).padStart(2,'0');
}
/** @param {Element} text @param {number|null|undefined} remainMs
 * @param {{format?:'clock'|'seconds',paused?:boolean,fill?:HTMLElement|null,totalMs?:number}} [options] */
export function paintCountdown(text,remainMs,{format='seconds',paused=false,fill=null,totalMs=0}={}){
  const state=countdownState(remainMs,paused);
  const value=state.seconds===null?'':format==='clock'?formatClock(state.seconds):state.seconds+'s';
  if(text.textContent!==value)text.textContent=value;
  text.classList.toggle('countdown-urgent',state.urgent);
  text.classList.toggle('countdown-pulse',state.pulse);
  if(fill){
    const ratio=state.seconds===null||totalMs<=0?0:Math.max(0,Math.min(1,Number(remainMs)/totalMs));
    // Scale on the compositor; no changing the bar's layout width every tick.
    const transform='scaleX('+ratio+')';
    if(fill.style.transform!==transform)fill.style.transform=transform;
    fill.classList.toggle('low',state.urgent);
  }
  return state;
}
