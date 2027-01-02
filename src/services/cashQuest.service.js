/**
 * WHAT: Authenticated room provisioning, school membership, PIN verification
 * and version-fenced game persistence.
 * WHY: Reuse Focus Mission identities; avoid database work per animation frame.
 * HOW: Existing protect/schoolScope establishes identity; Mongo atomic commits
 * before acknowledgement; no learner assessments, XP, or live accounts touched.
 */
'use strict';
const crypto=require('node:crypto');const mongoose=require('mongoose');const {promisify}=require('node:util');
const User=require('../models/User');const Match=require('../models/CashQuestMatch');const Pin=require('../models/CashQuestTeacherPin');const Access=require('../models/CashQuestAccess');
const engine=require('./cashQuest/game.cjs');const {serialize,hydrate}=require('./cashQuest/store.cjs');
const {runInSchool}=require('../utils/schoolScope');const scrypt=promisify(crypto.scrypt);
const fail=(statusCode,code,message)=>Object.assign(new Error(message),{statusCode,code});
const ID=x=>typeof x==='string'&&mongoose.isValidObjectId(x)&&/^[0-9a-f]{24}$/i.test(x),roomID=x=>typeof x==='string'&&/^[a-f0-9-]{36}$/.test(x);
const clean=d=>({roomId:d.roomId,status:d.status,studentNames:d.seats.map(x=>x.displayName),version:d.matchVersion});
async function staff(user){if(!['teacher','management'].includes(user.sourceRole))throw fail(403,'STAFF_REQUIRED','Staff permission required.');const u=await User.findOne({_id:user.id,role:user.sourceRole,isArchived:{$ne:true}}).lean();if(!u)throw fail(403,'STAFF_REQUIRED','Staff permission required.');return u}
async function enabled(id){return !!await Access.exists({studentId:id,enabled:true})}
async function studentAccess(user,id){
 const teacher=await staff(user);
 if(!ID(id))throw fail(400,'INVALID_STUDENT','Select a student.');
 if(teacher.role==='teacher'&&!teacher.assignedStudents.some(x=>String(x)===id))throw fail(403,'UNASSIGNED','Only an assigned teacher can change access.');
 if(!await User.exists({_id:id,role:'student',isArchived:{$ne:true}}))throw fail(404,'STUDENT_UNAVAILABLE','Student unavailable.');
 return {enabled:await enabled(id)};
}
async function setAccess(user,id,value){
 await studentAccess(user,id);
 if(typeof value!=='boolean')throw fail(400,'INVALID_ACCESS','Select locked or unlocked.');
 const result=await Access.findOneAndUpdate({studentId:id},{$set:{enabled:value,updatedBy:user.id},$setOnInsert:{studentId:id}},{upsert:true,returnDocument:'after'});
 return {enabled:result.enabled};
}
async function availability(user){return {available:true,enabled:user.sourceRole==='student'?await enabled(user.id):true}}
async function requireEnabled(user){if(user.sourceRole==='student'&&!await enabled(user.id))throw fail(403,'GAME_LOCKED','Cash Quest is locked by your teacher.')}
async function createRoom(user,ids){
 const teacher=await staff(user);if(!Array.isArray(ids)||ids.length<2||ids.length>6||!ids.every(ID)||new Set(ids).size!==ids.length)throw fail(400,'INVALID_SEATS','Select two to six distinct students.');
 if(teacher.role==='teacher'&&!ids.every(id=>teacher.assignedStudents.some(x=>String(x)===id)))throw fail(403,'UNASSIGNED','Only assigned students can join this room.');
 const pupils=await User.find({_id:{$in:ids},role:'student',isArchived:{$ne:true}}).select('name').lean();if(pupils.length!==ids.length)throw fail(404,'STUDENT_UNAVAILABLE','A student is unavailable.');
 const grants=await Access.countDocuments({studentId:{$in:ids},enabled:true});if(grants!==ids.length)throw fail(403,'GAME_LOCKED','Unlock Cash Quest for all selected students first.');
 const names=ids.map(id=>pupils.find(p=>String(p._id)===id).name.slice(0,80));
 const match=engine.createMatch(names);const d=await Match.create({roomId:crypto.randomUUID(),teacherId:user.id,seats:ids.map((studentId,i)=>({studentId,displayName:names[i]})),state:serialize(match),matchVersion:0});
 return clean(d)
}
async function listRooms(user){await requireEnabled(user);const filter=user.sourceRole==='student'?{'seats.studentId':user.id}:['teacher','management'].includes(user.sourceRole)?{teacherId:user.id}:null;if(!filter)throw fail(403,'FORBIDDEN','Room access denied.');return(await Match.find({...filter,status:'active'}).select('roomId seats status matchVersion').lean()).map(clean)}
async function membership(user,roomId){if(user.sourceRole!=='student'||!roomID(roomId))throw fail(403,'ROOM_DENIED','Room access denied.');await requireEnabled(user);const d=await Match.findOne({roomId,'seats.studentId':user.id,status:'active'}).lean();if(!d)throw fail(404,'ROOM_DENIED','Room is unavailable.');const active=await User.exists({_id:user.id,role:'student',isArchived:{$ne:true}});if(!active)throw fail(403,'ROOM_DENIED','Room access denied.');return{record:d,seat:d.seats.findIndex(x=>String(x.studentId)===user.id),schoolId:user.schoolId,userId:user.id,roomId}}
async function setPin(user,value){await staff(user);if(typeof value!=='string'||!/^\d{4}$/.test(value))throw fail(400,'PIN_FORMAT','Enter a four-digit PIN.');const salt=crypto.randomBytes(16).toString('hex'),hash=(await scrypt(value,salt,32)).toString('hex');await Pin.findOneAndUpdate({teacherId:user.id},{$set:{salt,hash},$setOnInsert:{teacherId:user.id}},{upsert:true});return{configured:true}}
async function verifyPin(identity,value,record){
 if(typeof value!=='string'||!/^\d{4}$/.test(value))return false;
 return runInSchool(identity.schoolId,async()=>{const teacher=await User.findOne({_id:record.teacherId,role:{$in:['teacher','management']},isArchived:{$ne:true}}).select('role assignedStudents').lean();if(!teacher)return false;
 if(teacher.role==='teacher'&&!teacher.assignedStudents.some(id=>String(id)===identity.userId))return false;
 const pin=await Pin.findOne({teacherId:record.teacherId}).select('+salt +hash').lean();if(!pin)return false;const given=await scrypt(value,pin.salt,32);return crypto.timingSafeEqual(given,Buffer.from(pin.hash,'hex'))})
}
const leaseMs=6000;
async function claim(identity,owner){return runInSchool(identity.schoolId,()=>Match.findOneAndUpdate({roomId:identity.roomId,status:'active',$or:[{engineOwner:owner},{engineOwner:null},{leaseUntil:{$lte:new Date()}}]},{$set:{engineOwner:owner,leaseUntil:new Date(Date.now()+leaseMs)}},{returnDocument:"after"}).lean())}
async function renew(identity,owner){return runInSchool(identity.schoolId,()=>Match.updateOne({roomId:identity.roomId,engineOwner:owner,leaseUntil:{$gt:new Date()}},{$set:{leaseUntil:new Date(Date.now()+leaseMs)}}))}
async function release(identity,owner){return runInSchool(identity.schoolId,()=>Match.updateOne({roomId:identity.roomId,engineOwner:owner},{$set:{engineOwner:null,leaseUntil:null}}))}
async function read(identity){return runInSchool(identity.schoolId,()=>Match.findOne({roomId:identity.roomId}).lean())}
const completedRetentionMs=30*24*60*60*1000;
async function commit(identity,owner,expected,next){
 const now=new Date(),finished=next.game.phase==='finished';
 const updates={state:serialize(next),matchVersion:next.version,status:finished?'finished':'active',leaseUntil:new Date(now.getTime()+leaseMs)};
 if(finished){updates.finishedAt=now;updates.expiresAt=new Date(now.getTime()+completedRetentionMs)}
 return runInSchool(identity.schoolId,()=>Match.findOneAndUpdate({roomId:identity.roomId,status:'active',engineOwner:owner,matchVersion:expected,leaseUntil:{$gt:now}},{$set:updates},{returnDocument:"after"}).lean())
}
async function activeStudent(identity){return runInSchool(identity.schoolId,async()=>!!await User.exists({_id:identity.userId,role:'student',isArchived:{$ne:true}})&&await enabled(identity.userId))}
const restore=doc=>hydrate(doc.state,engine.rng);
module.exports={studentAccess,setAccess,availability,requireEnabled,createRoom,listRooms,membership,setPin,verifyPin,claim,renew,release,read,commit,activeStudent,restore,fail,leaseMs};
