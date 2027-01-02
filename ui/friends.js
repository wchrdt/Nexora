/* Друзья и личные звонки: на каждую пару друзей своя комната Trystero, коды не нужны */
(()=>{
'use strict';
const page=$('.page[data-page="echo"]'),REG=window.ECHO_REGISTRY||{},enc=new TextEncoder(),ALG={name:'ECDSA',namedCurve:'P-256'},SIG={name:'ECDSA',hash:'SHA-256'};
const get=(k,d)=>{try{return JSON.parse(localStorage.getItem('nexora-echo:'+k))??d;}catch{return d;}},set=(k,v)=>localStorage.setItem('nexora-echo:'+k,JSON.stringify(v));
const E=(t,c,x='',fn)=>{const e=document.createElement(t);e.className=c;e.textContent=x;if(fn)e.onclick=ev=>{ev.stopPropagation();fn();};return e;};
const b64=b=>btoa(String.fromCharCode(...new Uint8Array(b))),un=s=>Uint8Array.from(atob(s),c=>c.charCodeAt(0));
const fp=d=>d?.sdp.match(/a=fingerprint:\S+ (\S+)/)?.[1];
const api=(q,o={})=>fetch(REG.url+'/rest/v1/nicks'+q,{...o,headers:{apikey:REG.key,'Content-Type':'application/json'}});
let keys,pk,friends=get('friends',[]),call=null,ac,tone;
const keep=()=>set('friends',friends.map(({n,pk,code})=>({n,pk,code})));
const send=(f,t)=>f.peer&&f.sig.send({t},{target:f.peer});
function connect(f){
  const id=[pk,f.pk].sort().join('|'),r=f.room=Trystero.joinRoom({appId:'nexora-friends-v1',password:id},id.replace(/[^a-z0-9]/gi,'').slice(-40));
  const hello=r.makeAction('hello');f.sig=r.makeAction('call');
  const greet=async p=>{const pc=r.getPeers()[p];if(pc)hello.send(b64(await crypto.subtle.sign(SIG,keys.privateKey,enc.encode(fp(pc.localDescription)))),{target:p});};
  r.onPeerJoin(({peerId})=>{greet(peerId);setTimeout(()=>greet(peerId),3000);});
  hello.onMessage(async(s,{peerId})=>{
    const pc=r.getPeers()[peerId];if(!pc)return;
    const key=await crypto.subtle.importKey('raw',un(f.pk),ALG,false,['verify']);
    if(await crypto.subtle.verify(SIG,key,un(s),enc.encode(fp(pc.remoteDescription)))){f.peer=peerId;if(pk<f.pk){if(!f.code){f.code=crypto.randomUUID().replaceAll('-','');keep();}f.sig.send({t:'code',c:f.code},{target:peerId});}draw();}
  });
  r.onPeerLeave(({peerId})=>{if(peerId!==f.peer)return;f.peer=null;if(call?.f===f)end();draw();});
  f.sig.onMessage((d,{peerId})=>{
    if(peerId!==f.peer)return;
    if(d.t==='code'){if(pk>f.pk&&/^[a-f0-9]{32}$/.test(d.c)){f.code=d.c;keep();draw();}return;}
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
    window.nxCallStream=s;call.audio=new Audio();call.audio.srcObject=s;const o=get('out','');if(o)call.audio.setSinkId(o).catch(()=>{});call.audio.play().catch(()=>{});
  });
}
let player,preview;
function beep(inc=call?.state==='in'){
  ac||=new AudioContext();ac.resume();
  (inc?[660,880,990,880]:[425]).forEach((hz,i)=>{const o=ac.createOscillator(),g=ac.createGain(),t=ac.currentTime+i*.16;o.frequency.value=hz;g.gain.setValueAtTime(.12,t);g.gain.exponentialRampToValueAtTime(.001,t+(inc?.3:.9));o.connect(g).connect(ac.destination);o.start(t);o.stop(t+1);});
}
function ring(on){
  clearInterval(tone);player?.pause();player=null;if(!on||!call)return;
  const loop=()=>{beep();tone=setInterval(beep,2000);},url=call.state==='in'&&get('ringtone','');
  if(url){const p=player=new Audio(url);p.loop=true;p.play().catch(()=>{if(player===p)loop();});}else loop();
  const c=call;setTimeout(()=>{if(call===c&&c.state!=='on')end();},30000);
}
const mic=async()=>{const id=get('mic','');try{return await navigator.mediaDevices.getUserMedia({audio:id?{deviceId:{exact:id}}:true});}catch{toast('Нет доступа к микрофону');}};
async function start(f){
  if(call||!f.peer)return;
  const c=call={f,state:'out'},s=await mic();
  if(call!==c)return s?.getTracks().forEach(t=>t.stop());
  if(!s)return end();
  c.mic=s;send(f,'ring');ring(true);draw();
}
async function accept(){
  const c=call,s=await mic();
  if(call!==c)return s?.getTracks().forEach(t=>t.stop());
  if(!s)return end();
  c.mic=s;c.state='on';c.since=Date.now();ring(false);send(c.f,'ok');c.f.room.addStream(s,{target:c.f.peer});draw();
}
function end(remote){
  const c=call;if(!c)return;
  if(!remote)send(c.f,c.state==='in'?'no':'end');
  call=null;window.nxCallStream=null;ring(false);c.audio?.pause();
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
.island.ringing:not(.expanded){width:min(460px,94vw)!important;height:70px!important}.island.ringing:not(.expanded) .pill{visibility:hidden}
.island.ringing.expanded .nx-ring{inset:auto 12px 12px auto;width:420px;height:58px;border-radius:99px;background:#111d}`));
const box=E('div','fr'),sw=E('div','nx-sw'),bar=E('div','nx-ring');bar.hidden=true;
const tab=on=>page.classList.toggle('frm',on);
sw.append(E('button','','Друзья',()=>tab(true)),E('button','','Комнаты',()=>tab(false)));
page.prepend(sw,box);tab(true);island.append(bar);
const nick=E('input',''),add=E('input','');nick.placeholder='Ваш ник (Enter)';add.placeholder='Добавить друга по нику (Enter)';
async function claim(){const n=get('nick','');if(n)await api('',{method:'POST',body:JSON.stringify({key:n.toLowerCase(),nick:n,pk})}).catch(()=>{});}
nick.onchange=async()=>{const old=page.querySelector('#nxNick');old.value=nick.value;await old.onchange({target:old});nick.value=get('nick','');};
add.onkeydown=async e=>{
  if(e.key!=='Enter'||!pk)return;
  const n=add.value.trim();
  try{const [row]=await(await api('?select=pk&key=eq.'+encodeURIComponent(n.toLowerCase()))).json();
    if(!row||row.pk===pk||friends.some(f=>f.pk===row.pk))return toast(row?'Уже в списке или это вы':'Такого ника нет');
    const f={n,pk:row.pk};friends.push(f);keep();connect(f);add.value='';draw();
  }catch{toast('Сервер ников недоступен');}
};
const list=E('div','fr');
const pick=E('input','');pick.type='file';pick.accept='audio/*';pick.hidden=true;
pick.onchange=()=>{
  const x=pick.files[0];pick.value='';if(!x)return;
  if(x.size>2e6)return toast('Мелодия должна быть до 2 МБ');
  const r=new FileReader();r.onload=()=>{try{set('ringtone',r.result);toast('Звонок установлен: '+x.name);}catch{toast('Не хватило места, выберите файл поменьше');}};r.readAsDataURL(x);
};
const tones=E('div','nx-sw');
tones.append(E('button','','Свой звонок',()=>pick.click()),E('button','','По умолчанию',()=>{set('ringtone','');toast('Стандартный звонок');}),E('button','','Прослушать',()=>{
  if(preview){preview.pause();preview=null;return;}
  const u=get('ringtone','');if(!u)return beep(true);
  preview=new Audio(u);preview.onended=()=>preview=null;preview.play().catch(()=>toast('Этот файл не воспроизводится'));
}),pick);
box.append(nick,add,tones,list);
function drawBar(){
  bar.hidden=!call;island.classList.toggle('ringing',!!call);if(!call)return;
  const s=Math.floor((Date.now()-call.since)/1000),st=call.state==='in'?'вам звонит':call.state==='out'?'вызов…':Math.floor(s/60)+':'+String(s%60).padStart(2,'0');
  const a=[E('i','av',call.f.n[0].toUpperCase()),E('span','',call.f.n+', '+st)];
  if(call.state==='in')a.push(E('button','yes','Принять',accept));
  if(call.state==='on'){const t=call.mic.getAudioTracks()[0];a.push(E('button','',t.enabled?'Микрофон':'Без звука',()=>{t.enabled=!t.enabled;drawBar();}));}
  a.push(E('button','no',call.state==='in'?'Отклонить':'Сбросить',()=>end()));
  bar.replaceChildren(...a);
}
function draw(){
  list.replaceChildren(...[...friends].sort((a,b)=>!!b.peer-!!a.peer).map(f=>{
    const r=E('div','fr-row '+(f.peer?'on':'off'));
    r.append(E('i','av',f.n[0].toUpperCase()),E('span','',f.n+(f.peer?' · в сети':' · не в сети')));
    if(f.peer&&!call)r.append(E('button','yes','Позвонить',()=>start(f)));
    if(f.code)r.append(E('button','','Написать',()=>{tab(false);nxOpenRoom(f.code);}));
    r.append(E('button','','✕',()=>{if(call?.f===f)end();f.room?.leave();friends=friends.filter(x=>x!==f);keep();draw();}));
    return r;
  }));
  if(!friends.length)list.append(E('div','','Добавьте друга по нику. Он должен добавить вас в ответ.'));
  drawBar();
}
setInterval(()=>{if(call?.state==='on')drawBar();},1000);
(async()=>{
  nick.value=get('nick','');
  for(let i=0;i<20&&!keys;i++){
    await new Promise(r=>setTimeout(r,500));
    keys=await new Promise(ok=>{const o=indexedDB.open('nexora-id');o.onsuccess=()=>{try{const q=o.result.transaction('k').objectStore('k').get(1);q.onsuccess=()=>ok(q.result);}catch{ok();}};});
  }
  if(!keys)return toast('Эхо: не удалось загрузить ключ');
  pk=b64(await crypto.subtle.exportKey('raw',keys.publicKey));
  await claim();friends.forEach(connect);draw();
})();
})();
