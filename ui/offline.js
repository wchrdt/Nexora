/* Подписанная почта для подтверждённых друзей. Отдельная пара ECDH, одноразовый
   ключ отправителя для каждого письма, адреса и номер версии защищены подписью. */
window.nxOffline=async({post,base,hash,all,save,log,receive,ack})=>{
 const {pk,inbox}=await nxID.ready,box=await nxID.pub(inbox),sub=crypto.subtle;
 const ec={name:'ECDH',namedCurve:'P-256'},bytes=s=>new TextEncoder().encode(s),b64=a=>btoa(String.fromCharCode(...new Uint8Array(a))),un=s=>Uint8Array.from(atob(s),c=>c.charCodeAt(0));
 const key=async(priv,pub)=>sub.deriveKey({name:'ECDH',public:await sub.importKey('raw',un(pub),ec,false,[])},priv,{name:'AES-GCM',length:256},false,['encrypt','decrypt']);
 const prefix=p=>hash(p).then(x=>base+x+'/'),own=await prefix(pk),sent=new Map(),busy=new Set();
 async function topic(d){return await prefix(d.to)+'nx-'+await hash(JSON.stringify([d.from,d.type,d.id||'',d.rev||0]))}
 async function put(f,payload){
  const d={v:1,from:pk,to:f.pk,...payload},b='Nexora/mail/1:'+JSON.stringify(d),s=await nxID.sign(b);
  if(all().includes(f))post(await topic(d),JSON.stringify({b,s}));
 }
 const announce=f=>put(f,{type:'key',box});
 async function flush(f){
  if(!f.box||busy.has(f)||f.peer)return;busy.add(f);
  try{for(const m of log(f)){
   if(!m.p||m.fn||!m.id)continue;
   const id=m.id,rev=m.rev||0,token=f.pk+id+':'+rev;
   if(Date.now()-(sent.get(token)||0)<180000)continue;
   const ephemeral=await sub.generateKey(ec,false,['deriveKey']),iv=crypto.getRandomValues(new Uint8Array(12));
   const clear=JSON.stringify({text:m.text,at:m.at,re:m.re,deleted:!!m.deleted});
   const data=await sub.encrypt({name:'AES-GCM',iv},await key(ephemeral.privateKey,f.box),bytes(clear));
   await put(f,{type:'msg',id,rev,p:await nxID.pub(ephemeral),iv:b64(iv),data:b64(data)});sent.set(token,Date.now());
  }}finally{busy.delete(f)}
 }
 async function handle(t,x){
  if(!x||x.length>40000||!t.startsWith(own+'nx-'))return;
  const {b,s}=JSON.parse(x);if(!b.startsWith('Nexora/mail/1:'))return;
  const d=JSON.parse(b.slice('Nexora/mail/1:'.length)),f=all().find(a=>a.pk===d.from);
  if(!f||d.v!==1||d.to!==pk||t!==await topic(d)||!await nxID.verify(f.pk,s,b))return;
  if(d.type==='key'){
   await sub.importKey('raw',un(d.box),ec,false,[]);
   if(f.box!==d.box){f.box=d.box;save();sent.clear();await announce(f)}
   await flush(f);return;
  }
  const {id,rev}=d;if(typeof id!=='string'||id.length>80||!Number.isSafeInteger(rev)||rev<0)return;
  if(d.type==='ack'){ack(f,d);post(t,'');return}
  if(d.type!=='msg')return;
  const data=await sub.decrypt({name:'AES-GCM',iv:un(d.iv)},await key(inbox.privateKey,d.p),un(d.data));
  const m=JSON.parse(new TextDecoder().decode(data));
  if(!all().includes(f)||!receive(f,{...m,id,rev}))return;
  await put(f,{type:'ack',id,rev});post(t,'');
 }
 return {handle,announce,flush};
};
