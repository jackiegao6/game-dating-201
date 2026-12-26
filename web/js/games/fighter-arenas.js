// Static, original ink-and-paper arena paintings. Zone geometry comes from Rust.
import { FIGHTER_WIDTH as W,FIGHTER_HEIGHT as H,
  FIGHTER_BAMBOO_PAD_LEFT,FIGHTER_BAMBOO_PAD_RIGHT,FIGHTER_BAMBOO_PAD_RADIUS,
  FIGHTER_RAIN_PUDDLE_LEFT,FIGHTER_RAIN_PUDDLE_RIGHT,FIGHTER_RAIN_PUDDLE_RADIUS } from '../protocol.generated.js';

export const ARENAS=[
  {id:'dojo',title:'纸绘道场',rule:'标准擂台 · 无地形影响'},
  {id:'bamboo',title:'竹林弹台',rule:'踩绿色弹台跳跃，会跳得更高'},
  {id:'rain',title:'雨夜石桥',rule:'蓝色积水区会降低地面移动速度'},
  {id:'rooftop',title:'风起屋顶',rule:'空中受到横风影响，每 6 秒换向'},
];
export const arenaInfo=id=>ARENAS.find(a=>a.id===id)||ARENAS[0];
const GROUND=H-59;
export function drawFighterArena(c,id){
  function line(points,color,width=3){
    c.strokeStyle=color;c.lineWidth=width;c.lineCap='round';c.lineJoin='round';c.beginPath();
    points.forEach(([x,y],i)=>i?c.lineTo(x,y):c.moveTo(x,y));c.stroke();
  }
  function poly(points,fill,stroke='#514b3c',width=2){
    c.beginPath();points.forEach(([x,y],i)=>i?c.lineTo(x,y):c.moveTo(x,y));c.closePath();
    c.fillStyle=fill;c.fill();if(stroke){c.strokeStyle=stroke;c.lineWidth=width;c.stroke();}
  }
  function oval(x,y,rx,ry,fill,stroke=null,width=2){
    c.beginPath();c.ellipse(x,y,rx,ry,0,0,Math.PI*2);c.fillStyle=fill;c.fill();
    if(stroke){c.strokeStyle=stroke;c.lineWidth=width;c.stroke();}
  }
  function rect(x,y,w,h,fill){c.fillStyle=fill;c.fillRect(x,y,w,h);}
  function text(s,x,y,size,color){
    c.font='bold '+size+'px sans-serif';c.textAlign='center';c.fillStyle=color;c.fillText(s,x,y);
  }
  const mountains=[[0,221],[100,152],[160,178],[287,101],[378,204],[472,153],[562,229],[705,137],[887,226],[1000,168],[1000,GROUND],[0,GROUND]];
  const floor=(fill,ink)=>{rect(0,GROUND,W,H-GROUND,fill);line([[0,GROUND],[W,GROUND]],ink,4);};
  function boards(color){for(let x=0;x<W;x+=85)line([[x,GROUND+2],[x-40,H]],color,1.3);}
  if(id==='bamboo'){
    rect(0,0,W,H,'#e9edcf');oval(775,88,46,46,'#e9c97c');
    poly(mountains,'#c6d2b0','#aabf96',1.5);
    poly([[0,245],[135,224],[215,255],[360,194],[470,260],[625,211],[800,250],[1000,205],[W,GROUND],[0,GROUND]],'#d6e1ba',null);
    for(let i=0;i<13;i++){
      const x=22+i*82+(i%3)*9,lean=(i%2?21:-16),ink=i%2?'#668461':'#8da478';
      line([[x,GROUND],[x+lean,80],[x+lean+6,14]],ink,i%3===0?10:7);
      for(let y=85;y<GROUND;y+=55){const xi=x+lean*(GROUND-y)/GROUND;line([[xi-9,y],[xi+8,y-2]],'#a8b88c',2.5);
        const side=(i+Math.floor(y/55))%2?1:-1;
        for(let k=0;k<3;k++)poly([[xi,y],[xi+side*(33+k*10),y-28+k*7],[xi+side*17,y-10+k*3]],'#7c9c6b',null);}
    }
    floor('#d7c89c','#67765b');boards('#aaa37b');
    for(const x of [FIGHTER_BAMBOO_PAD_LEFT,FIGHTER_BAMBOO_PAD_RIGHT]){
      const r=FIGHTER_BAMBOO_PAD_RADIUS;
      oval(x,GROUND+3,r,11,'#86aa70','#476844',2.5);
      line([[x-28,GROUND+2],[x-12,GROUND-8],[x+1,GROUND+2],[x+15,GROUND-8],[x+28,GROUND+2]],'#e8f0c3',3);
      text('弹台 ↑',x,GROUND+32,13,'#476844');
    }
    text('竹  林  弹  台',W/2,72,24,'#526d4c');text('BAMBOO GROVE',W/2,93,12,'#526d4c');
  }else if(id==='rain'){
    rect(0,0,W,H,'#dbe2dc');oval(784,80,42,42,'#f1d6a2');
    poly(mountains,'#acb8b4','#9eaaa4',1.4);
    poly([[0,244],[120,180],[240,221],[390,177],[530,236],[690,179],[860,230],[W,189],[W,GROUND],[0,GROUND]],'#bcc8bf',null);
    // Warm paper lanterns keep the rainy scene legible and inviting.
    for(let x=70;x<W;x+=215){
      line([[x,60],[x,GROUND-25]],'#655e55',6);line([[x-25,63],[x+24,63]],'#655e55',5);
      oval(x+19,91,14,20,'#e6b978','#816b55',2);
      line([[x+19,111],[x+19,122]],'#98785c',2);
    }
    for(let i=0;i<125;i++){const x=(i*79+13)%W,y=(i*47+11)%320;line([[x,y],[x-9,y+17]],'#95b2bd7a',1.3);}
    floor('#b8b8a9','#5e6864');
    for(let x=0;x<W;x+=99){line([[x,GROUND+1],[x-25,H]],'#8c958d',1.6);line([[x-16,GROUND+26],[x+80,GROUND+26]],'#929a90',1);}
    for(const x of [FIGHTER_RAIN_PUDDLE_LEFT,FIGHTER_RAIN_PUDDLE_RIGHT]){
      const r=FIGHTER_RAIN_PUDDLE_RADIUS;
      oval(x,GROUND+5,r,13,'#87b5c0','#527f8b',2);oval(x-16,GROUND+4,r*.62,5,'#bbd9d8');
      line([[x-48,GROUND+9],[x-16,GROUND+9]],'#dbece5',2.5);text('积水 · 减速',x,GROUND+34,13,'#3e6472');
    }
    text('雨  夜  石  桥',W/2,70,24,'#52666c');text('RAINY STONE BRIDGE',W/2,91,12,'#52666c');
  }else if(id==='rooftop'){
    rect(0,0,W,H,'#f3dcc5');oval(760,84,62,62,'#e3a27b');
    poly([[0,235],[108,177],[218,220],[330,155],[470,225],[615,179],[737,222],[856,151],[W,211],[W,GROUND],[0,GROUND]],'#d6bfa5','#bd9d85',1.3);
    for(let i=0;i<7;i++){
      const x=i*160-15,h=185+(i%3)*28;
      rect(x+12,h,135,GROUND-h,'#b8b2a2');
      poly([[x,h+6],[x+78,h-45],[x+158,h+6],[x+135,h+11],[x+15,h+11]],'#a48c7e','#77695c',2);
      for(let j=0;j<4;j++)rect(x+28+j*24,h+33,10,23,'#e8c78d');
    }
    for(let i=0;i<9;i++){const x=60+(i*139)%850,y=90+(i*43)%115;line([[x,y],[x+54,y-4],[x+78,y+2]],'#c8a88f',2);}
    floor('#d7b18e','#775e51');
    for(let x=-15;x<W;x+=50)poly([[x,GROUND],[x+50,GROUND],[x+57,GROUND+25],[x+4,GROUND+25]],'#c89e82','#947562',1.1);
    line([[0,GROUND+26],[W,GROUND+26]],'#775e51',3);
    text('风  起  屋  顶',W/2,70,24,'#906d56');text('WINDWARD ROOF',W/2,91,12,'#906d56');
  }else{
    rect(0,0,W,H,'#f7e8c7');oval(774,88,48,48,'#e4a56b');
    poly(mountains,'#d5caa5','#b6ac88',1.5);
    rect(0,264,W,GROUND-264,'#e9debf');
    for(let x=25;x<W;x+=162){line([[x,55],[x-3,GROUND]],'#9b7958',8);line([[x+8,55],[x+5,GROUND]],'#c9aa7c',3);}
    line([[0,50],[W,48]],'#765d49',8);line([[0,64],[W,66]],'#a88b64',4);
    floor('#eed7a6','#685742');rect(0,GROUND+20,W,5,'#e7c797');boards('#bfa172');
    text('紙  上  擂  台',W/2,110,24,'#927150');text('THE PAPER ARENA',W/2,132,12,'#927150');
  }
}
