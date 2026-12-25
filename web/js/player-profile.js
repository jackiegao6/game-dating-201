// Pure presentation helpers for the public game notebook. No credential or PII
// beyond the public player nickname is needed to generate a local avatar.
const GAMES = [
  ['gomoku','五子棋','对弈胜率','●'],
  ['draw_guess','你画我猜','第一名率','✎'],
  ['tank','坦克大战','对局胜率','◇'],
  ['undercover','谁是卧底','阵营胜率','?'],
  ['fighter','纸上擂台','对局胜率','✦'],
];
export function avatarHtml(name, size='small') {
  let hash=2166136261;
  for(const c of String(name??'').toLowerCase()){ hash=Math.imul(hash^c.codePointAt(0),16777619); }
  const n=hash>>>0;
  const colors=['#dce7c6','#f4d696','#e5c9bf','#d6dcec','#cee0dd','#ebd7b0'];
  const ears=['<path d="M8 15 7 6l9 5M24 15l1-9-9 5"/>','<circle cx="7" cy="10" r="4"/><circle cx="25" cy="10" r="4"/>','<path d="M9 12q-5-11 1-11 5 0 6 10m1 0q1-10 6-10 5 0 0 11"/>','<path d="m7 11 5-7 5 6 6-6 3 7"/>'];
  const mouths=['M12 22q4 4 8 0','M12 22h8','M13 22q3-2 6 0','M13 21q3 6 6 0'];
  return '<span class="paper-avatar '+(size==='large'?'large':'small')+'" style="--avatar-paper:'+colors[n%colors.length]+'" aria-hidden="true"><svg viewBox="0 0 32 32" fill="#fff9ee" stroke="#39463b" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round">'+ears[(n>>>5)%ears.length]+'<ellipse cx="16" cy="17" rx="11" ry="10.5"/><path d="M11 16h.01M21 16h.01" stroke-width="3.2"/><path d="'+mouths[(n>>>10)%mouths.length]+'" fill="none"/><path d="M6 21h3m14 0h3" stroke="#c38a79"/></svg></span>';
}
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const number=n=>Number.isFinite(Number(n))?Number(n).toLocaleString('zh-CN'):'—';
const label = (game,outcome) => outcome==='win' ? (game==='draw_guess'?'第一':'胜利') :
  outcome==='loss' ? (game==='draw_guess'?'非第一':'失利') :
  outcome==='draw'?'平局':'未知';
function formChip(r) {
  const tone=['win','loss','draw','unknown'].includes(r?.outcome)?r.outcome:'unknown';
  const game=GAMES.find(([id])=>id===r.game)?.[1]||'游戏';
  return '<span class="profile-form-chip '+tone+'" title="'+esc(game+' · '+label(r.game,tone))+'"><span>'+esc(label(r.game,tone))+'</span><small>'+esc(game)+'</small></span>';
}
export function personalResultHtml(r) {
  if (!r || typeof r!=='object') return '';
  const tone=['win','loss','draw','unknown'].includes(r.outcome)?r.outcome:'unknown';
  return '<span class="personal-result '+tone+'" data-personal-outcome="'+tone+'">'+esc(label(r.game,tone))+
    (typeof r.points==='number'?' · '+(r.points>=0?'+':'')+number(r.points):' · 积分未记录')+'</span>';
}

export function overviewHtml(profile) {
  if (!profile) return '<p class="profile-note">当前服务端仅支持最近战绩，升级后可查看完整统计。</p>';
  const stats=profile.games||[];
  const total=stats.reduce((a,g)=>a+(Number(g.played)||0),0);
  const wins=stats.reduce((a,g)=>a+(Number(g.wins)||0),0);
  const earned=stats.reduce((a,g)=>a+(Number(g.recorded_points)||0),0);
  const missing=stats.reduce((a,g)=>a+(Number(g.missing_points)||0),0);
  const activeGames=stats.filter(g=>g.played>0).length;
  const cards=GAMES.map(([id,title,rate,icon])=>{
    const g=stats.find(x=>x.game===id)||{};
    const played=Number(g.played)||0, won=Number(g.wins)||0, lost=Number(g.losses)||0, draws=Number(g.draws)||0, unknown=Number(g.unknown)||0;
    const known=won+lost+draws;
    const pct=known?Math.round(won/known*100):0;
    const counts=id==='draw_guess'?won+' 第一 · '+lost+' 非第一':won+' 胜 · '+lost+' 负 · '+draws+' 平';
    return '<article class="profile-game-card" data-profile-game="'+id+'"><div class="profile-game-top"><span class="profile-game-icon">'+icon+'</span><strong>'+title+'</strong></div>'+
      '<div class="profile-game-numbers"><div><b data-stat="played">'+number(played)+'</b><small>场次</small></div><div><b data-stat="rate">'+(known?pct+'%':'—')+'</b><small>'+rate+'</small></div></div>'+
      '<div class="profile-meter" aria-hidden="true"><i style="width:'+pct+'%"></i></div><small class="profile-game-counts">'+esc(counts)+(unknown?' · '+unknown+' 未知':'')+'</small>'+
      '<small class="profile-game-points">战绩积分 '+number(g.recorded_points||0)+(g.missing_points?' · '+g.missing_points+' 场缺数据':'')+'</small></article>';
  }).join('');
  const badges=[['初次上桌','1 局',total,1,'01'],['常驻玩家','10 局',total,10,'10'],['十次佳绩','10 胜 / 第一',wins,10,'★'],['四桌通行','体验全部游戏',activeGames,4,'4']];
  const stamps=badges.map(([name,goal,value,target,icon])=>'<div class="profile-stamp '+(value>=target?'unlocked':'locked')+'"><span>'+icon+'</span><div><b>'+name+'</b><small>'+goal+' · '+Math.min(value,target)+'/'+target+'</small></div></div>').join('');
  return '<div class="profile-totals"><div><small>当前累计积分</small><strong id="profile-account-points">'+(profile.account_points==null?'—':number(profile.account_points))+'</strong></div><div><small>已记录对局</small><strong id="profile-total-games">'+number(total)+'</strong></div><div><small>战绩收获积分</small><strong id="profile-history-points">'+number(earned)+'</strong></div></div>'+
    '<p class="profile-note">累计积分以账户为准；战绩积分只统计存档'+(missing?'（'+missing+' 场旧战绩没有积分数据）':'')+'，两者可能不同。</p>'+
    '<section class="profile-section"><h3>分游戏表现</h3><div class="profile-game-grid">'+cards+'</div><p class="profile-note">胜率按已知结果计算，平局计入分母；画猜并列第一均计第一名，卧底以所在阵营胜负计算。未知历史不计入胜率。</p></section>'+
    '<section class="profile-section"><h3>最近表现 <small>最新在左</small></h3><div class="profile-form">'+((profile.recent_form||[]).map(formChip).join('')||'<span class="muted">第一局正在等你。</span>')+'</div></section>'+
    '<section class="profile-section"><h3>桌游成就 <small>由已记录战绩自动计算</small></h3><div class="profile-stamps">'+stamps+'</div></section>';
}

export function archiveFiltersHtml(p) {
  if (!p.profile) return '';
  return '<div class="profile-filter" role="group" aria-label="筛选个人战绩">'+[['','全部'],...GAMES].map(([id,title])=>
    '<button id="profile-filter-'+(id||'all')+'" class="btn small '+((p.game||'')===id?'primary':'ghost')+'" type="button" data-profile-game="'+id+'" aria-pressed="'+((p.game||'')===id)+'">'+title+'</button>').join('')+'</div>';
}
