// @ts-check
import { UNDERCOVER_RUNOFF_MS } from "./protocol.generated.js";
import { ARENAS } from './games/fighter-arenas.js';
// Shared game settings: one descriptor for each rule, plus ordinary protocol actions.
/** @typedef {{id:string,label:string,value:string|number,choices:Array<[string|number,string]>,hint:string}} RuleField */
/** @param {number[]} values @param {(n:number)=>string} format @returns {Array<[number,string]>} */
const opts = (values, format) => values.map(v => [v, format(v)]);
/** @param {number[]} values @param {number} current @param {(n:number)=>string} format */
const withCurrent = (values, current, format) => opts([...new Set([...values, current])].sort((a,b) => a-b), format);
/** @param {number} n */
const sec = n => n === 0 ? '不限' : n >= 60 && n % 60 === 0 ? (n / 60) + ' 分钟' : n + ' 秒';
/** @param {string} id @param {string} label @param {string|number} value @param {Array<[string|number,string]>} choices @param {string} hint @returns {RuleField} */
const field = (id, label, value, choices, hint) => ({id, label, value, choices, hint});

/** @param {Pick<import("./protocol.generated.js").RoomView,"game_kind"|"game">} v @returns {RuleField[]} */
export function gameFields(v) {
  const g = v.game;
  switch(g.kind) {
    case 'gomoku': return [
      field('gm-set-total', '总限时', g.total_secs, withCurrent([0,300,600,900,1800],g.total_secs,sec), '每方累计思考时间'),
      field('gm-set-move', '每步限时', g.move_secs, withCurrent([0,15,30,60],g.move_secs,sec), '单次落子的时间上限'),
    ];
    case 'draw_guess': return [
      field('dg-mode','猜词规则',g.loose_matching?'loose':'exact',[['exact','精确（同词 / 常见别名）'],['loose','宽松（包含答案也算）']],'宽松模式适合朋友娱乐'),
      field('dg-rounds','每局轮数',g.rounds_setting??3,opts([0,1,2,3,4,5],n=>n===0?'每人画一次（按人数）':n+' 轮'),'每局的绘画轮数'),
      field('dg-level','词库难度',g.word_level||'mixed',[['simple','简单（两字词）'],['mixed','标准（全部词库）'],['hard','进阶（三字 / 四字）']],'选词的难度范围'),
    ];
    case 'fighter': return [
      ...(g.mode?[field('fg-mode','对战模式',g.mode,[['solo','自由乱斗（2–4 人）'],['teams','2v2 组队（4 人）']],'组队时队友免伤，按整队剩余生命值判胜')]:[]),
      ...(g.mode==='teams'?[field('fg-team-pattern','队友分组',g.team_pattern??0,[[0,'P1 + P3 对 P2 + P4'],[1,'P1 + P2 对 P3 + P4'],[2,'P1 + P4 对 P2 + P3']],'按房间玩家席顺序分队，可在选角区查看实际队友')]:[]),
      ...(g.arena?[field('fg-arena','场地',g.arena,ARENAS.map(a=>[a.id,a.title+' · '+a.rule]),'下一局生效，地形影响所有参战者')]:[]),
      field('fg-secs','对局限时',g.secs,withCurrent([30,60,90,120,180],g.secs,sec),'到点按剩余生命值判胜')
    ];
    case 'tank': return [
      field('tk-mode','胜负模式',g.mode,[['elimination','每人 3 条命淘汰'],['kills','先到 N 杀（无限重生）']],'选择对局获胜条件'),
      ...(g.mode==='kills'?[field('tk-kills','击杀目标',g.kill_target,withCurrent([3,5,7,10,15,20],g.kill_target,n=>'先到 '+n+' 杀'),'先达到目标者获胜')]:[]),
      field('tk-map','地图',g.map_setting,[[0,'随机地图'],[1,'地图 1'],[2,'地图 2'],[3,'地图 3']],'下一局使用的场地'),
    ];
    case 'undercover': return [
      field('uc-vote-mode','投票方式',g.blind_vote?'blind':'public',[['public','公开实时票型'],['blind','盲投（全部投完再亮票）']],'盲投隐藏他人的实时票型'),
      ...(typeof g.runoff_enabled==='boolean'?[field('uc-runoff-mode','平票处理',g.runoff_enabled?'on':'off',[['off','无人淘汰'],['on','一次加赛（'+UNDERCOVER_RUNOFF_MS/1000+' 秒）']],'加赛再平票时无人淘汰')]:[]),
    ];
    default: return [];
  }
}

