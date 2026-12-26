// @ts-check
// Local tabletop cues. Only authoritative, recipient-specific views determine
// actionability; the key is a turn/phase identity, never a ticking timestamp.
import { requireElement } from './dom-types.js';

/** @typedef {{key:string,label:string,detail:string,attention:'turn'|'event'|'waiting'}} Cue */
/** @typedef {{visual:boolean,title:boolean,sound:boolean,vibrate:boolean}} Preferences */
const PREF_KEY = 'party.turnReminder.v1';
/** @type {Preferences} */
const DEFAULTS = {visual:true,title:true,sound:false,vibrate:false};

/** @param {import('./protocol.generated.js').RoomView} v @returns {Cue|null} */
export function turnCueFor(v) {
  if (!v.players.some(p=>p.id===v.you&&p.online)) return null;
  const g=v.game;
  const prefix=v.room+':'+g.kind+':';
  /** @param {string} key @param {string} label @param {string} detail @param {Cue['attention']} attention @returns {Cue} */
  const cue=(key,label,detail,attention)=>({key:prefix+key,label,detail,attention});
  switch(g.kind){
    case 'gomoku':
      if(g.phase!=='playing'||!g.your_stone)return null;
      if(g.undo_request && g.undo_request!==v.you)
        return cue('undo:'+g.last_move,'请回应悔棋','对手正在等待你的决定','turn');
      if(g.can_place)
        return cue('move:'+g.turn+':'+(g.last_move??'first'),'轮到你落子','执'+(g.your_stone===1?'黑':'白')+'棋 · 在棋盘上走一步','turn');
      return cue('wait','等对手落子','轮到你时会亮起这张纸签','waiting');
    case 'draw_guess':
      if(!g.you_are_player)return null;
      if(g.phase==='choosing')
        return g.can_pick ? cue('choose:'+g.round,'轮到你选词','选好题目，再开始作画','turn')
          : cue('wait-choose','等画手选词','本轮马上开始','waiting');
      if(g.phase==='drawing'){
        if(g.you_are_drawer)return cue('draw:'+g.round,'轮到你画画','让大家猜猜你的作品','turn');
        if(!g.you_guessed)return cue('guess:'+g.round,'开始猜词','观察画作，试着猜出答案','turn');
        return cue('guessed','你已猜中','等其他好友完成本轮','waiting');
      }
      if(g.phase==='reveal')return cue('revealed','本轮结束','马上进入下一轮','waiting');
      return null;
    case 'undercover':
      if(g.phase==='lobby'||g.phase==='finished'||!g.you_are_player)return null;
      if(!g.you_alive)return cue('spectate','本局观战中','等待好友完成对局','waiting');
      if(g.phase==='reveal')return cue('reveal:'+g.round,'查看你的词语','记住词，别让别人看到','turn');
      if(g.phase==='describe'){
        if(g.speaker===v.you)return cue('describe:'+g.round+':'+g.speaker,'轮到你描述','用一句话描述自己的词','turn');
        return cue('wait-describe','等好友描述','留意每个人说的话','waiting');
      }
      if(g.phase==='voting'){
        const runoff=(g.runoff_candidates||[]).length>0;
        if(!g.votes.some(x=>x.voter===v.you))
          return cue('vote:'+g.round+':'+g.deadline_ms,runoff?'加赛 · 请投票':'轮到你投票','选出你怀疑的玩家','turn');
        return cue('voted','你已投票','等待本轮投票结果','waiting');
      }
      return null;
    case 'fighter':
      if(g.phase!=='playing'||!g.you_are_player)return null;
      return cue('start:'+g.deadline_ms,'擂台开战！',g.round_mode==='teams'?'双人协作 · 击倒敌方全队':'拳脚相对 · 最后存活者胜','event');
    case 'tank':
      if(g.phase!=='playing'||!g.you_are_player)return null;
      return cue('start:'+g.deadline_ms,'实时对局进行中','注意战场变化，和好友一起玩','event');
  }
}

/** @returns {Preferences} */
function readPreferences(){
  try{
    const p=JSON.parse(localStorage.getItem(PREF_KEY)||'null');
    if(p&&typeof p==='object')return {
      visual:typeof p.visual==='boolean'?p.visual:DEFAULTS.visual,
      title:typeof p.title==='boolean'?p.title:DEFAULTS.title,
      sound:typeof p.sound==='boolean'?p.sound:DEFAULTS.sound,
      vibrate:typeof p.vibrate==='boolean'?p.vibrate:DEFAULTS.vibrate,
    };
  }catch{/* local storage unavailable */}
  return {...DEFAULTS};
}

