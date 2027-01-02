'use strict';const {test}=require('node:test'),assert=require('node:assert/strict'),mongoose=require('mongoose'),crypto=require('node:crypto');
const User=require('../src/models/User'),Match=require('../src/models/CashQuestMatch'),School=require('../src/models/School'),{runInSchool}=require('../src/utils/schoolScope'),service=require('../src/services/cashQuest.service'),{createMatch}=require('../src/services/cashQuest/game.cjs'),{serialize}=require('../src/services/cashQuest/store.cjs');
const uri=process.env.CQ_TEST_MONGO_URI||process.env.FOCUS_TEST_MONGO_URI;
test('completed games get 30-day TTL; active games do not expire',{skip:!uri},async t=>{
 assert.match(uri,/^mongodb:\/\/127\.0\.0\.1:\d+\//);const dbName='cashquest_retention_'+Date.now();await mongoose.connect(uri,{dbName});
 t.after(async()=>{assert.equal(mongoose.connection.name,dbName);await mongoose.connection.dropDatabase();await mongoose.disconnect()});
 const s=await School.create({name:'Retention fixture',xpTrackingStartedAt:new Date()}),owner=crypto.randomUUID();
 const fixtureUsers=await runInSchool(s._id,()=>User.create([{name:'Fixture Teacher',email:'teacher@retention.invalid',role:'teacher',passwordHash:'fixture-only'},...Array.from({length:2},(_,i)=>({name:'Fixture '+(i+1),email:'pupil'+i+'@retention.invalid',role:'student',passwordHash:'fixture-only'}))]));
 const teacherId=fixtureUsers[0]._id,seats=fixtureUsers.slice(1).map(u=>({studentId:u._id,displayName:u.name}));
 await Match.createIndexes();
 const indexes=await Match.collection.indexes();const ttl=indexes.find(i=>i.name==='cashquest_completed_expiry');
 assert.equal(ttl.expireAfterSeconds,0);assert.deepEqual(ttl.partialFilterExpression,{status:'finished'});
 async function create(){return runInSchool(s._id,()=>Match.create({roomId:crypto.randomUUID(),teacherId,seats,state:serialize(createMatch(seats.map(x=>x.displayName))),engineOwner:owner,leaseUntil:new Date(Date.now()+60000)}))}
 const active=await create(),completed=await create();let next=createMatch(seats.map(x=>x.displayName));next.game.phase='finished';next.version=1;next.game.winner='Fixture 1';
 const now=Date.now(),identity={schoolId:String(s._id),roomId:completed.roomId};
 const record=await service.commit(identity,owner,0,next);assert(record);assert.equal(record.status,'finished');assert.equal(record.expiresAt-record.finishedAt,30*86400000);assert(record.finishedAt.getTime()>=now);
 const unchanged=await runInSchool(s._id,()=>Match.findOne({roomId:active.roomId}).lean());assert.equal(unchanged.expiresAt,null);assert.equal(unchanged.status,'active');
 assert.equal(await service.commit(identity,owner,1,next),null);
});
