// Zero-build contract tests. The fixture JSON is emitted by compiled Rust Serde.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { validateWire, validateClientMessage, validateServerMessage, isMessageEnvelope } from '../web/js/wire-contract.js';
import { ROOM_CODE_LEN, ROOM_CODE_ALPHABET, GOMOKU_SIZE, GOMOKU_CELLS, TANK_COLS, TANK_ROWS, DRAW_GUESS_PICK_MS, DRAW_GUESS_DRAW_MS, DRAW_GUESS_REVEAL_MS, UNDERCOVER_REVEAL_MS, WIRE_SCHEMA } from '../web/js/protocol.generated.js';
const fixtures=JSON.parse(await readFile(new URL('./fixtures/protocol-wire.generated.json',import.meta.url),'utf8'));
let count=0;
function pass(ok,desc){assert.ok(ok,desc);count++;console.log('PASS '+desc);}
for(const f of fixtures){
  const error=validateWire(f.schema,f.value,{strict:true});
  pass(error===null,'Rust Serde fixture '+f.schema+': '+(f.value?.type||f.value?.kind||'value')+(error?' / '+error:''));
}
pass(validateClientMessage({type:'ready',ready:true})===null,'known ready shape');
pass(validateClientMessage({type:'fighter_input',input:{punch:true}})===null,'fighter input shape');
pass(validateClientMessage({type:'fighter_input',input:{x:400}})!==null,'client cannot set fighter position');
pass(validateClientMessage({type:'login',nickname:'demo',pin:'48392175'})===null,'PIN login wire shape');
pass(validateClientMessage({type:'set_account_pin',token:'fixture',new_pin:'48392175',disable:false})===null,'explicit PIN enable');
pass(validateClientMessage({type:'set_account_pin',token:'fixture',current_pin:'48392175',new_pin:null,disable:true})===null,'explicit PIN disable');
pass(validateClientMessage({type:'set_account_pin',token:'fixture',current_pin:'48392175'})!==null,'missing disable decision rejected');

pass(validateClientMessage({type:'ready'})!==null,'missing ready required field');
pass(validateClientMessage({type:'ready',ready:'true'})!==null,'wrong ready type');
pass(validateClientMessage({type:'create',game:'gomoku',name:'测试'})===null,'Serde optional/default fields may be omitted');
pass(validateClientMessage({type:'create',game:'gomoku',name:'测试',wait_redy:true})!==null,'misspelled optional field rejected');
pass(validateClientMessage({type:'action',action:{type:'place',r:256,c:0}})!==null,'u8 bounds checked');
pass(validateClientMessage({type:'action',action:{type:'place',r:1.5,c:0}})!==null,'fractional integer rejected');
pass(validateClientMessage({type:'set_host_grace',secs:2**53})!==null,'unsafe JSON integer rejected');
pass(validateClientMessage({type:'draw',stroke:{points:[[0,1]],color:'#000',width:2}})===null,'Draw newtype flattened; default sid allowed');
pass(validateClientMessage({type:'draw',event:{clear:true}})!==null,'wrong nested Draw envelope rejected');
pass(validateClientMessage({type:'draw',stroke:{points:[[0,1,2]],color:'#000',width:2}})!==null,'fixed pair coordinates enforced');
pass(validateClientMessage({type:'draw',stroke:{points:[[0,1]],color:'#000',width:Infinity}})!==null,'non-finite floats rejected');
pass(validateWire('GomokuPhase',{won:{winner:'p1',line:[1,2,3]}})===null,'externally tagged winner object');
pass(validateWire('GomokuPhase',{won:{winner:'p1',line:[1]},draw:true})!==null,'external tag must be unique');
pass(validateWire('GomokuPhase','won')!==null,'cannot omit winner payload');
pass(validateServerMessage({type:'welcome',room:'ABC234',player_id:'p1',token:'fixture',resumed:false})===null,'old server may omit default profile fields');
pass(validateServerMessage({type:'pong',future_field:1})===null,'future server extra fields compatible');
pass(validateServerMessage({type:'pong',future_field:1},{strict:true})!==null,'strict server validation detects drift');
pass(!isMessageEnvelope(null)&&!isMessageEnvelope([])&&isMessageEnvelope({type:'future_message'}),'lightweight production envelope accepts future variants');
pass(ROOM_CODE_LEN===6&&ROOM_CODE_ALPHABET.length>20&&GOMOKU_SIZE**2===GOMOKU_CELLS,'generated board/code constants');
pass(TANK_COLS===20&&TANK_ROWS===15&&DRAW_GUESS_PICK_MS===15000&&DRAW_GUESS_DRAW_MS===90000&&DRAW_GUESS_REVEAL_MS===5000&&UNDERCOVER_REVEAL_MS===6000,'generated timer/map constants');
pass(Object.keys(WIRE_SCHEMA).length>=30,'all Rust wire DTOs exported');
console.log('Protocol contract checks passed: '+count);
