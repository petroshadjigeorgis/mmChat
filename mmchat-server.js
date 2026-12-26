// mmChat server: no dependencies. Run: node mmchat-server.js  →  http://localhost:3001
const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const PORT=process.env.PORT||3001,rooms=new Map();
// users, messages and uploads are saved here, so they survive a restart
const DATA=process.env.DATA_DIR||path.join(__dirname,'data'),DB=path.join(DATA,'db.json'),FILES=path.join(DATA,'files');
const CONTACT=process.env.CONTACT||'mailto:admin@example.com'; // sent to the push services
const MAX_FILE=8*1024*1024,MAX_VIDEO=25*1024*1024,MAX_ALL=500*1024*1024,files=new Map(); // oldest upload dropped first
let used=0;

/* ---- limits, per person (internet address) ---- */
const MAX_NAMES=Number(process.env.MAX_NAMES)||3; // users one person can create in a room
const MAX_MINE=100*1024*1024,IDLE=30*24*3600*1000,hits=new Map(),busy=new Map();
/* behind a tunnel or proxy the real address is the last one in X-Forwarded-For; it is only believed from this machine, or with TRUST_PROXY=1 */
const who=req=>{let ip=req.socket.remoteAddress||'';const f=req.headers['x-forwarded-for'];
  if(f&&(process.env.TRUST_PROXY==='1'||process.env.RENDER||/^(::1|127\.|::ffff:127\.)/.test(ip)))ip=f.split(',').pop().trim();
  return crypto.createHash('sha256').update(ip).digest('hex').slice(0,16)};
/* true when this is more than max times within ms */
function tooMany(key,max,ms){const now=Date.now(),list=(hits.get(key)||[]).filter(t=>now-t<ms);
  if(list.length>=max){hits.set(key,list);return true}list.push(now);hits.set(key,list);return false}
setInterval(()=>{for(const[k,l]of hits)if(Date.now()-l[l.length-1]>3600000)hits.delete(k)},600000);
const drop=id=>{const f=files.get(id);if(f){used-=f.size;files.delete(id);fs.rmSync(path.join(FILES,id),{force:true})}};

/* ---- one chat for two people, opened with a key that changes every day: ddmm + suffix ---- */
const ROOM='mm',SEATS=2,SUFFIX=(process.env.KEY_SUFFIX||'lol7').toLowerCase(),KEY_TZ=process.env.KEY_TZ||'Europe/Athens';
const todayKey=()=>{const p=Object.fromEntries(new Intl.DateTimeFormat('en-GB',{timeZone:KEY_TZ,day:'2-digit',month:'2-digit'}).formatToParts(new Date()).map(x=>[x.type,x.value]));return p.day+p.month+SUFFIX};

/* ---- saving ---- */
fs.mkdirSync(FILES,{recursive:true});
let vapid,timer;
if(fs.existsSync(DB)){ // a damaged file stops the server here, so it is never overwritten with an empty one
  const d=JSON.parse(fs.readFileSync(DB,'utf8'));vapid=d.vapid;
  for(const[name,r]of d.rooms)rooms.set(name,{seq:r.seq,messages:r.messages,users:new Map(r.users),clients:new Map()});
  for(const[id,f]of d.files){files.set(id,f);used+=f.size}}
function write(){clearTimeout(timer);timer=null;
  const d={vapid,files:[...files],rooms:[...rooms].map(([name,r])=>[name,{seq:r.seq,messages:r.messages,users:[...r.users]}])};
  fs.writeFileSync(DB+'.tmp',JSON.stringify(d),{mode:0o600});fs.renameSync(DB+'.tmp',DB)}
const save=()=>{timer=timer||setTimeout(write,500)};
for(const s of['SIGINT','SIGTERM'])process.on(s,()=>{write();process.exit()});

