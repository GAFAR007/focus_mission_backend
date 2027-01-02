/**
 * WHAT: Local integration tests using Focus Mission's actual login, school scope
 * and a dedicated disposable Mongo database.
 * WHY: Verify school membership, authenticated sockets, atomic saves and
 * existing learning XP isolation before any private staging.
 * HOW: Two synthetic schools, assigned staff and students; no live data.
 */
'use strict';
process.env.NODE_ENV='test';process.env.LOG_LOGIN_TOKEN='false';process.env.JWT_SECRET=require('node:crypto').randomBytes(32).toString('hex');
const {test}=require('node:test');const assert=require('node:assert/strict');const mongoose=require('mongoose'),bcrypt=require('bcryptjs'),express=require('express'),http=require('node:http');const {WebSocket}=require('ws');
const School=require('../src/models/School'),User=require('../src/models/User'),Match=require('../src/models/CashQuestMatch'),Pin=require('../src/models/CashQuestTeacherPin');
const {runInSchool}=require('../src/utils/schoolScope');const auth=require('../src/routes/auth.routes'),schoolMiddleware=require('../src/middleware/school.middleware');const {errorHandler}=require('../src/middleware/error.middleware');
const {makeRuntime}=require('../src/services/cashQuest/runtime.cjs'),cashRoutes=require('../src/routes/cashQuest.routes'),service=require('../src/services/cashQuest.service');
const uri=process.env.CQ_TEST_MONGO_URI;const password='Fictional-Only-2027!';
async function boot(){const app=express();app.use(express.json({limit:'16kb'}));const server=http.createServer(app);const runtime=makeRuntime(server,{origins:[]});app.use('/api',schoolMiddleware.publicSchool);app.use('/api/auth',auth);app.use('/api/cash-quest',cashRoutes(runtime));app.use(errorHandler);await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port;return{base,runtime,async close(){await runtime.close();await new Promise(r=>server.close(r))}}}
async function req(ctx,path,{token,method='GET',body}={}){const r=await fetch(ctx.base+path,{method,headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});return{status:r.status,data:await r.json()}}
async function login(ctx,email){const r=await req(ctx,'/api/auth/login',{method:'POST',body:{email,password}});assert.equal(r.status,200,JSON.stringify(r.data));assert(r.data.token);return r.data.token}
function open(url){return new Promise((resolve,reject)=>{const ws=new WebSocket(url),inbox=[],waiters=[];ws.on('close',(code,reason)=>console.log('fixture socket closed',code,reason.toString()));ws.on('message',b=>{inbox.push(JSON.parse(b));for(const f of [...waiters])f()});ws.once('open',()=>resolve({ws,wait:check=>new Promise((r,j)=>{const fn=()=>{const i=inbox.findIndex(check);if(i>=0){clearTimeout(timer);waiters.splice(waiters.indexOf(fn),1);r(inbox.splice(i,1)[0])}};const timer=setTimeout(()=>{waiters.splice(waiters.indexOf(fn),1);j(Error('socket timeout'))},5000);waiters.push(fn);fn()})}));ws.once('error',reject)})}
async function ticket(ctx,token,roomId){const r=await req(ctx,'/api/cash-quest/rooms/'+roomId+'/ticket',{token,method:'POST'});assert.equal(r.status,200,JSON.stringify(r.data));return r.data}
async function join(ctx,data){const c=await open(ctx.base.replace('http','ws')+'/cash-quest/socket');c.ws.send(JSON.stringify({type:'join',...data}));const j=await c.wait(x=>x.type==='joined');const s=await c.wait(x=>x.type==='gameState');return{...c,seat:j.seat,state:s}}
const actions=(c,id,version,action,args={})=>{c.ws.send(JSON.stringify({type:'gameAction',command:{id,version,action,args}}));return c.wait(x=>x.type==='gameAck'&&x.id===id)};
const closed=ws=>new Promise(r=>ws.once('close',code=>r(code)));
test('Focus Mission login, school isolation, secure seats, PIN and restart persistence',{skip:!uri},async t=>{
 assert.match(uri,/^mongodb:\/\/127\.0\.0\.1:\d+\//);const dbName='cashquest_auth_'+Date.now();await mongoose.connect(uri,{dbName});let ctx=await boot();const sockets=[];
 t.after(async()=>{for(const c of sockets)c.ws.terminate();await ctx.close();assert(mongoose.connection.name.startsWith('cashquest_auth_'));await mongoose.connection.dropDatabase();await mongoose.disconnect()});
 const s=await School.create({name:'CQ Test A',active:true,xpTrackingStartedAt:new Date()}),s2=await School.create({name:'CQ Test B',active:true,xpTrackingStartedAt:new Date()});const hash=await bcrypt.hash(password,5);const make=(school,email,name,role,extra={})=>runInSchool(school._id,()=>User.create({email,name,role,passwordHash:hash,xp:123,...extra}));
 const a=await make(s,'a@cq-fixture.invalid','Student Alpha','student'),b=await make(s,'b@cq-fixture.invalid','Student Beta','student'),c=await make(s,'c@cq-fixture.invalid','Student Gamma','student'),foreign=await make(s2,'x@cq-fixture.invalid','Foreign Student','student'),assigned=await make(s,'t@cq-fixture.invalid','Assigned Teacher','teacher',{assignedStudents:[a._id,b._id]}),otherTeacher=await make(s,'u@cq-fixture.invalid','Unassigned Teacher','teacher');
 console.log('fixture students created');const [ta,tb,tc,tf,tt,tu]=await Promise.all([a,b,c,foreign,assigned,otherTeacher].map(u=>login(ctx,u.email)));
 console.log('actual login complete');const xpBefore=await runInSchool(s._id,async()=>Number((await User.findById(a._id).lean()).xp));
 assert.equal((await req(ctx,'/api/cash-quest/rooms')).status,401);
 assert.equal((await req(ctx,'/api/cash-quest/rooms',{token:ta,method:'POST',body:{studentIds:[String(a._id),String(b._id)]}})).status,403);
 assert.equal((await req(ctx,'/api/cash-quest/rooms',{token:tu,method:'POST',body:{studentIds:[String(a._id),String(b._id)]}})).status,403);
 assert.equal((await req(ctx,'/api/cash-quest/rooms',{token:tt,method:'POST',body:{studentIds:[String(a._id),String(foreign._id)]}})).status,403);
 assert.equal((await req(ctx,'/api/cash-quest/teacher-pin',{token:ta,method:'PUT',body:{pin:'5821'}})).status,403);
 assert.equal((await req(ctx,'/api/cash-quest/teacher-pin',{token:tt,method:'PUT',body:{pin:'5821'}})).status,200);
 for(const pupil of [a,b])assert.equal((await req(ctx,'/api/cash-quest/access/'+pupil._id,{token:tt,method:'PATCH',body:{enabled:true}})).status,200);
 await runInSchool(s._id,()=>require('../src/models/CashQuestAccess').create({studentId:c._id,updatedBy:assigned._id,enabled:true}));
 // Enable foreign fixture through its own teacher-free school-scoped fixture, only for the existing isolation assertion.
 await runInSchool(s2._id,()=>require('../src/models/CashQuestAccess').create({studentId:foreign._id,updatedBy:foreign._id,enabled:true}));
 let created=await req(ctx,'/api/cash-quest/rooms',{token:tt,method:'POST',body:{studentIds:[String(a._id),String(b._id)]}});assert.equal(created.status,200,JSON.stringify(created.data));const room=created.data.roomId;
 assert.equal((await req(ctx,'/api/cash-quest/rooms',{token:ta})).data.length,1);assert.equal((await req(ctx,'/api/cash-quest/rooms',{token:tc})).data.length,0);assert.equal((await req(ctx,'/api/cash-quest/rooms',{token:tf})).data.length,0);
 for(const token of [tc,tf,tt])assert([403,404].includes((await req(ctx,'/api/cash-quest/rooms/'+room+'/ticket',{token,method:'POST'})).status));
 console.log('room and permission routes verified');let taTicket=await ticket(ctx,ta,room),sa=await join(ctx,taTicket),sb=await join(ctx,await ticket(ctx,tb,room));sockets.push(sa,sb);assert.equal(sa.seat,0);assert.equal(sb.seat,1);assert.equal(sa.state.game.players[0].name,'Student Alpha');assert(!('cash' in sa.state.game.players[1]));assert(!('cash' in sb.state.game.players[0]));assert(!('decks' in sa.state.game));
 console.log('both seats joined');const reuse=await open(ctx.base.replace('http','ws')+'/cash-quest/socket');sockets.push(reuse);const reused=closed(reuse.ws);reuse.ws.send(JSON.stringify({type:'join',...taTicket}));assert.equal(await reused,1008);
 console.log('ticket replay denied');assert.equal((await actions(sb,'unauthorized-roll-1',0,'setupRoll')).code,'NOT_ALLOWED');
 assert((await actions(sa,'starting-order-01',0,'setupRoll')).ok);let qa=await sa.wait(x=>x.type==='gameState'&&x.version===1),qb=await sb.wait(x=>x.type==='gameState'&&x.version===1);assert.deepEqual(qa.game.dice,qb.game.dice);assert.equal(qb.game.turn,1);
 console.log('first authoritative action verified');let persisted=await runInSchool(s._id,()=>Match.findOne({roomId:room}).lean());assert.equal(persisted.matchVersion,1);assert(!await runInSchool(s2._id,()=>Match.findOne({roomId:room}).lean()));assert.equal(await service.claim({schoolId:String(s._id),roomId:room},'competing-runtime'),null);
 const outstanding=await ticket(ctx,ta,room),lockedClose=closed(sa.ws);
 assert.equal((await req(ctx,'/api/cash-quest/access/'+a._id,{token:tt,method:'PATCH',body:{enabled:false}})).status,200);
 sa.ws.send(JSON.stringify({type:'gameAction',command:{id:'locked-attempt',version:1,action:'withdraw',args:{pin:'5821'}}}));assert.equal(await lockedClose,1008);
 const stale=await open(ctx.base.replace('http','ws')+'/cash-quest/socket');sockets.push(stale);const staleClose=closed(stale.ws);stale.ws.send(JSON.stringify({type:'join',...outstanding}));assert.equal(await staleClose,1013);
 assert.equal((await req(ctx,'/api/cash-quest/rooms/'+room+'/ticket',{token:ta,method:'POST'})).status,403);
 assert.equal((await req(ctx,'/api/cash-quest/access/'+a._id,{token:tt,method:'PATCH',body:{enabled:true}})).status,200);
 sa=await join(ctx,await ticket(ctx,ta,room));sockets.push(sa);assert.equal(sa.state.version,1);assert.equal(sa.state.game.players[0].cash,1500);
 assert.equal((await actions(sa,'wrong-pin-001',1,'withdraw',{pin:'1111'})).code,'PIN_REJECTED');
 assert((await actions(sa,'correct-pin-001',1,'withdraw',{pin:'5821'})).ok);qa=await sa.wait(x=>x.type==='gameState'&&x.version===2);qb=await sb.wait(x=>x.type==='gameState'&&x.version===2);assert(qa.game.players[0].botReplacement);assert.equal(qa.game.players[0].cash,1500);
 assert((await actions(sa,'rejoin-pin-001',2,'rejoin',{pin:'5821'})).ok);qa=await sa.wait(x=>x.type==='gameState'&&x.version===3);await sb.wait(x=>x.type==='gameState'&&x.version===3);assert.equal(qa.game.players[0].rejoinAfterTurn,1);
 const stored=await runInSchool(s._id,()=>Pin.findOne({teacherId:assigned._id}).select('+hash +salt').lean());assert(stored.hash&&stored.hash!=='5821');assert.equal(await runInSchool(s._id,async()=>Number((await User.findById(a._id).lean()).xp)),xpBefore);
 console.log('PIN withdrawal and rejoin verified');const bEnd=closed(sb.ws);await runInSchool(s._id,()=>User.updateOne({_id:b._id},{$set:{isArchived:true}}));sb.ws.send(JSON.stringify({type:'gameAction',command:{id:'archived-attempt',version:3,action:'setupRoll',args:{}}}));assert.equal(await bEnd,1008);
 assert.equal((await req(ctx,'/api/cash-quest/rooms/'+room+'/ticket',{token:tb,method:'POST'})).status,403);
 sa.ws.terminate();await ctx.close();ctx=await boot();const recovered=await join(ctx,await ticket(ctx,ta,room));sockets.push(recovered);assert.equal(recovered.state.version,3);assert.equal(recovered.state.game.players[0].cash,1500);assert.equal(recovered.state.game.players[0].rejoinAfterTurn,1);let dup=await actions(recovered,'correct-pin-001',1,'withdraw',{pin:'5821'});assert(dup.ok&&dup.duplicate);assert.equal(await runInSchool(s._id,async()=>Number((await User.findById(a._id).lean()).xp)),xpBefore);
 t.diagnostic('Actual password sign-in, two-school isolation, assigned staff, single-use ticket, private projections, Mongo commit/restart, archive revocation and unchanged academic XP verified.');
});
