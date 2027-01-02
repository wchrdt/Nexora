/* Корневой ключ никогда не приходится извлекать из старого профиля.
   Резервная копия содержит отдельный подписанный ключ устройства. */
window.nxID=(()=>{
'use strict';
const subtle=crypto.subtle,ec={name:'ECDSA',namedCurve:'P-256'},dh={name:'ECDH',namedCurve:'P-256'},sig={name:'ECDSA',hash:'SHA-256'};
const bytes=s=>new TextEncoder().encode(s),text=a=>new TextDecoder().decode(a),raw=s=>Uint8Array.from(atob(s),x=>x.charCodeAt(0));
function b64(v){const a=new Uint8Array(v);let s='';for(let i=0;i<a.length;i+=8192)s+=String.fromCharCode(...a.subarray(i,i+8192));return btoa(s)}
const pub=async k=>b64(await subtle.exportKey('raw',k.publicKey));
const signWith=async(k,s)=>b64(await subtle.sign(sig,k.privateKey,bytes(s)));
const valid=async(p,s,v)=>subtle.verify(sig,await subtle.importKey('raw',raw(p),ec,false,['verify']),raw(v),bytes(s));
const certBody=p=>'Nexora/device/v1:'+p;
let db,root,device,cert,inbox;
function tx(fn,mode='readwrite'){
 return new Promise((ok,no)=>{const t=db.transaction('k',mode),q=fn(t.objectStore('k'));t.oncomplete=()=>ok(q?.result);t.onabort=()=>no(t.error)})
}
const ready=(async()=>{
 db=await new Promise((ok,no)=>{const r=indexedDB.open('nexora-id',1);r.onupgradeneeded=()=>r.result.createObjectStore('k');r.onsuccess=()=>ok(r.result);r.onerror=()=>no(r.error)});
 const saved=await tx(s=>s.get(1),'readonly');
 device=saved||await subtle.generateKey(ec,false,['sign','verify']);
 root=device.root||await pub(device);cert=device.cert;
 inbox=device.inbox||await subtle.generateKey(dh,true,['deriveKey']);
 if(!saved?.inbox)await tx(s=>s.put({...device,root,inbox},1));
 return {pk:root,inbox};
})();
async function sign(s){const v=await signWith(device,s);return cert?{v,cert}:v}
async function verify(p,v,s){try{
 if(typeof v==='string')return await valid(p,s,v);
 if(!v?.cert||typeof v.cert.p!=='string'||!await valid(p,certBody(v.cert.p),v.cert.s))return false;
 return await valid(v.cert.p,s,v.v);
}catch{return false}}
async function passwordKey(password,salt){
 const base=await subtle.importKey('raw',bytes(password),'PBKDF2',false,['deriveKey']);
 return subtle.deriveKey({name:'PBKDF2',salt,hash:'SHA-256',iterations:600000},base,{name:'AES-GCM',length:256},false,['encrypt','decrypt']);
}
const random=n=>crypto.getRandomValues(new Uint8Array(n));
const get=(k,d)=>JSON.parse(localStorage.getItem('nexora-echo:'+k)||'null')??d;
async function backup(password){
 await ready;if(password.length<12)throw Error('Нужно минимум 12 символов');
 const key=cert?device:await subtle.generateKey(ec,true,['sign','verify']),p=await pub(key);
 const data={root,cert:cert||{p,s:await signWith(device,certBody(p))},key:await subtle.exportKey('jwk',key.privateKey),box:await subtle.exportKey('jwk',inbox.privateKey),nick:get('nick',''),friends:get('friends',[]).map(({n,pk,code,box})=>({n,pk,code,box})),rooms:get('savedRooms',[])};
 const salt=random(16),iv=random(12),body=await subtle.encrypt({name:'AES-GCM',iv},await passwordKey(password,salt),bytes(JSON.stringify(data)));
 return JSON.stringify({format:'nexora-profile-1',salt:b64(salt),iv:b64(iv),body:b64(body)});
}
async function restore(source,password){
 await ready;if(source.length>4e6)throw Error();const a=JSON.parse(source);if(a.format!=='nexora-profile-1')throw Error();
 const data=JSON.parse(text(await subtle.decrypt({name:'AES-GCM',iv:raw(a.iv)},await passwordKey(password,raw(a.salt)),raw(a.body))));
 const {root:r,cert:c,key,box,nick,friends,rooms}=data;
 if(!await valid(r,certBody(c.p),c.s))throw Error();
 const pair=async(jwk,alg,u,pu)=>({privateKey:await subtle.importKey('jwk',jwk,alg,true,u),publicKey:await subtle.importKey('jwk',(( {kty,crv,x,y} )=>({kty,crv,x,y}))(jwk),alg,true,pu)});
 const k=await pair(key,ec,['sign'],['verify']),mail=await pair(box,dh,['deriveKey'],[]);
 if(await pub(k)!==c.p||!await valid(c.p,'test',await signWith(k,'test')))throw Error();
 if(typeof nick!=='string'||!Array.isArray(friends)||!Array.isArray(rooms))throw Error();
 if(r!==root&&(get('nick','')||get('friends',[]).length||Object.keys(localStorage).some(k=>k.startsWith('nexora-echo:dm:'))))throw Error('occupied');
 const entries=Object.entries({nick,friends,savedRooms:rooms,'requests-out':[],'requests-in':[],declined:[]}).map(([n,v])=>['nexora-echo:'+n,JSON.stringify(v)]);
 const before=entries.map(([n])=>[n,localStorage.getItem(n)]);
 try{for(const [n,v] of entries)localStorage.setItem(n,v);await tx(s=>s.put({...k,root:r,cert:c,inbox:mail},1))}
 catch(e){for(const [n,v] of before)v===null?localStorage.removeItem(n):localStorage.setItem(n,v);throw e}
}
function controls(parent){
 const el=(t,s='')=>Object.assign(document.createElement(t),{textContent:s});
 const secret=el('input');secret.type='password';secret.autocomplete='new-password';secret.placeholder='Пароль копии · минимум 12 символов';secret.className='inp';
 const out=el('button','Сохранить профиль'),load=el('button','Перенести из копии'),info=el('small','Копия даёт полный доступ к нику. Сохраните её и пароль отдельно. Переносите на чистую установку, затем закройте старую. История чатов не входит.');
 out.className=load.className='btn';parent.append(info,secret,out,load);
 out.onclick=async()=>{
  if(secret.value.length<12)return toast('Пароль: минимум 12 символов');
  try{const src=await backup(secret.value);secret.value='';const a=el('a');a.download='Nexora-profile.nxprofile';a.href=URL.createObjectURL(new Blob([src],{type:'application/octet-stream'}));document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(a.href),60000);
   info.textContent='Проверьте файл в загрузках. Если загрузки недоступны, сохраните весь текст ниже в файл .nxprofile.';
   const area=el('textarea');area.className='inp';area.readOnly=true;area.value=src;area.onclick=()=>area.select();parent.querySelector('textarea')?.remove();parent.append(area);
  }catch{toast('Не удалось создать копию')}
 };
 load.onclick=()=>{if(!secret.value)return toast('Введите пароль копии');nxConfirm('Восстановить ник, друзей и комнаты? Приложение перезагрузится.',async()=>{
  try{let src;
   if(window.islandAPI?.fileOpen){const r=await window.islandAPI.fileOpen('any');if(!r)return;src=text(raw(r.b64))}
   else{const i=el('input');i.type='file';src=await new Promise((ok,no)=>{i.onchange=()=>ok(i.files[0].text());i.oncancel=no;i.click()})}
   await restore(src.trim(),secret.value);location.reload();
  }catch(e){toast(e.message==='occupied'?'Нужна чистая установка. Сначала сохраните текущий профиль.':'Не удалось восстановить: проверьте файл и пароль')}
 })};
}
return {ready,sign,verify,pub,controls,backup,restore};
})();
