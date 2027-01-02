/**
 * Local production-like load: real Focus Mission logins, 5 Mongo-backed games,
 * 30 WebSocket clients and 500 legal versioned actions.
 */
'use strict';
process.env.NODE_ENV='test';process.env.LOG_LOGIN_TOKEN='false';process.env.JWT_SECRET=require('node:crypto').randomBytes(32).toString('hex');
const {test}=require('node:test');const assert=require('node:assert/strict');const mongoose=require('mongoose'),bcrypt=require('bcryptjs'),express=require('express'),http=require('node:http');const {WebSocket}=require('ws');
const School=require('../src/models/School'),User=require('../src/models/User');const {runInSchool}=require('../src/utils/schoolScope');
const auth=require('../src/routes/auth.routes'),schoolMiddleware=require('../src/middleware/school.middleware');const {makeRuntime}=require('../src/services/cashQuest/runtime.cjs'),cashRoutes=require('../src/routes/cashQuest.routes');
const uri=process.env.CQ_TEST_MONGO_URI;const sleep=ms=>new Promise(r=>setTimeout(r,ms));const p95=a=>{a.sort((x,y)=>x-y);return Number(a[Math.ceil(a.length*.95)-1].toFixed(2))};
test('30 authenticated clients across five durable Mongo rooms',{skip:!uri},async t=>{
 assert.match(uri,/^mongodb:\/\/127\.0\.0\.1:\d+\//);await mongoose.connect(uri,{dbName:'cashquest_load_'+Date.now()});
 const app=express();app.use(express.json({limit:'16kb'}));const server=http.createServer(app),runtime=makeRuntime(server,{origins:[]});app.use('/api',schoolMiddleware.publicSchool);app.use('/api/auth',auth);app.use('/api/cash-quest',cashRoutes(runtime));await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port;const clients=[];
 t.after(async()=>{for(const c of clients)c.ws.terminate();await runtime.close();await new Promise(r=>server.close(r));assert(mongoose.connection.name.startsWith('cashquest_load_'));await mongoose.connection.dropDatabase();await mongoose.disconnect()});
 const school=await School.create({name:'Load Classroom Fixture',active:true,xpTrackingStartedAt:new Date()});const pass='Fixture-test-password-2027',hash=await bcrypt.hash(pass,5);
 const management=await runInSchool(school._id,()=>User.create({email:'manager@cq-load.invalid',name:'Fixture Manager',role:'management',passwordHash:hash}));
 const students=await runInSchool(school._id,()=>User.insertMany(Array.from({length:30},(_,i)=>({email:'p'+i+'@cq-load.invalid',name:'Fixture '+i,role:'student',passwordHash:hash,xp:123}))));
 async function req(path,token,method='GET',body){const r=await fetch(base+path,{method,headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});let data=await r.json();assert.equal(r.status,200,JSON.stringify(data));return data}
 async function login(u){return(await req('/api/auth/login',null,'POST',{email:u.email,password:pass})).token}
 const managerToken=await login(management);const tokens=[];for(let i=0;i<30;i+=5)tokens.push(...await Promise.all(students.slice(i,i+5).map(login)));
 for(const pupil of students)await req('/api/cash-quest/access/'+pupil._id,managerToken,'PATCH',{enabled:true});
 const metrics={ack:[],all:[],actions:0};
 function connect(roomId,token){return new Promise(async(resolve,reject)=>{try{const ticket=await req('/api/cash-quest/rooms/'+roomId+'/ticket',token,'POST');const ws=new WebSocket(base.replace('http','ws')+'/cash-quest/socket'),inbox=[],waiters=[];let latest;
 const c={ws,get latest(){return latest},wait:check=>new Promise((r,j)=>{const f=()=>{const i=inbox.findIndex(check);if(i>=0){clearTimeout(timer);waiters.splice(waiters.indexOf(f),1);r(inbox.splice(i,1)[0])}};const timer=setTimeout(()=>{waiters.splice(waiters.indexOf(f),1);j(Error('socket timeout'))},6000);waiters.push(f);f()})};clients.push(c);
 ws.on('message',b=>{const m=JSON.parse(b);if(m.type==='gameState')latest=m;inbox.push(m);for(const f of [...waiters])f()});await new Promise((r,j)=>{ws.once('open',r);ws.once('error',j)});ws.send(JSON.stringify({type:'join',...ticket}));await c.wait(m=>m.type==='joined');await c.wait(m=>m.type==='gameState');resolve(c)}catch(e){reject(e)}})}
 function actorOf(g){return g.phase==='building_request'?g.buildingRequest.pending[0]:g.phase==='mortgage_choice'?g.mortgageChoice.owner:g.phase==='auction'?g.auction.next:g.phase==='debt'?g.debt.from:g.phase==='rent'?g.rentDue.owner:g.turn}
 function choose(g,a){switch(g.phase){case'setup':return['setupRoll',{}];case'roll':case'jail':return['roll',{}];case'buy':return g.players[a].cash>=350?['buy',{}]:['skip',{}];case'end':return['end',{}];case'card':return['resolveCard',{}];case'rent':return['collectRent',{collect:true}];case'auction':return g.players[a].cash>=Math.max(10,g.auction.bid+10)+50&&g.auction.bid<50?['bid',{amount:Math.max(10,g.auction.bid+10)}]:['passBid',{}];case'debt':return g.players[a].cash>=g.debt.amount?['settleDebt',{}]:['bankrupt',{}];case'mortgage_choice':return['resolveMortgage',{clear:false}];case'building_request':return['respondBuilding',{tile:null}];default:throw Error('Phase '+g.phase)}}
 async function room(r){const selected=students.slice(r*6,r*6+6),created=await req('/api/cash-quest/rooms',managerToken,'POST',{studentIds:selected.map(x=>String(x._id))});const cs=await Promise.all(tokens.slice(r*6,r*6+6).map(token=>connect(created.roomId,token)));
 for(let i=0;i<100;i++){let g=cs[0].latest.game,v=cs[0].latest.version;if(g.phase==='finished')break;let a=actorOf(g),client=cs[a],[action,args]=choose(client.latest.game,a),id='room-'+r+'-action-'+String(i).padStart(6,'0');const start=performance.now();client.ws.send(JSON.stringify({type:'gameAction',command:{id,version:v,action,args}}));let ack=await client.wait(m=>m.type==='gameAck'&&m.id===id);
 if(!ack.ok&&action==='bankrupt'){for(const j of g.owners.map((o,j)=>o===a&&!g.mortgaged[j]?j:-1).filter(x=>x>=0)){const retry=id+'-mortgage-'+j;client.ws.send(JSON.stringify({type:'gameAction',command:{id:retry,version:v,action:'mortgage',args:{tile:j}}}));ack=await client.wait(m=>m.type==='gameAck'&&m.id===retry);if(ack.ok)break}}
 assert(ack.ok,JSON.stringify({phase:g.phase,action,ack}));metrics.ack.push(performance.now()-start);
 const states=await Promise.all(cs.map(c=>c.latest.version===v+1?Promise.resolve(c.latest):c.wait(m=>m.type==='gameState'&&m.version===v+1)));metrics.all.push(performance.now()-start);metrics.actions++;
 for(let j=0;j<6;j++){assert.deepEqual(states[j].game.dice,states[0].game.dice);assert.deepEqual(states[j].game.owners,states[0].game.owners);assert.deepEqual(states[j].game.players.map(p=>p.pos),states[0].game.players.map(p=>p.pos));for(let k=0;k<6;k++)if(k!==j)assert(!('cash' in states[j].game.players[k]));}
 await sleep(60)
 }return cs[0].latest.version}
 const start=performance.now(),versions=await Promise.all(Array.from({length:5},(_,r)=>room(r)));t.diagnostic(JSON.stringify({clients:30,rooms:5,versions,actions:metrics.actions,ackP95Ms:p95(metrics.ack),allP95Ms:p95(metrics.all),durationMs:Math.round(performance.now()-start),mismatches:0,privacyLeaks:0}));assert.equal(metrics.actions,500);
});
