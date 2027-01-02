/**
 * WHAT: Persistent authenticated Cash Quest sockets with one-time seat tickets.
 * WHY: Verify Focus Mission identity once at join, serialize turn actions,
 *      and commit game state before broadcasting. No frame traffic.
 * HOW: School-scoped leases and CAS writes protect against duplicate owners;
 *      private projections and bounded periodic checks keep seats isolated.
 */
'use strict';
const crypto=require('node:crypto');const {WebSocketServer,WebSocket}=require('ws');
const service=require('../cashQuest.service');const engine=require('./game.cjs');const {serialize,hydrate}=require('./store.cjs');
const {runInSchool}=require('../../utils/schoolScope');
const hash=x=>crypto.createHash('sha256').update(x).digest('hex');
function makeRuntime(server,{origins,metrics=false,autoEnd=true}){
 const owner=crypto.randomUUID(),tickets=new Map(),rooms=new Map(),loading=new Map(),wss=new WebSocketServer({noServer:true,maxPayload:8192,perMessageDeflate:false});let stopped=false;
 const key=i=>i.schoolId+':'+i.roomId;
 function send(ws,data){if(ws?.readyState===WebSocket.OPEN){if(ws.bufferedAmount>65536)ws.close(1013,'Reconnect to resync');else ws.send(JSON.stringify(data))}}
 async function issue(user,roomId){
  const identity=await service.membership(user,roomId),token=crypto.randomBytes(32).toString('base64url'),expires=Date.now()+30000;
  for(const [h,x] of tickets)if(x.expires<Date.now()||x.userId===identity.userId&&x.roomId===roomId)tickets.delete(h);
  if(tickets.size>=1000)throw service.fail(503,'ROOM_BUSY','Try again shortly.');
  tickets.set(hash(token),{userId:identity.userId,schoolId:identity.schoolId,roomId,seat:identity.seat,expires});
  return{token,roomId,expiresIn:30}
 }
 function consume(token,roomId){if(typeof token!=='string'||token.length!==43)return null;const h=hash(token),i=tickets.get(h);tickets.delete(h);return i&&i.expires>Date.now()&&i.roomId===roomId?i:null}
 function stateTo(room,seat,ws){if(metrics){room.sentState.set(seat+':'+room.match.version,performance.now());while(room.sentState.size>256)room.sentState.delete(room.sentState.keys().next().value)}send(ws,{type:'gameState',...engine.view(room.match,seat)})}
 function publication(room){for(const [seat,connection] of room.connections)stateTo(room,seat,connection.ws)}
 function presence(room){const seats=room.record.seats.map((s,i)=>({seat:i,name:s.displayName,connected:room.connections.has(i)}));for(const c of room.connections.values())send(c.ws,{type:'presence',roomId:room.identity.roomId,version:room.presenceVersion,seats})}
 function enqueue(room,fn){room.queue=room.queue.then(fn).catch(e=>{if(process.env.NODE_ENV==='test')console.error('Cash Quest fixture action failed',e.code,e.message);for(const c of room.connections.values())send(c.ws,{type:'gameError',code:'ACTION_FAILED'});});return room.queue}
 async function acquire(i){
  const k=key(i);if(rooms.has(k))return rooms.get(k);if(loading.has(k))return loading.get(k);
  const pending=(async()=>{const record=await service.claim(i,owner);if(!record)throw service.fail(409,'ROOM_RECONNECT','Room is reconnecting.');const room={identity:i,record,match:service.restore(record),connections:new Map(),queue:Promise.resolve(),attempts:new Map(),attemptsRoom:[],presenceVersion:0,sentState:new Map(),botTimer:null,autoEndTimer:null,autoEndVersion:null,leaseLost:false};rooms.set(k,room);return room})();
  loading.set(k,pending);try{return await pending}finally{loading.delete(k)}
 }
 function releaseRoom(room){room.leaseLost=true;clearTimeout(room.botTimer);clearTimeout(room.autoEndTimer);for(const c of room.connections.values())c.ws.close(1012,'Reconnect to game');rooms.delete(key(room.identity))}
 function clone(room){return hydrate(structuredClone(serialize(room.match)),room.match.random)}
 async function commit(room,next){const record=await service.commit(room.identity,owner,room.match.version,next);if(!record){releaseRoom(room);return false}room.match=next;room.record=record;return true}
 // WHY: Let the authoritative server finish an already-resolved turn even if the
 // active browser disconnects. Respect the longest visible movement/payment.
 function scheduleAutoEnd(room,previous=null,action=''){
  if(!autoEnd||stopped||room.leaseLost)return;
  const current=room.match.game,version=room.match.version;
  if(current.phase!=='end'){clearTimeout(room.autoEndTimer);room.autoEndTimer=null;room.autoEndVersion=null;return}
  if(room.autoEndTimer&&room.autoEndVersion===version)return;
  clearTimeout(room.autoEndTimer);room.autoEndVersion=version;
  let delay=previous?300:180;
  if(previous&&current.motionSerial!==previous.motionSerial){const path=current.players.map(p=>p.motion).filter(m=>m&&m.serial===current.motionSerial)[0]?.path;delay=Math.max(delay,(current.diceSerial!==previous.diceSerial?850:0)+Math.max(0,(path?.length||1)-1)*180+120)}
  if(previous&&current.players.some((p,i)=>p.cash!==previous.players[i]?.cash))delay=Math.max(delay,1650);
  if(previous&&['resolveCard','collectRent'].includes(action))delay=Math.max(delay,500);
  room.autoEndTimer=setTimeout(()=>{room.autoEndTimer=null;enqueue(room,async()=>{
   if(stopped||room.leaseLost||room.match.version!==version||room.match.game.phase!=='end')return;
   const next=clone(room);if(!engine.E.end(next.game))return;next.version++;
   if(await commit(room,next)){if(metrics)console.log(JSON.stringify({testMetric:'serverAutoTurn',version:next.version,nextSeat:next.game.turn,phase:next.game.phase}));publication(room);scheduleAutoEnd(room);bot(room)}
  })},delay);room.autoEndTimer.unref();
 }
 function getActor(s){return s.phase==='building_request'?s.buildingRequest.pending[0]:s.phase==='mortgage_choice'?s.mortgageChoice.owner:s.phase==='auction'?s.auction.next:s.phase==='debt'?s.debt.from:s.phase==='rent'?s.rentDue.owner:s.turn}
 function bot(room){
  if(stopped||room.leaseLost||room.botTimer||room.match.game.phase==='finished')return;const s=room.match.game,a=getActor(s);if(!engine.E.isBot(s,a))return;
  const delay=s.phase==='card'?2450:s.players[a]?.motion?Math.min(3500,850+(s.players[a].motion.path.length-1)*180):900;
  room.botTimer=setTimeout(()=>{room.botTimer=null;enqueue(room,async()=>{if(stopped||room.leaseLost)return;const next=clone(room),g=next.game,previous=room.match.game;if(!engine.E.isBot(g,getActor(g))||(autoEnd&&g.phase==='end'))return;const before=JSON.stringify(g);engine.E.botAct(g,next.random);if(JSON.stringify(g)!==before){next.version++;if(await commit(room,next)){publication(room);scheduleAutoEnd(room,previous,'bot')}}bot(room)})},delay);room.botTimer.unref()
 }
 async function teacherApproval(room,i,cmd){
  const now=Date.now(),attempts=(room.attempts.get(i.seat)||[]).filter(t=>now-t<30000);room.attemptsRoom=room.attemptsRoom.filter(t=>now-t<60000);
  if(attempts.length>=5||room.attemptsRoom.length>=12)return false;
  attempts.push(now);room.attempts.set(i.seat,attempts);room.attemptsRoom.push(now);
  const ok=await service.verifyPin(i,cmd.args?.pin,room.record);if(ok)room.attempts.delete(i.seat);return ok
 }
 const upgrade=(req,socket,head)=>{if(req.url!=='/cash-quest/socket'||(req.headers.origin&&!origins.includes(req.headers.origin))){socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');return}wss.handleUpgrade(req,socket,head,ws=>wss.emit('connection',ws))};server.on('upgrade',upgrade);
 wss.on('connection',ws=>{
  let identity=null,room=null,joining=false,count=0,windowStart=Date.now();ws.alive=true;ws.on('pong',()=>ws.alive=true);const timer=setTimeout(()=>{if(!room)ws.close(1008,'Authentication required')},4000);
  ws.on('message',async b=>{
   let msg;try{msg=JSON.parse(b.toString())}catch{return ws.close(1007,'Invalid message')}
   if(!msg||typeof msg!=='object'||Array.isArray(msg))return ws.close(1007,'Invalid message');
   if(!room){if(joining)return ws.close(1008,'Authentication pending');joining=true;const i=msg.type==='join'&&consume(msg.token,msg.roomId);if(!i)return ws.close(1008,'Invalid ticket');
    try{const verified=await runInSchool(i.schoolId,()=>service.membership({id:i.userId,schoolId:i.schoolId,sourceRole:'student'},i.roomId));if(verified.seat!==i.seat)throw Error('seat');room=await acquire(i);if(stopped||ws.readyState!==WebSocket.OPEN)return;identity=i;clearTimeout(timer);const old=room.connections.get(i.seat);room.connections.set(i.seat,{ws,identity});if(old)old.ws.close(4001,'Seat moved');room.presenceVersion++;send(ws,{type:'joined',seat:i.seat,roomId:i.roomId});presence(room);stateTo(room,i.seat,ws);scheduleAutoEnd(room);bot(room);return}catch(e){if(process.env.NODE_ENV==='test')console.error('Cash Quest fixture join failed',e.code,e.message);return ws.close(1013,'Reconnect to room')}
   }
   if(room.connections.get(identity.seat)?.ws!==ws||room.leaseLost)return ws.close(4001,'Stale seat');
   if(Date.now()-windowStart>=1000){count=0;windowStart=Date.now()}if(++count>30)return ws.close(1008,'Rate limit');
   if(msg.type==='resync'){stateTo(room,identity.seat,ws);return}
   if(msg.type==='seenVersion'){const k=identity.seat+':'+msg.version,start=room.sentState.get(k);if(metrics&&Number.isSafeInteger(msg.version)&&start!==undefined){room.sentState.delete(k);console.log(JSON.stringify({testMetric:'stateDeliveryRoundTrip',seat:identity.seat,version:msg.version,ms:Math.round((performance.now()-start)*10)/10}))}return}
   if(msg.type==='clientMetric'){if(metrics&&Number.isSafeInteger(msg.version)&&Number.isFinite(msg.ackMs)&&msg.ackMs>=0&&msg.ackMs<=60000)console.log(JSON.stringify({testMetric:'browserActionAck',seat:identity.seat,version:msg.version,ms:Math.round(msg.ackMs*10)/10}));return}
   if(msg.type==='ping'){send(ws,{type:'ack',seq:msg.seq,version:room.match.version});return}
   if(msg.type!=='gameAction')return send(ws,{type:'rejected',code:'UNKNOWN_ACTION'});
   const cmd=msg.command,received=performance.now();enqueue(room,async()=>{
    if(stopped||room.leaseLost||room.connections.get(identity.seat)?.ws!==ws)return;
    // WHY: check archived status for real game commands only, not frames or ping.
    if(!await service.activeStudent(identity)){ws.close(1008,'Account not available');return}
    const teacher=cmd?.action==='withdraw'||cmd?.action==='rejoin';let approved=false;
    if(teacher&&!room.match.seen[identity.seat].has(cmd.id)){approved=await teacherApproval(room,identity,cmd);if(!approved)return send(ws,{type:'gameAck',id:cmd.id,ok:false,code:'PIN_REJECTED'})}
    const previous=room.match.game,next=clone(room),result=engine.dispatch(next,identity.seat,cmd,approved);
    if(result.ok&&!result.duplicate){if(!await commit(room,next))return}
    if(metrics&&result.ok&&!result.duplicate)console.log(JSON.stringify({testMetric:'serverAction',seat:identity.seat,version:result.version,action:cmd.action,ms:Math.round((performance.now()-received)*10)/10}));send(ws,{type:'gameAck',id:cmd?.id,...result});if(result.ok&&!result.duplicate){publication(room);scheduleAutoEnd(room,previous,cmd.action);bot(room)}else if(result.code==='STALE_VERSION')send(ws,{type:'gameState',...engine.view(room.match,identity.seat)})
   });
  });
  ws.on('close',()=>{clearTimeout(timer);if(room&&identity&&room.connections.get(identity.seat)?.ws===ws){room.connections.delete(identity.seat);room.presenceVersion++;presence(room)}});ws.on('error',()=>{})
 });
 const interval=setInterval(()=>{for(const ws of wss.clients){if(!ws.alive){ws.terminate();continue}ws.alive=false;ws.ping()}for(const room of rooms.values())enqueue(room,async()=>{if(stopped||room.leaseLost)return;if(room.match.game.phase==='finished'){releaseRoom(room);await service.release(room.identity,owner);return}const claim=await service.renew(room.identity,owner);if(claim.matchedCount!==1){releaseRoom(room);return}for(const c of room.connections.values())if(!await service.activeStudent(c.identity))c.ws.close(1008,'Account not available')});for(const [h,i] of tickets)if(i.expires<Date.now())tickets.delete(h)},2000);interval.unref();
 async function close(){stopped=true;clearInterval(interval);server.off('upgrade',upgrade);for(const room of rooms.values()){clearTimeout(room.botTimer);clearTimeout(room.autoEndTimer)}for(const ws of wss.clients)ws.terminate();await Promise.all([...rooms.values()].map(r=>r.queue));await Promise.all([...rooms.values()].map(r=>service.release(r.identity,owner)));await new Promise(r=>wss.close(r))}
 return{issue,close}
}
module.exports={makeRuntime};
