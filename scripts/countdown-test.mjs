// Threshold and clear/pause semantics without waiting for actual game timers.
import assert from 'node:assert/strict';
import {countdownState,paintCountdown} from '../web/js/countdown.js';
assert.deepEqual(countdownState(10001),{seconds:11,urgent:false,pulse:false});
assert.deepEqual(countdownState(10000),{seconds:10,urgent:true,pulse:true});
assert.deepEqual(countdownState(1),{seconds:1,urgent:true,pulse:true});
assert.deepEqual(countdownState(0),{seconds:0,urgent:true,pulse:false});
assert.deepEqual(countdownState(5000,true),{seconds:5,urgent:true,pulse:false});
assert.deepEqual(countdownState(null),{seconds:null,urgent:false,pulse:false});
const fake=()=>({textContent:'',classes:new Set(),classList:{toggle(name,on){on?this.owner.classes.add(name):this.owner.classes.delete(name);}},style:{}});
const text=fake(),fill=fake();text.classList.owner=text;fill.classList.owner=fill;
paintCountdown(text,9000,{format:'clock',fill,totalMs:15000});
assert.equal(text.textContent,'00:09');
assert.ok(text.classes.has('countdown-pulse')&&text.classes.has('countdown-urgent'));
assert.equal(fill.style.transform,'scaleX(0.6)');
paintCountdown(text,null,{fill,totalMs:15000});
assert.ok(!text.classes.size&&!fill.classes.size&&text.textContent===''&&fill.style.transform==='scaleX(0)');
console.log('Countdown threshold/pause/reset: 10 assertions passed');
