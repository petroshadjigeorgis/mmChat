// mmChat server: no dependencies. Run: node mmchat-server.js  →  http://localhost:3001
const http=require('http'),https=require('https'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const PORT=process.env.PORT||3001,rooms=new Map(); // kept in memory, cleared on restart
const MAX_FILE=8*1024*1024,MAX_ALL=200*1024*1024,files=new Map(); // uploads stay in memory, oldest dropped first
let used=0;
const drop=id=>{const f=files.get(id);if(f){used-=f.data.length;files.delete(id)}};
/* only real pictures are shown in the page; everything else is a download, so an uploaded file can never run here */
const imageType=b=>b.subarray(0,4).toString('hex')==='89504e47'?'image/png':b.subarray(0,3).toString('hex')==='ffd8ff'?'image/jpeg':b.subarray(0,4).toString()==='GIF8'?'image/gif':b.subarray(8,12).toString()==='WEBP'?'image/webp':null;
const b64u=b=>Buffer.from(b).toString('base64').replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
const unb64u=s=>Buffer.from(String(s||'').replace(/-/g,'+').replace(/_/g,'/'),'base64');
const vapidFile=path.join(__dirname,'vapid.json');
function loadVapid(){
  try{if(process.env.VAPID_PUBLIC_KEY&&process.env.VAPID_PRIVATE_KEY)return{publicKey:process.env.VAPID_PUBLIC_KEY,privateKey:process.env.VAPID_PRIVATE_KEY};
    if(fs.existsSync(vapidFile))return JSON.parse(fs.readFileSync(vapidFile,'utf8'))}catch{}
  const ecdh=crypto.createECDH('prime256v1');ecdh.generateKeys();
  const keys={publicKey:b64u(ecdh.getPublicKey()),privateKey:b64u(ecdh.getPrivateKey())};
  try{fs.writeFileSync(vapidFile,JSON.stringify(keys))}catch{}
  return keys}
const vapid=loadVapid();
function vapidAuth(endpoint){
  const aud=new URL(endpoint).origin,now=Math.floor(Date.now()/1000);
  const head=b64u(JSON.stringify({typ:'JWT',alg:'ES256'})),body=b64u(JSON.stringify({aud,exp:now+12*3600,sub:'mailto:mmchat@localhost'}));
  const pub=unb64u(vapid.publicKey),priv=unb64u(vapid.privateKey);
  const key=crypto.createPrivateKey({key:{kty:'EC',crv:'P-256',x:b64u(pub.subarray(1,33)),y:b64u(pub.subarray(33,65)),d:b64u(priv)},format:'jwk'});
  return 'vapid t='+head+'.'+body+'.'+b64u(crypto.sign('SHA256',Buffer.from(head+'.'+body),{key,dsaEncoding:'ieee-p1363'}))+', k='+vapid.publicKey}
function encryptPush(sub,payload){
  const userPub=unb64u(sub.keys.p256dh),auth=unb64u(sub.keys.auth),local=crypto.createECDH('prime256v1');local.generateKeys();
  const shared=local.computeSecret(userPub),salt=crypto.randomBytes(16),ikm=Buffer.from(crypto.hkdfSync('sha256',shared,auth,Buffer.concat([Buffer.from('WebPush: info\0'),userPub,local.getPublicKey()]),32));
  const cek=Buffer.from(crypto.hkdfSync('sha256',ikm,salt,Buffer.from('Content-Encoding: aes128gcm\0'),16));
  const nonce=Buffer.from(crypto.hkdfSync('sha256',ikm,salt,Buffer.from('Content-Encoding: nonce\0'),12));
  const cipher=crypto.createCipheriv('aes-128-gcm',cek,nonce),enc=Buffer.concat([cipher.update(Buffer.concat([Buffer.from(payload),Buffer.from([2])])),cipher.final(),cipher.getAuthTag()]);
  const rs=Buffer.alloc(4);rs.writeUInt32BE(4096);return Buffer.concat([salt,rs,Buffer.from([65]),local.getPublicKey(),enc])}
function sendPush(room,user,data){
  if(!user?.sub?.endpoint||!user.sub.keys)return;
  const body=encryptPush(user.sub,JSON.stringify(data)),url=new URL(user.sub.endpoint);
  const req=https.request({hostname:url.hostname,path:url.pathname+url.search,method:'POST',headers:{Authorization:vapidAuth(user.sub.endpoint),TTL:'60',Urgency:'high','Content-Encoding':'aes128gcm','Content-Type':'application/octet-stream','Content-Length':body.length}},res=>{
    if(res.statusCode===404||res.statusCode===410)user.sub=null;res.resume()});
  req.on('error',()=>{});req.end(body)}
function note(r,u,text,file,to){
  const payload=peer=>({room:r.name,private:!!to,from:u.id,name:u.name,to:peer.name,text:text||(file?'📎 '+file.name:'Νέο μήνυμα')});
  if(to){const peer=[...r.users.values()].find(x=>x.id===to);if(peer)sendPush(r,peer,payload(peer))}
  else for(const peer of r.users.values())if(peer.id!==u.id)sendPush(r,peer,payload(peer))}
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
    post(r,u,'',{url:'/file/'+id,name,size,image:!!type},Number(url.searchParams.get('to'))||0);send(res,200,{ok:true})})}
