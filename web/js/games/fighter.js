import { FIGHTER_WIDTH as W,FIGHTER_HEIGHT as H,FIGHTER_HP,FIGHTER_DASH_COOLDOWN_MS,FIGHTER_DODGE_COOLDOWN_MS } from '../protocol.generated.js';
import { paintCountdown } from '../countdown.js';
import { arenaInfo,drawFighterArena } from './fighter-arenas.js';
import { esc } from '../view-utils.js';
import { setMarkup,setText } from '../dom-patch.js';

const PALETTE=['#bc604a','#4a8295','#79924e','#8e699b'];
const STYLES=[
  {id:'vermilion',name:'朱雀',role:'均衡 · 强力',move:'烈焰升龙',desc:'中距离重击，奥义击飞',color:PALETTE[0],icon:'✹'},
  {id:'azure',name:'青锋',role:'长手 · 突进',move:'破风斩',desc:'拳脚距离更远，奥义前冲',color:PALETTE[1],icon:'〰'},
  {id:'bamboo',name:'苍竹',role:'防守 · 群攻',move:'回旋震地',desc:'防御减伤更强，奥义双向',color:PALETTE[2],icon:'◎'},
  {id:'violet',name:'紫电',role:'敏捷 · 快攻',move:'闪电连袭',desc:'移动与出招最快，奥义闪进',color:PALETTE[3],icon:'ϟ'},
];
const styleOf=id=>STYLES.find(s=>s.id===id)||STYLES[0];
const TEAM_INFO={crimson:{name:'朱砂队',short:'朱',color:'#a74f42',pale:'#f4d3c6'},indigo:{name:'青墨队',short:'墨',color:'#386f85',pale:'#d4e7ec'}};
const teamOf=id=>TEAM_INFO[id]||null;
const KEYS={KeyA:'left',ArrowLeft:'left',KeyD:'right',ArrowRight:'right',KeyW:'jump',ArrowUp:'jump',Space:'jump',KeyJ:'punch',KeyK:'kick',KeyL:'guard',KeyI:'special',ShiftLeft:'dash',ShiftRight:'dash',KeyU:'dodge'};
const EMPTY=()=>({left:false,right:false,jump:false,punch:false,kick:false,guard:false,special:false,dash:false,dodge:false});
const GROUND=H-59;
export function createFighter(stage,ctx){
  stage.innerHTML='<section class="fg-wrap"><header class="fg-head"><div><div class="fg-kicker" id="fg-mode-label">PAPER ARENA · 自由格斗</div><strong>纸上擂台</strong></div><div id="fg-clock" class="fg-clock"></div></header><div class="fg-teams" hidden aria-label="本局队伍状态"></div><div class="fg-hud" id="fg-hud"></div><section class="fg-select" hidden aria-label="选择格斗角色"><div class="fg-select-head"><strong>选择角色</strong><small>可自由选同一角色 · 下局生效</small></div><div class="fg-team-preview" hidden></div><div class="fg-roster"></div></section><div class="fg-arena-status" hidden aria-label="场地机制"><b data-arena-name></b><span data-arena-rule></span><span data-arena-wind></span></div><div class="fg-arena"><canvas class="fg-canvas" aria-label="格斗擂台"></canvas><div class="fg-overlay"></div></div><div class="fg-controls" aria-label="格斗操作"><div class="fg-buttons"><button data-key="left" aria-label="向左">◀<small>A</small></button><button data-key="right" aria-label="向右">▶<small>D</small></button><button data-key="jump">跳跃<small>W</small></button><button data-key="dash" hidden>冲刺<small>Shift</small><i></i></button><button data-key="dodge" hidden>闪避<small>U</small><i></i></button></div><div class="fg-buttons"><button data-key="punch">轻拳<small>J</small></button><button data-key="kick">重踢<small>K</small></button><button data-key="guard">防御<small>L</small></button><button data-key="special">奥义<small>I</small></button></div></div><p class="fg-help">轻拳命中后迅速按重踢，重踢命中再接奥义；<span data-mobility-help hidden>跳起后使用 J/K 可空中攻击，Shift 冲刺，U 闪避。 </span>朝向对手防御，60 气释放奥义。</p></section>';
  const root=stage.querySelector('.fg-wrap'), canvas=stage.querySelector('canvas'), hud=stage.querySelector('#fg-hud'),timer=stage.querySelector('#fg-clock'),overlay=stage.querySelector('.fg-overlay'),buttons=[...stage.querySelectorAll('[data-key]')];
  const settings=stage.closest('.room')?.querySelector('dialog'),selection=stage.querySelector('.fg-select'),roster=stage.querySelector('.fg-roster'),teams=stage.querySelector('.fg-teams'),teamPreview=stage.querySelector('.fg-team-preview'),modeLabel=stage.querySelector('#fg-mode-label'),arenaStatus=stage.querySelector('.fg-arena-status'),mobilityHelp=stage.querySelector('[data-mobility-help]');
  let c=canvas.getContext('2d');
  const scenery=document.createElement('canvas');scenery.width=W;scenery.height=H;
  let view=null,buffer=[],particles=[],raf=0,lastHud=0,input=EMPTY(),lastWire='',pressed=new Set(),pointers=new Map(),destroyed=false;
  let slotNumbers=new Map(),lastOverlay='',roundKey=0,knownNames=new Map(),shakeUntil=0,sceneryKey='';
  const supportsMobility=()=>!!view?.arena;
  const selectedStyle=pid=>view?.selections?.find(s=>s.player===pid)?.style||STYLES[(slotNumbers.get(pid)||0)%4].id;
  const selectedTeam=pid=>view?.selections?.find(s=>s.player===pid)?.team;
  const nameOf=pid=>knownNames.get(pid)||ctx.nameOf(pid);
  const reduced=matchMedia('(prefers-reduced-motion: reduce)');
  function active(){return view?.phase==='playing'&&view.you_are_player&&(buffer.at(-1)?.fighters??view.fighters).some(f=>f.player===ctx.me()&&f.hp>0);}
  function blocked(){return document.hidden||!!settings?.open||!!document.querySelector('dialog[open]');}
  function send(force=false){
    const {dash,dodge,...basic}=input,wire=supportsMobility()?input:basic;
    const next=JSON.stringify(wire);
    if(force||lastWire!==next){if(ctx.send({type:'fighter_input',input:wire}))lastWire=next;else{pressed.clear();pointers.clear();input=EMPTY();lastWire='';}}
  }
  function syncInput(){
    const old=input;input=EMPTY();
    if(active()&&!blocked()){
      for(const code of pressed)if(KEYS[code]&&(supportsMobility()||!['dash','dodge'].includes(KEYS[code])))input[KEYS[code]]=true;
      for(const key of pointers.values())input[key]=true;
    }
    buttons.forEach(b=>b.classList.toggle('active',input[b.dataset.key]));
    if(JSON.stringify(old)!==JSON.stringify(input))send();
  }
  function release(){pressed.clear();pointers.clear();syncInput();}
  function keydown(e){
    if(!active()||blocked()||/^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(e.target?.tagName||'')||e.target?.isContentEditable||!KEYS[e.code]||(!supportsMobility()&&['dash','dodge'].includes(KEYS[e.code])))return;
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
  function renderScenery(){
    const id=view?.phase==='lobby'?view.arena:(view?.round_arena||view?.arena);
    const key=arenaInfo(id).id;
    if(sceneryKey!==key){drawFighterArena(scenery.getContext('2d'),key);sceneryKey=key;}
    if(root.dataset.arena!==key)root.dataset.arena=key;
    arenaStatus.hidden=!supportsMobility();
    mobilityHelp.hidden=!supportsMobility();
    if(!arenaStatus.hidden){
      const info=arenaInfo(key);
      setText(arenaStatus.querySelector('[data-arena-name]'),info.title);
      const next=view.phase==='finished'&&view.arena!==key?' · 下局 '+arenaInfo(view.arena).title:'';
      setText(arenaStatus.querySelector('[data-arena-rule]'),info.rule+next);
      updateWind();
    }
  }
  function updateWind(){
    const wind=buffer.at(-1)?.wind??view?.wind??0;
    const el=arenaStatus.querySelector('[data-arena-wind]');
    setText(el,sceneryKey==='rooftop'&&view?.phase==='playing'?(wind>0?'横风 →':wind<0?'← 横风':''):'');
  }
  function drawFighter(f,t){
    const character=styleOf(f.style||selectedStyle(f.player)),color=character.color,dead=f.hp<=0,style=STYLES.indexOf(character);
    const y=GROUND-f.y,x=f.x,face=f.facing||1;
    const own=f.player===ctx.me()&&!!f.player&&!dead,team=teamOf(f.team);
    oval(x,GROUND+3,dead?31:24,6,'#58453430',null);
    if(team&&!dead)oval(x,GROUND+4,own?30:25,own?9:7,team.pale,team.color,own?3:2);
    else if(own)oval(x,GROUND+4,30,9,'#dce8c566','#607c46',3);
    c.save();c.translate(x,y);c.scale(face,1);
    if(dead){c.translate(0,-15);c.rotate(-Math.PI/2);c.globalAlpha=.58;}
    const walking=f.pose==='walk',dash=f.pose==='dash',dodge=f.pose==='dodge',airKick=f.pose==='air_kick',airPunch=f.pose==='air_punch',jump=f.pose==='jump'||airKick||airPunch,punch=f.pose==='punch'||airPunch,kick=f.pose==='kick'||airKick,guard=f.pose==='guard',special=f.pose==='special',hit=f.pose==='hit';
    const bob=reduced.matches?0:walking?Math.sin(t/85)*3:Math.sin(t/230)*1.5;
    c.translate(0,bob);
    if(hit)c.rotate(-.2);
    if(dash){c.rotate(.20);if(!reduced.matches){for(let i=1;i<=3;i++){c.globalAlpha=.15/i;oval(-i*22,-60,20,40,color,null);}c.globalAlpha=1;}}
    if(dodge){c.rotate(-.20);c.translate(0,12);if(f.evading){oval(0,-60,32,58,'#d6e9e744','#548592',3);c.globalAlpha=.68;}}
    const progress=f.action_progress||0;
    const extend=f.windup ? .22 : Math.max(.25,1-progress*.76);
    if((punch||kick||special)&&!dead)c.rotate(f.windup?-.10:.09*extend);
    if(special&&style===3&&!f.windup&&!reduced.matches){
      for(let i=1;i<=3;i++){c.globalAlpha=.18/i;oval(-i*24,-55,19,38,color,null);};c.globalAlpha=1;
    }
    const frame=(walking||dash)&&!reduced.matches?Math.sin(t/(dash?48:84))*14:0;
    const leg1=airKick?[[-5,-39],[14+14*extend,-22],[24+35*extend,2]]:kick?[[-5,-39],[14+15*extend,-44],[18+35*extend,-28]]:[[-7,-38],[-13-frame,-16],[-20-frame,0]];
    const leg2=jump?[[8,-39],[20,-32],[4,-18]]:[[7,-38],[14+frame,-19],[21+frame,0]];
    for(const leg of [leg2,leg1]){line(leg,'#3c4137',17);line(leg,color,12);oval(leg[2][0]+4,leg[2][1]-1,11,5,'#493c33');}
    poly([[-15,-83],[14,-83],[19,-43],[4,-33],[-17,-40]],color);
    line([[-17,-44],[17,-44]],'#3c4137',7);
    line([[-7,-44],[-3,-33]],'#f3d387',4);
    const armBack=guard?[[5,-75],[22,-69],[30,-86]]:[[7,-74],[-18,-59],[3,-53]];
    const armFront=punch?[[9,-72],[17+15*extend,-70],[18+42*extend,-67]]:special?[[9,-70],[21+18*extend,-79],[20+49*extend,-71]]:guard?[[10,-71],[28,-62],[29,-80]]:[[9,-72],[23,-57],[10,-52]];
    for(const arm of [armBack,armFront]){line(arm,'#3c4137',15);line(arm,color,10);oval(arm[2][0],arm[2][1],8,8,'#e8bc8c');}
    oval(0,-96,18,20,'#e9bc8b');
    if(style===1){poly([[-20,-98],[-19,-112],[-6,-118],[2,-113],[11,-120],[20,-110],[19,-101]],'#403c37');}
    else if(style===2){oval(-7,-119,10,8,'#403c37');poly([[-20,-98],[-17,-114],[3,-117],[18,-108],[19,-101]],'#403c37');}
    else if(style===3){poly([[-20,-98],[-18,-111],[-9,-116],[-1,-112],[10,-119],[19,-109],[19,-101]],'#403c37');line([[-16,-78],[-23,-73],[-42,-83]],color,9);}
    else poly([[-20,-98],[-16,-114],[0,-119],[16,-112],[19,-101],[-4,-102]],'#403c37');
    line([[-18,-100],[19,-103]],color,7);line([[-18,-100],[-31,-96],[-38,-101]],color,5);
    line([[7,-97],[13,-98]],'#403c37',2.7);line([[9,-86],[15,-87]],'#765849',2);
    if(guard){c.strokeStyle='#83a36a';c.lineWidth=5;c.beginPath();c.arc(15,-64,42,-1.2,1.3);c.stroke();}
    if(special){
      c.save();c.strokeStyle=color;c.lineWidth=f.windup?3:7;
      if(f.windup){c.setLineDash([5,6]);c.beginPath();c.arc(0,-55,38+progress*30,0,Math.PI*2);c.stroke();}
      else if(style===2){c.beginPath();c.ellipse(0,-48,76,28,0,0,Math.PI*2);c.stroke();line([[-68,-31],[68,-31]],color,5);}
      else if(style===1){c.beginPath();c.moveTo(15,-88);c.quadraticCurveTo(95,-115,140,-55);c.quadraticCurveTo(75,-30,24,-45);c.stroke();}
      else if(style===3){line([[12,-82],[58,-69],[43,-57],[105,-42]],color,6);}
      else{c.beginPath();c.arc(42,-70,43,-1.0,1.0);c.stroke();oval(50+19*extend,-71,17,17,'#f6d67f',color,3);}
      c.restore();
    }
    if((kick||punch)&&!f.windup){const pos=airKick?[28+35*extend,0]:kick?[21+35*extend,-29]:[22+42*extend,-68];line([[pos[0]-15,pos[1]-17],[pos[0]+1,pos[1]-12]],'#b68251',3);line([[pos[0]-12,pos[1]+17],[pos[0]+5,pos[1]+10]],'#b68251',3);}
    c.restore();
    const labelY=Math.max(32,y-131),slot='P'+((slotNumbers.get(f.player)??0)+1);
    c.font='bold 14px sans-serif';c.textAlign='center';c.fillStyle='#403c37';
    if(own){
      const left=Math.max(5,Math.min(W-65,x-30));
      const badgeColor=team?.color||'#3f673d';
      poly([[left,labelY-17],[left+60,labelY-17],[left+60,labelY+3],[left,labelY+3]],badgeColor,'#faf4dd',2);
      c.fillStyle='#fff8e3';c.fillText('我 · '+slot,left+30,labelY-2);
      poly([[x-6,labelY+5],[x+6,labelY+5],[x,labelY+12]],badgeColor,'#faf4dd',1);
    }else if(f.player){
      if(team){
        const left=Math.max(5,Math.min(W-52,x-24)),label=team.short+' · '+slot;
        poly([[left,labelY-15],[left+47,labelY-15],[left+47,labelY+3],[left,labelY+3]],team.pale,team.color,1.5);
        c.fillStyle=team.color;c.fillText(label,left+23.5,labelY-2);
      }else{
        c.strokeStyle='#faf1d5';c.lineWidth=3;c.strokeText(slot,x,labelY);
        c.fillStyle='#403c37';c.fillText(slot,x,labelY);
      }
    }
    if(f.combo>1&&!dead){c.fillStyle='#ad633d';c.font='bold 18px sans-serif';c.strokeStyle='#fff5e3';c.lineWidth=3;const combo=f.combo+' 连击';c.strokeText(combo,x,labelY-23);c.fillText(combo,x,labelY-23);}
  }
  function sampleAt(f,target){
    let a=buffer[0],b=buffer.at(-1);
    for(let i=1;i<buffer.length;i++){if(buffer[i].now_ms>=target){a=buffer[i-1];b=buffer[i];break;}a=buffer[i];}
    const ratio=Math.max(0,Math.min(1,(target-a.now_ms)/Math.max(1,b.now_ms-a.now_ms)));
    const before=a.fighters.find(p=>p.player===f.player),after=b.fighters.find(p=>p.player===f.player)||f;
    return before?{...after,x:before.x+(after.x-before.x)*ratio,y:before.y+(after.y-before.y)*ratio,
      action_progress:before.pose===after.pose?before.action_progress+(after.action_progress-before.action_progress)*ratio:after.action_progress}:after;
  }
  function sample(){
    if(!buffer.length)return view?.fighters||[];
    const now=ctx.serverNow(),mine=ctx.me();
    // Shorter interpolation delay for the local avatar; remote avatars remain smooth.
    return buffer.at(-1).fighters.map(f=>sampleAt(f,now-(f.player===mine?25:65)));
  }
  function renderSelection(){
    selection.hidden=view?.phase==='playing';
    if(selection.hidden||!view)return;
    const mine=selectedStyle(ctx.me());
    teamPreview.hidden=view.mode!=='teams';
    if(!teamPreview.hidden){
      const group=id=>(view.selections||[]).filter(s=>s.team===id).map(s=>esc(nameOf(s.player))+(s.player===ctx.me()?'（我）':'')).join(' + ')||'等待好友';
      setMarkup(teamPreview,'<div class="fg-team-preview-side crimson"><b>朱砂队</b><span>'+group('crimson')+'</span></div><strong>VS</strong><div class="fg-team-preview-side indigo"><b>青墨队</b><span>'+group('indigo')+'</span></div>');
    }
    if(!roster.children.length)roster.innerHTML=STYLES.map(s=>
      '<button class="fg-choice" type="button" data-style="'+s.id+'" aria-pressed="false" style="--fighter-color:'+s.color+'"><span class="fg-choice-icon" aria-hidden="true">'+s.icon+'</span><span class="fg-choice-text"><b>'+s.name+' <small>'+s.role+'</small></b><span>'+s.move+' · '+s.desc+'</span><em></em></span></button>'
    ).join('');
    for(const card of roster.children){
      const id=card.dataset.style;
      card.setAttribute('aria-pressed',String(mine===id));
      const chosen=(view.selections||[]).filter(x=>x.style===id).map(x=>nameOf(x.player)).join('、');
      setText(card.querySelector('em'),chosen||'尚未选择');
    }
  }
  roster.addEventListener('click',e=>{
    const btn=e.target.closest('[data-style]');
    if(!btn||view?.phase==='playing'||btn.dataset.style===selectedStyle(ctx.me()))return;
    ctx.send({type:'action',action:{type:'select_fighter',style:btn.dataset.style}});
  });
  function updateTeamBoard(fighters){
    const show=view?.phase!=='lobby'&&view?.round_mode==='teams'&&fighters.length>0;
    teams.hidden=!show;
    if(!show)return;
    if(!teams.children.length)teams.innerHTML=['crimson','indigo'].map(id=>'<div class="fg-team '+id+'" data-team="'+id+'"><b>'+teamOf(id).name+'</b><span data-team-hp></span><div class="fg-team-meter"><i></i></div><small data-team-alive></small></div>').join('<strong class="fg-versus">VS</strong>');
    for(const card of teams.querySelectorAll('[data-team]')){
      const members=fighters.filter(f=>f.team===card.dataset.team);
      const hp=members.reduce((n,f)=>n+f.hp,0);
      setText(card.querySelector('[data-team-hp]'),hp+' / 200');
      setText(card.querySelector('[data-team-alive]'),members.filter(f=>f.hp>0).length+' / 2 存活');
      const bar=card.querySelector('i'),size='scaleX('+hp/200+')';
      if(bar.style.transform!==size)bar.style.transform=size;
    }
  }
  function updateHud(fighters){
    updateTeamBoard(fighters);
    const list=fighters.length?fighters:(ctx.view()?.players||[]).map(p=>({player:p.id,style:selectedStyle(p.id),team:selectedTeam(p.id),hp:100,energy:0}));
    const key=list.map(f=>f.player+'|'+nameOf(f.player)+'|'+f.style+'|'+(f.team||'')).join(';');
    if(hud.dataset.roster!==key){
      hud.dataset.roster=key;
      hud.innerHTML=list.map((f,i)=>{
        const s=styleOf(f.style),team=teamOf(f.team);
        return '<div class="fg-card '+(f.player===ctx.me()?'me ':'')+(team?'fg-team-card '+f.team:'')+'" style="--fighter-color:'+s.color+'"><div class="fg-card-head"><b>'+esc(nameOf(f.player))+'</b><span data-hp></span></div><div class="fg-hp" role="meter" aria-label="生命值" aria-valuemin="0" aria-valuemax="100"><i></i></div><div class="fg-energy" role="meter" aria-label="气槽" aria-valuemin="0" aria-valuemax="100"><i></i></div><small class="fg-kicker">P'+(i+1)+(f.player===ctx.me()?' · 我':'')+' · '+s.name+(team?' · '+team.name:'')+' <span data-energy></span></small></div>';
      }).join('');
    }
    [...hud.children].forEach((card,i)=>{
      const f=list[i];if(!f)return;
      setText(card.querySelector('[data-hp]'),f.hp?String(f.hp):'KO');
      setText(card.querySelector('[data-energy]'),f.energy>=60?' · 奥义就绪':'');
      card.classList.toggle('ko',f.hp===0);card.classList.toggle('charged',f.energy>=60&&f.hp>0);
      const hp=card.querySelector('.fg-hp'),en=card.querySelector('.fg-energy');
      hp.setAttribute('aria-valuenow',String(f.hp));en.setAttribute('aria-valuenow',String(f.energy));
      hp.firstElementChild.style.transform='scaleX('+f.hp/FIGHTER_HP+')';en.firstElementChild.style.transform='scaleX('+f.energy/100+')';
    });
    const own=list.find(f=>f.player===ctx.me());
    buttons.forEach(b=>{
      const mobility=b.dataset.key==='dash'||b.dataset.key==='dodge';
      if(mobility)b.hidden=!supportsMobility();
      b.disabled=!active();
      if(mobility&&supportsMobility()){
        const dash=b.dataset.key==='dash',until=dash?own?.dash_ready_at_ms:own?.dodge_ready_at_ms;
        const max=dash?FIGHTER_DASH_COOLDOWN_MS:FIGHTER_DODGE_COOLDOWN_MS;
        const left=active()?Math.max(0,(until||0)-ctx.serverNow()):0;
        const label=left>0?(left/1000).toFixed(1)+'s':dash?'Shift':'U';
        setText(b.querySelector('small'),label);
        b.classList.toggle('cooldown',left>0);
        const scale='scaleX('+Math.min(1,left/max)+')';
        if(b.querySelector('i').style.transform!==scale)b.querySelector('i').style.transform=scale;
      }
      if(b.dataset.key==='special'){
        b.classList.toggle('charged',!!own&&own.energy>=60&&own.hp>0);
        const name=styleOf(own?.style||selectedStyle(ctx.me())).move;
        if(b.dataset.move!==name){b.dataset.move=name;b.setAttribute('aria-label',name+'（奥义）');b.innerHTML=name+'<small>I · 60 气</small>';}
      }
    });
  }
  function frame(t){
    raf=0;if(destroyed||blocked())return;
    c.setTransform(canvas.width/W,0,0,canvas.height/H,0,0);
    c.drawImage(scenery,0,0,W,H);
    c.save();
    if(t<shakeUntil&&!reduced.matches){const strength=(shakeUntil-t)/100;c.translate(Math.sin(t*.13)*3*strength,Math.cos(t*.19)*2*strength);}
    const fighters=sample();
    if(!fighters.length){drawFighter({player:'',style:'vermilion',x:245,y:0,facing:1,hp:100,pose:'guard',combo:0},t);drawFighter({player:'',style:'azure',x:755,y:0,facing:-1,hp:100,pose:'kick',combo:0},t);}
    else {
      // Draw the local fighter last: their "我" badge remains readable when bodies overlap.
      fighters.filter(f=>f.player!==ctx.me()).forEach(f=>drawFighter(f,t));
      const own=fighters.find(f=>f.player===ctx.me());if(own)drawFighter(own,t);
    }
    c.restore();
    particles=particles.filter(p=>t-p.t<440);
    for(const p of particles){const age=(t-p.t)/440;c.save();c.globalAlpha=1-age;const y=GROUND-p.y,r=10+age*35,impact=styleOf(p.style).color;
      if(!reduced.matches)for(let i=0;i<8;i++){const angle=i*Math.PI/4;line([[p.x+Math.cos(angle)*r*.45,y+Math.sin(angle)*r*.45],[p.x+Math.cos(angle)*r,y+Math.sin(angle)*r]],p.evaded?'#548592':p.blocked?'#789a68':p.special?impact:'#a94f3e',p.special?5:3);}
      c.textAlign='center';c.font='bold 22px sans-serif';c.fillStyle=p.evaded?'#386f85':p.blocked?'#557948':p.special?impact:'#a94f3e';c.strokeStyle='#fff5e3';c.lineWidth=4;const source=slotNumbers.has(p.attacker)?'P'+(slotNumbers.get(p.attacker)+1)+' ':'';
      const label=p.evaded?'闪避！':source+(p.blocked?'防御 −':p.special?'奥义 −':'−')+p.damage;c.strokeText(label,p.x,y-20-age*30);c.fillText(label,p.x,y-20-age*30);c.restore();}
    if(t-lastHud>95){lastHud=t;updateHud(buffer.at(-1)?.fighters||fighters);updateWind();}
    if(view?.phase==='playing'){paintCountdown(timer,view.deadline_ms-ctx.serverNow(),{format:'clock'});schedule();}
  }
  function schedule(){if(!raf&&!destroyed&&!blocked())raf=requestAnimationFrame(frame);}
  function renderOverlay(){
    if(!view)return;
    const playing=view.phase==='playing';overlay.hidden=playing;
    if(playing){lastOverlay='';return;}
    const winnerTeam=teamOf(view.winning_team);
    const title=view.phase==='finished'?(winnerTeam?winnerTeam.name+' 获胜！':view.winner?nameOf(view.winner)+' 获胜！':'平局！'):'准备开战';
    const text=view.phase==='finished'?(view.result_text||'本场结束'):(view.mode==='teams'?'2v2 组队格斗 · 队友免伤':'2–4 人同屏自由格斗')+' · '+view.secs+' 秒';
    const enoughOnline=view.mode!=='teams'||(ctx.view()?.players||[]).filter(p=>p.online).length===4;
    const button=view.can_start&&enoughOnline?(view.phase==='finished'?'再来一局':'开始格斗'):'';
    const hint=ctx.view()?.host===ctx.me()?(view.mode==='teams'?'2v2 需要 4 名在线玩家':'至少 2 人才能开始，邀请好友加入'):'等待房主开始';
    const html='<div class="fg-paper'+(winnerTeam?' fg-team-result '+view.winning_team:'')+'"><div class="fg-kicker">'+(view.phase==='finished'?'ROUND OVER':'READY?')+'</div><h2>'+esc(title)+'</h2><p>'+esc(text)+'</p>'+(button?'<button class="btn primary" data-fighter-start>'+button+'</button>':'<p>'+hint+'</p>')+'</div>';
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
    if(g.phase==='playing'&&!buffer.length)buffer.push({seq:g.seq,now_ms:ctx.serverNow(),fighters:g.fighters,hits:[],wind:g.wind??0});
    if(g.phase!=='playing'){paintCountdown(timer,null,{format:'clock'});lastWire='';}
    const ids=g.fighters.length?g.fighters.map(f=>f.player):(ctx.view()?.players||[]).map(p=>p.id);
    slotNumbers=new Map(ids.map((p,i)=>[p,i]));
    const mode=g.phase==='lobby'?g.mode:g.round_mode;
    setText(modeLabel,'PAPER ARENA · '+(mode==='teams'?'2V2 组队格斗':'自由格斗'));
    renderScenery();renderSelection();renderOverlay();updateHud(buffer.at(-1)?.fighters||g.fighters);resize();schedule();
  }
  function onFighterTick(tick){
    if(view?.phase!=='playing'||(buffer.length&&tick.seq<buffer.at(-1).seq))return;
    buffer.push(tick);while(buffer.length>8)buffer.shift();
    const at=performance.now();
    for(const hit of tick.hits){
      particles.push({...hit,t:at});
      if(!hit.blocked&&!hit.evaded&&(hit.attacker===ctx.me()||hit.target===ctx.me()))shakeUntil=at+(hit.special?100:65);
    }
    if(particles.length>24)particles=particles.slice(-24);
    root.dataset.seq=String(tick.seq);if(!active())release();schedule();
  }
  function destroy(){release();destroyed=true;clearInterval(heartbeat);cancelAnimationFrame(raf);ro.disconnect();window.removeEventListener('keydown',keydown);window.removeEventListener('keyup',keyup);window.removeEventListener('blur',release);document.removeEventListener('visibilitychange',release);settings?.removeEventListener('close',schedule);document.removeEventListener('visibilitychange',schedule);stage.innerHTML='';}
  drawFighterArena(scenery.getContext('2d'),'dojo');sceneryKey='dojo';
  settings?.addEventListener('close',schedule);document.addEventListener('visibilitychange',schedule);resize();
  return {update,onFighterTick,destroy};
}