/* ---- Web Push (RFC 8291 encryption, RFC 8292 VAPID) ---- */
if(!vapid){vapid=crypto.generateKeyPairSync('ec',{namedCurve:'prime256v1'}).privateKey.export({format:'jwk'});write()}
const b64=b=>Buffer.from(b).toString('base64url'),un=s=>Buffer.from(s,'base64url');
const PUBLIC=b64(Buffer.concat([Buffer.from([4]),un(vapid.x),un(vapid.y)]));
const hkdf=(ikm,salt,info,n)=>Buffer.from(crypto.hkdfSync('sha256',ikm,salt,info,n));
/* the server calls this address, so only real push services are accepted */
const pushHost=e=>{try{const u=new URL(e);return u.protocol==='https:'&&/(^|\.)(fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com|push\.apple\.com)$/.test(u.hostname)}catch{return false}};
function encrypt(sub,payload){
  const ua=un(sub.keys.p256dh),ec=crypto.createECDH('prime256v1'),as=ec.generateKeys(),salt=crypto.randomBytes(16);
  const ikm=hkdf(ec.computeSecret(ua),un(sub.keys.auth),Buffer.concat([Buffer.from('WebPush: info\0'),ua,as]),32);
  const c=crypto.createCipheriv('aes-128-gcm',hkdf(ikm,salt,'Content-Encoding: aes128gcm\0',16),hkdf(ikm,salt,'Content-Encoding: nonce\0',12));
  const body=Buffer.concat([c.update(Buffer.concat([Buffer.from(payload),Buffer.from([2])])),c.final(),c.getAuthTag()]);
  return Buffer.concat([salt,Buffer.from([0,0,16,0,65]),as,body])}
async function push(u,payload){
  try{const head=b64(JSON.stringify({typ:'JWT',alg:'ES256'}))+'.'+b64(JSON.stringify({aud:new URL(u.sub.endpoint).origin,exp:Math.floor(Date.now()/1000)+3600,sub:CONTACT}));
    const sig=b64(crypto.sign('sha256',Buffer.from(head),{key:crypto.createPrivateKey({key:vapid,format:'jwk'}),dsaEncoding:'ieee-p1363'}));
    const res=await fetch(u.sub.endpoint,{method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),body:encrypt(u.sub,payload),
      headers:{Authorization:`vapid t=${head}.${sig}, k=${PUBLIC}`,'Content-Encoding':'aes128gcm',TTL:'86400',Urgency:'high'}});
    if(res.status===404||res.status===410){delete u.sub;save()} // the browser cancelled it
    else if(!res.ok)console.error('push failed',res.status,await res.text())}
  catch(e){console.error('push failed',e.message)}}
function notify(room,r,m){
  const from=[...r.users.values()].find(u=>u.id===m.id);
  const data={room,n:m.n,from:m.id,private:!!m.to,name:m.name,text:(m.text||(m.gif?'GIF':m.file.audio?'🎤 Φωνητικό μήνυμα':'📎 '+m.file.name)).slice(0,150)};
  for(const u of r.users.values())if(u.sub&&(!m.to||u.id===m.to)&&u!==from&&u.sub.endpoint!==from?.sub?.endpoint)push(u,JSON.stringify({...data,to:u.name}))}
