// VIBE Telegram private library. Separate Worker; requires DB, BOT_TOKEN,
// WEBHOOK_SECRET and OWNER_ID (Telegram numeric user ID). No public file URLs.
// The owner lets other people in with one-time links; everyone has a separate library.
const enc = new TextEncoder();
const json = (data,status=200) => Response.json(data,{status,headers:{'Cache-Control':'no-store','Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type, X-Telegram-Init-Data, X-Setup-Secret, Range','Access-Control-Allow-Methods':'POST, OPTIONS','Access-Control-Expose-Headers':'Accept-Ranges, Content-Range, Content-Length'}});
async function hmac(key,data){const k=await crypto.subtle.importKey('raw',key,{name:'HMAC',hash:'SHA-256'},false,['sign']);return new Uint8Array(await crypto.subtle.sign('HMAC',k,enc.encode(data)));}
function equal(a,b){if(a.length!==b.length)return false;let d=0;for(let i=0;i<a.length;i++)d|=a[i]^b[i];return d===0;}
async function identity(init,token){
 const p=new URLSearchParams(init); const hash=p.get('hash');
 if(!hash||!/^[a-f0-9]{64}$/i.test(hash))throw Error('auth');
 p.delete('hash');p.sort();const data=[...p].map(([k,v])=>k+'='+v).join('\n');
 const sig=await hmac(await hmac(enc.encode('WebAppData'),token),data);
 const expected=Uint8Array.from(hash.match(/../g),x=>parseInt(x,16));
 const date=Number(p.get('auth_date'));if(!equal(sig,expected)||!Number.isFinite(date)||Math.abs(Date.now()/1000-date)>86400)throw Error('auth');
 const user=JSON.parse(p.get('user')||'null');if(!Number.isSafeInteger(user?.id))throw Error('auth');return String(user.id);
}
async function tg(token,method,payload){const r=await fetch('https://api.telegram.org/bot'+token+'/'+method,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});const d=await r.json();if(!d.ok)throw Error(/file is too big/i.test(d.description||'')?'too big':'telegram');return d.result;}
// Bot API refuses to hand bots files above this size, so such a track could never play.
const MAX_FILE=20*1024*1024;
// Isolate-local cache only; bounded and short-lived because Telegram file URLs expire.
// It holds finished values, never promises: if the player skips a song, Cloudflare cancels that request,
// and a promise it left behind would break every later request in the same isolate.
const streamMetaCache=new Map();
function cached(key){const entry=streamMetaCache.get(key);return entry&&entry.until>Date.now()?entry.value:null;}
function keep(key,value){streamMetaCache.set(key,{value,until:Date.now()+15*60*1000});while(streamMetaCache.size>100)streamMetaCache.delete(streamMetaCache.keys().next().value);return value;}
async function streamMeta(token,id){
 const key=token+':'+id,known=cached(key);if(known)return known;
 const file=await tg(token,'getFile',{file_id:id});
 if(!file.file_path||file.file_path.split('/').includes('..'))throw Error('file');
 return keep(key,file);
}
function audioMime(bytes){
 const t=(a,b)=>String.fromCharCode(...bytes.slice(a,b));
 if(bytes.length>=8&&t(4,8)==='ftyp')return 'audio/mp4';
 if(bytes.length>=3&&t(0,3)==='ID3')return 'audio/mpeg';
 if(bytes.length>=2&&bytes[0]===255&&(bytes[1]&224)===224)return (bytes[1]&246)===240?'audio/aac':'audio/mpeg';
 if(bytes.length>=4&&t(0,4)==='OggS')return 'audio/ogg';
 if(bytes.length>=4&&t(0,4)==='fLaC')return 'audio/flac';
 if(bytes.length>=12&&t(0,4)==='RIFF'&&t(8,12)==='WAVE')return 'audio/wav';
 if(bytes.length>=4&&bytes[0]===26&&bytes[1]===69&&bytes[2]===223&&bytes[3]===163)return 'audio/webm';
 return null;
}
function mimeFromPath(path){const ext=path.split('?')[0].split('.').pop().toLowerCase();return ({mp3:'audio/mpeg',m4a:'audio/mp4',mp4:'audio/mp4',aac:'audio/aac',ogg:'audio/ogg',oga:'audio/ogg',opus:'audio/ogg',flac:'audio/flac',wav:'audio/wav',webm:'audio/webm'})[ext]||null;}
async function streamMime(token,file){
 const byPath=mimeFromPath(file.file_path);if(byPath)return byPath;
 const key=token+':mime:'+file.file_path,known=cached(key);if(known)return known;
 const up=await fetch('https://api.telegram.org/file/bot'+token+'/'+file.file_path,{headers:{Range:'bytes=0-63'}});
 if(!up.ok||!up.body)throw Error('Audio probe unavailable');
 const reader=up.body.getReader();const bytes=new Uint8Array(64);let used=0;
 try{while(used<64){const part=await reader.read();if(part.done)break;const n=Math.min(part.value.length,64-used);bytes.set(part.value.subarray(0,n),used);used+=n;}}finally{await reader.cancel();}
 const mime=audioMime(bytes.subarray(0,used));if(!mime)throw Error('Unsupported or unknown audio format');
 return keep(key,mime);
}
// Some M4A files keep their index (moov) at the end, and iPhone then waits seconds before it plays.
// Such a file is streamed with the index moved in front of the sound; its size stays the same.
const layouts=new Map();
async function filePart(token,file,from,to){
 const up=await fetch('https://api.telegram.org/file/bot'+token+'/'+file.file_path,{headers:{Range:'bytes='+from+'-'+to}});
 if(up.status!==206||up.headers.get('Content-Range')!=='bytes '+from+'-'+to+'/'+file.file_size){await up.body?.cancel();throw Error('Invalid upstream range');}
 return up;
}
// Sound positions inside the index grow by its size. Returns false if the index is not a plain one.
function shiftIndex(moov,from,to,by){
 const v=new DataView(moov.buffer,moov.byteOffset,moov.byteLength);let tables=0;
 const walk=(at,end)=>{
  while(at<end){
   if(at+8>end)return false;
   const n=v.getUint32(at),type=String.fromCharCode(...moov.subarray(at+4,at+8));if(n<8||at+n>end)return false;
   if(['cmov','mvex'].includes(type))return false;
   if(['trak','mdia','minf','stbl'].includes(type)){if(!walk(at+8,at+n))return false;}
   else if(type==='stco'||type==='co64'){
    const wide=type==='co64'?8:4;if(n<16)return false;const count=v.getUint32(at+12);if(16+count*wide>n)return false;tables++;
    for(let i=0;i<count;i++){
     const o=at+16+i*wide,value=wide===8?Number(v.getBigUint64(o)):v.getUint32(o);
     if(value<from||value>=to)return false;
     if(wide===8)v.setBigUint64(o,BigInt(value+by));else v.setUint32(o,value+by);
    }
   }
   at+=n;
  }
  return true;
 };
 return walk(8,moov.length)&&tables>0;
}
// Reads only the box headers. A network failure throws, so one song never mixes both layouts.
async function readLayout(token,file){
 const size=Number(file.file_size);let at=0,sound=-1;
 for(let i=0;i<16&&at+16<=size;i++){
  const b=new Uint8Array(await(await filePart(token,file,at,at+15)).arrayBuffer()),v=new DataView(b.buffer);
  let n=v.getUint32(0);const type=String.fromCharCode(...b.subarray(4,8));
  if(i===0&&type!=='ftyp')return null;
  if(n===1)n=Number(v.getBigUint64(8));
  if(n<8||at+n>size)return null;
  if(type==='moof')return null;
  if(type==='mdat'&&sound<0)sound=at;
  if(type==='moov'){
   if(sound<0||n>1024*1024)return null;
   const moov=new Uint8Array(await(await filePart(token,file,at,at+n-1)).arrayBuffer());
   return shiftIndex(moov,sound,at,n)?{sound,at,moov}:null;
  }
  at+=n;
 }
 return null;
}
async function streamLayout(token,file,mime){
 if(mime!=='audio/mp4')return null;
 const known=layouts.get(file.file_path);if(known)return known.layout;
 const layout=await readLayout(token,file);
 layouts.set(file.file_path,{layout});while(layouts.size>30)layouts.delete(layouts.keys().next().value);
 return layout;
}
// Body for bytes start..end of the rearranged file: beginning, index, sound, and whatever followed the index.
async function movedBody(token,file,{sound,at,moov},start,end){
 const n=moov.length,size=Number(file.file_size),parts=[];
 for(const [from,to,source] of [[0,sound,0],[sound,sound+n,null],[sound+n,at+n,sound],[at+n,size,at+n]]){
  const a=Math.max(start,from),b=Math.min(end+1,to);if(a>=b)continue;
  parts.push(source===null?{bytes:moov.subarray(a-from,b-from)}:{from:source+a-from,to:source+b-from-1});
 }
 if(parts.length===1)return parts[0].bytes||(await filePart(token,file,parts[0].from,parts[0].to)).body;
 const first=parts[0].bytes?null:await filePart(token,file,parts[0].from,parts[0].to);
 const {readable,writable}=new FixedLengthStream(end-start+1);
 (async()=>{
  try{
   for(const part of parts){
    if(part.bytes){const w=writable.getWriter();await w.write(part.bytes);w.releaseLock();}
    else await(part===parts[0]?first:await filePart(token,file,part.from,part.to)).body.pipeTo(writable,{preventClose:true});
   }
   await writable.close();
  }catch(e){await writable.abort(e).catch(()=>{});}
 })();
 return readable;
}
// Tidy names. Only clear mistakes are fixed: what is not certain stays as it came.
const bare=x=>String(x||'').normalize('NFKC').toLowerCase().replace(/ё/g,'е').replace(/[^\p{L}\p{N}]+/gu,'');
const plain=x=>bare(String(x||'').replace(/\s*[([].*$/,''));
const noArtist=x=>!bare(x)||/^(telegram|unknown( artist)?|неизвестн(ый|ен)( исполнитель)?|various artists|<unknown>)$/i.test(x.trim());
const firstArtist=x=>String(x||'').split(/\s*[,;&]\s*|\s+(?:feat|ft|x)\.?\s+/i)[0];
function tidyText(x){
 let s=String(x||'').replace(/\s+/g,' ').trim();
 const file=/\.(mp3|m4a|mp4|aac|ogg|oga|opus|flac|wav|webm)$/i.test(s);if(file)s=s.replace(/\.[a-z0-9]+$/i,'');
 if(!s.includes(' ')&&s.includes('_')||/_-_/.test(s))s=s.replace(/_+/g,' ').trim();
 // The number of a track, only in a file name: "01. Song", "07 - Song". "7 Years" and "99 Problems" stay.
 if(file)s=s.replace(/^\d{1,3}\s*(?:[.)]|\s-)\s*(?=\S)/,'');
 // Advertising of sites and marks of a video, only in brackets or at the very end.
 s=s.replace(/\s*[([]\s*(?:https?:\/\/|www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:ru|com|net|org|me|fm|cc|info|pro|club|su|ua|by|kz|biz|online|top|vip|xyz)(?:\/\S*)?\s*[)\]]/gi,'')
  .replace(/\s*[([]\s*(?:official\s+)?(?:music\s+|lyrics?\s+)?(?:video|audio|clip|visuali[sz]er|lyrics?)(?:\s+(?:video|hd|hq|4k))?\s*[)\]]/gi,'').replace(/\s*[([]\s*(?:премьера(?:\s+(?:клипа|песни|трека))?(?:,?\s*\d{4})?|официальн\S+\s+(?:клип|видео|аудио))\s*[)\]]/gi,'')
  .replace(/(\s*[([][^()[\]]+[)\]])(?:\1)+/gi,'$1').replace(/\s+/g,' ').trim();
 return s;
}
// "Artist - Song" next to the same artist repeats the name; without an artist it gives the name.
function tidyName(title,artist){
 let t=tidyText(title)||title,a=noArtist(artist)?'':tidyText(artist.replace(/\s+-\s+Topic$/,''))||artist;
 const parts=t.split(/\s+[-–—]\s+/);
 if(parts.length>1){
  const rest=t.slice(parts[0].length).replace(/^\s+[-–—]\s+/,''),last=parts[parts.length-1];
  if(!a){a=parts[0];t=rest;}
  else if([bare(a),bare(firstArtist(a))].includes(bare(parts[0]))&&bare(rest))t=rest;
  else if(bare(a)===bare(last)&&parts.length===2)t=parts[0];
 }
 return {title:t.slice(0,200),artist:a.slice(0,200)};
}
// "АКА-47-Ноггано-Гуф": three or more names glued with hyphens. They are parted only if the catalogue knows
// every one of them as an artist and does not know the whole. A well-known artist may be written with one letter
// wrong ("АКА-47" is "АК-47"): the name is then taken from the catalogue. "Jay-Z" has two parts and stays.
function oneOff(a,b){
 if(a.length<b.length)[a,b]=[b,a];if(a.length-b.length>1||b.length<4)return false;
 let i=0;while(i<b.length&&a[i]===b[i])i++;return a.slice(i+1)===b.slice(a.length===b.length?i+1:i);
}
async function partArtists(name){
 if(/[,;&]|\s(?:feat|ft)\.?\s/i.test(name))return name;
 const parts=[];for(const p of name.split('-').map(x=>x.trim()))if(/^\d+$/.test(p)&&parts.length)parts[parts.length-1]+='-'+p;else parts.push(p);
 if(parts.length<3||parts.length>6||parts.some(p=>bare(p).length<2))return name;
 const known=async x=>{
  const url=new URL('https://api.deezer.com/search/artist');url.searchParams.set('q',x);url.searchParams.set('limit','25');
  const found=await fetch(url,{headers:{Accept:'application/json'},signal:AbortSignal.timeout(4000)}).then(r=>r.ok?r.json():null).catch(()=>null);
  if(!Array.isArray(found?.data))return null;
  if(found.data.some(a=>bare(a.name)===bare(x)))return x;
  const near=found.data[0];return near?.nb_fan>=5000&&oneOff(bare(near.name),bare(x))?near.name:'';
 };
 const [whole,...each]=await Promise.all([name,...parts].map(known));
 return whole===''&&each.every(Boolean)?each.join(', '):name;
}
// The music catalogues tell when title and artist have changed places. Deezer is asked first, Apple only about
// songs Deezer does not know: Apple allows few requests a minute. No answer: null.
async function deezerSongs(q){
 const url=new URL('https://api.deezer.com/search');url.searchParams.set('q',q);url.searchParams.set('limit','25');
 const found=await fetch(url,{headers:{Accept:'application/json'},signal:AbortSignal.timeout(4000)}).then(r=>r.ok?r.json():null).catch(()=>null);
 return Array.isArray(found?.data)?found.data.map(x=>({title:x.title,artist:x.artist?.name})):null;
}
async function appleSongs(q){
 const url=new URL('https://itunes.apple.com/search');url.search=new URLSearchParams({term:q,entity:'song',limit:'25',country:/[А-Яа-яЁё]/.test(q)?'RU':'US'}).toString();
 const found=await fetch(url,{headers:{Accept:'application/json'},signal:AbortSignal.timeout(4000)}).then(r=>r.ok?r.json():null).catch(()=>null);
 return Array.isArray(found?.results)?found.results.map(x=>({title:x.trackName,artist:x.artistName})):null;
}
async function checkedName(title,artist){
 const name=tidyName(title,artist);if(!name.artist)return name;
 const q=(firstArtist(name.artist)+' '+name.title.replace(/\s*[([].*$/,'')).slice(0,180);
 // true: the name is right, false: title and artist have changed places, null: the catalogue does not know the song.
 const right=songs=>{
  const has=(t,a)=>!!plain(t)&&!!bare(a)&&songs.some(x=>plain(x.title)===plain(t)&&bare(x.artist)===bare(a));
  return has(name.title,firstArtist(name.artist))||has(name.title,name.artist)?true:has(name.artist,name.title)?false:null;
 };
 const deezer=await deezerSongs(q);let verdict=deezer&&right(deezer);
 if(verdict===null){const apple=await appleSongs(q);if(apple)verdict=right(apple);}
 if(verdict===null&&!deezer)return null;
 return verdict===false?{title:name.artist,artist:name.title}:{title:name.title,artist:await partArtists(name.artist)};
}
let schemaReady=false;
// Schema check runs once per isolate, not on every request. Only the result is remembered (see streamMetaCache).
async function setup(db){
 if(schemaReady)return;
 await db.exec("CREATE TABLE IF NOT EXISTS tracks (owner TEXT NOT NULL, id TEXT NOT NULL, file_id TEXT NOT NULL, title TEXT NOT NULL, artist TEXT NOT NULL, PRIMARY KEY(owner,id));");
 const hasCover=async()=>(await db.prepare('PRAGMA table_info(tracks)').all()).results.some(c=>c.name==='cover_id');
 if(!await hasCover()){try{await db.exec('ALTER TABLE tracks ADD COLUMN cover_id TEXT');}catch(e){if(!await hasCover())throw e;}}
 // old_name: NULL – the name was not checked yet, '' – checked and left as it was, otherwise what it was before the bot changed it.
 // When the song came to the library, in seconds. Songs saved before 2.01.2027 have no date.
 const hasAdded=async()=>(await db.prepare('PRAGMA table_info(tracks)').all()).results.some(c=>c.name==='added');
 if(!await hasAdded()){try{await db.exec('ALTER TABLE tracks ADD COLUMN added INTEGER');}catch(e){if(!await hasAdded())throw e;}}
 const hasOld=async()=>(await db.prepare('PRAGMA table_info(tracks)').all()).results.some(c=>c.name==='old_name');
 if(!await hasOld()){try{await db.exec('ALTER TABLE tracks ADD COLUMN old_name TEXT');}catch(e){if(!await hasOld())throw e;}}
 // One row per invitation; id is the person who used it. A person with a row here has access.
 await db.exec('CREATE TABLE IF NOT EXISTS guests (code TEXT PRIMARY KEY, made INTEGER NOT NULL, id TEXT, name TEXT);');
 // Requests for access: one row per person, state is 'wait' or 'no'.
 await db.exec("CREATE TABLE IF NOT EXISTS asks (id TEXT PRIMARY KEY, name TEXT NOT NULL, nick TEXT, at INTEGER NOT NULL, state TEXT NOT NULL);");
 // Support: which person a message in this chat is about, and who is writing to support right now.
 await db.exec('CREATE TABLE IF NOT EXISTS support (chat TEXT NOT NULL, id INTEGER NOT NULL, person TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(chat,id));');
 await db.exec('CREATE TABLE IF NOT EXISTS talks (id TEXT PRIMARY KEY, until INTEGER NOT NULL, album TEXT);');
 // Messages of every chat, so that /clean touches only the chat it was sent from.
 // What the speech model heard in a song: [[word,start,end],…]. NULL while it listens.
 await db.exec('CREATE TABLE IF NOT EXISTS hearings (owner TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, words TEXT, PRIMARY KEY(owner,id));');
 await db.exec('CREATE TABLE IF NOT EXISTS chat_log (owner TEXT NOT NULL, id INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(owner,id));');
 schemaReady=true;
}
// Lyrics come from LRCLIB, an open database without keys. Only the name of the song leaves the server.
const songKey=x=>String(x||'').normalize('NFKC').toLowerCase().replace(/ё/g,'е').replace(/['’`]/g,'').replace(/[^\p{L}\p{N}]+/gu,' ').trim().split(' ').filter(w=>!['и','and','the'].includes(w)).join('');
const noBrackets=x=>String(x||'').replace(/\s*[([].*$/,'').trim()||String(x||'').trim();
const titleKeys=x=>[noBrackets(x),noBrackets(x).split(/\s+[-–—]\s+/)[0]].map(songKey).filter(Boolean);
// «Король и Шут» is one name, but «Баста и Гуф» in the database are two, so only the names found there are split at «и».
const artistKeys=(x,apart)=>[noBrackets(x),...String(x||'').replace(/[()[\]]/g,',').split(apart?/\s*[,;&/]\s*|\s+(?:feat|ft|x|и)\.?\s+/i:/\s*[,;&/]\s*|\s+(?:feat|ft|x)\.?\s+/i)].map(songKey).filter(Boolean);
function timedLines(lrc){
 const shift=(Number(/^\[offset:\s*([+-]?\d+)\]/im.exec(lrc)?.[1])||0)/1000,found=[];
 for(const row of String(lrc||'').slice(0,40000).split(/\r?\n/)){
  const tags=/^(?:\s*\[\d+:\d+(?:[.:]\d+)?\])+/.exec(row)?.[0];if(!tags)continue;
  const text=row.slice(tags.length).replace(/<\d+:\d+(?:[.:]\d+)?>/g,'').replace(/\s+/g,' ').trim();
  for(const m of tags.matchAll(/\[(\d+):(\d+)(?:[.:](\d+))?\]/g))found.push([Math.max(0,Math.round((m[1]*60+Number(m[2])+Number('0.'+(m[3]||0))-shift)*100)/100),text]);
 }
 found.sort((a,b)=>a[0]-b[0]);
 // An empty line is a pause in the singing. A short one is left out, so that the last words stay lit.
 return found.filter(([at,text],i)=>text||i+1<found.length&&found[i+1][0]-at>=5);
}
// Lines follow the music only when the found version is as long as the song: a remix or a live version would run away from them.
const SAME_LENGTH=3;
// People attach the same timing to recordings of other lengths, and then the lines hurry or lag, or run over an intro
// without a voice. So equal timings are put together, and the oldest record of them (the ids grow) tells the length
// that the timing was made for. When none was made for this length, the text is shown without following the music.
function bestTiming(timed,seconds){
 const groups=[],middle=a=>[...a].sort((x,y)=>x-y)[a.length>>1];
 for(const x of new Map(timed.map(x=>[x.id,x])).values()){
  const length=Number(x.duration)||0,lines=timedLines(x.syncedLyrics),sung=lines.filter(l=>l[1]);if(!length||sung.length<3)continue;
  // The first time of every line that is sung: two timings are equal when these differ by less than 0.7 s as a rule.
  const first=new Map();for(const [at,text] of sung){const k=songKey(text);if(k&&!first.has(k))first.set(k,at);}
  let late=0;const same=groups.find(g=>{const d=[...first].filter(([k])=>g.first.has(k)).map(([k,at])=>at-g.first.get(k));if(d.length<Math.min(5,first.size)||middle(d.map(Math.abs))>=.7)return false;late=middle(d);return true;});
  if(same)same.all.push({id:x.id,length,lines,late});else groups.push({first,all:[{id:x.id,length,lines,late:0}]});
 }
 const fit=groups.map(g=>{
  // Inside a group the most usual timing is taken, neither the earliest nor the latest.
  const usual=middle(g.all.map(x=>x.late)),off=x=>Math.abs(x.late-usual);
  return {away:Math.round(Math.abs(g.all.reduce((a,b)=>b.id<a.id?b:a).length-seconds)),near:g.all.filter(x=>Math.abs(x.length-seconds)<=SAME_LENGTH).length,lines:g.all.reduce((a,b)=>off(b)<off(a)?b:a).lines};
 }).filter(g=>g.away<=SAME_LENGTH+1);
 return fit.sort((a,b)=>a.away-b.away||b.near-a.near)[0]?.lines||null;
}
// The free daily allowance of Workers AI is about 50 songs for everybody together.
const HEAR_DAY=40,HEAR_GUEST=10;
async function listen(env,fileId,language){
 const file=await tg(env.BOT_TOKEN,'getFile',{file_id:fileId}),path=file.file_path;if(!path||path.split('/').includes('..'))throw Error('file');
 const r=await fetch('https://api.telegram.org/file/bot'+env.BOT_TOKEN+'/'+path);if(!r.ok)throw Error('file');
 // Without the previous text the model does not fall into endless repeats; the language is known from the lyrics.
 const out=await env.AI.run('@cf/openai/whisper-large-v3-turbo',{audio:new Uint8Array(await r.arrayBuffer()).toBase64(),condition_on_previous_text:false,...(language?{language}:{})});
 return (out?.segments||[]).flatMap(x=>x.words||[]).slice(0,3000).map(w=>[String(w.word||'').trim().slice(0,40),Math.round(w.start*100)/100,Math.round(w.end*100)/100]).filter(w=>w[0]&&w[1]>=0&&w[2]>=w[1]);
}
async function findLyrics(title,artist,seconds){
 const name=noBrackets(title).slice(0,150),who=firstArtist(artist).slice(0,100),ask=params=>{
  const url=new URL('https://lrclib.net/api/search');for(const [k,v] of Object.entries(params))url.searchParams.set(k,v);
  return fetch(url,{headers:{Accept:'application/json','User-Agent':'music-player/1.0'},signal:AbortSignal.timeout(12000)}).then(r=>r.ok?r.json():null).then(x=>Array.isArray(x)?x:null).catch(()=>null);
 };
 const short=name.split(/\s+[-–—]\s+/)[0],answers=await Promise.all([ask({track_name:short,artist_name:who}),ask({q:who+' '+short}),ask({track_name:short})]);
 const titles=titleKeys(title),artists=artistKeys(artist,false),far=x=>Math.abs((Number(x.duration)||0)-seconds);
 const songs=answers.flatMap(x=>x||[]).filter(x=>x&&titleKeys(x.trackName).some(k=>titles.includes(k))&&artistKeys(x.artistName,true).some(k=>artists.includes(k))).sort((a,b)=>far(a)-far(b));
 const timed=songs.filter(x=>x.syncedLyrics);
 if(seconds){const lines=bestTiming(timed,seconds);if(lines)return {kind:'timed',lines};}
 for(const x of songs){const text=String(x.plainLyrics||timedLines(x.syncedLyrics).map(l=>l[1]).join('\n')).slice(0,20000).trim();if(text)return {kind:'plain',text,...(timed.length?{otherLength:true,guide:timedLines(timed[0].syncedLyrics)}:{})};}
 if(songs.some(x=>x.instrumental))return {kind:'instrumental'};
 return answers.includes(null)?null:{kind:'none'};
}
const now=()=>Math.floor(Date.now()/1000);
const PLAYER='https://vibe-music-online.github.io/VIBE/telegram.html?v=seek29';
// The button under a saved song just opens the player. from=chat lets an older window under the chat close itself.
const savedButton={inline_keyboard:[[{text:'VIBE',web_app:{url:PLAYER+'&from=chat'}}]]};
const openButton={inline_keyboard:[[{text:'🎵 Открыть VIBE',web_app:{url:PLAYER}}]]};
const guestButtons={inline_keyboard:[...openButton.inline_keyboard,[{text:'💬 Поддержка',callback_data:'help'}]]};
const INVITE_DAYS=7;
// The owner never waits for the database here. Others are remembered for a minute, so removing a person works almost at once.
const guestSeen=new Map();
async function allowed(env,id){
 if(id===env.OWNER_ID)return true;
 if(guestSeen.get(id)>Date.now())return true;
 const read=()=>env.DB.prepare('SELECT 1 AS ok FROM guests WHERE id=?').bind(id).first();
 let row;try{row=await read();}catch(e){await setup(env.DB);row=await read();}
 if(!row){guestSeen.delete(id);return false;}
 guestSeen.set(id,Date.now()+60*1000);while(guestSeen.size>500)guestSeen.delete(guestSeen.keys().next().value);
 return true;
}
// One link lets in one person. The single UPDATE decides who was first.
const personName=person=>[person.first_name,person.last_name].filter(Boolean).join(' ').replace(/[\s/]+/g,' ').trim().slice(0,60)||'Без имени';
async function useInvite(env,code,person){
 const name=personName(person);
 const used=await env.DB.prepare('UPDATE guests SET id=?,name=? WHERE code=? AND id IS NULL AND made>?').bind(String(person.id),name,code,now()-INVITE_DAYS*86400).run();
 if(!used.meta.changes)return null;
 await env.DB.prepare('DELETE FROM asks WHERE id=?').bind(String(person.id)).run();
 return name;
}
async function chatMenu(env,id,button=true){
 const commands=[{command:'start',description:'🎵 Открыть VIBE'},{command:'clean',description:'🧹 Очистить чат'}];
 if(id===env.OWNER_ID)commands.push({command:'invite',description:'👋 Пригласить друга'},{command:'friends',description:'👥 Кто пользуется'});
 else commands.push({command:'support',description:'💬 Поддержка'});
 try{
  await tg(env.BOT_TOKEN,'setMyCommands',{commands,scope:{type:'chat',chat_id:Number(id)}});
  if(button)await tg(env.BOT_TOKEN,'setChatMenuButton',{chat_id:Number(id),menu_button:{type:'commands'}});
 }catch(e){console.log('menu',e.message);}
}
// Writing the log must never stop a song from being saved.
async function logMessage(env,chat,id,at=now()){try{await env.DB.prepare('INSERT OR IGNORE INTO chat_log(owner,id,at) VALUES(?,?,?)').bind(String(chat),id,at).run();}catch(e){console.log('log',e.message);}}
async function say(env,chat,text,more){const sent=await tg(env.BOT_TOKEN,'sendMessage',{chat_id:chat,text,...more});await logMessage(env,chat,sent.message_id);return sent.message_id;}
async function welcome(env,id){
 await chatMenu(env,id);
 await say(env,Number(id),'Привет! Добро пожаловать в VIBE Music 🎧\n\nПересылай сюда песни из Telegram, и они появятся в твоём плеере. Он открывается кнопкой ниже.\n\nБиблиотека у тебя своя: другие пользователи её не видят. Список твоих песен хранится на сервере бота.\n\nЕсли что-то не получается, нажми «Поддержка».',{reply_markup:guestButtons});
}
// Support: a guest's message goes to the owner through the bot, and the owner's reply to it goes back.
// Neither side sees the other's chat; `support` remembers the person behind each message.
const TALK_MINUTES=30,SUPPORT_A_DAY=30;
const replyButton={inline_keyboard:[[{text:'💬 Написать ещё',callback_data:'help'}]]};
async function aboutPerson(env,chat,id,person){await env.DB.prepare('INSERT OR REPLACE INTO support(chat,id,person,at) VALUES(?,?,?,?)').bind(String(chat),id,person,now()).run();}
async function askQuestion(env,id){
 await env.DB.prepare('INSERT INTO talks(id,until) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET until=excluded.until,album=NULL').bind(id,now()+TALK_MINUTES*60).run();
 const sent=await say(env,Number(id),'💬 Напиши одним сообщением, что случилось. Можно приложить скриншот.\n\nЯ передам это владельцу VIBE вместе с твоим именем и ником, а ответ придёт сюда.',{reply_markup:{force_reply:true,input_field_placeholder:'Что случилось?'}});
 await aboutPerson(env,id,sent,id);
}
// Text goes under its heading; anything else (a screenshot, a voice message) is copied after it.
async function pass(env,m,to,heading,ending,person,more){
 const short=m.text&&m.text.length<=3500,quiet={link_preview_options:{is_disabled:true}};
 const head=await say(env,to,heading+(short?'\n\n'+m.text:'')+(ending?'\n\n'+ending:''),short?{...quiet,...more}:quiet);
 await aboutPerson(env,to,head,person);
 if(short)return;
 const copy=(await tg(env.BOT_TOKEN,'copyMessage',{chat_id:to,from_chat_id:m.chat.id,message_id:m.message_id,...more})).message_id;
 await logMessage(env,to,copy);await aboutPerson(env,to,copy,person);
}
// Returns true if the message belonged to support.
async function support(env,m,owner,isOwner){
 const reply=m.reply_to_message?.message_id;
 if(m.text?.startsWith('/')||isOwner&&!reply)return false;
 const about=reply?await env.DB.prepare('SELECT person FROM support WHERE chat=? AND id=?').bind(owner,reply).first():null;
 if(isOwner){
  if(!about)return false;
  const name=(await env.DB.prepare('SELECT name FROM guests WHERE id=?').bind(about.person).first())?.name||'этот человек';
  const sent=await pass(env,m,Number(about.person),'💬 Ответ поддержки VIBE','',about.person,{reply_markup:replyButton}).then(()=>true,()=>false);
  await say(env,m.chat.id,sent?'✓ Ответ отправлен: '+name:'Ответ не доставлен: '+name+'. Возможно, бот у него остановлен.').catch(()=>{});
  return true;
 }
 // A song is always a song, even in the middle of a question.
 if(m.audio||m.document?.mime_type?.startsWith('audio/'))return false;
 let more=false;
 if(!about){
  if(reply)return false;
  const talk=await env.DB.prepare('SELECT until,album FROM talks WHERE id=?').bind(owner).first();
  more=!!m.media_group_id&&talk?.album===m.media_group_id;
  if(!more&&!(talk?.until>now()))return false;
 }
 const today=await env.DB.prepare('SELECT COUNT(*) AS n FROM support WHERE chat=? AND person=? AND at>?').bind(env.OWNER_ID,owner,now()-86400).first();
 if(today.n>=SUPPORT_A_DAY){if(!more)await say(env,m.chat.id,'Сегодня сообщений уже много. Напиши, пожалуйста, завтра.').catch(()=>{});return true;}
 // The other pictures of an album come as separate messages.
 await env.DB.prepare('INSERT INTO talks(id,until,album) VALUES(?,0,?) ON CONFLICT(id) DO UPDATE SET until=0,album=excluded.album').bind(owner,m.media_group_id||null).run();
 await env.DB.prepare('DELETE FROM support WHERE at<?').bind(now()-60*86400).run();
 const sent=await pass(env,m,Number(env.OWNER_ID),'💬 Сообщение в поддержку\n\nОт: '+personName(m.from)+(m.from.username?' (@'+m.from.username+')':''),'↩️ Чтобы ответить, смахни это сообщение влево и напиши ответ.',owner).then(()=>true,()=>false);
 if(!more)await say(env,m.chat.id,sent?'Сообщение отправлено ✅ Ответ придёт сюда.':'Не получилось отправить сообщение. Попробуй ещё раз позже.',sent?{}:{reply_markup:replyButton}).catch(()=>{});
 return true;
}
// A stranger may ask for access with a button; only the owner decides. One request a week from a person, ASKS_A_DAY from everybody.
const ASK_DAYS=7,ASKS_A_DAY=30;
const askButton={inline_keyboard:[[{text:'🙋 Попросить доступ',callback_data:'ask'}]]};
const askCard=(env,x)=>say(env,Number(env.OWNER_ID),'🙋 Просит доступ к VIBE\n\nИмя: '+x.name+(x.nick?'\nНик: @'+x.nick:'\nНика нет'),{link_preview_options:{is_disabled:true},reply_markup:{inline_keyboard:[[{text:'✅ Пустить',callback_data:'yes_'+x.id},{text:'✖️ Отказать',callback_data:'no_'+x.id}]]}});
async function pressed(env,q){
 const id=String(q.from.id),data=q.data||'';
 const answer=(text,alert=false)=>tg(env.BOT_TOKEN,'answerCallbackQuery',{callback_query_id:q.id,text,show_alert:alert}).catch(()=>{});
 const rewrite=(text,more)=>tg(env.BOT_TOKEN,'editMessageText',{chat_id:q.message.chat.id,message_id:q.message.message_id,text,...more}).catch(()=>{});
 if(data==='ask'){
  if(await allowed(env,id)){await rewrite('У тебя уже есть доступ 🎧',{reply_markup:guestButtons});return answer('У тебя уже есть доступ');}
  const today=await env.DB.prepare('SELECT COUNT(*) AS n FROM asks WHERE at>?').bind(now()-86400).first();
  if(today.n>=ASKS_A_DAY)return answer('Сегодня слишком много запросов. Попробуй завтра.',true);
  const x={id,name:personName(q.from),nick:q.from.username||null};
  const added=await env.DB.prepare("INSERT INTO asks(id,name,nick,at,state) VALUES(?,?,?,?,'wait') ON CONFLICT(id) DO UPDATE SET name=excluded.name,nick=excluded.nick,at=excluded.at,state='wait' WHERE asks.at<?").bind(id,x.name,x.nick,now(),now()-ASK_DAYS*86400).run();
  if(added.meta.changes>0){
   try{await askCard(env,x);}
   catch(e){await env.DB.prepare('DELETE FROM asks WHERE id=?').bind(id).run();return answer('Не получилось отправить запрос. Попробуй ещё раз позже.',true);}
  }
  await rewrite('Запрос отправлен ✅\n\nЕсли владелец откроет доступ, бот напишет тебе сюда.');
  return answer(added.meta.changes>0?'Запрос отправлен':'Запрос уже отправлен');
 }
 if(data==='help'){
  if(id===env.OWNER_ID||!await allowed(env,id))return answer('Поддержка доступна тем, кто пользуется VIBE.',true);
  await askQuestion(env,id);return answer('');
 }
 const choice=/^(yes|no)_(\d+)$/.exec(data);
 if(!choice||id!==env.OWNER_ID)return answer('');
 const who=choice[2],x=await env.DB.prepare('SELECT name,state FROM asks WHERE id=?').bind(who).first();
 if(await allowed(env,who)){await rewrite('✅ '+(x?.name||'Этот человек')+' уже пользуется VIBE. Список: /friends');return answer('Доступ уже открыт');}
 if(x?.state!=='wait'){await rewrite('Этот запрос уже закрыт. Пригласить человека: /invite');return answer('Запрос уже закрыт');}
 if(choice[1]==='no'){
  await env.DB.prepare("UPDATE asks SET state='no' WHERE id=?").bind(who).run();
  await rewrite('✖️ Отказано: '+x.name+'\n\nЕсли передумаешь, отправь ссылку: /invite');return answer('Отказано');
 }
 // Both changes happen together, so a second press cannot add the same person twice.
 const code=[...crypto.getRandomValues(new Uint8Array(16))].map(n=>n.toString(16).padStart(2,'0')).join('');
 const [added]=await env.DB.batch([
  env.DB.prepare("INSERT INTO guests(code,made,id,name) SELECT ?,?,id,name FROM asks WHERE id=? AND state='wait' AND NOT EXISTS(SELECT 1 FROM guests WHERE id=?)").bind(code,now(),who,who),
  env.DB.prepare('DELETE FROM asks WHERE id=?').bind(who)]);
 if(!added.meta.changes)return answer('Запрос уже закрыт');
 const told=await welcome(env,who).then(()=>true,()=>false);
 await rewrite('✅ '+x.name+' теперь пользуется VIBE. Список: /friends'+(told?'':'\n\nНаписать этому человеку бот не смог: возможно, он остановил бота.'));
 return answer('Доступ открыт');
}
// /clean: logged messages of this chat for the last 48 hours except the songs of the library. Telegram does not let bots delete older ones.
// Message numbers are shared by all chats of a bot, so never delete a number that is not in the log of this chat.
async function cleanChat(env,chat,owner,last){
 const songs=new Set((await env.DB.prepare('SELECT id FROM tracks WHERE owner=?').bind(owner).all()).results.map(x=>String(x.id)));
 const logged=(await env.DB.prepare('SELECT id FROM chat_log WHERE owner=? AND id<? AND at>? ORDER BY id DESC LIMIT 2000').bind(owner,last,now()-48*3600).all()).results.map(x=>x.id);
 const ids=[last,...logged].filter(id=>!songs.has(String(id)));
 const queue=[];for(let i=0;i<ids.length;i+=100)queue.push(ids.slice(i,i+100));
 let calls=0,refused=0,done=false;
 while(queue.length&&calls<36&&refused<3){
  const part=queue.shift();calls++;
  try{await tg(env.BOT_TOKEN,'deleteMessages',{chat_id:chat,message_ids:part});refused=0;done=true;}
  catch(e){if(part.length>6){const half=Math.ceil(part.length/2);queue.unshift(part.slice(0,half),part.slice(half));}else refused++;}
 }
 await env.DB.prepare('DELETE FROM chat_log WHERE at<?').bind(now()-48*3600).run();
 return done;
}
// Remember which Telegram file a track uses, so playback skips a database read per range.
const trackFiles=new Map();
function rememberTrack(owner,id,fileId){trackFiles.set(owner+':'+id,{fileId,until:Date.now()+15*60*1000});while(trackFiles.size>200)trackFiles.delete(trackFiles.keys().next().value);}
// SoundCloud through its official API. The key belongs to the application, so listeners sign in nowhere.
// Songs are only found and played from there: SoundCloud does not allow keeping their sound, so there is nothing to download here.
const SOUND_API='https://api.soundcloud.com',soundHost=h=>/(^|\.)(sndcdn\.com|soundcloud\.cloud|soundcloud\.com)$/.test(h);
// One pass lives an hour and SoundCloud gives out few of them, so it is shared by all copies of the server (KV).
let soundPass=null;
async function soundToken(env,fresh=false){
 const alive=x=>x&&typeof x.value==='string'&&x.until>Date.now()+60000;
 if(!fresh){
  if(alive(soundPass))return soundPass.value;
  const kept=await env.BACKUP?.get('sound:pass','json').catch(()=>null);if(alive(kept)){soundPass=kept;return kept.value;}
 }
 const id=String(env.SOUNDCLOUD_CLIENT_ID||'').trim(),secret=String(env.SOUNDCLOUD_CLIENT_SECRET||'').trim();if(!id||!secret)throw Error('sound off');
 const r=await fetch('https://secure.soundcloud.com/oauth/token',{method:'POST',headers:{Authorization:'Basic '+btoa(id+':'+secret),'Content-Type':'application/x-www-form-urlencoded',Accept:'application/json; charset=utf-8'},body:'grant_type=client_credentials',signal:AbortSignal.timeout(8000)});
 const d=r.ok?await r.json():null;if(!d?.access_token){console.error('soundcloud pass',r.status);throw Error('sound');}
 const seconds=Number(d.expires_in)||3600;soundPass={value:d.access_token,until:Date.now()+seconds*1000};
 await env.BACKUP?.put('sound:pass',JSON.stringify(soundPass),{expirationTtl:Math.max(60,seconds)}).catch(()=>{});
 return soundPass.value;
}
async function soundGet(env,url,more={}){
 const ask=async fresh=>fetch(url,{...more,headers:{Authorization:'OAuth '+await soundToken(env,fresh),Accept:'application/json; charset=utf-8'},signal:AbortSignal.timeout(8000)});
 const r=await ask(false);if(r.status!==401)return r;
 await r.body?.cancel();return ask(true);
}
// Only the songs that play to the end: «preview» is half a minute, «blocked» is closed by the owner of the rights.
async function soundSearch(env,words){
 const key='sound:'+words.toLowerCase(),known=cached(key);if(known)return known;
 const url=new URL(SOUND_API+'/tracks');url.search=new URLSearchParams({q:words,access:'playable',limit:'30'}).toString();
 const r=await soundGet(env,url);if(!r.ok){await r.body?.cancel();throw Error(r.status===429?'sound busy':'sound');}
 const d=await r.json(),found=Array.isArray(d)?d:d?.collection;if(!Array.isArray(found))throw Error('sound');
 const https=x=>{try{const u=new URL(x);return u.protocol==='https:'&&soundHost(u.hostname)?u.href:'';}catch(e){return '';}};
 return keep(key,found.filter(t=>t&&t.access==='playable'&&t.streamable!==false&&/^\d{1,20}$/.test(String(t.id))&&t.title).slice(0,15).map(t=>{
  const by=String(t.user?.username||'').trim().slice(0,200);
  return {id:'sc'+t.id,...soundName(String(t.title).trim().slice(0,200),String(t.metadata_artist||'').trim().slice(0,200)||by,by),by,seconds:Math.round((Number(t.duration)||0)/1000),art:https(t.artwork_url||t.user?.avatar_url),link:https(t.permalink_url)};
 }));
}
// «Artist - Song» uploaded by someone else is parted, so that the song and not the artist is seen in a narrow row. «by» keeps who uploaded it.
function soundName(title,artist,by){
 const t=tidyText(title)||title,m=/^(.{1,100}?)\s+[-–—]\s+(.+)$/.exec(t);if(!m||!bare(m[1])||!bare(m[2]))return {title:t,artist};
 return bare(by)&&plain(m[2])===bare(by)?{title:m[1]+m[2].replace(/^[^([]*/,' ').trimEnd(),artist:by}:{title:m[2],artist:m[1]};
}
// SoundCloud closes the originals of most foreign hits to other players. Their right names and covers come from the catalogue of Deezer:
// the player shows them and looks for the song itself in Telegram.
async function originals(words){
 const key='originals:'+words.toLowerCase(),known=cached(key);if(known)return known;
 const url=new URL('https://api.deezer.com/search');url.searchParams.set('q',words);url.searchParams.set('limit','25');
 const r=await fetch(url,{headers:{Accept:'application/json'},signal:AbortSignal.timeout(4000)}),d=r.ok?await r.json():null;if(!Array.isArray(d?.data))throw Error('catalogue');
 const seen=new Set(),out=[];
 for(const x of d.data){
  const title=String(x.title||'').slice(0,200),artist=String(x.artist?.name||'').slice(0,200),same=plain(title)+'|'+bare(artist);if(!plain(title)||!bare(artist)||seen.has(same))continue;
  seen.add(same);const art=x.album?.cover_medium||'';out.push({title,artist,seconds:Number(x.duration)||0,art:/^https:\/\/[^/]+\.dzcdn\.net\//.test(art)?art:''});
 }
 return keep(key,out);
}
// The same originals in SoundCloud itself. They are closed to other players, but where the owner of the rights lets everyone embed the song,
// its own little player (the widget) plays it. «preview» is half a minute there too, so it is left out.
async function soundOfficial(env,words){
 const key='official:'+words.toLowerCase(),known=cached(key);if(known)return known;
 const url=new URL(SOUND_API+'/tracks');url.search=new URLSearchParams({q:words,access:'blocked',limit:'100'}).toString();
 const r=await soundGet(env,url);if(!r.ok){await r.body?.cancel();throw Error(r.status===429?'sound busy':'sound');}
 const d=await r.json(),found=Array.isArray(d)?d:d?.collection;if(!Array.isArray(found))throw Error('sound');
 return keep(key,found.filter(t=>t&&t.access==='blocked'&&t.embeddable_by==='all'&&/^\d{1,20}$/.test(String(t.id))&&t.title)
  .map(t=>({id:String(t.id),title:String(t.title),artist:String(t.metadata_artist||t.user?.username||''),seconds:Math.round((Number(t.duration)||0)/1000),plays:Number(t.playback_count)||0})).sort((a,b)=>b.plays-a.plays));
}
// «Song (feat. …)» and «Song» are one recording, «Song (Remix)» is another: besides the name the length has to agree.
const songName=x=>bare(String(x||'').replace(/\s*[([]\s*(?:feat|ft|with|from)\b[^)\]]*[)\]]/gi,''));
const officialOf=(x,all)=>all.find(t=>songName(t.title)===songName(x.title)&&bare(t.artist).includes(bare(x.artist))&&Math.abs(t.seconds-x.seconds)<=8)?.id;
// A link to the sound for the phone. SoundCloud signs it for a short time; the pass of the application never leaves the server.
async function soundStream(env,id){
 const r=await soundGet(env,SOUND_API+'/tracks/'+encodeURIComponent('soundcloud:tracks:'+id)+'/streams');
 if(!r.ok){await r.body?.cancel();throw Error([403,404].includes(r.status)?'sound closed':r.status===429?'sound busy':'sound');}
 const d=await r.json(),from=d.hls_aac_160_url||d.hls_aac_96_url||d.hls_mp3_128_url||d.http_mp3_128_url;if(!from)throw Error('sound closed');
 const a=new URL(from);if(a.protocol!=='https:'||!soundHost(a.hostname))throw Error('sound');
 const go=await soundGet(env,a,{redirect:'manual'}),to=go.headers.get('Location');await go.body?.cancel();
 if(!to)throw Error([403,404].includes(go.status)?'sound closed':go.status===429?'sound busy':'sound');
 const url=new URL(to,a);if(url.protocol!=='https:'||!soundHost(url.hostname)||url.hostname==='api.soundcloud.com')throw Error('sound');
 // The signature (Policy) lives 5-7 minutes. «expires» next to it says two hours: that is about the pieces of the song, not about this link.
 let until=0;try{until=Number(/"DateLessThan"[^}]*?(\d{10})/.exec(atob((url.searchParams.get('Policy')||'').replace(/-/g,'+').replace(/_/g,'=').replace(/~/g,'/')))?.[1])||0;}catch(e){}
 const at=Math.floor(Date.now()/1000);return {url:url.href,expires:until>at?until:at+300};
}
// A copy of the library outside the database (KV): every song of every person and who has access. Once a day, kept for 60 days,
// and the first copy of each month for good. A suspiciously empty database never makes a copy, so it cannot push the good ones out.
async function keepList(env,now=new Date()){
 if(!env.BACKUP)return null;
 await setup(env.DB);
 const [tracks,guests]=await Promise.all(['SELECT * FROM tracks ORDER BY rowid','SELECT * FROM guests'].map(async q=>(await env.DB.prepare(q).all()).results));
 if(!tracks.length)throw Error('no songs to copy');
 const day=now.toISOString().slice(0,10),month='month:'+day.slice(0,7),text=JSON.stringify({made:now.toISOString(),tracks,guests});
 await env.BACKUP.put('day:'+day,text,{expirationTtl:60*86400,metadata:{songs:tracks.length}});
 if(await env.BACKUP.get(month)===null)await env.BACKUP.put(month,text,{metadata:{songs:tracks.length}});
 return tracks.length;
}
export default {async scheduled(event,env,ctx){
 try{await keepList(env);}catch(e){console.error('backup',e.message);await say(env,Number(env.OWNER_ID),'Сегодня не получилось сохранить копию списка песен. Завтра попробую снова. Если сообщение повторится, покажи его Claude.').catch(()=>{});}
},async fetch(req,env,ctx){
 const u=new URL(req.url);
 if(req.method==='OPTIONS')return new Response(null,{status:204,headers:{'Access-Control-Max-Age':'86400','Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type, X-Telegram-Init-Data, X-Setup-Secret, Range','Access-Control-Allow-Methods':'POST, OPTIONS','Access-Control-Expose-Headers':'Accept-Ranges, Content-Range, Content-Length'}});
 if(u.pathname==='/health')return json({service:'VIBE Telegram',configured:!!(env.BOT_TOKEN&&env.DB&&env.WEBHOOK_SECRET&&env.OWNER_ID),artworkBuild:'005'});
 if(!env.BOT_TOKEN||!env.DB||!env.WEBHOOK_SECRET||!/^\d+$/.test(env.OWNER_ID||''))return json({error:'Not configured'},503);
 try{
 // The database is far away, so the list is read first and the schema is checked only if that fails.
 if(u.pathname==='/library'&&req.method==='POST'){
 const id=await identity(req.headers.get('X-Telegram-Init-Data')||'',env.BOT_TOKEN);if(!await allowed(env,id))return json({error:'Forbidden'},403);
 const read=()=>env.DB.prepare('SELECT id,title,artist,cover_id IS NOT NULL AS has_cover,cover_id AS cover,added FROM tracks WHERE owner=? ORDER BY rowid DESC').bind(id).all();
 let result;try{result=await read();}catch(e){await setup(env.DB);result=await read();}
 return json({tracks:result.results});
 }
 // Playback does not wait for the schema check: every deploy calls /setup, and new songs come through /webhook.
 if(['/setup','/webhook'].includes(u.pathname))await setup(env.DB);
 if(u.pathname==='/setup'&&req.method==='POST'){
 if(req.headers.get('X-Setup-Secret')!==env.WEBHOOK_SECRET)return json({error:'Forbidden'},403);
 await tg(env.BOT_TOKEN,'setWebhook',{url:u.origin+'/webhook',secret_token:env.WEBHOOK_SECRET,allowed_updates:['message','callback_query']});
 // The commands behind the menu button next to the message field.
 await chatMenu(env,env.OWNER_ID);
 // Guests get new commands too. The number is limited because one request may make only 50 calls.
 for(const g of (await env.DB.prepare('SELECT DISTINCT id FROM guests WHERE id IS NOT NULL ORDER BY rowid DESC LIMIT 40').all()).results)await chatMenu(env,g.id,false);
 // The first copy is made right after publishing, so that it can be checked at once.
 const copied=await keepList(env).catch(e=>{console.error('backup',e.message);return null;});
 return json({ok:true,copied});
 }
 if(u.pathname==='/webhook'&&req.method==='POST'){
 if(req.headers.get('X-Telegram-Bot-Api-Secret-Token')!==env.WEBHOOK_SECRET)return json({error:'Forbidden'},403);
 const update=await req.json();const m=update.message,q=update.callback_query;
 if(q){if(q.message?.chat?.type==='private'&&q.from&&!q.from.is_bot)await pressed(env,q);return json({ok:true});}
 if(m?.chat?.type!=='private'||!m.from||m.from.is_bot)return json({ok:true});
 const owner=String(m.from.id),isOwner=owner===env.OWNER_ID,start=/^\/start(?: ([a-f0-9]{32}))?$/.exec(m.text||'');
 if(!await allowed(env,owner)){
  const name=start?.[1]?await useInvite(env,start[1],m.from):null;
  if(!name){
   if(m.text?.startsWith('/start')){
    await logMessage(env,m.chat.id,m.message_id,m.date);
    await say(env,m.chat.id,(start?.[1]?'Эта ссылка уже использована или устарела. Попроси новую у того, кто тебя пригласил, или нажми кнопку ниже, чтобы отправить запрос владельцу.':'🎧 VIBE Music – личный плеер, вход по приглашению.\n\nХочешь попробовать? Нажми кнопку, и владелец получит запрос.')+' Он увидит твоё имя и ник в Telegram.',{reply_markup:askButton}).catch(()=>{});
   }
   return json({ok:true});
  }
  guestSeen.set(owner,Date.now()+60*1000);
  await logMessage(env,m.chat.id,m.message_id,m.date);await welcome(env,owner);
  await say(env,Number(env.OWNER_ID),'👋 '+name+' теперь пользуется VIBE. Список: /friends').catch(()=>{});
  return json({ok:true});
 }
 const logged=logMessage(env,m.chat.id,m.message_id,m.date);if(ctx?.waitUntil)ctx.waitUntil(logged);else await logged;
 if(isOwner&&m.text==='/invite'){
  const code=[...crypto.getRandomValues(new Uint8Array(16))].map(x=>x.toString(16).padStart(2,'0')).join('');
  await env.DB.prepare('DELETE FROM guests WHERE id IS NULL AND made<?').bind(now()-INVITE_DAYS*86400).run();
  await env.DB.prepare('INSERT INTO guests(code,made) VALUES(?,?)').bind(code,now()).run();
  const link='https://t.me/'+(await tg(env.BOT_TOKEN,'getMe',{})).username+'?start='+code;
  await say(env,m.chat.id,'👋 Приглашение для одного человека, действует '+INVITE_DAYS+' дней:\n\n'+link+'\n\nНажми «Отправить другу» или скопируй ссылку. Для каждого друга нужна новая: /invite',{link_preview_options:{is_disabled:true},reply_markup:{inline_keyboard:[[{text:'📨 Отправить другу',url:'https://t.me/share/url?url='+encodeURIComponent(link)+'&text='+encodeURIComponent('Приглашаю тебя в VIBE Music 🎧')}]]}});
  return json({ok:true});
 }
 if(isOwner&&m.text==='/friends'){
  const people=(await env.DB.prepare('SELECT id,name FROM guests WHERE id IS NOT NULL ORDER BY rowid LIMIT 40').all()).results;
  await say(env,m.chat.id,people.length?'👥 Пользуются VIBE:\n\n'+people.map(p=>p.name+'\nзакрыть доступ: /off_'+p.id).join('\n\n'):'Пока пользуешься только ты. Пригласить друга: /invite');
  // /clean also removes the requests from the chat, so the ones still waiting are shown again here.
  for(const x of (await env.DB.prepare("SELECT id,name,nick FROM asks WHERE state='wait' ORDER BY at DESC LIMIT 10").all()).results)await askCard(env,x);
  return json({ok:true});
 }
 const off=isOwner&&/^\/off_(\d+)$/.exec(m.text||'');
 if(off){
  const gone=await env.DB.prepare('DELETE FROM guests WHERE id=?').bind(off[1]).run();guestSeen.delete(off[1]);
  if(gone.meta.changes>0)await tg(env.BOT_TOKEN,'deleteMyCommands',{scope:{type:'chat',chat_id:Number(off[1])}}).catch(()=>{});
  await say(env,m.chat.id,gone.meta.changes>0?'Доступ закрыт. Песни этого человека сохранены: если пригласишь снова, они вернутся.':'Этого человека уже нет в списке.');
  return json({ok:true});
 }
 if(/^\/start(\s|$)/.test(m.text||'')){await say(env,m.chat.id,'VIBE Music: перешли мне аудиофайл из Telegram или открой библиотеку.',{reply_markup:isOwner?openButton:guestButtons});return json({ok:true});}
 if(m.text==='/support'){
  if(isOwner)await say(env,m.chat.id,'💬 Сюда приходят сообщения в поддержку от твоих гостей. Чтобы ответить, смахни сообщение влево и напиши ответ.');
  else await askQuestion(env,owner);
  return json({ok:true});
 }
 if(await support(env,m,owner,isOwner))return json({ok:true});
 if(m.text==='/clean'){
  const work=cleanChat(env,m.chat.id,owner,m.message_id).then(done=>say(env,m.chat.id,done?'🧹 Чат очищен, песни на месте.':'Не получилось очистить чат. Попробуй ещё раз позже.',{reply_markup:openButton})).catch(e=>console.log('clean',e.message));
  if(ctx?.waitUntil)ctx.waitUntil(work);else await work;return json({ok:true});
 }
 // A photo replied to an audio message lets the owner supply artwork even when
 // Telegram strips the original thumbnail or the file has no embedded picture.
 if(m.photo?.length&&m.reply_to_message?.message_id){
 const trackId=String(m.reply_to_message.message_id);
 const photo=m.photo[m.photo.length-1];
 const updated=await env.DB.prepare('UPDATE tracks SET cover_id=? WHERE owner=? AND id=?').bind(photo.file_id,owner,trackId).run();
 if(updated.meta.changes>0)await say(env,m.chat.id,'🖼 Обложка сохранена! Обнови VIBE.');
 else await say(env,m.chat.id,'Не нашёл эту песню в VIBE. Ответь фотографией на аудиосообщение, которое ты отправил этому боту.');
 return json({ok:true});
 }
 const a=m.audio||(m.document?.mime_type?.startsWith('audio/')?m.document:null);
 if(a&&a.file_size>MAX_FILE){
 const size=(Math.ceil(a.file_size/1048576*10)/10).toFixed(1).replace('.',',');
 await say(env,m.chat.id,'⚠️ Не добавил «'+(a.title||a.file_name||'Аудио').slice(0,200)+'»: файл весит '+size+' МБ, а Telegram отдаёт ботам файлы только до 20 МБ. Такая песня не заиграла бы. Пришли её файлом поменьше, например в MP3.');
 return json({ok:true});
 }
 if(a){
  const raw=[(a.title||a.file_name||'Аудио').slice(0,200),(a.performer||'').slice(0,200)],owner=String(m.from.id),id=String(m.message_id);
  // The song is saved first; the catalogue may be slow.
  let name=tidyName(...raw);const was=n=>n.title===raw[0]&&n.artist===raw[1]?'':JSON.stringify(raw);
  await env.DB.prepare('INSERT INTO tracks(owner,id,file_id,title,artist,cover_id,old_name,added) VALUES(?,?,?,?,?,?,?,unixepoch()) ON CONFLICT(owner,id) DO UPDATE SET file_id=excluded.file_id,title=excluded.title,artist=excluded.artist,cover_id=COALESCE(excluded.cover_id,tracks.cover_id),old_name=excluded.old_name').bind(owner,id,a.file_id,name.title,name.artist,a.thumbnail?.file_id||null,was(name)).run();
  const better=await checkedName(...raw);
  if(better&&(better.title!==name.title||better.artist!==name.artist)){await env.DB.prepare('UPDATE tracks SET title=?,artist=?,old_name=? WHERE owner=? AND id=? AND title=? AND artist=?').bind(better.title,better.artist,was(better),owner,id,name.title,name.artist).run();name=better;}
  await say(env,m.chat.id,(a.thumbnail?.file_id?'✓ Сохранено в VIBE с обложкой':'✓ Сохранено в VIBE. Telegram не передал миниатюру. Можно ответить на это аудиосообщение фотографией обложки.')+(name.title!==raw[0].trim()||name.artist!==raw[1].trim()?'\n✏️ Поправил название: '+[name.artist,name.title].filter(Boolean).join(' – '):''),{reply_markup:savedButton});
 }
 return json({ok:true});
 }
 if(['/cover-search','/cover-image'].includes(u.pathname)&&req.method==='POST'){
 const id=await identity(req.headers.get('X-Telegram-Init-Data')||'',env.BOT_TOKEN);if(!await allowed(env,id))return json({error:'Forbidden'},403);
 const body=await req.json();
 if(u.pathname==='/cover-search'){
 if(typeof body.term!=='string'||body.term.length<3||body.term.length>200)return json({error:'Invalid term'},400);
 const countries=/[А-Яа-яЁё]/.test(body.term)?['RU','US']:['US','RU'];
 const query=body.term.trim();
 const parts=query.split(/\s+-\s+/);
 const translit=x=>x.toLowerCase().replace(/щ/g,'shch').replace(/ё/g,'yo').replace(/ж/g,'zh').replace(/х/g,'kh').replace(/ц/g,'ts').replace(/ч/g,'ch').replace(/ш/g,'sh').replace(/ю/g,'yu').replace(/я/g,'ya').replace(/й/g,'y').replace(/ы/g,'y').replace(/э/g,'e').replace(/ъ/g,'').replace(/ь/g,'').replace(/[а-я]/g,c=>({'а':'a','б':'b','в':'v','г':'g','д':'d','е':'e','з':'z','и':'i','к':'k','л':'l','м':'m','н':'n','о':'o','п':'p','р':'r','с':'s','т':'t','у':'u','ф':'f'}[c]||c));
 const title=parts.slice(1).join(' ').trim(),artist=parts[0].trim();
 const shortArtist=artist.split(/\s*[,;&]\s*|\s+(?:feat\.?|ft\.?|x)\s+/i)[0];
 const variants=[parts.join(' '),[shortArtist,title].filter(Boolean).join(' '),translit(parts.join(' ')),title,title?translit(title):''].filter((x,i,a)=>x.length>=3&&a.indexOf(x)===i);
 const tasks=[];
 for(const term of variants.slice(0,5)){
  for(const country of countries){
   tasks.push((async()=>{const url=new URL('https://itunes.apple.com/search');url.search=new URLSearchParams({term,entity:'song',limit:'25',country}).toString();const upstream=await fetch(url,{headers:{Accept:'application/json'},signal:AbortSignal.timeout(8000)});if(!upstream.ok)throw Error('iTunes unavailable');const data=await upstream.json();return data.results||[];})());
  }
  tasks.push((async()=>{const url=new URL('https://api.deezer.com/search');url.searchParams.set('q',term);url.searchParams.set('limit','25');const upstream=await fetch(url,{headers:{Accept:'application/json'},signal:AbortSignal.timeout(8000)});if(!upstream.ok)throw Error('Deezer unavailable');const data=await upstream.json();return (data.data||[]).map(x=>({trackName:x.title,artistName:x.artist?.name,artworkUrl100:x.album?.cover_xl||x.album?.cover_medium}));})());
 }
 const found=await Promise.allSettled(tasks);
 const ok=found.filter(x=>x.status==='fulfilled');if(!ok.length)return json({error:'Artwork providers unavailable'},502);
 const unique=new Map();for(const result of ok)for(const x of result.value){const key=[x.trackName,x.artistName,x.artworkUrl100].join('|');if(x.artworkUrl100&&!unique.has(key))unique.set(key,{trackName:x.trackName,artistName:x.artistName,artworkUrl100:x.artworkUrl100});}
 return json({results:[...unique.values()]});
 }
 let url;try{url=new URL(body.url);}catch{return json({error:'Invalid image URL'},400);}
 if(url.protocol!=='https:'||!/(^|\.)(mzstatic\.com|dzcdn\.net|sndcdn\.com)$/.test(url.hostname)||url.username||url.password)return json({error:'Invalid image host'},400);
 const upstream=await fetch(url.toString(),{signal:AbortSignal.timeout(8000)});if(!upstream.ok||!upstream.headers.get('content-type')?.startsWith('image/'))return json({error:'Image unavailable'},502);
 return new Response(upstream.body,{headers:{'Content-Type':upstream.headers.get('content-type'),'Access-Control-Allow-Origin':'*','Cache-Control':'private, max-age=3600'}});
 }
 if(['/sound-search','/sound-stream'].includes(u.pathname)&&req.method==='POST'){
  const id=await identity(req.headers.get('X-Telegram-Init-Data')||'',env.BOT_TOKEN);if(!await allowed(env,id))return json({error:'Forbidden'},403);
  const body=await req.json();
  try{
   if(u.pathname==='/sound-stream'){const n=/^sc(\d{1,20})$/.exec(typeof body.id==='string'?body.id:'');return n?json(await soundStream(env,n[1])):json({error:'Invalid ID'},400);}
   const words=typeof body.q==='string'?body.q.trim().replace(/\s+/g,' '):'';if(words.length<2||words.length>100)return json({error:'Invalid search'},400);
   // Both searches in SoundCloud wait for one pass, otherwise each would ask for its own.
   const pass=soundToken(env),[sound,list,official]=await Promise.allSettled([pass.then(()=>soundSearch(env,words)),originals(words),pass.then(()=>soundOfficial(env,words))]),songs=sound.status==='fulfilled'?sound.value:[];
   // An original that plays from SoundCloud anyway is not offered twice.
   const more=(list.status==='fulfilled'?list.value:[]).filter(x=>!songs.some(t=>bare(t.title)===bare(x.title)&&(bare(t.artist).includes(bare(x.artist))||Math.abs(t.seconds-x.seconds)<4))).slice(0,6)
    .map(x=>{const embed=official.status==='fulfilled'&&officialOf(x,official.value);return embed?{...x,embed}:x;});
   if(sound.status==='rejected'&&!more.length)throw sound.reason;
   return json({songs,originals:more,...(sound.status==='rejected'?{failed:true}:{})});
  }catch(e){
   const [error,status]={'sound off':['No key',503],'sound closed':['Closed',404],'sound busy':['Too many requests',429]}[e.message]||['SoundCloud unavailable',502];
   return json({error},status);
  }
 }
 // Photo of an artist from Deezer. 204 means there is no photo under exactly this name.
 if(u.pathname==='/artist-image'&&req.method==='POST'){
  const id=await identity(req.headers.get('X-Telegram-Init-Data')||'',env.BOT_TOKEN);if(!await allowed(env,id))return json({error:'Forbidden'},403);
  const {name}=await req.json();if(typeof name!=='string'||!name.trim()||name.length>200)return json({error:'Invalid name'},400);
  const none=()=>new Response(null,{status:204,headers:{'Access-Control-Allow-Origin':'*','Cache-Control':'no-store'}});
  const same=x=>String(x||'').normalize('NFKC').toLowerCase().replace(/ё/g,'е').replace(/[^\p{L}\p{N}]+/gu,'');
  if(!same(name))return none();
  const find=new URL('https://api.deezer.com/search/artist');find.searchParams.set('q',name.trim());find.searchParams.set('limit','25');
  const found=await fetch(find,{headers:{Accept:'application/json'},signal:AbortSignal.timeout(8000)}).then(r=>r.ok?r.json():null).catch(()=>null);
  if(!Array.isArray(found?.data))return json({error:'Photos unavailable'},502);
  // Deezer marks a missing photo with an empty picture id: …/images/artist//500x500…
  const best=found.data.filter(a=>same(a.name)===same(name)&&/^https:\/\/[^/]+\.dzcdn\.net\/images\/artist\/[^/]+\//.test(a.picture_big||'')).sort((a,b)=>(b.nb_fan||0)-(a.nb_fan||0))[0];
  if(!best)return none();
  const photo=await fetch(best.picture_big,{signal:AbortSignal.timeout(8000)}).catch(()=>null);
  if(!photo?.ok||!photo.headers.get('content-type')?.startsWith('image/'))return json({error:'Image unavailable'},502);
  return new Response(photo.body,{headers:{'Content-Type':photo.headers.get('content-type'),'Access-Control-Allow-Origin':'*','Cache-Control':'private, max-age=3600'}});
 }
 // Short-lived, person- and track-bound capability for native media GET/HEAD.
 if(u.pathname==='/lyrics'&&req.method==='POST'){
  const id=await identity(req.headers.get('X-Telegram-Init-Data')||'',env.BOT_TOKEN);if(!await allowed(env,id))return json({error:'Forbidden'},403);
  const body=await req.json(),sound=typeof body.id==='string'&&/^sc\d+$/.test(body.id);if(typeof body.id!=='string'||!/^(sc)?\d+$/.test(body.id))return json({error:'Invalid ID'},400);
  // A song of SoundCloud is not in the database: the player sends its name itself.
  const name=x=>typeof x==='string'?x.slice(0,200):'',track=sound?{title:name(body.title),artist:name(body.artist)}:await env.DB.prepare('SELECT title,artist FROM tracks WHERE owner=? AND id=?').bind(id,body.id).first();if(!track||sound&&!track.title)return json({error:'Not found'},404);
  const seconds=Number(body.seconds),found=await findLyrics(track.title,track.artist,seconds>0&&seconds<36000?seconds:0);
  return found?json(found):json({error:'Lyrics unavailable'},502);
 }
 // The speech model listens to a song once, the player puts the lines in their places by these words.
 if(u.pathname==='/hear'&&req.method==='POST'){
  const id=await identity(req.headers.get('X-Telegram-Init-Data')||'',env.BOT_TOKEN);if(!await allowed(env,id))return json({error:'Forbidden'},403);
  const body=await req.json();if(typeof body.id!=='string'||!/^\d+$/.test(body.id))return json({error:'Invalid ID'},400);
  const track=await env.DB.prepare('SELECT t.file_id,h.at,h.words FROM tracks t LEFT JOIN hearings h ON h.owner=t.owner AND h.id=t.id WHERE t.owner=? AND t.id=?').bind(id,body.id).first();
  if(!track)return json({error:'Not found'},404);
  if(track.words)return new Response('{"words":'+track.words+'}',{headers:{'Content-Type':'application/json','Cache-Control':'no-store','Access-Control-Allow-Origin':'*'}});
  if(track.at&&track.at>now()-180)return json({wait:true},202);
  if(!env.AI)return json({error:'No model'},503);
  const used=await env.DB.prepare('SELECT COUNT(*) AS n,COALESCE(SUM(owner=?),0) AS own FROM hearings WHERE at>?').bind(id,now()-86400).first();
  if(used.n>=HEAR_DAY||id!==env.OWNER_ID&&used.own>=HEAR_GUEST)return json({error:'Enough for today'},429);
  await env.DB.prepare('INSERT INTO hearings (owner,id,at,words) VALUES (?,?,?,NULL) ON CONFLICT(owner,id) DO UPDATE SET at=excluded.at').bind(id,body.id,now()).run();
  const work=(async()=>{const words=await listen(env,track.file_id,['ru','uk'].includes(body.language)?body.language:null);await env.DB.prepare('UPDATE hearings SET words=? WHERE owner=? AND id=?').bind(JSON.stringify(words),id,body.id).run();return words;})();
  ctx?.waitUntil(work.catch(()=>{}));
  return json({words:await work});
 }
 if(u.pathname==='/stream-ticket'&&req.method==='POST'){
  const owner=await identity(req.headers.get('X-Telegram-Init-Data')||'',env.BOT_TOKEN);if(!await allowed(env,owner))return json({error:'Forbidden'},403);
  const b=await req.json();if(typeof b.id!=='string'||!/^\d+$/.test(b.id))return json({error:'Invalid ID'},400);
  const track=await env.DB.prepare('SELECT file_id FROM tracks WHERE owner=? AND id=?').bind(owner,b.id).first();if(!track)return json({error:'Not found'},404);
  // Look the file up in Telegram now, while the player is still preparing to play it.
  rememberTrack(owner,b.id,track.file_id);ctx?.waitUntil(streamMeta(env.BOT_TOKEN,track.file_id).then(async file=>streamLayout(env.BOT_TOKEN,file,await streamMime(env.BOT_TOKEN,file))).catch(()=>{}));
  const exp=Math.floor(Date.now()/1000)+7200;const msg=owner+':'+b.id+':'+exp;const sig=[...await hmac(enc.encode(env.WEBHOOK_SECRET),msg)].map(x=>x.toString(16).padStart(2,'0')).join('');
  return json({url:u.origin+'/stream/'+b.id+'?o='+owner+'&e='+exp+'&s='+sig,expires:exp});
 }
 if(/^\/stream\/\d+$/.test(u.pathname)&&['GET','HEAD'].includes(req.method)){
  const trackId=u.pathname.split('/')[2],owner=u.searchParams.get('o')||env.OWNER_ID,exp=Number(u.searchParams.get('e')),sig=u.searchParams.get('s')||'',now=Math.floor(Date.now()/1000);
  if(!/^\d{1,16}$/.test(owner)||!Number.isSafeInteger(exp)||exp<=now||exp>now+7200||!/^[a-f0-9]{64}$/.test(sig))return json({error:'Expired or invalid'},403);
  const expected=await hmac(enc.encode(env.WEBHOOK_SECRET),owner+':'+trackId+':'+exp);if(!equal(Uint8Array.from(sig.match(/../g),x=>parseInt(x,16)),expected))return json({error:'Forbidden'},403);
  let fileId=trackFiles.get(owner+':'+trackId);fileId=fileId&&fileId.until>Date.now()?fileId.fileId:null;
  if(!fileId){const track=await env.DB.prepare('SELECT file_id FROM tracks WHERE owner=? AND id=?').bind(owner,trackId).first();if(!track)return json({error:'Not found'},404);fileId=track.file_id;rememberTrack(owner,trackId,fileId);}
  const file=await streamMeta(env.BOT_TOKEN,fileId);const path=file.file_path;
  const range=req.headers.get('Range');
  const size=Number(file.file_size);
  if(!Number.isSafeInteger(size)||size<=0)return json({error:'Missing size'},502);
  const base={'Content-Type':await streamMime(env.BOT_TOKEN,file),'Cache-Control':'no-store','Access-Control-Allow-Origin':'*','Access-Control-Expose-Headers':'Accept-Ranges, Content-Range, Content-Length','Accept-Ranges':'bytes','X-Content-Type-Options':'nosniff'};
  if(req.method==='HEAD')return new Response(null,{status:200,headers:{...base,'Content-Length':String(size)}});
  let start=0,end=size-1;
  if(range){
   const m=/^bytes=(\d+)-(\d*)$/.exec(range);
   if(!m)return new Response(null,{status:416,headers:{...base,'Content-Range':'bytes */'+size}});
   start=Number(m[1]);end=m[2]?Math.min(Number(m[2]),size-1):size-1;
   if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start>=size||end<start)return new Response(null,{status:416,headers:{...base,'Content-Range':'bytes */'+size}});
  }
  const layout=await streamLayout(env.BOT_TOKEN,file,base['Content-Type']);
  if(layout)return new Response(await movedBody(env.BOT_TOKEN,file,layout,start,end),{status:range?206:200,headers:{...base,'Content-Length':String(end-start+1),...(range?{'Content-Range':'bytes '+start+'-'+end+'/'+size}:{})}});
  const upstream=await fetch('https://api.telegram.org/file/bot'+env.BOT_TOKEN+'/'+path,{headers:range?{Range:range}:{}});
  if(!upstream.ok)throw Error('file');
  const length=end-start+1;
  if(!range)return new Response(upstream.body,{status:200,headers:{...base,'Content-Type':base['Content-Type'],'Content-Length':String(size)}});
  const headers={...base,'Content-Type':base['Content-Type'],'Content-Length':String(length),'Content-Range':'bytes '+start+'-'+end+'/'+size};
  if(upstream.status===206){
   if(upstream.headers.get('Content-Range')!==headers['Content-Range']){await upstream.body?.cancel();throw Error('Invalid upstream range');}
   return new Response(upstream.body,{status:206,headers});
  }
  if(upstream.status!==200||!upstream.body)throw Error('Range unavailable');
  const reader=upstream.body.getReader();let position=0,remaining=length;
  const body=new ReadableStream({
   async pull(controller){
    try{
     while(remaining>0){
      const {done,value}=await reader.read();
      if(done){controller.error(new Error('Truncated upstream'));return;}
      const from=Math.max(0,start-position),to=Math.min(value.byteLength,start+length-position);
      position+=value.byteLength;
      if(to>from){const chunk=value.subarray(from,to);remaining-=chunk.byteLength;controller.enqueue(chunk);}
      if(remaining===0){controller.close();await reader.cancel();return;}
      if(to>from)return;
     }
    }catch(e){controller.error(e);}
   },
   cancel(reason){return reader.cancel(reason);}
  });
  return new Response(body,{status:206,headers});
 }
 if(!['/file','/art','/delete','/tidy'].includes(u.pathname)||req.method!=='POST')return json({error:'Not found'},404);
 const id=await identity(req.headers.get('X-Telegram-Init-Data')||'',env.BOT_TOKEN);
 if(!await allowed(env,id))return json({error:'Forbidden'},403);
 // Songs that came before the bot could tidy names, a few at a time: the player asks until none is left.
 if(u.pathname==='/tidy'){
  const list=(await env.DB.prepare('SELECT id,title,artist FROM tracks WHERE owner=? AND old_name IS NULL LIMIT 9').bind(id).all()).results,changed=[];let done=0;
  await Promise.all(list.slice(0,8).map(async t=>{
   const n=await checkedName(t.title,t.artist);if(!n)return;
   const same=n.title===t.title&&n.artist===t.artist,result=await env.DB.prepare('UPDATE tracks SET title=?,artist=?,old_name=? WHERE owner=? AND id=? AND title=? AND artist=?').bind(n.title,n.artist,same?'':JSON.stringify([t.title,t.artist]),id,t.id,t.title,t.artist).run();
   done++;if(!same&&result.meta.changes>0)changed.push({id:t.id,...n});
  }));
  return json({changed,done,left:list.length>done});
 }
 const body=await req.json();if(typeof body.id!=='string'||!/^\d+$/.test(body.id))return json({error:'Invalid ID'},400);
 if(u.pathname==='/delete'){trackFiles.delete(id+':'+body.id);const result=await env.DB.prepare('DELETE FROM tracks WHERE owner=? AND id=?').bind(id,body.id).run();await env.DB.prepare('DELETE FROM hearings WHERE owner=? AND id=?').bind(id,body.id).run().catch(()=>{});return json({deleted:result.meta.changes>0});}
 const track=await env.DB.prepare('SELECT file_id,cover_id FROM tracks WHERE owner=? AND id=?').bind(id,body.id).first();
 if(!track||(u.pathname==='/art'&&!track.cover_id))return json({error:'Not found'},404);
 const file=await tg(env.BOT_TOKEN,'getFile',{file_id:u.pathname==='/art'?track.cover_id:track.file_id});
 const path=file.file_path;if(!path||path.split('/').includes('..'))throw Error('file');
 const range=u.pathname==='/file'?req.headers.get('Range'):null;
 if(range&&!/^bytes=\d+-\d*$/.test(range))return json({error:'Invalid range'},416);
 const upstream=await fetch('https://api.telegram.org/file/bot'+env.BOT_TOKEN+'/'+path,{headers:range?{Range:range}:{}});
 if(!upstream.ok&&upstream.status!==416)throw Error('file');
 const headers={'Content-Type':u.pathname==='/art'?'image/jpeg':(upstream.headers.get('Content-Type')||'application/octet-stream'),'Cache-Control':'no-store','Access-Control-Allow-Origin':'*','Access-Control-Expose-Headers':'Accept-Ranges, Content-Range, Content-Length','X-Content-Type-Options':'nosniff'};
 for(const key of ['Accept-Ranges','Content-Range','Content-Length']){const v=upstream.headers.get(key);if(v)headers[key]=v;}
 return new Response(upstream.body,{status:upstream.status,headers});
 }catch(e){if(e.message==='auth')return json({error:'Unauthorized'},401);if(e.message==='too big')return json({error:'File too big'},413);return json({error:'Service error'},500);}
}};