// Original, short non-musical wooden tap: a damped noise transient, no samples,
// melody or network requests. AudioContext is unlocked only via user interaction.
function createTap(){
  /** @type {AudioContext|null} */
  let ctx=null;
  function prime(){
    try{
      if(!window.AudioContext)return;
      ctx ||= new AudioContext();
      if(ctx.state==='suspended')ctx.resume().catch(()=>{});
    }catch{/* optional browser feature */}
  }
  function play(){
    if(!ctx||ctx.state!=='running')return;
    try{
      const size=Math.max(1,Math.floor(ctx.sampleRate*0.11));
      const buffer=ctx.createBuffer(1,size,ctx.sampleRate), data=buffer.getChannelData(0);
      for(let i=0;i<size;i++)data[i]=(Math.random()*2-1)*Math.exp(-9*i/size);
      const src=ctx.createBufferSource(), filter=ctx.createBiquadFilter(), gain=ctx.createGain();
      src.buffer=buffer;filter.type='bandpass';filter.frequency.value=1100;filter.Q.value=1.2;
      gain.gain.value=0.20;src.connect(filter).connect(gain).connect(ctx.destination);src.start();
      src.onended=()=>{src.disconnect();filter.disconnect();gain.disconnect();};
    }catch{/* audio is optional, never interrupt gameplay */}
  }
  return {prime,play};
}

export function createTurnReminder(){
  let prefs=readPreferences();
  const tap=createTap();
  const baseTitle=document.title;
  /** @type {Cue|null} */ let current=null;
  /** @type {string|null} */ let lastKey=null;
  /** @type {HTMLElement|null} */ let panel=null,label=null,detail=null;
  let eventUntil=0,titleTimer=0,eventTimer=0;
  let titleOn=false, suspended=false;
  const reduced=()=>window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  function stopTitle(){
    if(titleTimer)window.clearInterval(titleTimer);
    titleTimer=0;titleOn=false;if(document.title!==baseTitle)document.title=baseTitle;
  }
  function refreshTitle(){
    const eligible=current && (current.attention==='turn'||(current.attention==='event'&&Date.now()<eventUntil));
    if(suspended||!prefs.title||!document.hidden||!eligible){stopTitle();return;}
    // Repeated snapshots must not reset the off half of the title pulse.
    if(titleTimer)return;
    const text=current?.label+' · '+baseTitle;
    document.title=text;
    if(reduced())return;
    titleOn=true;
    titleTimer=window.setInterval(()=>{
      titleOn=!titleOn;
      document.title=titleOn?text:baseTitle;
    },1300);
  }
  document.addEventListener('visibilitychange',refreshTitle);
  // Keep one listener for the entire application, not one per room/snapshot.
  const prime=()=>{if(prefs.sound)tap.prime();};
  document.addEventListener('pointerdown',prime,{passive:true});
  document.addEventListener('keydown',prime);
  function paint(pop=false){
    if(!panel||!label||!detail)return;
    panel.hidden=!prefs.visual||!current;
    if(!current){panel.classList.remove('cue-pop');return;}
    const a=suspended?'waiting':current.attention;
    panel.dataset.attention=a;
    const heading=suspended?'连接中 · 等待同步':current.label;
    const body=suspended?'恢复连接后会继续提醒':current.detail;
    if(label.textContent!==heading)label.textContent=heading;
    if(detail.textContent!==body)detail.textContent=body;
    if(pop && prefs.visual && !suspended){
      panel.classList.remove('cue-pop');
      void panel.offsetWidth;
      panel.classList.add('cue-pop');
    }else if(a==='waiting')panel.classList.remove('cue-pop');
  }
  function bind(){
    panel=requireElement('turn-cue',HTMLElement);
    label=requireElement('turn-cue-label',HTMLElement);
    detail=requireElement('turn-cue-detail',HTMLElement);
    /** @type {Array<keyof Preferences>} */
    const keys=['visual','title','sound','vibrate'];
    for(const key of keys){
      const input=requireElement('reminder-'+key,HTMLInputElement);
      input.checked=prefs[key];
      if(key==='vibrate'&&typeof navigator.vibrate!=='function'){
        input.disabled=true;input.title='当前浏览器不支持震动';
      }
      input.addEventListener('change',()=>{
        prefs={...prefs,[key]:input.checked};
        try{localStorage.setItem(PREF_KEY,JSON.stringify(prefs));}catch{/* ignore */}
        if(key==='sound'&&prefs.sound)tap.prime();
        paint();stopTitle();refreshTitle();
      });
    }
    paint();
  }
  /** @param {import('./protocol.generated.js').RoomView|null} view @param {string} status */
  function update(view,status){
    if(status!=='open'){suspend();return;}
    suspended=false;
    const next=view?turnCueFor(view):null;
    const key=next?.key??null;
    const changed=key!==lastKey;
    current=next;lastKey=key;
    const pop=!!next && changed && next.attention!=='waiting';
    paint(pop);
    if(changed){
      stopTitle();
      if(eventTimer)window.clearTimeout(eventTimer);
      eventUntil=next?.attention==='event'?Date.now()+3000:0;
      if(eventUntil)eventTimer=window.setTimeout(()=>{eventTimer=0;refreshTitle();},3000);
      if(pop){
        if(prefs.sound)tap.play();
        if(prefs.vibrate&&!document.hidden){try{navigator.vibrate?.(70);}catch{/* optional */}}
      }
    }
    refreshTitle();
  }
  function suspend(){suspended=true;stopTitle();paint();}
  function clear(){
    current=null;lastKey=null;suspended=false;eventUntil=0;
    if(eventTimer)window.clearTimeout(eventTimer);
    eventTimer=0;stopTitle();paint();
    panel=label=detail=null;
  }
  return {bind,update,suspend,clear};
}
