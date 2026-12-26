// Room-level party playback, independent of individual game renderers.
import {esc,gameTitle} from './view-utils.js';
import {setMarkup,setText} from './dom-patch.js';
import {paintCountdown} from './countdown.js';

/** @param {import('./game-context.js').GameContext} ctx */
export function createPartyController(ctx){
  let panel=null,settings=null,dialog=null,view=null,status='idle',timer=0,planKey='',wasActive=false,wasLive=false,expanded=true;
  const isActive=()=>['active','between'].includes(view?.party?.phase);
  const selected=()=>settings?[...settings.querySelectorAll('input[data-party-game]:checked')].map(el=>el.dataset.partyGame):[];
  function clear(){
    clearInterval(timer);timer=0;panel=null;settings=null;dialog=null;view=null;planKey='';wasActive=false;wasLive=false;expanded=true;
  }
  function bind(p,s,d){
    clear();panel=p;settings=s;dialog=d;
    settings.innerHTML='<h3><span>03</span> 好友派对赛</h3><p class="muted settings-note">同一房间连续换游戏，单局战绩照常记录，聚会总积分独立计算。</p><div id="party-settings-plan"></div><p id="party-settings-hint" class="muted settings-note"></p><button id="party-start" class="btn primary" type="button">开启派对赛</button><button id="party-end" class="btn ghost" type="button" hidden>提前结束派对赛</button>';
    panel.innerHTML='<div class="party-head"><div><span class="party-kicker">PARTY TOUR · 好友派对赛</span><strong id="party-title"></strong></div><span id="party-countdown" class="party-countdown" hidden></span><button id="party-expand" class="btn small ghost" type="button" aria-expanded="false" hidden>展开总榜</button><button id="party-next" class="btn small" type="button" hidden>立即进入下一站</button></div><div id="party-route" class="party-route" aria-label="派对赛路线"></div><div id="party-scores" class="party-scores" aria-label="派对赛总积分"></div><p id="party-note" class="party-note"></p>';
    settings.addEventListener('change',renderButtons);
    settings.addEventListener('click',e=>{
      if(e.target.closest('#party-start')&&!settings.querySelector('#party-start').disabled){
        const games=selected();
        ctx.send({type:'start_party',games});
      }else if(e.target.closest('#party-end')&&!settings.querySelector('#party-end').disabled){
        if(confirm('提前结束派对赛？已经完成的单局战绩和积分不受影响，当前单局仍可继续。'))ctx.send({type:'end_party'});
      }
    });
    panel.addEventListener('click',e=>{
      if(e.target.closest('#party-next')&&!panel.querySelector('#party-next').disabled)ctx.send({type:'party_next'});
      if(e.target.closest('#party-expand')){expanded=!expanded;renderCompact();}
    });
  }
  function renderButtons(){
    if(!settings||!view)return;
    const active=isActive(),me=view.host===view.you,start=settings.querySelector('#party-start'),end=settings.querySelector('#party-end');
    const allOnline=view.players.every(p=>p.online);
    start.hidden=active||!me;
    start.disabled=active||!me||!view.can_manage_room||status!=='open'||!allOnline||selected().length<2||!!view.settlement_pending;
    end.hidden=!active||!me;end.disabled=status!=='open'||!active||!me;
    const hint=active?'每站都需要全员准备，房主可提前结束。':!me?'房主可在等待或结算阶段开启派对赛。':!view.can_manage_room?'请等待当前单局结束。':!allOnline?'请等待所有参赛者在线。':selected().length<2?'至少选择两款适合当前人数的游戏。':'选中路线后即重置当前游戏；每站全员准备，结算 10 秒后自动换站。';
    for(const box of settings.querySelectorAll('input[data-party-game]'))box.disabled=!me||!view.can_manage_room||status!=='open';
    setText(settings.querySelector('#party-settings-hint'),hint);
  }
  function renderPlan(){
    const active=isActive(),plan=view.party_plan||[];
    const target=settings.querySelector('#party-settings-plan');
    const key=view.room+':'+plan.join(',')+':'+active;
    if(key!==planKey){
      planKey=key;
      setMarkup(target,active?'<div class="party-settings-active">已开启 · '+esc(view.party.games.map(gameTitle).join(' → '))+'</div>':
        '<div class="party-plan-options">'+plan.map(g=>'<label class="party-plan-option"><input type="checkbox" data-party-game="'+esc(g)+'" checked><span>'+esc(gameTitle(g))+'</span></label>').join('')+'</div>');
    }
    renderButtons();
  }
  function tick(){
    if(!panel||view?.party?.phase!=='between'){clearInterval(timer);timer=0;return;}
    const el=panel.querySelector('#party-countdown');
    if(view.settlement_pending){setText(el,'积分待同步');el.classList.remove('countdown-urgent','countdown-pulse');}
    else paintCountdown(el,Math.max(0,view.party.next_at_ms-ctx.serverNow()),{format:'seconds'});
  }
  function renderCompact(){
    if(!panel||!view?.party)return;
    const live=view.party.phase==='active'&&!view.readiness?.open;
    if(live&&!wasLive)expanded=false;
    if(!live)expanded=true;
    wasLive=live;
    panel.querySelector('#party-scores').hidden=live&&!expanded;
    panel.querySelector('#party-note').hidden=live&&!expanded;
    const button=panel.querySelector('#party-expand');
    button.hidden=!live;
    button.setAttribute('aria-expanded',String(expanded));
    const mine=view.party.scores.find(s=>s.player===view.you)?.total??0;
    setText(button,expanded?'收起总榜':'总榜 · 我 '+mine+' 分 ▾');
  }
  function update(v,connectionStatus){
    if(!panel||!settings)return;
    view=v;status=connectionStatus;
    settings.hidden=!v.party_supported;
    if(v.party_supported)renderPlan();
    const active=isActive(),p=v.party;
    if(active&&!wasActive&&dialog?.open)dialog.close();
    wasActive=active;
    panel.hidden=!p;
    if(!p){clearInterval(timer);timer=0;return;}
    const finished=p.phase==='finished',cancelled=p.phase==='cancelled',between=p.phase==='between';
    panel.dataset.phase=p.phase;
    const scores=[...p.scores].sort((a,b)=>b.total-a.total);
    const champions=scores.filter(s=>p.champions.includes(s.player)).map(s=>s.name);
    const title=finished?'总冠军 · '+champions.join('、'):cancelled?'派对赛提前结束':between?'本站结算 · 下一站 '+gameTitle(p.games[p.station+1]):'第 '+(p.station+1)+' / '+p.games.length+' 站 · '+gameTitle(p.games[p.station]);
    setText(panel.querySelector('#party-title'),title);
    setMarkup(panel.querySelector('#party-route'),p.games.map((g,i)=>{
      const done=i<p.rounds.length,current=i===p.station&&!finished&&!cancelled&&!done;
      return '<div class="party-stop '+(done?'done':current?'current':'')+'"><b>'+(done?'✓':i+1)+'</b><span>'+esc(gameTitle(g))+'</span></div>';
    }).join(''));
    setMarkup(panel.querySelector('#party-scores'),scores.map((s,i)=>{
      const rounds=p.rounds.map(r=>r.awards.find(a=>a.player===s.player)?.points??0);
      return '<div class="party-score '+(p.champions.includes(s.player)?'champion ':'')+(s.player===v.you?'me':'')+'"><span class="party-place">'+(p.champions.includes(s.player)?'🏆':scores.findIndex(x=>x.total===s.total)+1)+'</span><b>'+esc(s.name)+(s.player===v.you?' <small>我</small>':'')+'</b><strong>'+s.total+'<small> 分</small></strong><small class="party-round-points">'+(rounds.length?rounds.map((n,j)=>'第'+(j+1)+'站 +'+n).join(' · '):'等待第一站')+'</small></div>';
    }).join(''));
    const note=finished?(v.settlement_pending?'本次聚会冠军已确定！正式积分仍在等待同步。':'本次聚会总冠军！各单局战绩、正式积分均已按原规则记录。'):cancelled?(p.reason||'派对赛提前结束')+' · 已完成单局成绩不受影响。':between?'本站积分已计入派对榜，下一站会自动进入同一房间，所有人重新准备。':'每站第一名/胜方 +3，第二名/平局 +2，其余参赛者 +1；正式积分另行结算。';
    setText(panel.querySelector('#party-note'),note);
    const next=panel.querySelector('#party-next'),clock=panel.querySelector('#party-countdown');
    next.hidden=!between||v.host!==v.you;next.disabled=!between||status!=='open'||!!v.settlement_pending;
    clock.hidden=!between;
    renderCompact();
    if(between){tick();if(!timer)timer=setInterval(tick,200);}
    else{clearInterval(timer);timer=0;paintCountdown(clock,null);}
  }
  return {bind,update,clear};
}
