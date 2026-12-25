// Native hand-drawn dialog for optional PIN. Never store or queue PIN input.
import { esc } from './view-utils.js';
let active=null;

export function pinDialogMode(){return active?.mode||null;}
export function closePinDialog(cancel=false){
  const a=active;if(!a)return;active=null;
  if(a.el.open)a.el.close();a.el.remove();
  if(a.trigger?.isConnected)a.trigger.focus({preventScroll:true});
  if(cancel)a.cancel?.();
}
export function pinDialogError(message){
  if(!active)return;
  active.busy=false;
  active.el.querySelectorAll('button,input').forEach(el=>el.disabled=false);
  active.el.querySelector('[role=alert]').textContent=message;
}
function busy(a){
  a.busy=true;
  a.el.querySelector('[role=alert]').textContent='正在验证…';
  a.el.querySelectorAll('button,input').forEach(el=>el.disabled=true);
}
function mount(mode,title,name,body,submit,cancel){
  closePinDialog();
  const el=document.createElement('dialog');el.className='room-settings pin-dialog';el.id='account-pin-dialog';
  el.setAttribute('aria-labelledby','pin-title');
  el.innerHTML='<header class="settings-head"><div><div class="settings-kicker">PRIVATE NOTE · 账号保护</div><h2 id="pin-title">'+esc(title)+'</h2><p>'+esc(name)+'</p></div><button type="button" id="pin-close" class="btn small settings-close" aria-label="关闭">×</button></header>'+
    '<form class="pin-form" autocomplete="off"><div class="settings-body">'+body+'<div class="error-text" id="pin-error" role="alert"></div></div><div class="settings-foot pin-foot"><button type="submit" class="btn primary" id="pin-submit">确认</button></div></form>';
  const a={mode,el,busy:false,cancel,trigger:document.activeElement};active=a;
  document.body.append(el);el.showModal();
  const close=()=>{if(!a.busy)closePinDialog(true);};
  el.querySelector('#pin-close').addEventListener('click',close);
  el.addEventListener('cancel',e=>{e.preventDefault();close();});
  el.querySelector('form').addEventListener('submit',e=>{e.preventDefault();if(!a.busy)submit(a);});
  el.querySelector('input')?.focus();
  return a;
}
function readAndClear(a,id){
  const input=a.el.querySelector('#'+id);
  if(!input)return null;
  const value=input.value;input.value='';return value;
}
const digits=pin=>/^[0-9]{6,12}$/.test(pin||'');
function field(id,label,auto='current-password'){
  return '<label class="pin-field" for="'+id+'"><strong>'+label+'</strong><input id="'+id+'" class="input" type="password" inputmode="numeric" maxlength="12" autocomplete="'+auto+'" placeholder="6–12 位数字" required></label>';
}

/** @param {string} nickname @param {(pin:string)=>boolean} onSubmit @param {()=>void} onCancel @param {string} [message] */
export function openLoginPin(nickname,onSubmit,onCancel,message='该账号已开启保护，登录后继续组局。'){
  if(active?.mode==='login' && active.name===nickname){pinDialogError(message);return;}
  const a=mount('login','输入账号 PIN',nickname,'<p class="pin-help">'+esc(message)+'</p>'+field('pin-login','账号 PIN')+'<p class="muted pin-note">请勿使用他人的昵称或 PIN。5 次验证失败会暂停 PIN 登录 5 分钟。</p>',a=>{
    const pin=readAndClear(a,'pin-login');
    if(!digits(pin)){pinDialogError('请输入 6–12 位数字 PIN');return;}
    busy(a);if(!onSubmit(pin))pinDialogError('连接中断，请重试');
  },onCancel);
  a.name=nickname;
}

/** @param {import("./controller-types.js").RememberedUser} user @param {(currentPin:string|null,newPin:string|null)=>boolean} onSubmit */
export function openPinSettings(user,onSubmit){
  const enabled=!!user.pinEnabled;
  const a=mount('settings',enabled?'修改账号 PIN':'开启账号 PIN',user.nickname,
    '<p class="pin-help">'+(enabled?'修改或关闭 PIN 需要验证当前 PIN。':'开启之前请确认这是自己的账号。保护未开启时，同昵称可以登录同一账户。')+'</p>'+
    (enabled?field('pin-current','当前 PIN'):'')+
    field('pin-new','新 PIN','new-password')+field('pin-confirm','确认新 PIN','new-password')+
    '<p class="muted pin-note">建议至少 8 位；不要使用连续或重复数字。保存后其他设备的旧登录凭证失效，需重新认证。请自己妥善记住 PIN；目前没有自助找回功能。</p>'+
    (enabled?'<button type="button" class="btn small ghost" id="pin-remove">关闭 PIN 保护</button>':''),
    a=>{
      const current=readAndClear(a,'pin-current'), next=readAndClear(a,'pin-new'), confirmPin=readAndClear(a,'pin-confirm');
      if(enabled&&!digits(current)){pinDialogError('请输入当前 PIN');return;}
      if(!digits(next)||next!==confirmPin){pinDialogError('新 PIN 必须为 6–12 位数字，且两次输入一致');return;}
      busy(a);if(!onSubmit(current,next))pinDialogError('连接中断，请重试');
    });
  a.el.querySelector('#pin-remove')?.addEventListener('click',()=>{
    if(a.busy)return;
    const current=readAndClear(a,'pin-current');
    readAndClear(a,'pin-new');readAndClear(a,'pin-confirm');
    if(!digits(current)){pinDialogError('关闭保护前请输入当前 PIN');return;}
    if(!window.confirm('关闭后任何人都可凭同昵称登录此账号，确定关闭 PIN 保护？'))return;
    busy(a);if(!onSubmit(current,null))pinDialogError('连接中断，请重试');
  });
}
