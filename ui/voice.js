/* Общий звук: шумовой порог, уровень речи, личная громкость участников */
window.nxV=(()=>{
const get=(k,d)=>{try{return JSON.parse(localStorage.getItem('nexora-echo:'+k))??d;}catch{return d;}},set=(k,v)=>localStorage.setItem('nexora-echo:'+k,JSON.stringify(v));
let ac;const meters=new WeakMap(),probes=new Map();
function level(s){
  ac||=new AudioContext();ac.resume();let a=meters.get(s);
  if(!a){a=ac.createAnalyser();a.fftSize=1024;ac.createMediaStreamSource(s).connect(a);meters.set(s,a);}
  const b=new Float32Array(1024);a.getFloatTimeDomainData(b);return 20*Math.log10(Math.sqrt(b.reduce((n,v)=>n+v*v,0)/1024)||1e-5);
}
function open(mic){
  probes.forEach((p,m)=>{if(m.getTracks()[0].readyState==='ended'){p.s.getTracks().forEach(t=>t.stop());probes.delete(m);}});
  if(!mic)return false;
  let p=probes.get(mic);if(!p)probes.set(mic,p={s:mic.clone(),until:0});
  const th=get('gate',-55);if(th<=-80||level(p.s)>th)p.until=Date.now()+350;
  return Date.now()<p.until;
}
const vol=n=>get('vol:'+n,{v:1,m:false});
const apply=(a,n)=>{const x=vol(n);a.volume=x.v;a.muted=x.m;};
const node=(t,p={})=>Object.assign(document.createElement(t),p);
function controls(n){
  const d=node('span'),r=node('input',{type:'range',max:100,value:vol(n).v*100,title:'Громкость'}),b=node('button',{className:'btn sm'});
  const t=()=>b.textContent=vol(n).m?'🔇':'🔊';t();r.style.width='90px';
  r.oninput=()=>set('vol:'+n,{...vol(n),v:r.value/100});r.onclick=e=>e.stopPropagation();
  b.onclick=e=>{e.stopPropagation();set('vol:'+n,{...vol(n),m:!vol(n).m});t();};
  d.append(r,b);return d;
}
function gate(){
  const d=node('label',{textContent:'Шумоподавление: чувствительность (влево = порог выкл.) '}),r=node('input',{type:'range',min:-80,max:-25,value:get('gate',-55)});
  r.oninput=()=>set('gate',+r.value);d.append(r);return d;
}
return{level,open,apply,controls,gate};
})();
/* профили: аватарка и «о себе» */
Object.assign(nxV,(()=>{
const get=k=>{try{return JSON.parse(localStorage.getItem('nexora-echo:'+k))||'';}catch{return '';}};
const ok=a=>typeof a==='string'&&a.length<30000&&/^data:image\/jpeg;base64,[A-Za-z0-9+\/=]+$/.test(a);
return{prof:()=>({a:get('ava'),d:get('bio')}),clean:(a,d)=>({a:ok(a)?a:'',d:typeof d==='string'?d.slice(0,120):''}),
  ava(name,a,size){const i=document.createElement('i');i.className='av';i.textContent=String(name)[0]?.toUpperCase()||'';i.style.cssText=`width:${size}px;height:${size}px;display:inline-grid;vertical-align:middle;margin-right:6px;font-size:11px`;if(ok(a)){i.textContent='';i.style.background='center/cover url("'+a+'")';}return i;}};
})());
