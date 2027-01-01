const assert = require('node:assert/strict');
const test = require('node:test');
const mongoose = require('mongoose');
const {runInSchool} = require('../src/utils/schoolScope');
const schoolService = require('../src/services/school.service');
const User = require('../src/models/User');
const School = require('../src/models/School');
const auth = require('../src/services/auth.service');
const uri = process.env.FOCUS_TEST_MONGO_URI;
test('authorised quick fill returns only current curated avatar and isolates school and role', {skip: !uri}, async () => {
  assert.match(uri, /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\//);
  await mongoose.connect(uri,{dbName:'focus_quickfill_avatar_'+process.pid+'_'+Date.now()});
  try {
    await schoolService.migrateCurrentSchool();
    const school = await schoolService.currentSchool();
    const other = await School.create({name:'Other fictional school',xpTrackingStartedAt:new Date()});
    await runInSchool(other._id,async()=>User.create({name:'Foreign',email:'foreign@example.invalid',role:'student',passwordHash:'fixture',avatarSeed:'Ethan'}));
    await runInSchool(school._id,async()=>{
      const student=await User.create({name:'Fictional Learner',email:'learner@example.invalid',role:'student',passwordHash:'fixture',avatarSeed:'Noah',avatar:'https://untrusted.example.invalid/tracking'});
      await User.create({name:'Fictional teacher',email:'teacher@example.invalid',role:'teacher',passwordHash:'fixture',avatarSeed:'Maya'});
      await User.create({name:'No preset',email:'other@example.invalid',role:'student',passwordHash:'fixture',avatarSeed:'private-name',avatar:'https://untrusted.example.invalid/tracking'});
      const read=()=>auth.listDemoAccounts({role:'student',accessGroup:'student'});
      let rows=await read();
      assert.equal(rows.length,2);
      let learner=rows.find(v=>v.name==='Fictional Learner');
      assert.equal(new URL(learner.avatar).hostname,'api.dicebear.com');
      assert.equal(new URL(learner.avatar).searchParams.get('seed'),'Noah');
      assert.equal(new URL(learner.avatar).searchParams.get('hair'),'short02');
      assert.equal(rows.find(v=>v.name==='No preset').avatar,'');
      assert.equal(learner.passwordHash,undefined);
      assert.equal(learner.avatarSeed,undefined);
      assert.equal(rows.some(v=>v.name==='Foreign'),false);
      assert.equal(rows.some(v=>v.role==='teacher'),false);
      await User.updateOne({_id:student._id},{$set:{avatarSeed:'Maya'}});
      rows=await read();
      assert.equal(new URL(rows.find(v=>v.name==='Fictional Learner').avatar).searchParams.get('seed'),'Maya');
      await assert.rejects(auth.listDemoAccounts({role:'student',accessGroup:'staff'}));
    });
  } finally {await mongoose.connection.dropDatabase();await mongoose.disconnect();}
});