/* only real pictures are shown in the page; everything else is a download, so an uploaded file can never run here */
const imageType=b=>b.subarray(0,4).toString('hex')==='89504e47'?'image/png':b.subarray(0,3).toString('hex')==='ffd8ff'?'image/jpeg':b.subarray(0,4).toString()==='GIF8'?'image/gif':b.subarray(8,12).toString()==='WEBP'?'image/webp':null;
/* MP4, MOV and 3GP share one container, which HEIC pictures and M4A sound use too */
const videoType=b=>b.subarray(0,4).toString('hex')==='1a45dfa3'?'video/webm':b.subarray(4,8).toString()==='ftyp'&&/^(isom|iso\d|mp4|avc1|M4V|qt|3g|MSNV|dash)/.test(b.subarray(8,12).toString())?'video/mp4':null;
function upload(req,res,url){
  const r=rooms.get(url.searchParams.get('room')),u=r?.users.get(url.searchParams.get('token'));
  if(!u)return send(res,403,{error:'Μπες ξανά στο δωμάτιο'});
  const to=target(r,u,url.searchParams.get('to'));if(to===null){req.resume();return send(res,400,{error:'Άγνωστος παραλήπτης'})}
  const big=()=>send(res,413,{error:'Πολύ μεγάλο: έως 25 MB για βίντεο, 8 MB για τα άλλα'});
  if(Number(req.headers['content-length'])>MAX_VIDEO){req.resume();return big()}
  const ip=who(req),refuse=error=>{req.resume();send(res,429,{error})};
  if((busy.get(ip)||0)>=2)return refuse('Περίμενε να τελειώσουν τα άλλα αρχεία');
  if(tooMany('up:'+ip,10,600000))return refuse('Πολλά αρχεία. Δοκίμασε ξανά σε λίγα λεπτά.');
  busy.set(ip,(busy.get(ip)||0)+1);res.on('close',()=>{const n=busy.get(ip)-1;n?busy.set(ip,n):busy.delete(ip)});
  const parts=[];let size=0;
  req.on('data',d=>{size+=d.length;if(size>MAX_VIDEO)req.destroy();else parts.push(d)});
  req.on('end',()=>{if(!r.users.has(url.searchParams.get('token')))return send(res,403,{error:'Μπες ξανά στο δωμάτιο'});
    if(!size)return send(res,400,{error:'Άδειο αρχείο'});
    if(Date.now()-u.at<600)return send(res,429,{error:'Πολύ γρήγορα!'});u.at=Date.now();
    const data=Buffer.concat(parts),id=crypto.randomBytes(18).toString('hex'),name=clean(url.searchParams.get('name'),80)||'αρχείο';
    const mp4=data.subarray(4,8).toString()==='ftyp',webm=data.subarray(0,4).toString('hex')==='1a45dfa3';
    const audio=url.searchParams.get('voice')==='1'&&(mp4||webm),secs=audio?Math.min(180,Math.max(1,Math.round(Number(url.searchParams.get('secs')))||1)):undefined;
    const type=audio?(mp4?'audio/mp4':'audio/webm'):imageType(data)||videoType(data),video=!!type?.startsWith('video/');
    if(!video&&size>MAX_FILE)return big();
    fs.writeFileSync(path.join(FILES,id),data);files.set(id,{size,name,type,ip});used+=size;
    // over your own allowance, your own oldest files go, not other people's
    let own=0;for(const f of files.values())if(f.ip===ip)own+=f.size;
    for(const[old,f]of files){if(own<=MAX_MINE)break;if(f.ip===ip){own-=f.size;drop(old)}}for(const old of files.keys()){if(used<=MAX_ALL)break;drop(old)}
    post(r,u,'',{url:'/file/'+id,name,size,image:!!type&&!video&&!audio,video,audio,secs},to);send(res,200,{ok:true})})}
const REACTIONS=['👍','❤️','😂','😮','😢','🔥','👏','🎉','😍','🤔','🙏','👎'];
/* only GIF addresses from GIPHY may be sent as a GIF */
const isGif=v=>typeof v==='string'&&v.length<500&&/^https:\/\/(media\d*|i)\.giphy\.com\/[\w\-./]+(\?[\w\-.=&%]*)?$/.test(v);
/* to = 0 for the whole room, a user id for a private message; null if there is no such user */
const target=(r,u,v)=>{const to=Number(v)||0;return !to||(to!==u.id&&[...r.users.values()].some(o=>o.id===to))?to:null};
const mine=(m,id)=>!m.to||m.to===id||m.id===id; // may this user see the message?
const conv=m=>m.to?Math.min(m.id,m.to)+'-'+Math.max(m.id,m.to):'all';
function post(r,u,text,file,to,gif){const m={n:++r.seq,id:u.id,name:u.name,text,file,gif,to:to||undefined,time:Date.now()};r.messages.push(m);
  for(const[name,room]of rooms)if(room===r)notify(name,r,m);
  const same=r.messages.filter(x=>conv(x)===conv(m)); // the last 100 of each conversation are kept
  if(same.length>100){const old=same[0];r.messages.splice(r.messages.indexOf(old),1);if(old.file)drop(old.file.url.slice(6))}
  emit(r,'msg',m,o=>mine(m,o.id));save()}
const send=(res,code,data)=>{res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(data))};
const clean=(v,n)=>String(v||'').replace(/\s+/g,' ').trim().slice(0,n);
const sse=(c,event,data)=>c.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
const emit=(r,event,data,who)=>{for(const[c,u]of r.clients)if(!who||who(u))sse(c,event,data)};
/* everyone sees who read the room; private read positions go only to the two people concerned */
const reads=r=>{const all=[...r.users.values()];
  for(const[c,u]of r.clients){const dm={},own={0:u.read||0,...u.dm};
    for(const o of all)if(o.dm?.[u.id])dm[o.id]=o.dm[u.id];
    sse(c,'reads',{all:all.filter(o=>o.read).map(o=>({id:o.id,name:o.name,n:o.read})),dm,own})}};
