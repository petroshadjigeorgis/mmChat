// mmChat server: no dependencies. Run: node mmchat-server.js  →  http://localhost:3001
const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const PORT=process.env.PORT||3001,rooms=new Map(); // kept in memory, cleared on restart
const send=(res,code,data)=>{res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(data))};
const clean=(v,n)=>String(v||'').replace(/\s+/g,' ').trim().slice(0,n);
const emit=(r,event,data)=>{for(const c of r.clients.keys())c.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)};
const online=r=>emit(r,'users',[...new Set([...r.clients.values()].map(u=>u.name))]);

http.createServer((req,res)=>{
  const url=new URL(req.url,'http://x');
  if(req.method==='GET'&&(url.pathname==='/'||url.pathname==='/mmChat.html')){
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});return fs.createReadStream(path.join(__dirname,'mmChat.html')).pipe(res)}
  if(req.method==='GET'&&url.pathname==='/events'){
    const r=rooms.get(url.searchParams.get('room')),u=r?.users.get(url.searchParams.get('token'));
    if(!u)return send(res,403,{error:'Άγνωστη συνεδρία'});
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache',Connection:'keep-alive','X-Accel-Buffering':'no'});
    r.clients.set(res,u);res.write(`event: history\ndata: ${JSON.stringify(r.messages)}\n\n`);online(r);
    return req.on('close',()=>{r.clients.delete(res);online(r)})}
  if(req.method!=='POST')return send(res,404,{error:'Δεν βρέθηκε'});
  let body='';req.setEncoding('utf8');
  req.on('data',d=>{body+=d;if(body.length>4000)req.destroy()});
  req.on('end',()=>{let a;try{a=JSON.parse(body)||{}}catch{return send(res,400,{error:'Λάθος αίτημα'})}
    const room=clean(a.room,20).toLowerCase();
    if(url.pathname==='/join'){const name=clean(a.name,20);if(!name||!room)return send(res,400,{error:'Γράψε όνομα και δωμάτιο'});
      if(!rooms.has(room)){if(rooms.size>=500)return send(res,429,{error:'Πάρα πολλά δωμάτια'});rooms.set(room,{users:new Map(),clients:new Map(),messages:[],seq:0})}
      const r=rooms.get(room);if(r.users.size>=100)return send(res,429,{error:'Το δωμάτιο γέμισε'});
      const token=crypto.randomBytes(18).toString('hex'),id=r.users.size+1;r.users.set(token,{id,name,at:0});
      return send(res,200,{room,token,id})}
    if(url.pathname==='/send'){const r=rooms.get(room),u=r?.users.get(a.token),text=clean(a.text,300);
      if(!u)return send(res,403,{error:'Μπες ξανά στο δωμάτιο'});
      if(!text)return send(res,400,{error:'Άδειο μήνυμα'});
      if(Date.now()-u.at<600)return send(res,429,{error:'Πολύ γρήγορα!'});u.at=Date.now();
      const m={n:++r.seq,id:u.id,name:u.name,text,time:u.at};r.messages.push(m);if(r.messages.length>100)r.messages.shift();
      emit(r,'msg',m);return send(res,200,{ok:true})}
    send(res,404,{error:'Δεν βρέθηκε'})});
}).listen(PORT,'0.0.0.0',()=>console.log('mmChat running at http://localhost:'+PORT));
setInterval(()=>{for(const r of rooms.values())for(const c of r.clients.keys())c.write(': ping\n\n')},25000);