/** @param {import("./protocol.generated.js").RoomView} v @param {string} id @param {string} value @returns {import("./protocol.generated.js").GameAction|null} */
export function gameRuleAction(v, id, value) {
  const g = v.game;
  if (!gameFields(v).some(f => f.id === id && f.choices.some(([val])=>String(val)===value))) return null;
  switch(id) {
    case 'gm-set-total': return g.kind==='gomoku' ? {type:'set_time_control',total_secs:Number(value),move_secs:g.move_secs} : null;
    case 'gm-set-move': return g.kind==='gomoku' ? {type:'set_time_control',total_secs:g.total_secs,move_secs:Number(value)} : null;
    case 'dg-mode': return {type:'set_guess_mode',loose:value==='loose'};
    case 'dg-rounds': return {type:'set_rounds',rounds:Number(value)};
    case 'dg-level': return value==='simple'||value==='mixed'||value==='hard' ? {type:'set_word_level',level:value} : null;
    case 'tk-mode': case 'tk-kills': case 'tk-map':
      if(g.kind!=='tank') return null;
      return {type:'set_tank_rules', mode:id==='tk-mode'?(value==='kills'?'kills':'elimination'):g.mode,kill_target:id==='tk-kills'?Number(value):g.kill_target,map:id==='tk-map'?Number(value):g.map_setting};
    case 'fg-secs': return {type:'set_fighter_rules',secs:Number(value)};
    case 'fg-arena': return value==='dojo'||value==='bamboo'||value==='rain'||value==='rooftop'?{type:'set_fighter_arena',arena:value}:null;
    case 'fg-mode': case 'fg-team-pattern':
      if(g.kind!=='fighter'||!g.mode)return null;
      return {type:'set_fighter_mode',mode:id==='fg-mode'?(value==='teams'?'teams':'solo'):g.mode,team_pattern:id==='fg-team-pattern'?Number(value):g.team_pattern??0};
    case 'uc-vote-mode': return {type:'set_undercover_rules',blind_vote:value==='blind'};
    case 'uc-runoff-mode': return {type:'set_undercover_runoff',enabled:value==='on'};
    default: return null;
  }
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
/** @param {RuleField} f */
function selectedText(f) {
  return f.choices.find(([value]) => String(value) === String(f.value))?.[1] ?? String(f.value);
}
/** @param {import("./protocol.generated.js").GameKind} kind @param {import("./protocol.generated.js").GameView} g */
export function ruleSummaryHtml(kind,g) {
  const list=gameFields({game_kind:kind,game:g});
  return '<p class="muted rule-text room-rule-summary">当前规则 · '+list.map(f=>esc(f.label)+'：'+esc(selectedText(f))).join(' · ')+'</p>';
}
/** @param {import("./protocol.generated.js").RoomView} v @param {boolean} editable */
export function gameFieldsHtml(v, editable) {
  return gameFields(v).map(f => '<div class="setting-row"><label for="'+esc(f.id)+'"><strong>'+esc(f.label)+'</strong><small>'+esc(f.hint)+'</small></label>'+
    (editable?'<select id="'+esc(f.id)+'" aria-label="'+esc(f.label)+'">'+f.choices.map(([value,label])=>'<option value="'+esc(value)+'"'+(String(value)===String(f.value)?' selected':'')+'>'+esc(label)+'</option>').join('')+'</select>':'<span class="setting-value">'+esc(selectedText(f))+'</span>')+'</div>').join('');
}
