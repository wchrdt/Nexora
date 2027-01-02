/* Хаб: чат идёт через Rust и MQTT (src-tauri/src/echo.rs); голос, демонстрация экрана и управление
   идут напрямую по WebRTC (Trystero). С веб-версией несовместимо. */
(()=>{
'use strict';
const page=$('.page[data-page="echo"]'), q=id=>page.querySelector('#nx'+id);
const store={
  get(k){try{return JSON.parse(localStorage.getItem('nexora-echo'+k));}catch{return null;}},
  set(k,v){try{localStorage.setItem('nexora-echo'+k,JSON.stringify(v));}catch{}}
};
const profs={};
const peers=new Map(), sending=new Map(), audios=new Map();
let room=null, code='', hello, chat, sync, channels=new Set(), msgs=new Map(), current='';
let mic=null, muted=false, asking=false;
let nick=store.get(':nick')||'Гость'+Math.floor(100+Math.random()*900);

Object.assign(profs,store.get(':profiles'));
const saveProf=(k,p)=>{delete profs[k];profs[k]=p;Object.keys(profs).slice(0,-30).forEach(x=>delete profs[x]);store.set(':profiles',profs);};
const enc=new TextEncoder(),ALG={name:'ECDSA',namedCurve:'P-256'},SIG={name:'ECDSA',hash:'SHA-256'};
const b64=b=>btoa(String.fromCharCode(...new Uint8Array(b))),un=x=>Uint8Array.from(atob(x),c=>c.charCodeAt(0));
const hex=async x=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',enc.encode(x)))].map(v=>v.toString(16).padStart(2,'0')).join('');
let keys,pk,tag='';
const ready=nxID.ready.then(async id=>{pk=id.pk;tag=(await hex(pk)).slice(0,10)});
const sign=a=>nxID.sign(JSON.stringify(a));
const full=async(n,k)=>String(n).replace(/#/g,'').slice(0,20)+'#'+(await hex(k)).slice(0,10);
const check=(k,sig,a)=>nxID.verify(k,sig,JSON.stringify(a));
/* Формат с этой версии не меняется: подписывается строка b целиком, новые поля старые версии пропускают */
const REG=window.ECHO_REGISTRY||{},owners=new Map(),clean=n=>String(n).replace(/#/g,'').slice(0,20);
let mine='',wide=false,wideTimer,pinnedBefore=false;
const reg=(path,opt={})=>fetch(REG.url+'/rest/v1/nicks'+path,{...opt,headers:{apikey:REG.key,'Content-Type':'application/json'},signal:AbortSignal.timeout(5000)});
async function owner(n){
  const k=n.toLowerCase();
  if(!owners.has(k)&&REG.url){try{const [row]=await(await reg('?select=pk&key=eq.'+encodeURIComponent(k))).json();if(row)owners.set(k,row.pk);}catch{}}
  return owners.get(k);
}
const nameFor=async(n,k)=>{n=clean(n);return await owner(n)===k?n:full(n,k);};
async function claim(n){
  if(!REG.url)return true;
  try{
    const res=await reg('',{method:'POST',body:JSON.stringify({key:n.toLowerCase(),nick:n,pk})});
    if(res.ok){owners.set(n.toLowerCase(),pk);return true;}
    if(res.status!==409){toast(res.status===400?'Ник: 3–20 букв одного алфавита, цифры или _':'Хаб: ошибка сервера ников');return false;}
    if(await owner(n)===pk)return true;
    toast('Этот ник уже занят');
  }catch{toast('Хаб: сервер ников недоступен');}
  return false;
}
async function stamp(m){
  if(m.img)m.h=await hex(m.img);
  const {img,...body}=m;
  m.b=JSON.stringify({...body,code,nick});m.pk=pk;m.sig=await sign(m.b);m.name=await nameFor(nick,pk);return m;
}
async function genuine(m){
  if(typeof m?.b!=='string'||!m.pk||!await check(m.pk,m.sig,m.b))return null;
  let d;try{d=JSON.parse(m.b);}catch{return null;}
  if(d.code!==code||(m.img&&await hex(m.img)!==d.h))return null;
  return {...d,text:typeof d.text==='string'?d.text:'Сообщение из новой версии Nexora',name:await nameFor(d.nick,m.pk),pk:m.pk,sig:m.sig,b:m.b,img:m.img};
}
const fp=d=>d?.sdp.match(/a=fingerprint:\S+ (\S+)/)?.[1];
/* подпись привязана к отпечатку соединения: чужое приветствие не переслать */
async function sayHello(only){
  for(const [id,pc] of Object.entries(room.getPeers())){
    if(only&&id!==only)continue;
    hello.send({...nxV.prof(),name:nick,voice:mic?vrSel.value:false,pk,sig:await sign([fp(pc.localDescription),nick,mic?vrSel.value:false])},{target:id});
  }
}

let screen=null,boss='',asker='',watching='',driving=false,ctl,moved=0;
const add=(e,after)=>{after.after(e);return e;};
const btn=(after,fn)=>{const b=add(el('button','','btn sm'),after);b.onclick=fn;return b;};
const sel=()=>add(Object.assign(document.createElement('select'),{className:'inp'}),q('Mute'));
const outSel=sel(),micSel=sel();
const vrSel=sel();vrSel.append(...['Общая','Игры','Музыка','Тихая'].map(n=>new Option('Голосовая: '+n,n)));
vrSel.onchange=async()=>{if(room){await sayHello();peers.forEach((_,id)=>link(id));render();}};
/* проверка микрофона: слышим себя в выбранных динамиках; в голосовой в это время ничего не уходит */
let test=null;
const testBtn=btn(outSel,()=>test?stopTest():startTest());
const testBox=add(el('div','','muted'),testBtn);testBox.hidden=true;
const testName=el('div',''),testTrack=el('div',''),testLevel=el('i',''),testHint=el('div','Лучше в наушниках: из колонок может засвистеть.'),testNote=el('div','Друзья вас сейчас не слышат.');
testName.style.overflowWrap='anywhere';
testTrack.style.cssText='height:6px;margin:5px 0;border-radius:9px;background:var(--card2);overflow:hidden';
testLevel.style.cssText='display:block;height:100%;width:0;background:var(--green)';
testTrack.append(testLevel);testBox.append(testName,testTrack,testHint,testNote);
let privateCall=false,ptt=false,held=false,deaf=false;
window.nxPrivate=v=>{privateCall=v;applyMute();if(v)screen?.getAudioTracks().forEach(t=>t.enabled=false)};
window.nxVoiceAllowed=()=>!ptt||held;
window.nxDeaf=()=>deaf;
addEventListener('keydown',e=>{
 if(e.repeat)return;
 if(e.code==='F8'){if(privateCall)window.nxToggleCall?.();else{muted=!muted;applyMute();render()}}
 if(e.code==='F9'){deaf=!deaf;toast(deaf?'Звук выключен':'Звук включён')}
 if(e.code==='F7'){ptt=!ptt;held=false;applyMute();toast(ptt?'Рация: держите F6':'Рация выключена')}
 if(e.code==='F6')held=true;
});
addEventListener('keyup',e=>{if(e.code==='F6'){held=false;applyMute()}});addEventListener('blur',()=>{held=false;applyMute()});
const applyMute=()=>sending.forEach(s=>{s.getAudioTracks()[0].enabled=!(privateCall||muted||test||(ptt&&!held));});
async function startTest(){
  if(asking)return;
  const t=test={},r=room,pinned=S.pinned;
  applyMute();asking=true;S.pinned=true;hit(true);
  let s;
  try{
    /* без эхоподавления: иначе оно вырезает ваш собственный голос из динамиков */
    s=await navigator.mediaDevices.getUserMedia({audio:{...(micSel.value?{deviceId:{exact:micSel.value}}:{}),echoCancellation:false,noiseSuppression:true,autoGainControl:true}});
  }catch{stopTest();toast('Не удалось открыть микрофон. Проверьте настройки конфиденциальности Windows');return;}
  finally{S.pinned=pinned;asking=false;}
  if(test!==t||room!==r||!S.expanded||S.tab!=='echo'){s.getTracks().forEach(x=>x.stop());if(test===t)stopTest();return;}
  t.stream=s;S.micTest=true;dot.hidden=false;
  testName.textContent='Слышите: '+(s.getAudioTracks()[0].label||'микрофон по умолчанию');
  s.getAudioTracks()[0].onended=()=>{if(test===t)stopTest();};
  const a=t.player=new Audio();a.srcObject=s;
  if(outSel.value)a.setSinkId(outSel.value).catch(()=>{});
  a.play().catch(()=>{if(test===t){stopTest();toast('Не удалось воспроизвести звук');}});
  t.ctx=new AudioContext();
  const an=t.ctx.createAnalyser();an.fftSize=1024;t.ctx.createMediaStreamSource(s).connect(an);
  const buf=new Float32Array(an.fftSize);
  t.timer=setInterval(()=>{
    an.getFloatTimeDomainData(buf);
    const db=20*Math.log10(Math.sqrt(buf.reduce((n,v)=>n+v*v,0)/buf.length)||1e-5);
    testLevel.style.width=Math.max(0,Math.min(100,(db+60)*2))+'%';
  },60);
  devices();render();
}
function stopTest(){
  if(!test)return;
  const t=test;test=null;
  clearInterval(t.timer);t.ctx?.close();
  if(t.player){t.player.pause();t.player.srcObject=null;}
  t.stream?.getTracks().forEach(x=>x.stop());
  S.micTest=false;dot.hidden=!mic;testLevel.style.width='0';
  applyMute();render();
}
const shareBtn=btn(outSel,share),ctlBtn=btn(shareBtn,()=>{
  if(driving){stopGame();driving=false;ctl.send({t:'off'},{target:watching});render();}else ctl.send({t:'ask',v:3},{target:watching});
});
const allowBtn=btn(ctlBtn,()=>setBoss(boss?'':asker));
async function devices(){
  const list=await navigator.mediaDevices.enumerateDevices();
  for(const [x,kind,key,title] of [[micSel,'audioinput',':mic','Микрофон'],[outSel,'audiooutput',':out','Динамики']]){
    x.replaceChildren(new Option(title+': по умолчанию',''),...list.filter(d=>d.kind===kind&&d.deviceId!=='default').map((d,i)=>new Option(d.label||title+' '+(i+1),d.deviceId)));
    x.value=store.get(key)||'';if(x.selectedIndex<0)x.value='';
  }
}
navigator.mediaDevices.ondevicechange=devices;devices();
const getMic=()=>navigator.mediaDevices.getUserMedia({audio:{noiseSuppression:true,echoCancellation:true,autoGainControl:true,...(micSel.value?{deviceId:{exact:micSel.value}}:{})}});
/* меняем только то, что отправляем: входящий звук друзей не трогаем */
async function switchMic(){
  const r=room,want=micSel.value;
  let s;
  try{s=await getMic();}catch{toast('Не удалось открыть этот микрофон');return;}
  if(!mic||room!==r||micSel.value!==want){s.getTracks().forEach(t=>t.stop());return;}
  [...sending.keys()].forEach(unsend);
  mic.getTracks().forEach(t=>t.stop());mic=s;
  peers.forEach((_,id)=>link(id));
}
micSel.onchange=()=>{
  store.set(':mic',micSel.value);
  if(test){stopTest();startTest();}
  if(mic)switchMic();
};
outSel.onchange=()=>{store.set(':out',outSel.value);audios.forEach(a=>a.setSinkId(outSel.value).catch(()=>{}));test?.player?.setSinkId(outSel.value).catch(()=>{});video.setSinkId(outSel.value).catch(()=>{});};

const video=Object.assign(document.createElement('video'),{autoplay:true,muted:true,hidden:true,tabIndex:0});
video.style.cssText='width:100%;height:60%;flex:none;background:#000;object-fit:contain';
q('Msgs').before(video);
page.appendChild(el('style','[data-page="echo"] [hidden]{display:none!important}.island.full{width:100vw!important;height:var(--pill-h)!important;top:0!important;transform:translateX(-50%)!important;border-radius:0 0 24px 24px!important;transition:all .4s cubic-bezier(.3,.7,.2,1)!important}.island.full .panel{opacity:0!important}.island.full.drop{height:100vh!important;border-radius:0!important}.island.full.drop .panel{opacity:1!important;transition:opacity .25s .2s}.island.full [data-page="echo"] video{height:80%!important}'));
async function share(){
  if(screen)return unshare();
  const r=room,pinned=S.pinned;S.pinned=true;hit(true);
  try{
    const x=await navigator.mediaDevices.getDisplayMedia({
      video:{displaySurface:'monitor',frameRate:{ideal:60,max:60},width:{max:1920},height:{max:1080}},
      audio:{restrictOwnAudio:true,echoCancellation:false,noiseSuppression:false,autoGainControl:false},systemAudio:'include'});
    if(room!==r||screen){x.getTracks().forEach(t=>t.stop());return;}
    screen=x;if(privateCall)x.getAudioTracks().forEach(t=>t.enabled=false);
    if(window.screen.isExtended)toast('Несколько мониторов: обычное управление точно только на основном');
  }catch(e){toast(e?.name==='NotAllowedError'?'Демонстрация экрана отменена':'Не удалось показать экран: '+(e?.message||e));return;}finally{S.pinned=pinned;}
  screen.getVideoTracks()[0].onended=unshare;
  screen.getVideoTracks()[0].contentHint='motion';
  room.addStream(screen);render();
}
function unshare(){
  if(!screen)return;
  setBoss('');ctl.send({t:'off'});
  room.removeStream(screen);screen.getTracks().forEach(t=>t.stop());screen=null;render();
}
/* не больше одного вызова IPC за раз; пока он идёт, движения СУММИРУЮТСЯ */
const askV=new Map();
let mx=0,my=0,busy=false;
function nudge(){
  if(busy||!(mx||my))return;
  const x=mx,y=my;mx=my=0;busy=true;
  T.core.invoke('remote_input',{kind:8,x,y,code:0}).finally(()=>{busy=false;nudge();});
}
function setBoss(id){
  mx=my=0;
  if(boss&&boss!==id)ctl.send({t:'no'},{target:boss});
  boss=id;asker='';
  ctlBadge.hidden=!id;
  const c=id&&fastCh(id);
  if(c)c.onmessage=e=>{
    if(id!==boss||!screen)return;
    const [x,y]=String(e.data).split(',').map(Number);
    if(Number.isFinite(x)&&Number.isFinite(y)){mx+=x;my+=y;nudge();}
  };
  if(id){T.core.invoke('remote_arm',{heartbeat:askV.get(id)>=3}).then(()=>{if(boss===id)ctl.send({t:'yes',v:3},{target:id});});toast('Управление разрешено. F12 — отключить');}
  else T.core.invoke('remote_release');
  render();
}
function unwatch(){stopGame();watching='';driving=false;video.hidden=true;video.srcObject=null;}
function control(d,{peerId}){
  const p=peers.get(peerId);if(!p)return;
  if(d.t==='ask'&&screen&&!boss){
    if(screen.getVideoTracks()[0].getSettings().displaySurface!=='monitor')return ctl.send({t:'no'},{target:peerId});
    asker=peerId;askV.set(peerId,d.v);toast(p.name+' просит управлять компьютером',{label:'Разрешить',fn:()=>{if(asker===peerId&&screen)setBoss(peerId);}});render();
  }else if(d.t==='in'&&peerId===boss&&screen){
    T.core.invoke('remote_input',{kind:d.k,x:d.x,y:d.y,code:d.c}).then(ok=>{if(!ok&&boss===peerId)setBoss('');});
  }else if(d.t==='yes'&&peerId===watching){driving=true;v2=d.v>=2;v3=d.v>=3;if(v3)fastCh(peerId);video.focus();render();}
  else if(d.t==='no'&&peerId===watching){driving=false;stopGame();toast('Управление отключено или не разрешено');render();}
  else if(d.t==='off'){
    if(peerId===boss)setBoss('');
    if(peerId===watching)unwatch();
    render();
  }
}
function input(k,e,c=0){
  if(!driving)return;
  e.preventDefault();e.stopPropagation();
  let x=0,y=0;
  if(e.clientX!==undefined){
    const b=video.getBoundingClientRect(),z=Math.min(b.width/video.videoWidth,b.height/video.videoHeight),w=video.videoWidth*z,h=video.videoHeight*z;
    x=(e.clientX-b.left-(b.width-w)/2)/w;y=(e.clientY-b.top-(b.height-h)/2)/h;
  }
  ctl.send({t:'in',k,c,x,y},{target:watching});
}
/* игровой режим: мышь захвачена, уходят относительные движения; клавиши — физическими скан-кодами */
/* движения мыши идут отдельным каналом без повторов: опоздавшее движение хуже потерянного */
const fast=new WeakMap();
function fastCh(id){
  let pc=room?.getPeers()[id];pc=pc?.connection||pc;if(!pc)return null;
  let c=fast.get(pc);
  if(!c)try{c=pc.createDataChannel('nxmouse',{negotiated:true,id:1000,ordered:false,maxRetransmits:0});fast.set(pc,c);}catch{return null;}
  return c;
}
let game=false,v2=false,v3=false,restX=0,restY=0;
const down=new Map();
const SCAN=Object.fromEntries('Escape Digit1 Digit2 Digit3 Digit4 Digit5 Digit6 Digit7 Digit8 Digit9 Digit0 Minus Equal Backspace Tab KeyQ KeyW KeyE KeyR KeyT KeyY KeyU KeyI KeyO KeyP BracketLeft BracketRight Enter ControlLeft KeyA KeyS KeyD KeyF KeyG KeyH KeyJ KeyK KeyL Semicolon Quote Backquote ShiftLeft Backslash KeyZ KeyX KeyC KeyV KeyB KeyN KeyM Comma Period Slash ShiftRight NumpadMultiply AltLeft Space CapsLock F1 F2 F3 F4 F5 F6 F7 F8 F9 F10 NumLock ScrollLock Numpad7 Numpad8 Numpad9 NumpadSubtract Numpad4 Numpad5 Numpad6 NumpadAdd Numpad1 Numpad2 Numpad3 Numpad0 NumpadDecimal'.split(' ').map((k,i)=>[k,i+1]));
Object.assign(SCAN,{IntlBackslash:0x56,F11:0x57,NumpadEnter:0x11C,ControlRight:0x11D,NumpadDivide:0x135,AltRight:0x138,Home:0x147,ArrowUp:0x148,PageUp:0x149,ArrowLeft:0x14B,ArrowRight:0x14D,End:0x14F,ArrowDown:0x150,PageDown:0x151,Insert:0x152,Delete:0x153,MetaLeft:0x15B,MetaRight:0x15C,ContextMenu:0x15D});
const raw=(k,c=0,x=0,y=0)=>{if(driving&&watching)ctl.send({t:'in',k,c,x,y},{target:watching});};
const locked=()=>document.pointerLockElement===video;
function hold(k,c,on){
  const id=k+':'+c;
  if(on){down.set(id,[k,c]);raw(k,c);}else if(down.delete(id))raw(k+1,c);
}
const releaseAll=()=>down.forEach(([k,c])=>hold(k,c,false));
async function lock(){
  video.focus();
  try{await video.requestPointerLock({unadjustedMovement:true});return true;}
  catch{try{await video.requestPointerLock();return true;}catch{return false;}}
}
function stopGame(){
  releaseAll();
  if(!game)return;game=false;
  if(locked())document.exitPointerLock();
  video.classList.remove('game');setWide(false);render();
}
const gameBtn=btn(allowBtn,()=>{
  if(game)return stopGame();
  game=true;video.classList.add('game');setWide(true);render();
  lock().then(ok=>{if(!ok&&game){stopGame();toast('Не удалось захватить мышь');}});
  toast('F10 — выйти из игрового режима');
});
const sens=add(Object.assign(document.createElement('select'),{className:'inp'}),gameBtn);
sens.append(...[.5,.75,1,1.25,1.5,2,3].map(v=>new Option('Чувствительность мыши ×'+v,v)));
sens.value=store.get(':sens')||1;sens.onchange=()=>store.set(':sens',sens.value);
/* Esc снимает захват мыши силами браузера: передаём его в игру, клик по видео вернёт мышь */
document.addEventListener('pointerlockchange',()=>{
  if(locked()||!game)return;
  releaseAll();
  setTimeout(()=>{if(game&&document.hasFocus()){raw(6,1);raw(7,1);toast('Кликните по видео, чтобы вернуть мышь');}},50);
});
addEventListener('blur',releaseAll);
setInterval(()=>{if(v2)raw(12);},400);
video.onmousemove=e=>{
  if(game){
    if(!locked())return;
    restX+=e.movementX*sens.value;restY+=e.movementY*sens.value;
    const x=Math.trunc(restX),y=Math.trunc(restY);restX-=x;restY-=y;
    if(x||y){
      const c=v3&&fastCh(watching);
      if(c&&c.readyState==='open')c.send(x+','+y);else raw(8,0,x,y);
    }
    return;
  }
  if(Date.now()-moved>30){moved=Date.now();input(0,e);}};
video.onmousedown=e=>{
  video.focus();video.muted=false;
  if(!game)return input(1,e,e.button);
  e.preventDefault();
  if(locked())hold(9,e.button,true);else lock().then(ok=>{if(!ok)toast('Мышь не захватилась, кликните ещё раз');});
};
video.onmouseup=e=>{if(!game)return input(2,e,e.button);e.preventDefault();hold(9,e.button,false);};
video.onwheel=e=>{if(!game)return input(3,e,e.deltaY>0?-120:120);e.preventDefault();raw(11,e.deltaY>0?-120:120);};
function key(e,on){
  if(!driving)return;
  if(!v2)return input(on?4:5,e,e.keyCode);
  e.preventDefault();e.stopPropagation();
  const c=SCAN[e.code];
  if(c&&!(game&&e.code==='Escape'))hold(6,c,on);
}
video.onkeydown=e=>key(e,true);
video.onkeyup=e=>key(e,false);
video.onblur=releaseAll;
/* F10 работает, где бы в окне ни был фокус */
addEventListener('keydown',e=>{if(game&&e.code==='F10'){e.preventDefault();e.stopPropagation();stopGame();}},true);
const hud=el('i','');hud.hidden=true;
hud.style.cssText='position:fixed;top:6px;left:8px;z-index:1000;font:12px monospace;color:#fff;background:#0009;padding:2px 6px;pointer-events:none';
island.appendChild(hud);
let bytes=0,at=0,pg=0,pl=0;
setInterval(async()=>{
  let pc=game&&driving&&room?.getPeers()[watching];pc=pc?.connection||pc;
  hud.hidden=!pc;if(!pc)return;
  let ping='?',fps=0,got=0,lost=0,b=0;
  (await pc.getStats()).forEach(s=>{
    if(s.type==='candidate-pair'&&s.nominated&&s.currentRoundTripTime!=null)ping=Math.round(s.currentRoundTripTime*1000);
    if(s.type==='inbound-rtp'&&s.kind==='video'){fps=s.framesPerSecond||0;b=s.bytesReceived;got=s.packetsReceived;lost=s.packetsLost;}
  });
  const now=performance.now(),mbit=at?Math.max(0,(b-bytes)*8/(now-at)/1000):0;bytes=b;at=now;
  const dg=Math.max(0,got-pg),dl=Math.max(0,lost-pl);pg=got;pl=lost;
  hud.textContent=`пинг ${ping} мс · ${fps} к/с · видео ${mbit.toFixed(1)} Мбит/с · потери ${(100*dl/(dg+dl||1)).toFixed(1)}%`;
},1000);
video.oncontextmenu=e=>e.preventDefault();

const latest=()=>[...msgs.values()].sort((a,b)=>a.t-b.t).slice(-300);
/* картинки держим только в памяти: в историю и синхронизацию не кладём */
const plain=()=>latest().map(({img,...m})=>m);
const save=()=>T.core.invoke('echo_save',{text:JSON.stringify({channels:[...channels],msgs:latest().map(m=>m.img?.length>3e6?{...m,img:undefined}:m)})});
/* чат идёт через Rust (src-tauri/src/echo.rs); Trystero остался только для голоса */
const T=window.__TAURI__, myId=crypto.randomUUID(), handlers={};
const rust=k=>({send:d=>T.core.invoke('echo_send',{text:JSON.stringify({k,from:myId,d})}).then(ok=>{if(!ok&&k==='chat')toast('Хаб: сообщение не отправлено');}),onMessage:f=>{handlers[k]=f;}});
T.event.listen('echo',({payload})=>{
  if(!room)return;
  if(!payload){offline=payload!==null;render();}
  if(payload===null){rust('hi').send(null);return;}
  if(!payload){toast('Хаб: нет связи с сервером чата, переподключаюсь');return;}
  let p;try{p=JSON.parse(payload);}catch{return;}
  if(p.from!==myId)handlers[p.k]?.(p.d,{peerId:p.from});
});
const fresh=new Map(), typers=new Map();
let offline=false;
let typing, image, lastTyped=0;
const me=()=>({name:nick,voice:!!mic});
const seen=()=>S.expanded&&S.tab==='echo'&&!page.matches('.frm,.cfg')&&!document.hidden;
const label=$('.tab[data-tab="echo"] span:last-child');
const badge=()=>{const n=[...fresh.values()].reduce((a,b)=>a+b,0);label.textContent=n?'Хаб · '+n:'Хаб';};

/* красная точка на острове, пока микрофон включён (видна и в свёрнутом виде) */
const dot=document.createElement('i');
dot.title='Микрофон включён';dot.hidden=true;
dot.style.cssText='position:absolute;top:6px;right:10px;width:8px;height:8px;border-radius:50%;background:var(--red);z-index:20';
island.appendChild(dot);

function addChannel(s){
  const n=String(s).trim().toLowerCase().slice(0,24);
  if(n&&channels.size<30)channels.add(n);
  return channels.has(n)?n:'';
}
function addMsg(m){
  if(!m||typeof m.id!=='string'||typeof m.text!=='string'||!Number.isFinite(m.t))return null;
  const prev=msgs.get(m.id);
  if(prev&&(prev.pk!==m.pk||prev.ch!==m.ch||prev.t!==m.t||prev.deleted||!Number.isSafeInteger(m.rev)||m.rev<=(prev.rev||0)))return null;
  const ch=addChannel(m.ch);if(!ch)return null;
  const v={rev:m.rev,deleted:!!m.deleted,id:m.id,ch,name:String(m.name).slice(0,31),pk:m.pk,sig:m.sig,h:m.h,b:m.b,text:m.text.slice(0,2000),t:m.t,fn:typeof m.fn==='string'?m.fn.slice(0,120):undefined,re:m.re?{name:String(m.re.name).slice(0,31),text:String(m.re.text).slice(0,80)}:undefined};
  msgs.set(v.id,v);return v;
}
function el(tag,text,cls){const e=document.createElement(tag);e.textContent=text;if(cls)e.className=cls;return e;}
function addImage(raw){
  const u=raw?.img;
  if(typeof u!=='string'||u.length>700000||!u.startsWith('data:image/jpeg;base64,'))return null;
  const m=addMsg({...raw,text:'🖼 Картинка'});if(m)m.img=u;return m;
}
window.nxRich=rich;
function rich(text){
  const d=el('div','');
  d.append(...text.split(/(https?:\/\/[^\s<>"]+)/g).map((p,i)=>{
    if(!(i%2))return p;
    const a=el('a',p);a.href='#';
    a.onclick=e=>{e.preventDefault();API?API.open(p):window.open(p,'_blank','noopener');};
    return a;
  }));
  return d;
}
const hint=el('div','','nx-note');hint.style.cssText='margin:0;min-height:16px';
q('Msgs').after(hint);
function showTyping(){
  const n=[...typers.values()].filter(t=>t.ch===current&&t.until>Date.now()).map(t=>t.name);
  hint.textContent=n.length?n.join(', ')+(n.length>1?' печатают…':' печатает…'):'';
}
setInterval(showTyping,1000);
function incoming(m){
  save();
  if(!seen()||m.ch!==current){fresh.set(m.ch,(fresh.get(m.ch)||0)+1);badge();}
  if(!seen()||m.ch!==current)window.nxNotice(m.name+': '+m.text.slice(0,60),{label:'Открыть',fn:()=>{window.nxShowRoom?.();current=m.ch;expand('echo');render(true);}});
  render();
}
function render(jump){
  updateChatHold();
  q('Lobby').style.display=room?'none':'';
  q('App').style.display=room?'flex':'none';
  testBtn.textContent=test?'⏹ Остановить проверку':'🎧 Проверить микрофон';
  testBox.hidden=!test?.stream;testNote.hidden=!mic;
  if(!room)return;
  if(seen()){fresh.delete(current);badge();}
  q('Channels').replaceChildren(...[...channels].map(c=>{
    const b=el('button','# '+c+(fresh.get(c)?' · '+fresh.get(c):''),c===current?'on':'');b.onclick=()=>{current=c;render(true);};return b;
  }));
  q('Title').textContent='# '+current+(offline?' · нет связи, переподключаюсь':'');
  const log=q('Msgs'), stick=jump||log.scrollHeight-log.scrollTop-log.clientHeight<80;
  const list=latest().filter(m=>m.ch===current);
  let day='';
  log.replaceChildren(...list.flatMap(m=>{
    const d=el('div','','nx-msg');
    d.append(el('b',m.name),el('small',new Date(m.t).toLocaleTimeString('ru',{hour:'2-digit',minute:'2-digit'})),...(m.re?[el('div',m.re.name+': '+m.re.text,'nx-quote')]:[]),body(m,log,stick),Object.assign(el('button','Ответить','nx-re'),{onclick:()=>setReply(m)}));
    if(m.pk===pk&&!m.deleted){
      const revise=async(text,deleted)=>{
        const r=room,v=await stamp({id:m.id,ch:m.ch,t:m.t,text,deleted,rev:(m.rev||0)+1,re:deleted?undefined:m.re});
        if(room!==r||!addMsg(v))return;chat.send(v);save();render();
      };
      if(!m.img&&!m.fn)d.append(Object.assign(el('button','Править','nx-re'),{onclick:()=>window.nxEdit(m.text,t=>revise(t,false))}));
      d.append(Object.assign(el('button','Удалить','nx-re'),{onclick:()=>window.nxConfirm('Удалить сообщение?',()=>revise('Удалено',true))}));
    }
    const f=m.pk===pk?nxV.prof():profs[m.pk]||{},face=nxV.ava(m.name,f.a,22);face.title=f.d||'';d.prepend(face);
    const dt=new Date(m.t).toLocaleDateString('ru',{day:'numeric',month:'long'});
    if(dt===day)return [d];
    day=dt;return [el('div',dt,'nx-day'),d];
  }));
  if(!list.length)log.append(el('div','Тут пока тихо. Напишите первым или отправьте друзьям код комнаты.','nx-note'));
  if(stick)log.scrollTop=log.scrollHeight;
  showTyping();
  people();
  q('Voice').textContent=mic?'Выйти из голосового':'🎙 Войти в голосовой';
  q('Voice').classList.toggle('pri',!!mic);
  q('Mute').style.display=mic?'':'none';
  gameBtn.hidden=sens.hidden=!(driving&&v2);gameBtn.textContent=game?'Выйти из игрового режима':'🎮 Игровой режим';
  shareBtn.textContent=screen?'Остановить демонстрацию':'🖥 Показать экран';
  ctlBtn.hidden=!watching;ctlBtn.textContent=driving?'Отпустить управление':'Попросить управление';
  allowBtn.hidden=!(boss||asker);allowBtn.textContent=boss?'Забрать управление':'Разрешить: '+peers.get(asker)?.name;
  q('Mute').textContent=muted?'Включить микрофон':'Выключить микрофон';
}

/* пинг: связь прямая, поэтому ваш пинг до собеседника равен его пингу до вас; у «(вы)» — средний по всем */
const pings=new Map(), ms=v=>v!=null?' · '+v+' мс':'';
window.nxPing=(r,id)=>Promise.race([r.ping(id),new Promise((_,no)=>setTimeout(no,4000))]).then(Math.round,()=>null);
function people(){
  const all=[...peers.keys()].map(id=>pings.get(id)).filter(v=>v!=null);
  const own=all.length?Math.round(all.reduce((a,v)=>a+v,0)/all.length):null;
  if(q('People').matches(':hover'))return;
  q('People').replaceChildren(...[{name:mine+' (вы)',voice:mic?vrSel.value:false,ping:own},...[...peers].map(([id,p])=>({...p,id,ping:pings.get(id)}))].map(p=>{const d=el('div',(p.voice?'🔊 ':'🟢 ')+p.name+(p.voice?' ['+p.voice+']':'')+ms(p.ping));d.dataset.id=p.id||'me';const f=p.id?profs[p.pk]||{}:nxV.prof();d.prepend(nxV.ava(p.name,f.a,22));if(f.d)d.append(el('div',f.d,'muted'));if(p.id)d.append(nxV.controls(p.name));return d;}));
}
async function measure(){
  const r=room;
  if(r&&seen()){
    await Promise.all([...peers.keys()].map(async id=>pings.set(id,await nxPing(r,id))));
    if(room===r)people();
  }
  setTimeout(measure,2000);
}

/* голос отправляем только тем, кто тоже в голосовом */
function link(id){
  if(!mic||peers.get(id)?.voice!==vrSel.value)return unlink(id);
  if(sending.has(id))return;
  const s=mic.clone();s.getAudioTracks()[0].enabled=!(privateCall||muted||test||(ptt&&!held));
  sending.set(id,s);room.addStream(s,{target:id});
}
function unsend(id){
  const s=sending.get(id);
  if(s){
    if(peers.has(id))room.removeStream(s,{target:id});
    s.getTracks().forEach(t=>t.stop());sending.delete(id);
  }
}
function unlink(id){
  unsend(id);
  audios.get(id)?.pause();audios.delete(id);
}
function stopVoice(){
  mic?.getTracks().forEach(t=>t.stop());mic=null;muted=false;dot.hidden=!test?.stream;
  [...sending.keys()].forEach(unlink);
  audios.forEach(a=>a.pause());audios.clear();
}
async function toggleVoice(){
  if(asking)return;
  if(mic)stopVoice();
  else{
    /* пока висит запрос микрофона, остров не сворачиваем и ловим мышь всем окном */
    const r=room, pinned=S.pinned;asking=true;S.pinned=true;hit(true);
    try{
      const s=await getMic();
      if(room!==r){s.getTracks().forEach(t=>t.stop());return;}
      mic=s;dot.hidden=false;devices();
    }catch{toast('Нет доступа к микрофону. Проверьте настройки конфиденциальности Windows');return;}
    finally{S.pinned=pinned;asking=false;}
  }
  await sayHello();
  peers.forEach((_,id)=>link(id));
  render();
}

async function leave(){
  if(!room)return;
  offline=false;rec?.stop();setReply(null);setWide(false);stopTest();unshare();unwatch();stopVoice();
  const r=room;room=null;T.core.invoke('echo_leave');peers.clear();pings.clear();fresh.clear();typers.clear();badge();
  try{await r.leave();}catch{}
}
async function join(raw){
  await ready;
  if(store.get(':nick'))await claim(nick);
  mine=await nameFor(nick,pk);
  const c=String(raw).trim().split('#').pop().replace(/[^a-z0-9]/gi,'').slice(0,32);
  if(c.length<20){toast('Код слишком короткий: возьмите его из «Создать комнату»');return;}
  await leave();
  if(room)return;
  code=c;
  store.set(':savedRooms',[c,...(store.get(':savedRooms')||[]).filter(x=>x!==c)].slice(0,40));window.nxRooms?.();
  let saved=store.get(':'+c);
  let old;
  try{old=await T.core.invoke('echo_join',{code:c});}
  catch(e){console.error(e);toast('Хаб: чат не запустился');if(code===c){code='';render();}return;}
  /* повреждённая история не повод не пускать в комнату: чат уже запущен */
  try{saved=JSON.parse(old)||saved;}catch(e){console.error(e);toast('Хаб: не удалось прочитать историю');}
  if(room||code!==c)return;
  saved=saved||{};
  channels=new Set(saved.channels||['общий','игры']);
  msgs=new Map((saved.msgs||[]).map(m=>[m.id,m]));
  current=[...channels][0];
  try{room=Trystero.joinRoom({appId:'posidelki-github-v1',password:c},c);}
  catch(e){console.error(e);toast('Хаб: не удалось подключиться');T.core.invoke('echo_leave');code='';render();return;}
  hello=room.makeAction('hello');chat=rust('chat');sync=rust('sync');
  typing=rust('typing');image=rust('image');
  file=room.makeAction('file');file.onMessage(async raw=>{raw=await genuine(raw);const x=raw&&addFile(raw);if(x)incoming(x);});
  ctl=room.makeAction('ctl');ctl.onMessage(control);
  rust('hi').onMessage(()=>{const a=plain();for(let i=0;i<a.length;i+=50)sync.send({channels:[...channels],msgs:a.slice(i,i+50)});});
  room.onPeerJoin(({peerId})=>{
    if(!peers.has(peerId))peers.set(peerId,{name:'Гость',voice:false});
    sayHello(peerId);
    setTimeout(()=>{if(room)sayHello(peerId);},3000);
    if(screen)room.addStream(screen,{target:peerId});
    render();
  });
  room.onPeerLeave(({peerId})=>{if(peerId===boss)setBoss('');if(peerId===asker)asker='';if(peerId===watching)unwatch();peers.delete(peerId);pings.delete(peerId);typers.delete(peerId);unlink(peerId);render();});
  room.onPeerStream((stream,{peerId})=>{
    if(stream.getVideoTracks().length){watching=peerId;driving=false;video.srcObject=stream;video.hidden=false;video.muted=false;video.setSinkId(outSel.value).catch(()=>{});video.play().catch(()=>{video.muted=true;video.play().catch(()=>{});});
      /* минимальный буфер на приёме — меньше задержка */
      const pc=room.getPeers()[peerId];
      (pc?.connection||pc)?.getReceivers().forEach(r=>{try{r.jitterBufferTarget=0;r.playoutDelayHint=0;}catch{}});
      render();return;}
    if(!mic)return;
    const a=new Audio();a.srcObject=stream;audios.set(peerId,a);if(outSel.value)a.setSinkId(outSel.value).catch(()=>{});a.play().catch(()=>{});
  });
  room.onError(()=>toast('Хаб: с кем-то не удалось соединиться'));
  const latestHello=new Map();
  hello.onMessage(async(d,{peerId})=>{
    const n=(latestHello.get(peerId)||0)+1;latestHello.set(peerId,n);
    const pc=room?.getPeers()[peerId];
    if(!pc||!await check(d?.pk,d?.sig,[fp(pc.remoteDescription),d.name,d.voice]))return;
    const name=await nameFor(d.name,d.pk);
    /* пока спрашивали сервер ников, человек мог выйти или прислать новое состояние */
    if(latestHello.get(peerId)!==n||!room?.getPeers()[peerId])return;
    saveProf(d.pk,nxV.clean(d.a,d.d));
    peers.set(peerId,{name,pk:d.pk,voice:d.voice===true?'Общая':typeof d.voice==='string'?d.voice.slice(0,20):false});
    link(peerId);render();
  });
  chat.onMessage(async(raw,{peerId})=>{
    raw=await genuine(raw);if(!raw)return;
    const m=addMsg(raw);if(!m)return;
    typers.delete(peerId);incoming(m);
  });
  image.onMessage(async(raw,{peerId})=>{
    raw=await genuine(raw);if(!raw)return;
    const m=addImage(raw);if(!m)return;
    typers.delete(peerId);incoming(m);
  });
  typing.onMessage((d,{peerId})=>{
    typers.set(peerId,{name:String(d?.name).slice(0,24),ch:String(d?.ch),until:Date.now()+3500});showTyping();
  });
  sync.onMessage(async d=>{
    d?.channels?.slice(0,30).forEach(addChannel);
    for(const m of d?.msgs?.slice(-300)||[]){const v=await genuine(m);if(v)addMsg(v);}
    save();render();
  });
  /* старая незашифрованная история переезжает в зашифрованный файл */
  if(store.get(':'+c))save().then(ok=>{if(ok)localStorage.removeItem('nexora-echo:'+c);});
  render(true);
}

async function send(){
  const text=q('Input').value.trim();if(!text||!room)return;
  q('Input').value='';
  const re=reply||undefined;setReply(null);
  const m=await stamp({id:crypto.randomUUID(),ch:current,text,re,t:Date.now()});if(!addMsg(m))return;
  chat.send(m);save();render(true);
}
q('Create').onclick=()=>join(crypto.randomUUID().replaceAll('-',''));
q('Join').onclick=()=>join(q('Code').value);
q('Code').onkeydown=e=>{if(e.key==='Enter')q('Join').click();};
q('Copy').onclick=()=>navigator.clipboard.writeText(code).then(()=>toast('Код комнаты скопирован'),()=>toast('Код: '+code));
q('Leave').onclick=async()=>{T.core.invoke('echo_forget');localStorage.removeItem('nexora-echo:room');await leave();render();};
q('Voice').onclick=toggleVoice;
q('Mute').onclick=()=>{muted=!muted;applyMute();render();};
q('Nick').value=nick;
q('Nick').onchange=async e=>{
  const n=clean(e.target.value.trim());await ready;
  if(n&&await claim(n)){nick=n;store.set(':nick',nick);mine=await nameFor(nick,pk);}
  e.target.value=nick;if(room){sayHello();render();}
};
q('New').onkeydown=e=>{
  if(e.key!=='Enter')return;
  const n=addChannel(e.target.value);if(!n)return;
  current=n;e.target.value='';sync.send({channels:[...channels],msgs:[]});save();render(true);
};
q('Input').placeholder='Сообщение… (Ctrl+V: картинка)';
q('Input').oninput=()=>{
  if(room&&q('Input').value&&Date.now()-lastTyped>2000){lastTyped=Date.now();typing.send({ch:current,name:nick});}
};
q('Input').onpaste=async e=>{
  const f=[...e.clipboardData.files].find(f=>f.type.startsWith('image/'));
  if(!f||!room)return;
  e.preventDefault();
  const r=room, ch=current;
  try{
    const b=await createImageBitmap(f), c=document.createElement('canvas');
    let side=1280, url;
    do{
      const k=Math.min(1,side/Math.max(b.width,b.height));
      c.width=Math.max(1,Math.round(b.width*k));c.height=Math.max(1,Math.round(b.height*k));
      const x=c.getContext('2d');x.fillStyle='#fff';x.fillRect(0,0,c.width,c.height);
      x.drawImage(b,0,0,c.width,c.height);
      url=c.toDataURL('image/jpeg',.8);side*=.7;
    }while(url.length>700000);
    if(room!==r)return;
    const raw=await stamp({id:crypto.randomUUID(),ch,text:'🖼 Картинка',t:Date.now(),img:url});
    if(addImage(raw)){image.send(raw);save();render(true);}
  }catch{toast('Не получилось отправить картинку');}
};
q('Send').onclick=send;
q('Input').onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();send();}};

const wideBtn=btn(q('Title'),()=>setWide(!wide));
wideBtn.textContent='⛶ Расширить экран';
function setWide(on){
  if(on===wide)return;wide=on;clearTimeout(wideTimer);
  if(!on&&game)stopGame();
  if(on){
    if(!island.classList.contains('full'))pinnedBefore=S.pinned;
    S.pinned=true;hit(true);T.core.invoke('echo_full',{on:true});
    island.classList.add('full');wideTimer=setTimeout(()=>island.classList.add('drop'),420);
  }else{
    island.classList.remove('drop');
    wideTimer=setTimeout(()=>{island.classList.remove('full');S.pinned=pinnedBefore;T.core.invoke('echo_full',{on:false});},420);
  }
  wideBtn.textContent=on?'Свернуть экран':'⛶ Расширить экран';
}
addEventListener('keydown',e=>{if(e.key==='Escape'&&e.target!==video)setWide(false);},true);
new MutationObserver(()=>{if(!page.classList.contains('on')||!S.expanded)setWide(false);}).observe(page,{attributes:true,attributeFilter:['class']});
const shown=()=>{updateChatHold();if(test&&(!S.expanded||S.tab!=='echo'))stopTest();if(seen()&&fresh.has(current))render(true);};
new MutationObserver(shown).observe(island,{attributes:true,attributeFilter:['class']});
new MutationObserver(()=>{shown();if(seen())q('Msgs').scrollTop=q('Msgs').scrollHeight;}).observe(page,{attributes:true,attributeFilter:['class']});

/* у хозяина: заметный значок, пока им управляют, и отключение по F12 */
const ctlBadge=el('i','🎮 управляют · F12');ctlBadge.hidden=true;
ctlBadge.style.cssText='position:absolute;bottom:2px;left:50%;transform:translateX(-50%);font:600 10px sans-serif;color:var(--red);white-space:nowrap;z-index:20';
island.appendChild(ctlBadge);
T.event.listen('remote-stop',()=>{if(boss)setBoss('');});
page.appendChild(el('style','.island.full video.game{position:fixed!important;inset:0;width:100%!important;height:100%!important;z-index:999}'));
/* картинка экрана: до 60 к/с и 20 Мбит/с, при нехватке сети жертвуем чёткостью, а не плавностью */
setInterval(()=>{
  if(!screen||!room)return;
  for(const p of Object.values(room.getPeers())){
    const s=(p.connection||p).getSenders().find(s=>s.track===screen.getVideoTracks()[0]);if(!s)continue;
    const o=s.getParameters();if(!o.encodings?.length||o.encodings[0].maxBitrate===2e7)continue;
    Object.assign(o.encodings[0],{maxBitrate:2e7,maxFramerate:60});o.degradationPreference='maintain-framerate';
    s.setParameters(o).catch(()=>{});
  }
},3000);
/* H.264 кодируется видеокартой и меньше отнимает FPS у игры */
const addTrack=RTCPeerConnection.prototype.addTrack;
RTCPeerConnection.prototype.addTrack=function(track,...streams){
  const sender=addTrack.call(this,track,...streams);
  if(track.kind==='video')try{
    const all=RTCRtpReceiver.getCapabilities('video').codecs,h=c=>/h264/i.test(c.mimeType);
    this.getTransceivers().find(t=>t.sender===sender)?.setCodecPreferences([...all.filter(h),...all.filter(c=>!h(c))]);
  }catch{}
  return sender;
};

let file,reply=null,rec=null;
const players=new Map(),chatOpen=()=>!!room&&seen()&&!page.classList.contains('frm')&&!page.classList.contains('cfg');
function updateChatHold(){S.chatHold=chatOpen();}
function body(m,log,stick){
  const u=m.img;if(!u)return rich(m.text);
  if(u.startsWith('data:image/'))return Object.assign(new Image(),{src:u,onload:()=>{if(stick)log.scrollTop=log.scrollHeight;}});
  if(u.startsWith('data:audio/')){if(!players.has(m.id))players.set(m.id,Object.assign(el('audio',''),{controls:true,src:u}));return players.get(m.id);}
  return Object.assign(el('a',m.text),{href:u,download:m.fn||'file'});
}
function addFile(raw){
  if(typeof raw.img!=='string'||!raw.img.startsWith('data:')||raw.img.length>21e6)return null;
  const m=addMsg(raw);if(m)m.img=raw.img;return m;
}
async function sendFile(f,name=f.name){
  const r=room,ch=current;if(!r)return;
  if(f.size>15e6)return toast('Файл больше 15 МБ');
  if(!Object.keys(r.getPeers()).length)return toast('Собеседника нет в чате: файл не дойдёт');
  const url=await new Promise(ok=>{const x=new FileReader();x.onload=()=>ok(x.result);x.readAsDataURL(f);});
  const re=reply||undefined;setReply(null);
  const m=await stamp({id:crypto.randomUUID(),ch,text:'📎 '+name,fn:name,re,t:Date.now(),img:url});
  if(room===r&&addFile(m)){file.send(m);save();render(true);}
}
const replyBar=add(el('button','','btn sm'),hint);replyBar.hidden=true;replyBar.onclick=()=>setReply(null);
function setReply(m){
  reply=m?{name:m.name,text:m.text.slice(0,80)}:null;replyBar.hidden=!m;
  if(m){replyBar.textContent='Ответ для '+reply.name+': '+reply.text+' ✕';q('Input').focus();}
}
const recBtn=btn(q('Input'),async()=>{
  if(rec)return rec.stop();
  if(asking)return;asking=true;
  let s;const r=room;
  try{s=await getMic();}catch{return toast('Нет доступа к микрофону');}finally{asking=false;}
  const parts=[];rec=new MediaRecorder(s,{audioBitsPerSecond:32000});
  rec.ondataavailable=e=>parts.push(e.data);
  rec.onstop=()=>{s.getTracks().forEach(t=>t.stop());rec=null;recBtn.textContent='🎤';dot.hidden=!mic;if(room===r)sendFile(new Blob(parts,{type:'audio/webm'}),'Голосовое сообщение.webm');};
  rec.start();recBtn.textContent='⏹ Отправить';dot.hidden=false;
});
recBtn.textContent='🎤';recBtn.title='Голосовое сообщение';
const hasFiles=e=>e.dataTransfer?.types.includes('Files');
addEventListener('dragover',e=>{if(hasFiles(e))e.preventDefault();});
addEventListener('drop',e=>{
  if(!hasFiles(e))return;e.preventDefault();
  if(chatOpen())[...e.dataTransfer.files].forEach(f=>sendFile(f));else if(!window.nxDmDrop?.([...e.dataTransfer.files]))toast('Сначала откройте чат в Хабе');
});
island.addEventListener('dragenter',e=>{if(hasFiles(e)&&!S.expanded&&(window.nxDmOpen?.()||room)){if(!window.nxDmOpen?.())page.classList.remove('frm','cfg');expand('echo');}});
addEventListener('keydown',e=>{
  if(e.key!=='Escape')return;
  if(reply){e.stopImmediatePropagation();setReply(null);}
  else if(S.chatHold&&!island.classList.contains('full')){S.chatHold=false;collapse();}
},true);
page.appendChild(el('style','.nx-quote{border-left:3px solid var(--green);padding-left:8px;opacity:.65}.nx-re{border:0;background:none;color:inherit;opacity:0;cursor:pointer}.nx-msg:hover .nx-re,.nx-re:focus{opacity:.7}.nx-msg audio{display:block;height:34px}'));
window.nxOpenRoom=join;window.nxRefresh=()=>render(true);
window.nxActiveRoom=()=>room?code:'';
window.nxVoices=()=>[...peers.values()].filter(p=>p.voice).map(p=>p.name).join(', ');
window.nxAudioUI=[micSel,outSel,testBtn,testBox];window.nxStopTest=stopTest;
window.nxShareProfile=()=>{if(room){sayHello();render();}};
setInterval(()=>{
  const open=nxV.open(mic);
  sending.forEach(s=>s.getAudioTracks()[0].enabled=open&&!(privateCall||muted||test||(ptt&&!held)));
  audios.forEach((a,id)=>{const p=peers.get(id);if(p)nxV.apply(a,p.name);if(deaf)a.muted=true;});
  for(const d of q('People').children){const s=d.dataset.id==='me'?(open&&!muted&&mic):audios.get(d.dataset.id)?.srcObject;d.style.color=s&&nxV.level(s)>-50?'var(--green)':'';}
},100);
measure();
/* при демонстрации со звуком: пока говорит собеседник, звук компьютера не передаём, чтобы он не слышал себя */
const meters=new WeakMap();let gate,quietUntil=0;
setInterval(()=>{
  const t=screen?.getAudioTracks()[0];if(!t)return;
  gate||=new AudioContext();gate.resume();
  for(const s of [...[...audios.values()].map(a=>a.srcObject),window.nxCallStream]){
    if(!s)continue;
    let an=meters.get(s);if(!an){an=gate.createAnalyser();an.fftSize=1024;gate.createMediaStreamSource(s).connect(an);meters.set(s,an);}
    const buf=new Float32Array(1024);an.getFloatTimeDomainData(buf);
    if(Math.sqrt(buf.reduce((n,v)=>n+v*v,0)/1024)>.006)quietUntil=Date.now()+450;
  }
  t.enabled=!privateCall&&Date.now()>quietUntil;
},40);
render();
T.core.invoke('echo_last').then(k=>{
  if(k)localStorage.removeItem('nexora-echo:room');
  const last=k||store.get(':room');if(last)join(last);
});
})();
