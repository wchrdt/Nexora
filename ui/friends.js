/* Друзья и личные звонки: на каждую пару друзей своя комната Trystero, коды не нужны */
(()=>{
'use strict';
const page=$('.page[data-page="echo"]'),REG=window.ECHO_REGISTRY||{},enc=new TextEncoder(),ALG={name:'ECDSA',namedCurve:'P-256'},SIG={name:'ECDSA',hash:'SHA-256'};
const get=(k,d)=>{try{return JSON.parse(localStorage.getItem('nexora-echo:'+k))??d;}catch{return d;}},set=(k,v)=>localStorage.setItem('nexora-echo:'+k,JSON.stringify(v));
const E=(t,c,x='',fn)=>{const e=document.createElement(t);e.className=c;e.textContent=x;if(fn)e.onclick=ev=>{ev.stopPropagation();fn();};return e;};
const b64=b=>btoa(String.fromCharCode(...new Uint8Array(b))),un=s=>Uint8Array.from(atob(s),c=>c.charCodeAt(0));
const fp=d=>d?.sdp.match(/a=fingerprint:\S+ (\S+)/)?.[1];
const api=(q,o={})=>fetch(REG.url+'/rest/v1/nicks'+q,{...o,headers:{apikey:REG.key,'Content-Type':'application/json'},signal:AbortSignal.timeout(5000)});
let offline,pk,friends=get('friends',[]),call=null,ac,tone;
/* заявки: пока человек не принял, он не друг */
let outgoing=get('requests-out',null),incoming=get('requests-in',[]),declined=get('declined',[]),post,tag;
/* раньше друг добавлялся в одну сторону: кто так и не ответил взаимностью (нет общего кода), переезжает в заявки */
if(!outgoing){outgoing=friends.filter(f=>!f.code).map(({n,pk})=>({n,pk,at:Date.now()}));friends=friends.filter(f=>f.code);}
const keep=()=>{set('friends',friends.map(({n,pk,code,a,d,box})=>({n,pk,code,a,d,box})));set('requests-out',outgoing);set('requests-in',incoming);set('declined',declined);};
keep();
const send=(f,t)=>f.peer&&f.sig.send({t},{target:f.peer});
function connect(f){
  offline?.announce(f);
  const id=[pk,f.pk].sort().join('|'),r=f.room=Trystero.joinRoom({appId:'nexora-friends-v1',password:id},id.replace(/[^a-z0-9]/gi,'').slice(-40));
  const hello=r.makeAction('hello');f.sig=r.makeAction('call');f.files=r.makeAction('dmfile');f.busy=new Set();f.files.onMessage((d,{peerId})=>gotFile(f,d,peerId));
  const greet=async p=>{const pc=r.getPeers()[p];if(pc)hello.send(await nxID.sign(fp(pc.localDescription)),{target:p});};
  r.onPeerJoin(({peerId})=>{greet(peerId);setTimeout(()=>greet(peerId),3000);});
  hello.onMessage(async(s,{peerId})=>{
    const pc=r.getPeers()[peerId];if(!pc)return;
    if(fp(pc.remoteDescription)&&await nxID.verify(f.pk,s,fp(pc.remoteDescription))){f.peer=peerId;profile(f);flush(f);if(pk<f.pk){if(!f.code){f.code=crypto.randomUUID().replaceAll('-','');keep();}f.sig.send({t:'code',c:f.code},{target:peerId});}draw();}
  });
  r.onPeerLeave(({peerId})=>{if(peerId!==f.peer)return;f.peer=null;f.ping=null;f.busy.clear();if(call?.f===f)end();draw();});
  f.sig.onMessage((d,{peerId})=>{
    if(peerId!==f.peer)return;
    if(d.t==='code'){if(pk>f.pk&&/^[a-f0-9]{32}$/.test(d.c)){f.code=d.c;keep();draw();}return;}
    if(d.t==='prof'){f.a=/^data:image\/jpeg;base64,[A-Za-z0-9+\/=]+$/.test(d.a)&&d.a.length<30000?d.a:'';f.d=String(d.d||'').slice(0,120);keep();draw();return;}
    if(d.t==='typing'&&dm===f){typing.textContent='печатает…';clearTimeout(timer);timer=setTimeout(()=>typing.textContent='',1800);return}
    if(d.t==='dm'){if(receive(f,d))f.sig.send({t:'got',id:d.id,rev:d.rev||0},{target:peerId});return}
    if(d.t==='got'){ack(f,d);return}
    if(d.t==='ring'){
      if(!call){call={f,state:'in'};ring(true);}
      else if(call.f===f&&call.state==='out')accept();
      else send(f,'no');
    }else if(call?.f===f){
      if(d.t==='ok'&&call.mic){call.state='on';call.since=Date.now();ring(false);r.addStream(call.mic,{target:peerId});}
      else if(d.t==='end'||d.t==='no'){toast(d.t==='no'?f.n+' не отвечает':'Звонок завершён');end(true);}
    }
    draw();
  });
  r.onPeerStream((s,{peerId})=>{
    if(peerId!==f.peer||call?.f!==f)return;
    if(s.getVideoTracks().length){viewer.srcObject=s;viewer.hidden=false;openDm(f);s.oninactive=()=>viewer.hidden=true;return}
    window.nxCallStream=s;call.audio=new Audio();call.audio.srcObject=s;const o=get('out','');if(o)call.audio.setSinkId(o).catch(()=>{});call.audio.play().catch(()=>{});
  });
}
/* ---------- заявки в друзья: письма через брокер (mail.js), подписаны ключом отправителя ---------- */
const BROKER='wss://broker.emqx.io:8084/mqtt',TOPIC='nexora-friends/v1/';
const hash=async x=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',enc.encode(x))).slice(0,16)].map(v=>v.toString(16).padStart(2,'0')).join('');
const drop=(a,k)=>a.filter(r=>r.pk!==k);
/* t: req — заявка, ok — принял, no — отклонил, cancel — отозвал */
async function letter(to,t,at){
  const b=JSON.stringify({t,from:pk,to,at,n:get('nick','')});
  post(TOPIC+await hash(to)+'/'+tag,JSON.stringify({b,s:await nxID.sign(b)}));
}
const wipe=h=>post(TOPIC+tag+'/'+h,'');
const resend=()=>{if(post)outgoing.forEach(r=>letter(r.pk,'req',r.at));};
function befriend({n,pk}){
  outgoing=drop(outgoing,pk);incoming=drop(incoming,pk);declined=declined.filter(k=>k!==pk);
  if(!friends.some(f=>f.pk===pk)){const f={n,pk};friends.push(f);connect(f);}
  keep();draw();
}
function acceptReq(r){befriend(r);letter(r.pk,'ok',r.at);wipe(r.h);}
function declineReq(r){incoming=drop(incoming,r.pk);declined.push(r.pk);keep();draw();letter(r.pk,'no',r.at);wipe(r.h);}
function cancelReq(r){outgoing=drop(outgoing,r.pk);keep();draw();letter(r.pk,'cancel',r.at);}
async function mail(topic,text){
  if(!text)return;
  const h=topic.split('/').pop(),m=JSON.parse(text),d=JSON.parse(m.b);
  if(d.to!==pk||d.from===pk||await hash(d.from)!==h)return;
  if(!await nxID.verify(d.from,m.s,m.b))return;
  if(d.t==='cancel'){wipe(h);if(incoming.some(r=>r.pk===d.from&&r.at===d.at)){incoming=drop(incoming,d.from);keep();draw();}return;}
  if(d.t==='ok'||d.t==='no'){
    wipe(h);
    const r=outgoing.find(x=>x.pk===d.from&&x.at===d.at);if(!r)return;
    if(d.t==='ok'){befriend(r);toast(r.n+' теперь у вас в друзьях');}
    else{outgoing=drop(outgoing,r.pk);keep();draw();toast(r.n+': заявка отклонена');}
    return;
  }
  if(d.t!=='req')return;
  const friend=friends.some(f=>f.pk===d.from);
  if(friend||declined.includes(d.from)){letter(d.from,friend?'ok':'no',d.at);wipe(h);return;}
  /* ник в заявке должен принадлежать отправителю, иначе кто угодно назовётся кем угодно */
  const n=String(d.n);
  const [row]=await(await api('?select=pk&key=eq.'+encodeURIComponent(n.toLowerCase()))).json();
  if(row?.pk!==d.from)return;
  const r={n,pk:d.from,at:d.at,h};
  /* оба отправили заявки друг другу: согласие уже есть */
  if(outgoing.some(x=>x.pk===d.from)){acceptReq(r);toast(n+' теперь у вас в друзьях');return;}
  const old=incoming.find(x=>x.pk===d.from);
  if(old)Object.assign(old,r);
  else if(incoming.length<30){incoming.push(r);toast(n+' хочет добавить вас в друзья',{label:'Открыть',fn:()=>{nxShowRoom();expand('echo');}});}
  keep();draw();
}
let player,preview;
function beep(inc=call?.state==='in'){
  ac||=new AudioContext();ac.resume();
  (inc?[660,880,990,880]:[425]).forEach((hz,i)=>{const o=ac.createOscillator(),g=ac.createGain(),t=ac.currentTime+i*.16;o.frequency.value=hz;g.gain.setValueAtTime(.12,t);g.gain.exponentialRampToValueAtTime(.001,t+(inc?.3:.9));o.connect(g).connect(ac.destination);o.start(t);o.stop(t+1);});
}
function ring(on){
  clearInterval(tone);player?.pause();player=null;if(!on||!call)return;
  const loop=()=>{beep();tone=setInterval(beep,2000);},url=call.state==='in'&&ringUrl;
  if(url){const p=player=new Audio(url);p.loop=true;p.play().catch(()=>{if(player===p)loop();});}else loop();
  const c=call;setTimeout(()=>{if(call===c&&c.state!=='on')end();},30000);
}
const mic=async()=>{const id=get('mic','');try{return await navigator.mediaDevices.getUserMedia({audio:{noiseSuppression:true,echoCancellation:true,autoGainControl:true,...(id?{deviceId:{exact:id}}:{})}});}catch{toast('Нет доступа к микрофону');}};
async function start(f){
  if(call||!f.peer)return;
  nxPrivate(true);const c=call={f,state:'out'},s=await mic();
  if(call!==c)return s?.getTracks().forEach(t=>t.stop());
  if(!s)return end();
  s.getAudioTracks()[0].enabled=nxVoiceAllowed();c.mic=s;send(f,'ring');ring(true);draw();
}
async function accept(){
  if(!call||call.accepting)return;nxPrivate(true);call.accepting=true;const c=call,s=await mic();
  if(call!==c)return s?.getTracks().forEach(t=>t.stop());
  if(!s)return end();
  s.getAudioTracks()[0].enabled=nxVoiceAllowed();c.mic=s;c.state='on';c.since=Date.now();ring(false);send(c.f,'ok');c.f.room.addStream(s,{target:c.f.peer});draw();
}
function end(remote){
  const c=call;if(!c)return;
  if(!remote)send(c.f,c.state==='in'?'no':'end');
  stopScreen(c);viewer.hidden=true;viewer.srcObject=null;
  if(c.state==='in'&&remote!==false){const h=log(c.f);h.push({at:Date.now(),text:'Пропущенный звонок'});saveLog(c.f,h);notify(c.f,'Пропущенный звонок')}
  call=null;nxPrivate(false);window.nxCallStream=null;ring(false);c.audio?.pause();
  if(c.mic){try{c.f.room.removeStream(c.mic,{target:c.f.peer});}catch{}c.mic.getTracks().forEach(t=>t.stop());}
  draw();
}
document.head.append(E('style','',`
.nx-sw{display:flex;gap:6px;margin-bottom:8px}.nx-sw button,.fr button,.nx-ring button{border:0;border-radius:99px;padding:7px 14px;background:var(--card2);color:inherit;cursor:pointer;font:inherit}
[data-page="echo"].frm>:not(.nx-sw):not(.fr){display:none!important}[data-page="echo"]:not(.frm)>.fr{display:none}
.fr{flex:1;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:6px}.fr input{border:0;border-radius:99px;padding:9px 14px;background:var(--card2);color:inherit}
.fr-row{display:flex;align-items:center;gap:10px;padding:8px 10px;border-radius:99px;background:var(--card2)}.fr-row span{flex:1}.fr-row.off{opacity:.5}
.av{width:34px;height:34px;flex:none;border-radius:50%;display:grid;place-items:center;font-style:normal;background:#8883}.on>.av,.nx-ring .av{box-shadow:0 0 0 2px var(--green)}
.nx-ring{position:absolute;inset:0;z-index:30;display:flex;align-items:center;gap:10px;padding:0 14px;white-space:nowrap}.nx-ring[hidden]{display:none}.nx-ring span{flex:1;overflow:hidden;text-overflow:ellipsis}
.nx-ring .yes,.fr .yes{background:var(--green);color:#000}.nx-ring .no{background:var(--red);color:#fff}
.island.ringing:not(.expanded){width:min(620px,94vw)!important;height:70px!important}.island.ringing:not(.expanded) .pill{visibility:hidden}
.island.ringing.expanded .nx-ring{inset:52px 24px auto auto;width:min(600px,90%);height:58px;border-radius:99px;background:#111d}`));
const MIME={png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',gif:'image/gif',webp:'image/webp',bmp:'image/bmp',mp3:'audio/mpeg',wav:'audio/wav',ogg:'audio/ogg',m4a:'audio/mp4',aac:'audio/aac',flac:'audio/flac'};
let picking=false;
/* системный диалог: на время выбора окно острова перестаёт быть поверх всех */
async function picker(take,kind){
  if(picking)return;picking=true;const p=S.pinned;S.pinned=true;
  try{
    const r=await API.fileOpen(kind);
    if(r?.err)toast(r.err);
    else if(r)await take(new File([un(r.b64)],r.name,{type:MIME[r.name.split('.').pop().toLowerCase()]||'application/octet-stream'}));
  }catch{toast('Не удалось прочитать файл');}finally{S.pinned=p;picking=false;}
}
const box=E('div','fr'),sw=E('div','nx-sw'),bar=E('div','nx-ring');bar.hidden=true;
const tab=(on,cfg=false)=>{page.classList.toggle('frm',on);page.classList.toggle('cfg',cfg);if(!cfg)window.nxStopTest?.();};
const friendsTab=E('button','','Друзья',()=>tab(true));
sw.append(friendsTab,E('button','','Комнаты',()=>tab(false)),E('button','','⚙ Настройки',()=>{openDm(null);tab(false,true)}));
page.prepend(sw,box);tab(true);island.append(bar);
const nick=E('input',''),add=E('input','');nick.placeholder='Ваш ник (Enter)';add.placeholder='Отправить заявку в друзья по нику (Enter)';
async function claim(){const n=get('nick','');if(n)await api('',{method:'POST',body:JSON.stringify({key:n.toLowerCase(),nick:n,pk})}).catch(()=>{});}
nick.onchange=async()=>{const old=page.querySelector('#nxNick');old.value=nick.value;await old.onchange({target:old});nick.value=get('nick','');drawFace();resend();};
add.onkeydown=async e=>{
  if(e.key!=='Enter'||!post)return;
  const n=add.value.trim();if(!n)return;
  if(!get('nick',''))return toast('Сначала укажите ник во вкладке «Настройки»');
  try{const [row]=await(await api('?select=pk&key=eq.'+encodeURIComponent(n.toLowerCase()))).json();
    if(!row||row.pk===pk)return toast(row?'Это вы':'Такого ника нет');
    if(friends.some(f=>f.pk===row.pk))return toast('Уже у вас в друзьях');
    if(outgoing.some(r=>r.pk===row.pk))return toast('Заявка уже отправлена');
    add.value='';
    const asked=incoming.find(r=>r.pk===row.pk);if(asked)return acceptReq(asked);
    const r={n,pk:row.pk,at:Date.now()};
    declined=declined.filter(k=>k!==row.pk);outgoing.push(r);keep();draw();letter(r.pk,'req',r.at);toast('Заявка отправлена: '+n);
  }catch{toast('Сервер ников недоступен');}
};
const list=E('div','fr');
const pick={};
pick.take=x=>{
  if(x.size>15e6)return toast('Мелодия должна быть до 15 МБ');
  const r=new FileReader();r.onload=async()=>{try{await ringDb(r.result);ringUrl=r.result;toast('Звонок установлен: '+x.name);}catch{toast('Не удалось сохранить мелодию');}};r.readAsDataURL(x);
};
const tones=E('div','nx-sw');
tones.append(E('button','','Свой звонок',()=>picker(pick.take,'audio')),E('button','','По умолчанию',()=>{ringDb('');ringUrl='';set('ringtone','');toast('Стандартный звонок');}),E('button','','Прослушать',()=>{
  if(preview){preview.pause();preview=null;return;}
  const u=ringUrl;if(!u)return beep(true);
  preview=new Audio(u);preview.onended=()=>preview=null;preview.play().catch(()=>toast('Этот файл не воспроизводится'));
}));
const av={};
av.take=async x=>{const b=await createImageBitmap(x),c=document.createElement('canvas'),s=Math.min(b.width,b.height);c.width=c.height=96;c.getContext('2d').drawImage(b,(b.width-s)/2,(b.height-s)/2,s,s,0,0,96,96);set('ava',c.toDataURL('image/jpeg',.8));shareProfile();};
const bio=E('input','');bio.placeholder='О себе (Enter)';bio.maxLength=120;bio.value=get('bio','');bio.onchange=()=>{set('bio',bio.value);shareProfile();};
const panel=E('div','fr'),title=E('button','','',()=>openDm(null)),msgs=E('div','fr'),inp=E('input','');panel.hidden=true;inp.placeholder='Сообщение (Enter)';inp.maxLength=2000;
const recBtn=E('button','','🎤',async()=>{
  if(rec)return rec.stop();if(asking||!dm)return;asking=true;const f=dm,s=await mic();asking=false;
  if(!s||dm!==f)return s?.getTracks().forEach(t=>t.stop());
  const parts=[],r=rec=new MediaRecorder(s,{audioBitsPerSecond:32000});recFor=f;
  r.ondataavailable=e=>parts.push(e.data);
  r.onstop=()=>{s.getTracks().forEach(t=>t.stop());rec=null;recBtn.textContent='🎤';if(!r.drop)sendDmFile(new Blob(parts,{type:'audio/webm'}),'Голосовое сообщение.webm',f);};
  r.start();recBtn.textContent='⏹ Отправить';
});
inp.onpaste=e=>{const x=e.clipboardData.files[0];if(x){e.preventDefault();sendDmFile(x);}};
const row2=E('div','nx-sw');inp.style.flex='1';row2.append(inp,E('button','','📎',()=>{const f=dm;picker(x=>sendDmFile(x,x.name,f),'any');}),recBtn);panel.append(title,msgs,row2);
inp.onkeydown=e=>{const text=inp.value.trim();if(e.key!=='Enter'||!text||!dm)return;const h=log(dm);h.push({re:quote.textContent,id:crypto.randomUUID(),text,at:Date.now(),me:1,p:1});if(!saveLog(dm,h))return;quote.textContent=inp.value='';if(!dm.peer&&!dm.box)toast('Ждём ключ друга: ему нужно открыть обновлённый Хаб');flush(dm);openDm(dm);};
box.append(add,list,panel);
const face=E('span',''),me=E('div','nx-sw'),cfg=E('div','nx-cfg');
const drawFace=()=>face.replaceChildren(nxV.ava(get('nick','?'),get('ava',''),44));
me.append(face,E('button','','Моя аватарка',()=>picker(av.take,'image')));
nick.className=bio.className='inp';
const card=(title,...items)=>{const c=E('div','card');c.append(E('h3','',title),...items);return c;};
cfg.append(card('Профиль',me,nick,bio),card('Микрофон и звук',...window.nxAudioUI,nxV.gate()),card('Мелодия звонка',tones));
page.append(cfg);page.querySelector('#nxNick').hidden=true;drawFace();
document.head.append(E('style','','[data-page="echo"].cfg>:not(.nx-sw):not(.nx-cfg),[data-page="echo"]:not(.cfg)>.nx-cfg{display:none!important}.nx-cfg{flex:1;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:10px}.nx-cfg .card{display:flex;flex-direction:column;gap:8px;flex:none}.nx-cfg .nx-sw{margin:0;flex-wrap:wrap;align-items:center}.nx-cfg .nx-sw button{border:0;border-radius:99px;padding:7px 14px;background:var(--card2);color:inherit;cursor:pointer;font:inherit}'));
function drawBar(){
  bar.hidden=!call;island.classList.toggle('ringing',!!call);if(!call)return;
  const s=Math.floor((Date.now()-call.since)/1000),st=call.state==='in'?'вам звонит':call.state==='out'?'вызов…':Math.floor(s/60)+':'+String(s%60).padStart(2,'0');
  const a=[ava(call.f),E('span','',call.f.n+', '+st),E('small','nx-ping',call.f.ping!=null?call.f.ping+' мс':'')];
  if(call.state==='in')a.push(E('button','yes','Принять',accept));
  if(call.state==='on'){a.push(E('button','',call.screen?'Стоп':'Экран',shareScreen),E('button','',call.muted?'Без звука':'Микрофон',()=>{call.muted=!call.muted;drawBar();}),nxV.controls(call.f.n));}
  a.push(E('button','no',call.state==='in'?'Отклонить':'Сбросить',()=>end(false)));
  bar.replaceChildren(...a);bar.onclick=()=>{if(!S.expanded)expand('echo');};
}
const status=f=>f.n+(get('un:'+f.pk,0)?' • '+get('un:'+f.pk,0):'')+(f.peer?' · в сети'+(f.ping!=null?' · '+f.ping+' мс':''):' · не в сети');
function draw(){
  friendsTab.textContent='Друзья'+(incoming.length?' · '+incoming.length:'');
  const row=(n,text,cls,...buttons)=>{const r=E('div','fr-row '+cls);r.append(E('i','av',n[0].toUpperCase()),E('span','',text),...buttons);return r;};
  const head=(text,a)=>a.length?[E('small','muted',text)]:[];
  list.replaceChildren(
    ...head('Заявки в друзья',incoming),
    ...incoming.map(r=>row(r.n,r.n+' хочет в друзья','',E('button','yes','Принять',()=>acceptReq(r)),E('button','','Отклонить',()=>declineReq(r)))),
    ...[...friends].sort((a,b)=>!!b.peer-!!a.peer).map(f=>{
      const buttons=[];
      if(f.peer&&!call)buttons.push(E('button','yes','Позвонить',()=>start(f)));
      if(f.code)buttons.push(E('button','','Комната',()=>{tab(false);nxOpenRoom(f.code);}));
      buttons.push(E('button','','✕',()=>nxConfirm('Удалить друга '+f.n+'?',()=>{if(call?.f===f)end();if(dm===f)openDm(null);f.room?.leave();friends=friends.filter(x=>x!==f);keep();draw();})));
      buttons.unshift(E('button','','Чат',()=>openDm(f)));
      const r=row(f.n,status(f),f.peer?'on':'off',...buttons);r.firstChild.replaceWith(ava(f));r.title=f.d||'';f.label=r.querySelector('span');return r;
    }),
    ...head('Отправленные заявки',outgoing),
    ...outgoing.map(r=>row(r.n,r.n+' · ждёт ответа','off',E('button','','Отменить',()=>cancelReq(r)))));
  if(!friends.length&&!incoming.length&&!outgoing.length)list.append(E('div','','Отправьте заявку по нику. Человек появится в друзьях, только когда примет её.'));
  drawBar();
}
/* пинг меняем прямо в тексте: перерисовка списка могла бы съесть клик по кнопке */
async function measure(){
  if(call||(S.expanded&&S.tab==='echo'))await Promise.all(friends.filter(f=>f.peer).map(async f=>{
    f.ping=await nxPing(f.room,f.peer);
    if(f.label)f.label.textContent=status(f);
    const x=call?.f===f&&bar.querySelector('.nx-ping');if(x)x.textContent=f.ping!=null?f.ping+' мс':'';
  }));
  setTimeout(measure,2000);
}
setInterval(()=>{if(call?.state==='on'&&!bar.matches(':hover'))drawBar();},1000);
let dm=null,ringUrl='';
const log=f=>get('dm:'+f.pk,[]),saveLog=(f,h)=>{try{set('dm:'+f.pk,h.filter((m,i)=>m.p||i>=h.length-500));return true;}catch{toast('Не хватило места для истории');return false;}};
function receive(f,d){
 if(typeof d.text!=='string'||typeof d.id!=='string'||d.id.length>80||!Number.isFinite(d.at))return false;
 const h=log(f),old=h.find(m=>m.id===d.id),rev=Number.isSafeInteger(d.rev)?d.rev:0;
 if(old?.me)return false;
 if(!old||(!old.deleted&&rev>(old.rev||0))){
  const m={id:d.id,text:d.text.slice(0,2000),at:d.at,re:String(d.re||'').slice(0,100),rev,deleted:!!d.deleted};
  if(old)h[h.indexOf(old)]=m;else h.push(m);
  h.sort((a,b)=>a.at-b.at);if(!saveLog(f,h))return false;notify(f,m.text);
 }
 return true;
}
function ack(f,d){const h=log(f),m=h.find(m=>m.id===d.id);if(m?.me&&m.p&&(m.rev||0)===(d.rev||0)){delete m.p;saveLog(f,h);if(dm===f&&nxDmOpen())openDm(f)}}
const flush=f=>!f.peer?offline?.flush(f).catch(()=>{}):log(f).filter(m=>m.p&&!f.busy.has(m.id)).forEach(async({id,text,at,fn,re,rev,deleted})=>{
  f.busy.add(id);
  try{
    if(!fn)await f.sig.send({t:'dm',id,text,at,re,rev,deleted},{target:f.peer});
    else{const url=await fileDb(id);if(url&&f.peer)await f.files.send({id,at,fn,url},{target:f.peer});}
  }catch{}
  setTimeout(()=>f.busy.delete(id),15000);
});
setInterval(()=>friends.forEach(flush),20000);
let clearing=false;
window.nxClearMedia=async()=>{
 clearing=true;
 try{await Promise.all(['nexora-dm','nexora-ring'].map(name=>new Promise((ok,no)=>{
 const r=indexedDB.deleteDatabase(name);r.onsuccess=ok;r.onerror=r.onblocked=no;
 })));views.clear();ringUrl=''}catch(e){clearing=false;throw e}
};
const fileDb=(id,v)=>clearing?Promise.resolve():new Promise((ok,no)=>{const o=indexedDB.open('nexora-dm',1);o.onupgradeneeded=()=>o.result.createObjectStore('f');o.onerror=no;o.onsuccess=()=>{const t=o.result.transaction('f','readwrite'),s=t.objectStore('f'),q=v===undefined?s.get(id):s.put(v,id);t.oncomplete=()=>{o.result.close();ok(q.result);};t.onabort=no;};});
async function gotFile(f,d,peerId){
  if(peerId!==f.peer||typeof d?.id!=='string'||typeof d.url!=='string'||!d.url.startsWith('data:')||d.url.length>21e6)return;
  if(!log(f).some(m=>m.id===d.id)){
    const fn=String(d.fn).slice(0,120);
    try{await fileDb(d.id,d.url);}catch{return toast('Не хватило места для файла');}
    const h=log(f);
    if(!h.some(m=>m.id===d.id)){h.push({id:d.id,fn,text:'📎 '+fn,at:d.at});if(!saveLog(f,h))return;notify(f,'📎 '+fn);}
  }
  f.sig.send({t:'got',id:d.id},{target:peerId});
}
async function sendDmFile(x,name=x.name,f=dm){
  if(!f)return;if(x.size>15e6)return toast('Файл больше 15 МБ');
  const url=await new Promise(ok=>{const r=new FileReader();r.onload=()=>ok(r.result);r.readAsDataURL(x);}),id=crypto.randomUUID();
  try{await fileDb(id,url);}catch{return toast('Не удалось сохранить файл');}
  const h=log(f);h.push({id,fn:name,text:'📎 '+name,at:Date.now(),me:1,p:1});if(!saveLog(f,h))return;
  flush(f);if(dm===f&&nxDmOpen())openDm(f);
}
const views=new Map();
function fileView(m){
  let v=views.get(m.id);if(v)return v;
  views.set(m.id,v=E('div','',m.text));
  fileDb(m.id).then(u=>{if(!u)return;
    const x=u.startsWith('data:audio/')?Object.assign(document.createElement('audio'),{controls:true,src:u}):u.startsWith('data:image/')?Object.assign(new Image(),{src:u,onload:()=>msgs.scrollTop=msgs.scrollHeight}):Object.assign(E('a','',m.text),{href:u,download:m.fn});
    x.style.maxWidth='100%';v.replaceChildren(x);});
  return v;
}
let rec=null,recFor=null,asking=false;
window.nxDmOpen=()=>!!dm&&page.classList.contains('frm');
window.nxDmDrop=a=>{if(!nxDmOpen()||!S.expanded||S.tab!=='echo')return false;a.forEach(x=>sendDmFile(x));return true;};
const profile=f=>f.peer&&f.sig.send({t:'prof',a:get('ava',''),d:get('bio','')},{target:f.peer});
const shareProfile=()=>{friends.forEach(profile);window.nxShareProfile?.();drawFace();toast('Профиль сохранён');};
function ava(f){const i=E('i','av',f.n[0].toUpperCase());if(f.a){i.textContent='';i.style.background='center/cover url("'+f.a+'")';}return i;}
function openDm(f){
  if(rec&&f!==recFor){rec.drop=true;rec.stop();}
  if(dm!==f)quote.textContent=typing.textContent=inp.value='';
  dm=f;panel.hidden=!f;tab(!!f);if(!f){nxRefresh();return}
  clearUnread();title.textContent='← '+f.n;
  msgs.replaceChildren(...log(f).map(m=>{
    const d=E('div','card');d.append(E('small','muted',(m.me?'Вы':f.n)+' · '+new Date(m.at).toLocaleString('ru')+(m.p?' 🕓':'')));
    if(m.re)d.append(E('div','nx-quote',m.re));d.append(m.fn?fileView(m):nxRich(m.text));
    if(!m.deleted)d.append(E('button','','Ответить',()=>{quote.textContent=(m.me?'Вы':f.n)+': '+m.text.slice(0,70);inp.focus()}));
    if(m.me&&!m.deleted){const change=(text,deleted)=>{const h=log(f),v=h.find(x=>x.id===m.id);if(!v)return;Object.assign(v,{text,deleted,fn:null,p:1,rev:(v.rev||0)+1});if(deleted)v.re='';if(saveLog(f,h)){f.busy?.delete(m.id);flush(f);if(dm===f&&nxDmOpen())openDm(f)}};
    if(!m.fn)d.append(E('button','','Править',()=>nxEdit(m.text,t=>change(t,false))));d.append(E('button','','Удалить',()=>nxConfirm('Удалить сообщение?',()=>change('Удалено',true))))}
    return d}));
  msgs.scrollTop=msgs.scrollHeight;
}
const quote=E('button','nx-quote','',()=>quote.textContent=''),typing=E('small','muted'),viewer=E('video','');let timer;
viewer.autoplay=viewer.muted=viewer.hidden=true;viewer.style.cssText='max-height:45%;width:100%';viewer.onclick=()=>viewer.requestFullscreen();title.after(viewer);row2.before(typing,quote);inp.oninput=()=>dm&&send(dm,'typing');
function stopScreen(c){if(c.screen){c.f.room.removeStream(c.screen,{target:c.f.peer});c.screen.getTracks().forEach(t=>t.stop());c.screen=null;drawBar()}}
async function shareScreen(){const c=call;if(c.screen)return stopScreen(c);try{const s=await navigator.mediaDevices.getDisplayMedia({video:true,audio:false});if(c!==call)return s.getTracks().forEach(t=>t.stop());c.screen=s;s.getVideoTracks()[0].onended=()=>stopScreen(c);await c.f.room.addStream(s,{target:c.f.peer});drawBar()}catch{stopScreen(c);toast('Экран не передан')}}
window.nxToggleCall=()=>{call.muted=!call.muted;drawBar()};
function dialog(label,fn,text){const d=E('dialog','card'),i=E('input','inp');d.append(E('p','',label));if(text!==undefined){i.value=text;i.maxLength=2000;d.append(i)}d.append(E('button','btn','Отмена',()=>d.close()),E('button','btn pri','Подтвердить',()=>{d.close();if(text===undefined||i.value.trim())fn(i.value.trim())}));document.body.append(d);d.onclose=()=>d.remove();d.showModal()}
window.nxConfirm=dialog;window.nxEdit=(t,fn)=>dialog('Изменить сообщение',fn,t);
window.nxNotice=(t,o)=>{toast(t,o);if(S.expanded||call)return;hubPreview.textContent=t;hubPreview.hidden=false;hubPreview.onclick=o.fn;clearTimeout(hubPreview.timer);hubPreview.timer=setTimeout(()=>hubPreview.hidden=true,5000)};
const hubPreview=E('button','btn nx-preview');
document.head.append(E('style','','.nx-preview[hidden],.island.expanded .nx-preview,.island.ringing .nx-preview{display:none!important;pointer-events:none}'));
hubPreview.hidden=true;hubPreview.style.cssText='position:absolute;inset:0;z-index:25;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;background:#20232b';island.append(hubPreview);
const visible=f=>dm===f&&nxDmOpen()&&S.expanded&&S.tab==='echo'&&!document.hidden;
function clearUnread(){if(dm&&visible(dm)&&get('un:'+dm.pk,0)){set('un:'+dm.pk,0);draw()}}
function notify(f,t){if(!visible(f)){set('un:'+f.pk,get('un:'+f.pk,0)+1);draw();nxNotice(f.n+': '+t.slice(0,60),{label:'Открыть',fn:()=>{expand('echo');openDm(f)}})}if(dm===f&&nxDmOpen())openDm(f)}
sw.remove();const rooms=E('div',''),voices=E('small','muted'),main=E('div','hubMain');
main.append($('#nxLobby'),$('#nxApp'),panel,cfg);page.append(main);box.replaceChildren(E('button','','⚙ Профиль и звук',()=>{openDm(null);tab(false,true)}),rooms,voices,E('b','','Друзья'),add,list);add.placeholder='Добавить по нику ↵';
window.nxShowRoom=()=>openDm(null);window.nxRooms=()=>rooms.replaceChildren(E('button','','Комнаты ↓',nxShowRoom),...get('savedRooms',[]).map(c=>E('button','',c.slice(0,9)+'…',()=>{nxShowRoom();if(nxActiveRoom()!==c)nxOpenRoom(c)})));nxRooms();nxShowRoom();
setInterval(()=>{clearUnread();voices.textContent='Голос: '+(nxVoices()||'—');if(S.expanded||call)hubPreview.hidden=true},500);
cfg.append(card('Клавиши в окне','F8 микрофон · F9 звук · F7 рация · держите F6'));
document.head.append(E('style','',`body [data-page=echo].page.on{display:flex;overflow:hidden}.cfg .hubMain .nx-cfg{display:flex!important}.hubMain .fr{min-width:0}.hubMain .nx-main>*{min-width:0}.hubMain .nx-main .composer textarea{min-width:0}.hubMain #nxLobby{margin:auto!important}.hubMain .nx-side>*{max-width:100%}.hubMain .fr .nx-sw{flex:none}.hubMain .fr button{overflow-wrap:anywhere}.page[data-page=echo]>.fr>.fr{flex:1 0 130px}.page[data-page=echo]>.fr>div:not(.fr){max-height:26%;overflow:auto}.page[data-page=echo]>.fr>input{width:100%}dialog.card:not([open]){display:none}dialog.card[open]{margin:auto;max-width:90%;background:#242633;color:white}body [data-page=echo].page{flex-direction:row;gap:10px}body .page[data-page=echo]>.fr{display:flex!important;flex:0 0 23%;min-width:145px}body .page[data-page=echo]>.hubMain{display:flex!important;flex:1;min-width:0;min-height:0;overflow:hidden}.hubMain>*{flex:1;min-width:0;min-height:0}.frm .hubMain>:not(.fr),.cfg .hubMain>:not(.nx-cfg),.page:not(.cfg) .hubMain>.nx-cfg,.page:not(.frm) .hubMain>.fr,.nx-quote:empty{display:none!important}.fr-row{flex-wrap:wrap;border-radius:14px;gap:4px}.fr-row span{flex:1 0 60%;overflow-wrap:anywhere}.fr button{padding:5px;font-size:12px}.fr input{min-width:0}.fr .card{flex:none;overflow-wrap:anywhere}.hubMain .nx-side{width:26%}.hubMain .nx-main,.hubMain #nxMsgs{min-height:0}.hubMain #nxMsgs{flex:1;height:auto;overflow:auto}.hubMain .composer{flex:none}.hubMain #nxApp{overflow:hidden;height:auto}`));
const ringDb=v=>clearing?Promise.resolve():new Promise((ok,no)=>{const o=indexedDB.open('nexora-ring',1);o.onupgradeneeded=()=>o.result.createObjectStore('k');o.onerror=no;o.onsuccess=()=>{const s=o.result.transaction('k','readwrite').objectStore('k'),q=v===undefined?s.get(1):s.put(v,1);q.onsuccess=()=>{o.result.close();ok(q.result)};q.onerror=no;};});
ringDb().then(v=>ringUrl=v??get('ringtone',''));
setInterval(()=>{
  const c=call;if(c?.state!=='on')return;
  c.mic.getAudioTracks()[0].enabled=nxVoiceAllowed()&&nxV.open(c.mic)&&!c.muted;
  if(!c.audio?.srcObject)return;nxV.apply(c.audio,c.f.n);if(nxDeaf())c.audio.muted=true;
  const i=bar.querySelector('.av');if(i)i.style.outline=nxV.level(c.audio.srcObject)>-50?'3px solid var(--green)':'none';
},100);
(async()=>{
  nick.value=get('nick','');drawFace();
  pk=(await nxID.ready).pk;
  const transfer=card('Перенос профиля');cfg.append(transfer);nxID.controls(transfer);
  tag=await hash(pk);
  draw();
  /* письма разбираем по одному, в порядке прихода */
  let chain=Promise.resolve();
  post=nxMail(BROKER,TOPIC+tag+'/+',(t,x)=>{chain=chain.then(()=>t.includes('/nx-')?offline?.handle(t,x):mail(t,x)).catch(()=>{});});
  offline=await nxOffline({post,base:TOPIC,hash,all:()=>friends,save:keep,log,receive,ack});
  friends.forEach(connect);claim();setInterval(()=>friends.forEach(f=>offline.announce(f)),300000);
  resend();setInterval(resend,300000);measure();
})();
})();
