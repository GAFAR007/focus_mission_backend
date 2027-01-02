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
test('automatic turn after purchases and decisions, doubles and disconnected mover',{skip:!uri},async t=>{
 assert.match(uri,/^mongodb:\/\/127\.0\.0\.1:\d+\//);const dbName='cashquest_auto_'+Date.now();await mongoose.connect(uri,{dbName});const ctx=await boot();const sockets=[];
 t.after(async()=>{for(const c of sockets)c.ws.terminate();await ctx.close();assert(mongoose.connection.name.startsWith('cashquest_auto_'));await mongoose.connection.dropDatabase();await mongoose.disconnect()});
 const school=await School.create({name:'Auto Turn Fixture',active:true,xpTrackingStartedAt:new Date()}),hash=await bcrypt.hash(password,5);
 const [a,b]=await runInSchool(school._id,()=>User.insertMany([{email:'auto-a@fixture.invalid',name:'A',role:'student',passwordHash:hash},{email:'auto-b@fixture.invalid',name:'B',role:'student',passwordHash:hash}]));
 const teacher=await runInSchool(school._id,()=>User.create({email:'auto-teacher@fixture.invalid',name:'Teacher',role:'teacher',passwordHash:hash,assignedStudents:[a._id,b._id]}));
 const [ta,tb,tt]=await Promise.all([a,b,teacher].map(u=>login(ctx,u.email)));
 for(const pupil of [a,b])assert.equal((await req(ctx,'/api/cash-quest/access/'+pupil._id,{token:tt,method:'PATCH',body:{enabled:true}})).status,200);
 async function scenario(prepare){const r=await req(ctx,'/api/cash-quest/rooms',{token:tt,method:'POST',body:{studentIds:[String(a._id),String(b._id)]}});assert.equal(r.status,200);const room=r.data.roomId;const {E}=require('../src/services/cashQuest/game.cjs');await runInSchool(school._id,async()=>{const doc=await Match.findOne({roomId:room}).lean();prepare(doc.state.game,E);await Match.updateOne({roomId:room},{$set:{state:doc.state}})});const x=await join(ctx,await ticket(ctx,ta,room)),y=await join(ctx,await ticket(ctx,tb,room));sockets.push(x,y);return{room,x,y}}
 let buy=await scenario(g=>{g.setup=null;g.phase='buy';g.turn=0;g.players[0].pos=5;g.extraRoll=false});
 assert((await actions(buy.x,'auto-buy-001',0,'buy')).ok);const x1=await buy.x.wait(q=>q.type==='gameState'&&q.version===1);assert.equal(x1.game.phase,'end');const y1=await buy.y.wait(q=>q.type==='gameState'&&q.version===1);assert.equal(y1.game.owners[5],0);buy.x.ws.terminate();
 const y2=await buy.y.wait(q=>q.type==='gameState'&&q.version===2);assert.equal(y2.game.turn,1);assert.equal(y2.game.phase,'roll');assert.equal(y2.game.owners[5],0);
 console.log('PASS automatic next player even when buyer disconnects');
 let doubles=await scenario(g=>{g.setup=null;g.phase='buy';g.turn=0;g.players[0].pos=5;g.extraRoll=true;g.doubles=1});
 assert((await actions(doubles.x,'auto-double-001',0,'buy')).ok);await doubles.x.wait(q=>q.type==='gameState'&&q.version===1);const same=await doubles.x.wait(q=>q.type==='gameState'&&q.version===2);assert.equal(same.game.turn,0);assert.equal(same.game.phase,'roll');assert.equal(same.game.doubles,1);
 console.log('PASS doubles auto-advance to same player roll');
 let auction=await scenario((g,E)=>{g.setup=null;g.phase='buy';g.turn=0;g.players[0].pos=5;E.skip(g)});
 await new Promise(r=>setTimeout(r,2100));const persisted=await runInSchool(school._id,()=>Match.findOne({roomId:auction.room}).lean());assert.equal(persisted.matchVersion,0);assert.equal(persisted.state.game.phase,'auction');
 assert((await actions(auction.x,'auto-bid-001',0,'bid',{amount:10})).ok);assert((await actions(auction.y,'auto-pass-001',1,'passBid')).ok);const a3=await auction.y.wait(q=>q.type==='gameState'&&q.version===3);assert.equal(a3.game.turn,1);assert.equal(a3.game.owners[5],0);
 console.log('PASS auction stays open until resolved; then advances automatically');
 let debt=await scenario(g=>{g.setup=null;g.phase='debt';g.turn=0;g.players[0].cash=25;g.debt={from:0,to:null,amount:200,after:'end'}});
 await new Promise(r=>setTimeout(r,1800));const d=await runInSchool(school._id,()=>Match.findOne({roomId:debt.room}).lean());assert.equal(d.matchVersion,0);assert.equal(d.state.game.phase,'debt');
 console.log('PASS unsettled debt is never skipped');
});
