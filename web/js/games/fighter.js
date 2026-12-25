import { FIGHTER_WIDTH as W,FIGHTER_HEIGHT as H,FIGHTER_HP } from '../protocol.generated.js';
import { paintCountdown } from '../countdown.js';
import { esc } from '../view-utils.js';
import { setMarkup,setText } from '../dom-patch.js';

const PALETTE=['#bc604a','#4a8295','#79924e','#8e699b'];
const LABELS=['朱雀','青锋','苍竹','紫电'];
const KEYS={KeyA:'left',ArrowLeft:'left',KeyD:'right',ArrowRight:'right',KeyW:'jump',ArrowUp:'jump',Space:'jump',KeyJ:'punch',KeyK:'kick',KeyL:'guard',KeyI:'special'};
const EMPTY=()=>({left:false,right:false,jump:false,punch:false,kick:false,guard:false,special:false});
const GROUND=H-59;
export function createFighter(stage,ctx){
  stage.innerHTML='<section class="fg-wrap"><header class="fg-head"><div><div class="fg-kicker">PAPER ARENA · 自由格斗</div><strong>纸上擂台</strong></div><div id="fg-clock" class="fg-clock"></div></header><div class="fg-hud" id="fg-hud"></div><div class="fg-arena"><canvas class="fg-canvas" aria-label="格斗擂台"></canvas><div class="fg-overlay"></div></div><div class="fg-controls" aria-label="格斗操作"><div class="fg-buttons"><button data-key="left" aria-label="向左">◀<small>A</small></button><button data-key="right" aria-label="向右">▶<small>D</small></button><button data-key="jump">跳跃<small>W</small></button></div><div class="fg-buttons"><button data-key="punch">轻拳<small>J</small></button><button data-key="kick">重踢<small>K</small></button><button data-key="guard">防御<small>L</small></button><button data-key="special">奥义<small>I</small></button></div></div><p class="fg-help">轻拳快、重踢远，朝向对手防御可减少伤害；命中或防御积累气槽，60 气释放奥义。最后存活获胜，限时结束按生命值排名。</p></section>';
  const root=stage.querySelector('.fg-wrap'), canvas=stage.querySelector('canvas'), c=canvas.getContext('2d'),hud=stage.querySelector('#fg-hud'),timer=stage.querySelector('#fg-clock'),overlay=stage.querySelector('.fg-overlay'),buttons=[...stage.querySelectorAll('[data-key]')];
  const settings=stage.closest('.room')?.querySelector('dialog');
  let view=null,buffer=[],particles=[],raf=0,lastHud=0,input=EMPTY(),lastWire='',pressed=new Set(),pointers=new Map(),destroyed=false;
  let colors=new Map(),lastOverlay='',roundKey=0,knownNames=new Map();
  const nameOf=pid=>knownNames.get(pid)||ctx.nameOf(pid);
  const reduced=matchMedia('(prefers-reduced-motion: reduce)');
  function active(){return view?.phase==='playing'&&view.you_are_player&&(buffer.at(-1)?.fighters??view.fighters).some(f=>f.player===ctx.me()&&f.hp>0);}
  function blocked(){return document.hidden||!!settings?.open||!!document.querySelector('dialog[open]');}
  function send(force=false){let next=JSON.stringify(input);if(force||lastWire!==next){if(ctx.send({type:'fighter_input',input}))lastWire=next;else{pressed.clear();pointers.clear();input=EMPTY();lastWire='';}}}
  function syncInput(){
    const old=input;input=EMPTY();
    if(active()&&!blocked()){
      for(const code of pressed)if(KEYS[code])input[KEYS[code]]=true;
      for(const key of pointers.values())input[key]=true;
    }
    buttons.forEach(b=>b.classList.toggle('active',input[b.dataset.key]));
    if(JSON.stringify(old)!==JSON.stringify(input))send();
  }
  function release(){pressed.clear();pointers.clear();syncInput();}
  function keydown(e){
    if(!active()||blocked()||/^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(e.target?.tagName||'')||e.target?.isContentEditable||!KEYS[e.code])return;
    e.preventDefault();pressed.add(e.code);syncInput();
  }
  function keyup(e){if(!pressed.has(e.code))return;pressed.delete(e.code);e.preventDefault();syncInput();}
  function pointerDown(e){if(!active()||blocked())return;e.preventDefault();const b=e.currentTarget;b.setPointerCapture(e.pointerId);pointers.set(e.pointerId,b.dataset.key);syncInput();}
  function pointerUp(e){pointers.delete(e.pointerId);syncInput();}
  buttons.forEach(b=>{b.addEventListener('pointerdown',pointerDown);b.addEventListener('pointerup',pointerUp);b.addEventListener('pointercancel',pointerUp);b.addEventListener('lostpointercapture',pointerUp);});
  window.addEventListener('keydown',keydown);window.addEventListener('keyup',keyup);window.addEventListener('blur',release);
  document.addEventListener('visibilitychange',release);
  const heartbeat=setInterval(()=>{if(blocked()||!active())release();else if(Object.values(input).some(Boolean))send(true);},200);
  function resize(){const rect=canvas.getBoundingClientRect();const dpr=Math.min(2,devicePixelRatio||1);const w=Math.max(1,Math.round(rect.width*dpr)),h=Math.max(1,Math.round(rect.height*dpr));if(canvas.width!==w||canvas.height!==h){canvas.width=w;canvas.height=h;} schedule();}
  const ro=new ResizeObserver(resize);ro.observe(canvas);
  function line(points,color,width=3){c.strokeStyle=color;c.lineWidth=width;c.lineCap='round';c.lineJoin='round';c.beginPath();points.forEach(([x,y],i)=>i?c.lineTo(x,y):c.moveTo(x,y));c.stroke();}
  function oval(x,y,rx,ry,fill,stroke='#3c4137',width=3){c.beginPath();c.ellipse(x,y,rx,ry,0,0,Math.PI*2);c.fillStyle=fill;c.fill();if(stroke){c.strokeStyle=stroke;c.lineWidth=width;c.stroke();}}
  function poly(points,fill,stroke='#3c4137',width=3){c.beginPath();points.forEach(([x,y],i)=>i?c.lineTo(x,y):c.moveTo(x,y));c.closePath();c.fillStyle=fill;c.fill();c.strokeStyle=stroke;c.lineWidth=width;c.stroke();}
  function background(){
    c.fillStyle='#f7e8c7';c.fillRect(0,0,W,H);
    c.fillStyle='#eed7a6';c.fillRect(0,GROUND,W,H-GROUND);
    c.fillStyle='#e7c797';c.fillRect(0,GROUND+20,W,5);
    // Hand-inked skyline and dojo columns, no imported characters or imagery.
    oval(774,88,48,48,'#e4a56b',null);
    poly([[0,221],[100,152],[160,178],[287,101],[378,204],[472,153],[562,229],[705,137],[887,226],[1000,168],[1000,GROUND],[0,GROUND]],'#d5caa5','#b6ac88',1.5);
    c.fillStyle='#e9debf';c.fillRect(0,264,W,GROUND-264);
    for(let x=25;x<W;x+=162){line([[x,55],[x-3,GROUND]],'#9b7958',8);line([[x+8,55],[x+5,GROUND]],'#c9aa7c',3);}
    line([[0,50],[W,48]],'#765d49',8);line([[0,64],[W,66]],'#a88b64',4);
    for(let x=0;x<W;x+=85)line([[x,GROUND+2],[x-40, H]],'#bfa172',1.3);
    line([[0,GROUND],[W,GROUND]],'#685742',4);
    c.fillStyle='#927150';c.textAlign='center';c.font='bold 24px serif';c.fillText('紙  上  擂  台',W/2,110);
    c.font='12px sans-serif';c.fillText('THE PAPER ARENA',W/2,132);
  }
  function drawFighter(f,t){
    const color=colors.get(f.player)||PALETTE[0],dead=f.hp<=0,style=PALETTE.indexOf(color);
    const y=GROUND-f.y,x=f.x,face=f.facing||1;
    oval(x,GROUND+3,dead?31:24,6,'#58453430',null);
    c.save();c.translate(x,y);c.scale(face,1);
    if(dead){c.translate(0,-15);c.rotate(-Math.PI/2);c.globalAlpha=.58;}
    const walking=f.pose==='walk',jump=f.pose==='jump',punch=f.pose==='punch',kick=f.pose==='kick',guard=f.pose==='guard',special=f.pose==='special',hit=f.pose==='hit';
    const bob=reduced.matches?0:walking?Math.sin(t/85)*3:Math.sin(t/230)*1.5;
    c.translate(0,bob);
    if(hit)c.rotate(-.17);
    const frame=walking&&!reduced.matches?Math.sin(t/84)*14:0;
    const leg1=kick?[[-5,-39],[29,-44],[53,-28]]:[[-7,-38],[-13-frame,-16],[-20-frame,0]];
    const leg2=jump?[[8,-39],[20,-32],[4,-18]]:[[7,-38],[14+frame,-19],[21+frame,0]];
    for(const leg of [leg2,leg1]){line(leg,'#3c4137',17);line(leg,color,12);oval(leg[2][0]+4,leg[2][1]-1,11,5,'#493c33');}
    poly([[-15,-83],[14,-83],[19,-43],[4,-33],[-17,-40]],color);
    line([[-17,-44],[17,-44]],'#3c4137',7);
    line([[-7,-44],[-3,-33]],'#f3d387',4);
    const armBack=guard?[[5,-75],[22,-69],[30,-86]]:[[7,-74],[-18,-59],[3,-53]];
    const armFront=punch?[[9,-72],[32,-70],[60,-67]]:special?[[9,-70],[39,-79],[69,-71]]:guard?[[10,-71],[28,-62],[29,-80]]:[[9,-72],[23,-57],[10,-52]];
    for(const arm of [armBack,armFront]){line(arm,'#3c4137',15);line(arm,color,10);oval(arm[2][0],arm[2][1],8,8,'#e8bc8c');}
    oval(0,-96,18,20,'#e9bc8b');
    if(style===1){poly([[-20,-98],[-19,-112],[-6,-118],[2,-113],[11,-120],[20,-110],[19,-101]],'#403c37');}
    else if(style===2){oval(-7,-119,10,8,'#403c37');poly([[-20,-98],[-17,-114],[3,-117],[18,-108],[19,-101]],'#403c37');}
    else if(style===3){poly([[-20,-98],[-18,-111],[-9,-116],[-1,-112],[10,-119],[19,-109],[19,-101]],'#403c37');line([[-16,-78],[-23,-73],[-42,-83]],color,9);}
    else poly([[-20,-98],[-16,-114],[0,-119],[16,-112],[19,-101],[-4,-102]],'#403c37');
    line([[-18,-100],[19,-103]],color,7);line([[-18,-100],[-31,-96],[-38,-101]],color,5);
    line([[7,-97],[13,-98]],'#403c37',2.7);line([[9,-86],[15,-87]],'#765849',2);
    if(guard){c.strokeStyle='#83a36a';c.lineWidth=5;c.beginPath();c.arc(15,-64,42,-1.2,1.3);c.stroke();}
    if(special){c.strokeStyle='#c88e31';c.lineWidth=6;c.beginPath();c.arc(42,-70,43,-1.0,1.0);c.stroke();oval(69,-71,19,19,'#f6d67f','#bd8f39',3);}
    if(kick||punch){const pos=kick?[58,-29]:[64,-68];line([[pos[0]-15,pos[1]-17],[pos[0]+1,pos[1]-12]],'#b68251',3);line([[pos[0]-12,pos[1]+17],[pos[0]+5,pos[1]+10]],'#b68251',3);}
    c.restore();
    c.font='bold 14px sans-serif';c.textAlign='center';c.fillStyle='#403c37';if(f.player)c.fillText('P'+(Math.max(0,style)+1),x,Math.max(22,y-130));
    if(f.player===ctx.me()&&!dead){poly([[x-7,y-145],[x+7,y-145],[x,y-135]],'#79924e','#403c37',1);}
    if(f.combo>1&&!dead){c.fillStyle='#ad633d';c.font='bold 18px sans-serif';c.fillText(f.combo+' 连击',x,y-152);}
  }
  function sample(){
    if(!buffer.length)return view?.fighters||[];
    const target=ctx.serverNow()-75;let a=buffer[0],b=buffer.at(-1);
    for(let i=1;i<buffer.length;i++){if(buffer[i].now_ms>=target){a=buffer[i-1];b=buffer[i];break;}a=buffer[i];}
    const ratio=Math.max(0,Math.min(1,(target-a.now_ms)/Math.max(1,b.now_ms-a.now_ms)));
    return b.fighters.map(f=>{const p=a.fighters.find(x=>x.player===f.player);return p?{...f,x:p.x+(f.x-p.x)*ratio,y:p.y+(f.y-p.y)*ratio}:f;});
  }
  function updateHud(fighters){
    const list=fighters.length?fighters:(ctx.view()?.players||[]).map(p=>({player:p.id,hp:100,energy:0}));
    const key=list.map(f=>f.player+'|'+nameOf(f.player)).join(';');
    if(hud.dataset.roster!==key){hud.dataset.roster=key;hud.innerHTML=list.map((f,i)=>'<div class="fg-card '+(f.player===ctx.me()?'me':'')+'" style="--fighter-color:'+PALETTE[i%4]+'"><div class="fg-card-head"><b>'+esc(nameOf(f.player))+'</b><span data-hp></span></div><div class="fg-hp" role="meter" aria-label="生命值" aria-valuemin="0" aria-valuemax="100"><i></i></div><div class="fg-energy" role="meter" aria-label="气槽" aria-valuemin="0" aria-valuemax="100"><i></i></div><small class="fg-kicker">P'+(i+1)+' · '+LABELS[i%4]+'</small></div>').join('');}
    [...hud.children].forEach((card,i)=>{const f=list[i];if(!f)return;setText(card.querySelector('[data-hp]'),f.hp?String(f.hp):'KO');card.classList.toggle('ko',f.hp===0);
      const hp=card.querySelector('.fg-hp'),en=card.querySelector('.fg-energy');hp.setAttribute('aria-valuenow',String(f.hp));en.setAttribute('aria-valuenow',String(f.energy));hp.firstElementChild.style.transform='scaleX('+f.hp/FIGHTER_HP+')';en.firstElementChild.style.transform='scaleX('+f.energy/100+')';});
    buttons.forEach(b=>b.disabled=!active());
  }
  function frame(t){
    raf=0;if(destroyed||blocked())return;
    c.setTransform(canvas.width/W,0,0,canvas.height/H,0,0);background();
    const fighters=sample();
    if(!fighters.length){drawFighter({player:'',x:245,y:0,facing:1,hp:100,pose:'guard',combo:0},t);drawFighter({player:'',x:755,y:0,facing:-1,hp:100,pose:'kick',combo:0},t);}
    else fighters.forEach(f=>drawFighter(f,t));
    particles=particles.filter(p=>t-p.t<340);
    for(const p of particles){const age=(t-p.t)/340;c.save();c.globalAlpha=1-age;const y=GROUND-p.y,r=10+age*35;
      for(let i=0;i<8;i++){const angle=i*Math.PI/4;line([[p.x+Math.cos(angle)*r*.45,y+Math.sin(angle)*r*.45],[p.x+Math.cos(angle)*r,y+Math.sin(angle)*r]],p.blocked?'#789a68':p.special?'#bd8734':'#a94f3e',3);}
      c.font='bold 16px sans-serif';c.fillStyle=p.blocked?'#557948':'#a94f3e';c.fillText(p.blocked?'防御!':p.special?'奥义!':'击中!',p.x,y-r);c.restore();}
    if(t-lastHud>95){lastHud=t;updateHud(buffer.at(-1)?.fighters||fighters);}
    if(view?.phase==='playing'){paintCountdown(timer,view.deadline_ms-ctx.serverNow(),{format:'clock'});schedule();}
  }
  function schedule(){if(!raf&&!destroyed&&!blocked())raf=requestAnimationFrame(frame);}
  function renderOverlay(){
    if(!view)return;
    const playing=view.phase==='playing';overlay.hidden=playing;
    if(playing){lastOverlay='';return;}
    const title=view.phase==='finished'?(view.winner?nameOf(view.winner)+' 获胜！':'平局！'):'准备开战';
    const text=view.phase==='finished'?(view.result_text||'本场结束'):'2–4 人同屏自由格斗 · '+view.secs+' 秒';
    const button=view.can_start?(view.phase==='finished'?'再来一局':'开始格斗'):'';
    const html='<div class="fg-paper"><div class="fg-kicker">'+(view.phase==='finished'?'ROUND OVER':'READY?')+'</div><h2>'+esc(title)+'</h2><p>'+esc(text)+'</p>'+(button?'<button class="btn primary" data-fighter-start>'+button+'</button>':'<p>'+ (ctx.view()?.host===ctx.me()?'至少 2 人才能开始，邀请好友加入':'等待房主开始') +'</p>')+'</div>';
    if(lastOverlay!==html){lastOverlay=html;setMarkup(overlay,html);}
  }
  overlay.addEventListener('click',e=>{if(e.target.closest('[data-fighter-start]'))ctx.send({type:'action',action:{type:'start'}});});
  function update(g){
    if(g.kind!=='fighter')return;
    const nextKey=g.deadline_ms,phaseChanged=view?.phase!==g.phase||roundKey!==nextKey;
    if(g.phase==='playing'&&phaseChanged)knownNames.clear();
    for(const p of ctx.view()?.players||[])knownNames.set(p.id,p.name);
    view=g;roundKey=nextKey;
    if(phaseChanged){buffer=[];particles=[];release();}
    if(g.phase==='playing'&&!buffer.length)buffer.push({seq:g.seq,now_ms:ctx.serverNow(),fighters:g.fighters,hits:[]});
    if(g.phase!=='playing'){paintCountdown(timer,null,{format:'clock'});lastWire='';}
    const ids=g.fighters.length?g.fighters.map(f=>f.player):(ctx.view()?.players||[]).map(p=>p.id);
    colors=new Map(ids.map((p,i)=>[p,PALETTE[i%4]]));
    renderOverlay();updateHud(buffer.at(-1)?.fighters||g.fighters);resize();schedule();
  }
  function onFighterTick(tick){
    if(view?.phase!=='playing'||(buffer.length&&tick.seq<buffer.at(-1).seq))return;
    buffer.push(tick);while(buffer.length>8)buffer.shift();
    if(!reduced.matches)for(const hit of tick.hits)particles.push({...hit,t:performance.now()});
    if(particles.length>24)particles=particles.slice(-24);
    root.dataset.seq=String(tick.seq);if(!active())release();schedule();
  }
  function destroy(){release();destroyed=true;clearInterval(heartbeat);cancelAnimationFrame(raf);ro.disconnect();window.removeEventListener('keydown',keydown);window.removeEventListener('keyup',keyup);window.removeEventListener('blur',release);document.removeEventListener('visibilitychange',release);settings?.removeEventListener('close',schedule);document.removeEventListener('visibilitychange',schedule);stage.innerHTML='';}
  settings?.addEventListener('close',schedule);document.addEventListener('visibilitychange',schedule);resize();
  return {update,onFighterTick,destroy};
}
