// VIBE Telegram backend draft. Mount on a separate Worker with DB binding.
const json=(data,status=200)=>Response.json(data,{status,headers:{'Cache-Control':'no-store'}});
const enc=new TextEncoder();
async function hmac(key,data){const k=await crypto.subtle.importKey('raw',key,{name:'HMAC',hash:'SHA-256'},false,['sign']);return new Uint8Array(await crypto.subtle.sign('HMAC',k,enc.encode(data)));}
function equal(a,b){if(a.length!==b.length)return false;let d=0;for(let i=0;i<a.length;i++)d|=a[i]^b[i];return d===0;}
async function identity(init,token){
 const p=new URLSearchParams(init); const hash=p.get('hash'); if(!hash||!/^[a-f0-9]{64}$/i.test(hash))throw Error('auth');
 p.delete('hash');p.sort();const data=[...p].map(([k,v])=>k+'='+v).join('\n');
 const secret=await hmac(enc.encode('WebAppData'),token);
 const sig=await hmac(secret,data);const expected=Uint8Array.from(hash.match(/../g),x=>parseInt(x,16));
 if(!equal(sig,expected)||Math.abs(Date.now()/1000-Number(p.get('auth_date')))>86400)throw Error('auth');
 const user=JSON.parse(p.get('user')||'null');if(!Number.isSafeInteger(user?.id))throw Error('auth');return user.id;
}
async function tg(token,method,payload){const r=await fetch('https://api.telegram.org/bot'+token+'/'+method,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});const d=await r.json();if(!d.ok)throw Error('telegram');return d.result;}
export default {async fetch(req,env){
 const u=new URL(req.url);
 if(u.pathname==='/health')return json({service:'VIBE Telegram',configured:!!(env.BOT_TOKEN&&env.DB&&env.WEBHOOK_SECRET)});
 if(!env.BOT_TOKEN||!env.DB||!env.WEBHOOK_SECRET)return json({error:'Not configured'},503);
 try{
 if(u.pathname==='/webhook'&&req.method==='POST'){
 if(req.headers.get('X-Telegram-Bot-Api-Secret-Token')!==env.WEBHOOK_SECRET)return json({error:'Forbidden'},403);
 const update=await req.json();const m=update.message;
 if(m?.chat?.type!=='private'||!m.from)return json({ok:true});
 if(m.text==='/start'){await tg(env.BOT_TOKEN,'sendMessage',{chat_id:m.chat.id,text:'VIBE Music: отправь аудиофайл боту, затем открой Mini App.'});return json({ok:true});}
 const a=m.audio||(m.document?.mime_type?.startsWith('audio/')?m.document:null);
 if(a){await env.DB.prepare('INSERT OR IGNORE INTO tracks(owner,id,file_id,title,artist) VALUES(?,?,?,?,?)').bind(String(m.from.id),String(m.message_id),a.file_id,(a.title||a.file_name||'Аудио').slice(0,200),(a.performer||'').slice(0,200)).run();await tg(env.BOT_TOKEN,'sendMessage',{chat_id:m.chat.id,text:'✓ Добавлено в VIBE'});}
 return json({ok:true});
 }
 if(u.pathname==='/library'&&req.method==='POST'){
 const id=String(await identity(req.headers.get('X-Telegram-Init-Data')||'',env.BOT_TOKEN));
 const result=await env.DB.prepare('SELECT id,title,artist FROM tracks WHERE owner=? ORDER BY rowid DESC LIMIT 100').bind(id).all();
 return json({tracks:result.results});
 }
 return json({error:'Not found'},404);
 }catch(e){if(e.message==='auth')return json({error:'Unauthorized'},401);return json({error:'Service error'},500);}
}};
