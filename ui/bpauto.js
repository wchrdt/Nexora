/* Подбор стратегии zapret: пробуем по очереди, пока не откроется YouTube */
(()=>{
const ping=u=>new Promise(ok=>{const i=new Image(),t=setTimeout(()=>ok(false),5000);i.onload=i.onerror=e=>{clearTimeout(t);ok(e.type==='load');};i.src=u+'?'+Date.now();});
const b=Object.assign(document.createElement('button'),{className:'btn sm',textContent:'Подобрать для YouTube'});
$('#bpStrat').after(b);
b.onclick=()=>bpGuard(async()=>{
  const info=await bpEnsure();BP.info=info;let err='';
  for(const st of info.strategies){
    BP.msg='Проверяю '+bpName(st)+'…';renderBp();
    try{await bpStartNow(st);}catch(e){err=e.message;continue;}
    await new Promise(r=>setTimeout(r,2500));
    if(await ping('https://www.youtube.com/favicon.ico')&&await ping('https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg')){BP.msg='';toast('Подошла стратегия '+bpName(st));return;}
  }
  await API.bpStop();BP.msg=err?'Ошибка: '+err:'Ни одна стратегия не открыла YouTube';toast(BP.msg);
});
})();
