/**
 * WHAT: Atomic per-match snapshot store for the isolated multiplayer test.
 * WHY: A confirmed action must survive server restart without being applied twice.
 * HOW: Write private file, fsync, atomic rename, and sync directory before ack.
 *      This fixture is local only; production requires durable database fencing.
 */
'use strict';
const fs=require('node:fs');const fsp=require('node:fs/promises');const path=require('node:path');const crypto=require('node:crypto');
function makeStore(dir){
 if(!dir)return{load:()=>[],create:()=>{},save:async()=>{}};
 fs.mkdirSync(dir,{recursive:true,mode:0o700});fs.chmodSync(dir,0o700);
 const name=id=>path.join(dir,crypto.createHash('sha256').update(id).digest('hex')+'.json');
 const content=record=>JSON.stringify(record);
 return {
  load:()=>fs.readdirSync(dir).filter(x=>x.endsWith('.json')).map(x=>JSON.parse(fs.readFileSync(path.join(dir,x),'utf8'))),
  create(record){const f=fs.openSync(name(record.roomId),'wx',0o600);try{fs.writeFileSync(f,content(record));fs.fsyncSync(f)}finally{fs.closeSync(f)}const d=fs.openSync(dir,'r');try{fs.fsyncSync(d)}finally{fs.closeSync(d)}},
  async save(record){const file=name(record.roomId),tmp=file+'.tmp-'+crypto.randomUUID();let h;try{h=await fsp.open(tmp,'wx',0o600);await h.writeFile(content(record));await h.sync();await h.close();h=null;await fsp.rename(tmp,file);const d=await fsp.open(dir,'r');try{await d.sync()}finally{await d.close()}}finally{if(h)await h.close();await fsp.unlink(tmp).catch(()=>{})}}
 }
}
function serialize(match){return{game:match.game,version:match.version,seen:match.seen.map(x=>[...x]),offers:[...match.offers]}}
function hydrate(raw,random){return{game:raw.game,version:raw.version,seen:raw.seen.map(x=>new Map(x)),offers:new Map(raw.offers),random}}
module.exports={makeStore,serialize,hydrate};
