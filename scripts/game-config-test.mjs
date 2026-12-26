// The generated Rust catalog is the actual input of the generic frontend renderer.
import assert from 'node:assert/strict';
import { GAME_CONFIG } from '../web/js/game-config.generated.js';
import { GAME_CONFIG_VERSION, WIRE_SCHEMA } from '../web/js/protocol.generated.js';
import { GAME_CATALOG, GAME_KINDS, gameTitle } from '../web/js/game-catalog.js';
import { gameFields, gameRuleAction, gameFieldsHtml } from '../web/js/room-settings.js';
import { gameCompatibilityError } from '../web/js/server-capabilities.js';
import { validateWire } from '../web/js/wire-contract.js';
let passed=0;
function ok(value,label){assert.ok(value,label);passed++;}
const view=(kind,game)=>({game_kind:kind,game:{kind,...game}});
const coerce=(raw,initial)=>typeof initial==='boolean'?String(raw)==='true':typeof initial==='number'?Number(raw):String(raw);

ok(validateWire('GameConfiguration',GAME_CONFIG,{strict:true})===null,'catalog matches Rust wire schema');
ok(GAME_CONFIG.version===GAME_CONFIG_VERSION,'catalog version emitted from Rust');
assert.deepEqual(GAME_KINDS,WIRE_SCHEMA.GameKind.variants.map(v=>v.value));passed++;
let rules=0,options=0;
for (const game of GAME_CATALOG){
  ok(gameTitle(game.kind)===game.title,'same game title everywhere');
  const defaults={};
  for(const field of game.rules){
    const selected=field.bindings.find(b=>b.view_field===field.view_field);
    ok(!!selected,'selected field has typed action binding');
    defaults[field.view_field]=coerce(field.default_value,field.action[selected.action_field]);
  }
  for(const field of game.rules){
    rules++;
    const values={...defaults};
    if(field.when)values[field.when.view_field]=coerce(field.when.equals,defaults[field.when.view_field]);
    const v=view(game.kind,values);
    const resolved=gameFields(v).find(f=>f.id===field.id);
    ok(!!resolved,'each generated field appears under its visibility condition');
    ok(resolved.choices.length===field.choices.length,'all configured choices displayed');
    for(const option of field.choices){
      options++;
      const action=gameRuleAction(v,field.id,option.value);
      ok(action!==null&&validateWire('GameAction',action,{strict:true})===null,'typed action for '+field.id+' '+option.value);
      const expect={...field.action};
      for(const b of field.bindings){
        expect[b.action_field]=b.view_field===field.view_field
          ?coerce(option.wire_value,expect[b.action_field]):values[b.view_field]??expect[b.action_field];
      }
      assert.deepEqual(action,expect);passed++;
    }
    ok(gameRuleAction(v,field.id,'not-a-real-option')===null,'reject unlisted client option');
  }
}
const tk=view('tank',{mode:'kills',kill_target:11,map_setting:2});
assert.deepEqual(gameRuleAction(tk,'tk-map','3'),{type:'set_tank_rules',mode:'kills',kill_target:11,map:3});passed++;
ok(gameFields(tk).find(f=>f.id==='tk-kills').choices.some(([id])=>id==='11'),'server custom kill target preserved');
ok(!gameFields(view('tank',{mode:'elimination',kill_target:5,map_setting:0})).some(f=>f.id==='tk-kills'),'conditional kill setting hidden');
const gm=view('gomoku',{total_secs:1234,move_secs:123});
ok(gameFields(gm)[0].choices.some(([id])=>id==='1234'),'existing custom time preserved');
assert.deepEqual(gameRuleAction(gm,'gm-set-move','15'),{type:'set_time_control',total_secs:1234,move_secs:15});passed++;
const oldFighter=view('fighter',{secs:90});
assert.deepEqual(gameFields(oldFighter).map(f=>f.id),['fg-secs']);passed++;
ok(gameRuleAction(oldFighter,'fg-mode','teams')===null,'old fighter mode unavailable');
ok(!gameFields(view('undercover',{blind_vote:false})).some(f=>f.id==='uc-runoff-mode'),'old undercover hides unsupported runoff');
ok(gameFields(view('draw_guess',{loose_matching:false})).find(f=>f.id==='dg-rounds').value==='3','legacy missing field uses generated default');
ok(!gameFieldsHtml(gm,false).includes('<select'),'read-only settings contain no editable control');
ok(gameFields({...tk,game_kind:'gomoku'}).length===0,'mismatched kind rejected');
const oldFetch=globalThis.fetch;
try {
  globalThis.fetch=async()=>{throw Error('baseline must not fetch')};
  ok(await gameCompatibilityError('gomoku')==='','baseline game works without capabilities');
  globalThis.fetch=async()=>new Response('<html>old</html>',{headers:{'content-type':'text/html'}});
  ok((await gameCompatibilityError('fighter')).includes('服务端版本过旧'),'legacy HTML fallback blocked');
  globalThis.fetch=async()=>Response.json({games:['fighter'],fighter_rules:2});
  ok(await gameCompatibilityError('fighter')==='','legacy fighter rules 2 supported');
  globalThis.fetch=async()=>Response.json({games:['fighter'],fighter_rules:1});
  ok((await gameCompatibilityError('fighter')).includes('服务端版本过旧'),'old fighter protocol blocked');
  globalThis.fetch=async()=>Response.json({games:['fighter'],game_versions:[{game:'fighter',rules_version:GAME_CATALOG.find(g=>g.kind==='fighter').rules_version}]});
  ok(await gameCompatibilityError('fighter')==='','typed per-game capability supported');
  globalThis.fetch=async()=>Response.json({games:['fighter'],game_versions:[],fighter_rules:4});
  ok((await gameCompatibilityError('fighter')).includes('服务端版本过旧'),'explicit absent capability rejected');
}finally{globalThis.fetch=oldFetch;}
console.log('Game config checks passed: '+passed+' ('+rules+' rules / '+options+' options)');