function post(r,u,text,file,to){
  to=Number(to)||0;if(to&&![...r.users.values()].some(x=>x.id===to&&x.id!==u.id))return;
  const m={n:++r.seq,id:u.id,name:u.name,text,file,time:Date.now()};if(to)m.to=to;r.messages.push(m);
  if(r.messages.length>100){const old=r.messages.shift();if(old.file)drop(old.file.url.slice(6))}
  emit(r,'msg',m,x=>!to||x.id===u.id||x.id===to);note(r,u,text,file,to)}
const send=(res,code,data)=>{res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(data))};
const clean=(v,n)=>String(v||'').replace(/\s+/g,' ').trim().slice(0,n);
const emit=(r,event,data,pred)=>{for(const [c,u] of r.clients)if(!pred||pred(u))c.write(`event: ${event}\ndata: ${JSON.stringify(typeof data==='function'?data(u):data)}\n\n`)};
const reads=r=>emit(r,'reads',u=>{
  const all=[...r.users.values()].filter(x=>x.read).map(x=>({id:x.id,name:x.name,n:x.read})),dm={},own={0:u.read||0};
  for(const x of r.users.values())if(x.id!==u.id)dm[x.id]=x.dmRead?.[u.id]||0;
  for(const [peer,n] of Object.entries(u.dmRead||{}))own[peer]=n;
  return{all,dm,own}});
/* one entry per person: online while any of their connections is open, otherwise when they were last connected */
const online=r=>{const live=new Set([...r.clients.values()].map(u=>u.id)),all=new Map();
  for(const u of r.users.values())if(u.last){const prev=all.get(u.name);if(!prev||u.last>=prev.last)all.set(u.name,{id:u.id,name:u.name,last:Math.max(u.last,prev?.last||0),online:live.has(u.id)||prev?.online})}
  emit(r,'users',[...all.values()].map(u=>({...u,online:[...r.clients.values()].some(c=>c.name===u.name)})))};
const mime={'.js':'application/javascript; charset=utf-8','.png':'image/png','.webmanifest':'application/manifest+json; charset=utf-8'};
function asset(res,name){const file=path.join(__dirname,name);if(!fs.existsSync(file))return send(res,404,{error:'Δεν βρέθηκε'});
  res.writeHead(200,{'Content-Type':mime[path.extname(name)]||'application/octet-stream','Cache-Control':name==='sw.js'?'no-cache':'public, max-age=3600'});fs.createReadStream(file).pipe(res)}

