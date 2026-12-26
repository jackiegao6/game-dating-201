// @ts-check
import { gameConfig } from './game-catalog.js';
import { validateWire } from './wire-contract.js';
/** @typedef {import('./protocol.generated.js').GameRuleSpec} GameRuleSpec */
/** @typedef {{id:string,label:string,value:string,choices:Array<[string,string]>,hint:string}} RuleField */
/** @typedef {Pick<import('./protocol.generated.js').RoomView,'game_kind'|'game'>} RulesView */

/** @param {number} n */
const seconds=n=>n===0?'不限':n>=60&&n%60===0?n/60+' 分钟':n+' 秒';

/** @param {GameRuleSpec} spec @param {import('./protocol.generated.js').GameView} g */
function resolve(spec,g) {
  const observed=g[spec.view_field];
  if(spec.require_present&&(observed===undefined||observed===null))return null;
  if(spec.when&&String(g[spec.when.view_field])!==spec.when.equals)return null;
  const raw=String(observed??spec.default_value);
  const choices=[...spec.choices];
  // Preserve a non-preset value already accepted/clamped by the server.
  if(!choices.some(c=>c.wire_value===raw)&&spec.current_format!=='none'&&/^\d+$/.test(raw)&&Number.isSafeInteger(Number(raw))){
    const label=spec.current_format==='seconds'?seconds(Number(raw)):'先到 '+Number(raw)+' 杀';
    choices.push({value:raw,wire_value:raw,label});
    choices.sort((a,b)=>Number(a.value)-Number(b.value));
  }
  const value=choices.find(c=>c.wire_value===raw)?.value??raw;
  return {spec,choices,value};
}

/** @param {RulesView} v */
function resolvedRules(v) {
  if(v.game_kind!==v.game.kind)return [];
  return (gameConfig(v.game.kind)?.rules??[]).map(s=>resolve(s,v.game)).filter(x=>x!==null);
}

/** @param {RulesView} v @returns {RuleField[]} */
export function gameFields(v) {
  return resolvedRules(v).map(({spec,choices,value})=>({
    id:spec.id,label:spec.label,hint:spec.hint,value,choices:choices.map(c=>[c.value,c.label])
  }));
}

/** @param {import('./protocol.generated.js').RoomView} v @param {string} id @param {string} value @returns {import('./protocol.generated.js').GameAction|null} */
export function gameRuleAction(v,id,value) {
  const resolved=resolvedRules(v).find(r=>r.spec.id===id);
  const choice=resolved?.choices.find(c=>c.value===value);
  if(!resolved||!choice)return null;
  const {spec}=resolved;
  /** @type {Record<string,unknown>} */
  const action={...spec.action};
  // Preserve the other fields of grouped actions (e.g. tank's mode/target/map).
  for(const binding of spec.bindings){
    if(binding.action_field==='type'||!Object.prototype.hasOwnProperty.call(action,binding.action_field))return null;
    const initial=action[binding.action_field];
    const raw=binding.view_field===spec.view_field?choice.wire_value:v.game[binding.view_field]??initial;
    if(typeof initial==='boolean'){
      if(raw!==true&&raw!==false&&raw!=='true'&&raw!=='false')return null;
      action[binding.action_field]=raw===true||raw==='true';
    }else if(typeof initial==='number'){
      const n=Number(raw);if(!Number.isSafeInteger(n))return null;
      action[binding.action_field]=n;
    }else if(typeof initial==='string')action[binding.action_field]=String(raw);
    else return null;
  }
  // The generated Rust/Serde contract rejects an invalid template or payload.
  if(validateWire('GameAction',action,{strict:true})!==null)return null;
  return /** @type {import('./protocol.generated.js').GameAction} */ (/** @type {unknown} */ (action));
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