/* one entry per name: online while any of their connections is open, otherwise when they were last connected */
const online=r=>{const live=new Set([...r.clients.values()].map(u=>u.name)),all=new Map();
  for(const u of r.users.values())if(u.last&&!(all.get(u.name)?.last>u.last))all.set(u.name,{id:u.id,last:u.last});
  emit(r,'users',[...all].map(([name,o])=>({id:o.id,name,last:o.last,online:live.has(name)})))};

http.createServer((req,res)=>{
  const url=new URL(req.url,'http://x');
  if(req.method==='GET'&&(url.pathname==='/'||url.pathname==='/mmChat.html')){
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});return fs.createReadStream(path.join(__dirname,'mmChat.html')).pipe(res)}
  if(req.method==='GET'&&url.pathname==='/sw.js'){res.writeHead(200,{'Content-Type':'text/javascript; charset=utf-8','Cache-Control':'no-cache'});return fs.createReadStream(path.join(__dirname,'sw.js')).pipe(res)}
  if(req.method==='GET'&&url.pathname==='/icon.png'){res.writeHead(200,{'Content-Type':'image/png'});return fs.createReadStream(path.join(__dirname,'icon.png')).pipe(res)}
  if(req.method==='GET'&&url.pathname==='/manifest.webmanifest'){res.writeHead(200,{'Content-Type':'application/manifest+json'});
    return res.end(JSON.stringify({name:'mmChat',short_name:'mmChat',start_url:'/',display:'standalone',background_color:'#0b1c33',theme_color:'#0b1c33',icons:[{src:'/icon.png',sizes:'512x512',type:'image/png',purpose:'any'},{src:'/icon.png',sizes:'512x512',type:'image/png',purpose:'maskable'}]}))}
  if(req.method==='GET'&&url.pathname==='/config')return send(res,200,{giphy:process.env.GIPHY_KEY||''}); // GIPHY keys are used from the browser
  if(req.method==='GET'&&url.pathname==='/key')return send(res,200,{key:PUBLIC});
  if(req.method==='GET'&&url.pathname==='/events'){
    const r=rooms.get(url.searchParams.get('room')),u=r?.users.get(url.searchParams.get('token'));
    if(!u)return send(res,403,{error:'Άγνωστη συνεδρία'});
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache',Connection:'keep-alive','X-Accel-Buffering':'no'});
    r.clients.set(res,u);u.last=Date.now();save();sse(res,'history',r.messages.filter(m=>mine(m,u.id)));online(r);reads(r);
    return req.on('close',()=>{r.clients.delete(res);u.last=Date.now();save();online(r)})}
  if(req.method==='GET'&&url.pathname.startsWith('/file/')){const f=files.get(url.pathname.slice(6));
    if(!f)return send(res,404,{error:'Το αρχείο δεν υπάρχει πια'});
    const id=url.pathname.slice(6),range=/^bytes=(\d*)-(\d*)$/.exec(req.headers.range||'');
    // players ask for pieces of a video, so that they can jump around in it (iPhones insist)
    let start=0,end=f.size-1,code=200;const head={};
    if(range&&(range[1]||range[2])){
      if(range[1]){start=+range[1];if(range[2])end=Math.min(end,+range[2])}else start=Math.max(0,f.size-range[2]);
      if(start>end){res.writeHead(416,{'Content-Range':'bytes */'+f.size});return res.end()}
      code=206;head['Content-Range']=`bytes ${start}-${end}/${f.size}`}
    res.writeHead(code,{...head,'Accept-Ranges':'bytes','Content-Length':end-start+1,'Cache-Control':'no-store','Content-Type':f.type||'application/octet-stream','X-Content-Type-Options':'nosniff','Content-Disposition':(f.type?'inline':'attachment')+"; filename*=UTF-8''"+encodeURIComponent(f.name).replace(/['()*]/g,'_')});
    return fs.createReadStream(path.join(FILES,id),{start,end}).on('error',()=>res.destroy()).pipe(res)}
  if(req.method==='POST'&&url.pathname==='/upload')return upload(req,res,url);
  if(req.method!=='POST')return send(res,404,{error:'Δεν βρέθηκε'});
  let body='';req.setEncoding('utf8');
  req.on('data',d=>{body+=d;if(body.length>4000)req.destroy()});
  req.on('end',()=>{let a;try{a=JSON.parse(body)||{}}catch{return send(res,400,{error:'Λάθος αίτημα'})}
    const room=url.pathname==='/join'?ROOM:clean(a.room,20).toLowerCase();
    if(url.pathname==='/join'){const ip=who(req),name=clean(a.name,20);
      // 5 wrong keys, then that address waits 10 minutes
      const fails=(hits.get('key:'+ip)||[]).filter(t=>Date.now()-t<600000);
      if(fails.length>=5)return send(res,429,{error:'Πολλά λάθος κλειδιά. Περίμενε 10 λεπτά.'});
      if(clean(a.key,60).toLowerCase()!==todayKey()){hits.set('key:'+ip,[...fails,Date.now()]);return send(res,403,{error:'Λάθος κλειδί'})}
      if(tooMany('join:'+ip,20,60000))return send(res,429,{error:'Πολλές προσπάθειες. Περίμενε ένα λεπτό.'});if(!name)return send(res,400,{error:'Γράψε το όνομά σου'});
      if(!rooms.has(room)){if(tooMany('room:'+ip,5,3600000))return send(res,429,{error:'Έφτιαξες πολλά δωμάτια. Δοκίμασε αργότερα.'});if(rooms.size>=500)return send(res,429,{error:'Πάρα πολλά δωμάτια'});rooms.set(room,{users:new Map(),clients:new Map(),messages:[],seq:0})}
      const r=rooms.get(room);
      const known=r.users.get(a.token); // same browser coming back: same user
      if(known&&known.name===name){known.ip=ip;save()}
      if(known&&known.name===name)return send(res,200,{room,token:a.token,id:known.id,name});
      if([...r.users.values()].some(o=>o.name.toLowerCase()===name.toLowerCase()))return send(res,409,{error:'Το όνομα υπάρχει ήδη σε αυτό το δωμάτιο. Διάλεξε άλλο.'});
      // names unused for 30 days no longer count against the limit
      const count=[...r.users.values()].filter(o=>o.ip===ip&&Date.now()-(o.last||0)<IDLE).length;
      if(count>=MAX_NAMES)return send(res,429,{error:'Έχεις ήδη '+MAX_NAMES+' χρήστες σε αυτό το δωμάτιο'});
      if(r.users.size>=SEATS)return send(res,403,{error:'Το chat είναι μόνο για 2 άτομα και είναι ήδη πλήρες'});
      const token=crypto.randomBytes(18).toString('hex'),id=r.users.size+1;r.users.set(token,{id,name,at:0,ip,last:Date.now()});save();
      return send(res,200,{room,token,id,name})}
    if(url.pathname==='/subscribe'){const r=rooms.get(room),u=r?.users.get(a.token),s=a.sub;
      if(!u)return send(res,403,{error:'Μπες ξανά στο δωμάτιο'});
      if(s===null){delete u.sub;save();return send(res,200,{ok:true})}
      if(!pushHost(s?.endpoint)||un(String(s.keys?.p256dh)).length!==65||un(String(s.keys?.auth)).length!==16)return send(res,400,{error:'Λάθος συνδρομή ειδοποιήσεων'});
      for(const o of r.users.values())if(o.sub?.endpoint===s.endpoint)delete o.sub; // one user per device in a room
      u.sub={endpoint:s.endpoint,keys:{p256dh:s.keys.p256dh,auth:s.keys.auth}};save();return send(res,200,{ok:true})}
    if(url.pathname==='/send'){const r=rooms.get(room),u=r?.users.get(a.token),gif=isGif(a.gif)?a.gif:undefined,text=gif?'':clean(a.text,300);
      if(!u)return send(res,403,{error:'Μπες ξανά στο δωμάτιο'});
      if(!text&&!gif)return send(res,400,{error:'Άδειο μήνυμα'});
      const to=target(r,u,a.to);if(to===null)return send(res,400,{error:'Άγνωστος παραλήπτης'});
      if(Date.now()-u.at<600)return send(res,429,{error:'Πολύ γρήγορα!'});u.at=Date.now();
      post(r,u,text,undefined,to,gif);return send(res,200,{ok:true})}
    if(url.pathname==='/react'){const r=rooms.get(room),u=r?.users.get(a.token);
      if(!u)return send(res,403,{error:'Μπες ξανά στο δωμάτιο'});
      const m=r.messages.find(x=>x.n===a.n);
      if(!m||!mine(m,u.id)||!REACTIONS.includes(a.emoji))return send(res,400,{error:'Δεν γίνεται αντίδραση εδώ'});
      if(Date.now()-u.reacted<200)return send(res,429,{error:'Πολύ γρήγορα!'});u.reacted=Date.now();
      // one reaction per person on each message; the same one again removes it
      const all=m.reactions||{},had=all[a.emoji]?.includes(u.id);
      for(const e in all){all[e]=all[e].filter(id=>id!==u.id);if(!all[e].length)delete all[e]}
      if(!had)(all[a.emoji]=all[a.emoji]||[]).push(u.id);
      m.reactions=all;save();emit(r,'react',{n:m.n,reactions:all},o=>mine(m,o.id));return send(res,200,{ok:true})}
    if(url.pathname==='/delete'){const r=rooms.get(room),u=r?.users.get(a.token);
      if(!u)return send(res,403,{error:'Μπες ξανά στο δωμάτιο'});
      const i=r.messages.findIndex(x=>x.n===a.n),m=r.messages[i];
      if(!m||m.id!==u.id)return send(res,403,{error:'Μπορείς να διαγράψεις μόνο δικά σου μηνύματα'});
      r.messages.splice(i,1);if(m.file)drop(m.file.url.slice(6));save();
      emit(r,'delete',{n:m.n},o=>mine(m,o.id));
      // also take the text out of notifications already on the recipients' phones
      const gone=JSON.stringify({room,n:m.n,from:m.id,private:!!m.to,deleted:true});
      for(const o of r.users.values())if(o.sub&&o!==u&&(!m.to||o.id===m.to)&&o.sub.endpoint!==u.sub?.endpoint)push(o,gone);
      return send(res,200,{ok:true})}
    if(url.pathname==='/wipe'){const r=rooms.get(room),u=r?.users.get(a.token),ip=who(req);
      if(!u)return send(res,403,{error:'Μπες ξανά στο δωμάτιο'});
      const fails=(hits.get('key:'+ip)||[]).filter(t=>Date.now()-t<600000);
      if(fails.length>=5)return send(res,429,{error:'Πολλά λάθος κλειδιά. Περίμενε 10 λεπτά.'});
      if(clean(a.key,60).toLowerCase()!==todayKey()){hits.set('key:'+ip,[...fails,Date.now()]);return send(res,403,{error:'Λάθος κλειδί'})}
      // everything goes: messages, uploads, registrations and notification subscriptions
      for(const old of rooms.values()){emit(old,'wiped',{});for(const c of old.clients.keys())c.end();old.clients.clear();old.users.clear();old.messages.length=0}
      rooms.clear();files.clear();used=0;
      fs.rmSync(FILES,{recursive:true,force:true});fs.mkdirSync(FILES,{recursive:true});write();
      return send(res,200,{ok:true})}
    if(url.pathname==='/typing'){const r=rooms.get(room),u=r?.users.get(a.token);
      if(!u)return send(res,403,{error:'Μπες ξανά στο δωμάτιο'});
      const to=target(r,u,a.to);if(to===null)return send(res,400,{error:'Άγνωστος παραλήπτης'});
      if(!(Date.now()-u.typed<1000)){u.typed=Date.now();emit(r,'typing',{id:u.id,name:u.name,to},o=>o.id!==u.id&&(!to||o.id===to))}
      return send(res,200,{ok:true})}
    if(url.pathname==='/read'){const r=rooms.get(room),u=r?.users.get(a.token),n=Math.min(Number(a.n)||0,r?.seq||0);
      if(!u)return send(res,403,{error:'Μπες ξανά στο δωμάτιο'});
      const to=target(r,u,a.to);if(to===null)return send(res,400,{error:'Άγνωστος παραλήπτης'});
      if(n>((to?u.dm?.[to]:u.read)||0)){if(to)(u.dm=u.dm||{})[to]=n;else u.read=n;save();reads(r)}return send(res,200,{ok:true})}
    send(res,404,{error:'Δεν βρέθηκε'})});
}).listen(PORT,'0.0.0.0',()=>console.log('mmChat running at http://localhost:'+PORT));
setInterval(()=>{for(const r of rooms.values())for(const c of r.clients.keys())c.write(': ping\n\n')},25000);