http.createServer((req,res)=>{
  const url=new URL(req.url,'http://x');
  if(req.method==='GET'&&(url.pathname==='/'||url.pathname==='/mmChat.html')){
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});return fs.createReadStream(path.join(__dirname,'mmChat.html')).pipe(res)}
  if(req.method==='GET'&&url.pathname==='/sw.js')return asset(res,'sw.js');
  if(req.method==='GET'&&url.pathname==='/manifest.webmanifest')return asset(res,'manifest.webmanifest');
  if(req.method==='GET'&&url.pathname==='/icon.png')return asset(res,'icon.png');
  if(req.method==='GET'&&url.pathname==='/key')return send(res,200,{key:vapid.publicKey});
  if(req.method==='GET'&&url.pathname==='/events'){
    const r=rooms.get(url.searchParams.get('room')),u=r?.users.get(url.searchParams.get('token'));
    if(!u)return send(res,403,{error:'Άγνωστη συνεδρία'});
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache',Connection:'keep-alive','X-Accel-Buffering':'no'});
    r.clients.set(res,u);u.last=Date.now();
    res.write(`event: history\ndata: ${JSON.stringify(r.messages.filter(m=>!m.to||m.to===u.id||m.id===u.id))}\n\n`);online(r);reads(r);
    return req.on('close',()=>{r.clients.delete(res);u.last=Date.now();online(r)})}
  if(req.method==='GET'&&url.pathname.startsWith('/file/')){const f=files.get(url.pathname.slice(6));
    if(!f)return send(res,404,{error:'Το αρχείο δεν υπάρχει πια'});
    res.writeHead(200,{'Content-Type':f.type||'application/octet-stream','X-Content-Type-Options':'nosniff','Content-Disposition':(f.type?'inline':'attachment')+"; filename*=UTF-8''"+encodeURIComponent(f.name).replace(/['()*]/g,'_')});
    return res.end(f.data)}
  if(req.method==='POST'&&url.pathname==='/upload')return upload(req,res,url);
  if(req.method!=='POST')return send(res,404,{error:'Δεν βρέθηκε'});
  let body='';req.setEncoding('utf8');
  req.on('data',d=>{body+=d;if(body.length>8000)req.destroy()});
  req.on('end',()=>{let a;try{a=JSON.parse(body)||{}}catch{return send(res,400,{error:'Λάθος αίτημα'})}
    const room=clean(a.room,20).toLowerCase();
    if(url.pathname==='/join'){const name=clean(a.name,20);if(!name||!room)return send(res,400,{error:'Γράψε όνομα και δωμάτιο'});
      if(!rooms.has(room)){if(rooms.size>=500)return send(res,429,{error:'Πάρα πολλά δωμάτια'});rooms.set(room,{name:room,users:new Map(),clients:new Map(),messages:[],seq:0})}
      const r=rooms.get(room),prev=a.token&&r.users.get(a.token);
      if(prev&&prev.name===name)return send(res,200,{room,token:a.token,id:prev.id,name});
      if(r.users.size>=100)return send(res,429,{error:'Το δωμάτιο γέμισε'});
      const token=crypto.randomBytes(18).toString('hex'),id=Math.max(0,...[...r.users.values()].map(u=>u.id))+1;r.users.set(token,{id,name,at:0,dmRead:{}});
      return send(res,200,{room,token,id,name})}
    if(url.pathname==='/send'){const r=rooms.get(room),u=r?.users.get(a.token),text=clean(a.text,300);
      if(!u)return send(res,403,{error:'Μπες ξανά στο δωμάτιο'});
      if(!text)return send(res,400,{error:'Άδειο μήνυμα'});
      if(Date.now()-u.at<600)return send(res,429,{error:'Πολύ γρήγορα!'});u.at=Date.now();
      post(r,u,text,null,a.to);return send(res,200,{ok:true})}
    if(url.pathname==='/read'){const r=rooms.get(room),u=r?.users.get(a.token),n=Math.min(Number(a.n)||0,r?.seq||0),to=Number(a.to)||0;
      if(!u)return send(res,403,{error:'Μπες ξανά στο δωμάτιο'});
      if(to){if(n>(u.dmRead[to]||0)){u.dmRead[to]=n;reads(r)}}
      else if(n>(u.read||0)){u.read=n;reads(r)}
      return send(res,200,{ok:true})}
    if(url.pathname==='/typing'){const r=rooms.get(room),u=r?.users.get(a.token),to=Number(a.to)||0;
      if(!u)return send(res,403,{error:'Μπες ξανά στο δωμάτιο'});
      emit(r,'typing',{id:u.id,name:u.name,to},x=>x.id!==u.id&&(!to||x.id===to));return send(res,200,{ok:true})}
    if(url.pathname==='/subscribe'){const r=rooms.get(room),u=r?.users.get(a.token);
      if(!u)return send(res,403,{error:'Μπες ξανά στο δωμάτιο'});
      u.sub=a.sub&&a.sub.endpoint?a.sub:null;return send(res,200,{ok:true})}
    send(res,404,{error:'Δεν βρέθηκε'})});
}).listen(PORT,'0.0.0.0',()=>console.log('mmChat running at http://localhost:'+PORT));
setInterval(()=>{for(const r of rooms.values())for(const c of r.clients.keys())c.write(': ping\n\n')},25000);
