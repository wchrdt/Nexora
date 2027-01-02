/* Почта для заявок в друзья: retained-сообщения MQTT по WebSocket (тот же брокер, что и у чата).
   Письмо ждёт получателя на брокере, а IP друг друга люди при этом не узнают. */
window.nxMail=(url,filter,onMessage)=>{
  'use strict';
  const enc=new TextEncoder(),dec=new TextDecoder(),queue=new Map(); /* тема -> неподтверждённое письмо */
  let ws,up=false,heard=0,lastId=1,buf=new Uint8Array();
  const str=s=>{const b=enc.encode(s);return [b.length>>8,b.length&255,...b];};
  const packet=(head,body)=>{
    const len=[];let n=body.length;
    do{const d=n%128;n=Math.floor(n/128);len.push(n?d|128:d);}while(n);
    return new Uint8Array([head,...len,...body]);
  };
  /* QoS 1 + retain: письмо лежит в очереди, пока брокер не подтвердит; пустой текст стирает письмо */
  const push=(topic,{id,text})=>ws.send(packet(0x33,[...str(topic),id>>8,id&255,...enc.encode(text)]));
  function handle(head,body){
    const type=head>>4;
    if(type===2){
      if(body[1])return ws.close();
      up=true;ws.send(packet(0x82,[0,1,...str(filter),0]));queue.forEach((m,t)=>push(t,m));
    }else if(type===3){
      const n=body[0]<<8|body[1];
      onMessage(dec.decode(body.subarray(2,2+n)),dec.decode(body.subarray(2+n+(head&6?2:0))));
    }else if(type===4){
      const id=body[0]<<8|body[1];
      queue.forEach((m,t)=>{if(m.id===id)queue.delete(t);});
    }
  }
  function open(){
    ws=new WebSocket(url,'mqtt');ws.binaryType='arraybuffer';buf=new Uint8Array();heard=Date.now();
    ws.onopen=()=>ws.send(packet(0x10,[...str('MQTT'),4,2,0,120,...str('nx'+crypto.randomUUID().replaceAll('-','').slice(0,20))]));
    ws.onmessage=e=>{
      heard=Date.now();
      const next=new Uint8Array(buf.length+e.data.byteLength);next.set(buf);next.set(new Uint8Array(e.data),buf.length);buf=next;
      for(;;){ /* в одном кадре может быть несколько пакетов или только часть пакета */
        let len=0,mul=1,i=1,d;
        do{if(i>=buf.length)return;d=buf[i++];len+=(d&127)*mul;mul*=128;}while(d&128&&i<5);
        if(buf.length<i+len)return;
        const head=buf[0],body=buf.slice(i,i+len);buf=buf.slice(i+len);
        handle(head,body);
      }
    };
    ws.onclose=()=>{up=false;setTimeout(open,5000);};
  }
  setInterval(()=>{
    if(ws.readyState!==1)return;
    if(Date.now()-heard>150000)ws.close();else if(up)ws.send(new Uint8Array([0xC0,0]));
  },30000);
  open();
  return (topic,text)=>{
    const m={id:lastId=lastId%65535+1,text};queue.set(topic,m);
    if(up&&ws.readyState===1)push(topic,m);
  };
};
