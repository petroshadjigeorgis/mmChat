// mmChat server: no dependencies. Run: node mmchat-server.js  →  http://localhost:3001
const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const PORT=process.env.PORT||3001,rooms=new Map(); // kept in memory, cleared on restart
const MAX_FILE=8*1024*1024,MAX_ALL=200*1024*1024,files=new Map(); // uploads stay in memory, oldest dropped first
let used=0;
const drop=id=>{const f=files.get(id);if(f){used-=f.data.length;files.delete(id)}};
/* only real pictures are shown in the page; everything else is a download, so an uploaded file can never run here */
const imageType=b=>b.subarray(0,4).toString('hex')==='89504e47'?'image/png':b.subarray(0,3).toString('hex')==='ffd8ff'?'image/jpeg':b.subarray(0,4).toString()==='GIF8'?'image/gif':b.subarray(8,12).toString()==='WEBP'?'image/webp':null;
function upload(req,res,url){
  const r=rooms.get(url.searchParams.get('room')),u=r?.users.get(url.searchParams.get('token'));
  if(!u)return send(res,403,{error:'Μπες ξανά στο δωμάτιο'});
  const big=()=>send(res,413,{error:'Το αρχείο είναι πάνω από 8 MB'});
  if(Number(req.headers['content-length'])>MAX_FILE){req.resume();return big()}
  const parts=[];let size=0;
  req.on('data',d=>{size+=d.length;if(size>MAX_FILE)req.destroy();else parts.push(d)});
  req.on('end',()=>{if(!size)return send(res,400,{error:'Άδειο αρχείο'});
    if(Date.now()-u.at<600)return send(res,429,{error:'Πολύ γρήγορα!'});u.at=Date.now();
    const data=Buffer.concat(parts),id=crypto.randomBytes(18).toString('hex'),name=clean(url.searchParams.get('name'),80)||'αρχείο',type=imageType(data);
    files.set(id,{data,name,type});used+=size;for(const old of files.keys()){if(used<=MAX_ALL)break;drop(old)}
    post(r,u,'',{url:'/file/'+id,name,size,image:!!type});send(res,200,{ok:true})})}
function post(r,u,text,file){const m={n:++r.seq,id:u.id,name:u.name,text,file,time:Date.now()};r.messages.push(m);
  if(r.messages.length>100){const old=r.messages.shift();if(old.file)drop(old.file.url.slice(6))}emit(r,'msg',m)}
const send=(res,code,data)=>{res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(data))};
const clean=(v,n)=>String(v||'').replace(/\s+/g,' ').trim().slice(0,n);
const emit=(r,event,data)=>{for(const c of r.clients.keys())c.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)};
const reads=r=>emit(r,'reads',[...r.users.values()].filter(u=>u.read).map(u=>({id:u.id,name:u.name,n:u.read})));
/* one entry per name: online while any of their connections is open, otherwise when they were last connected */
const online=r=>{const live=new Set([...r.clients.values()].map(u=>u.name)),all=new Map();
  for(const u of r.users.values())if(u.last)all.set(u.name,Math.max(u.last,all.get(u.name)||0));
  emit(r,'users',[...all].map(([name,last])=>({name,last,online:live.has(name)})))};

http.createServer((req,res)=>{
  const url=new URL(req.url,'http://x');
  if(req.method==='GET'&&(url.pathname==='/'||url.pathname==='/mmChat.html')){
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});return fs.createReadStream(path.join(__dirname,'mmChat.html')).pipe(res)}
  if(req.method==='GET'&&url.pathname==='/events'){
    const r=rooms.get(url.searchParams.get('room')),u=r?.users.get(url.searchParams.get('token'));
    if(!u)return send(res,403,{error:'Άγνωστη συνεδρία'});
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache',Connection:'keep-alive','X-Accel-Buffering':'no'});
    r.clients.set(res,u);u.last=Date.now();res.write(`event: history\ndata: ${JSON.stringify(r.messages)}\n\n`);online(r);reads(r);
    return req.on('close',()=>{r.clients.delete(res);u.last=Date.now();online(r)})}
  if(req.method==='GET'&&url.pathname.startsWith('/file/')){const f=files.get(url.pathname.slice(6));
    if(!f)return send(res,404,{error:'Το αρχείο δεν υπάρχει πια'});
    res.writeHead(200,{'Content-Type':f.type||'application/octet-stream','X-Content-Type-Options':'nosniff','Content-Disposition':(f.type?'inline':'attachment')+"; filename*=UTF-8''"+encodeURIComponent(f.name).replace(/['()*]/g,'_')});
    return res.end(f.data)}
  if(req.method==='POST'&&url.pathname==='/upload')return upload(req,res,url);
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
      post(r,u,text);return send(res,200,{ok:true})}
    if(url.pathname==='/read'){const r=rooms.get(room),u=r?.users.get(a.token),n=Math.min(Number(a.n)||0,r?.seq||0);
      if(!u)return send(res,403,{error:'Μπες ξανά στο δωμάτιο'});
      if(n>(u.read||0)){u.read=n;reads(r)}return send(res,200,{ok:true})}
    send(res,404,{error:'Δεν βρέθηκε'})});
}).listen(PORT,'0.0.0.0',()=>console.log('mmChat running at http://localhost:'+PORT));
setInterval(()=>{for(const r of rooms.values())for(const c of r.clients.keys())c.write(': ping\n\n')},25000);
