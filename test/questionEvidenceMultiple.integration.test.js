const assert = require('node:assert/strict');
const test = require('node:test');
const mongoose = require('mongoose');
const {runInSchool} = require('../src/utils/schoolScope');
const schoolService = require('../src/services/school.service');
const User = require('../src/models/User');
const Subject = require('../src/models/Subject');
const Mission = require('../src/models/Mission');
const File = require('../src/models/QuestionEvidenceFile');
const service = require('../src/services/questionEvidence.service');
const uri = process.env.FOCUS_TEST_MONGO_URI;
test('real database preserves multiple uploads and removes only the requested file', {skip: !uri}, async () => {
  assert.match(uri, /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\//);
  await mongoose.connect(uri, {dbName: 'focus_evidence_multiple_' + process.pid + '_' + Date.now()});
  try {
    await schoolService.migrateCurrentSchool();
    const school = await schoolService.currentSchool();
    await File.init();
    await runInSchool(school._id, async () => {
      const student = await User.create({name:'Synthetic student',email:'student@example.invalid',role:'student',passwordHash:'fixture'});
      const other = await User.create({name:'Other synthetic student',email:'other@example.invalid',role:'student',passwordHash:'fixture'});
      const teacher = await User.create({name:'Synthetic teacher',email:'teacher@example.invalid',role:'teacher',passwordHash:'fixture'});
      const subject = await Subject.create({name:'Mathematics',icon:'math'});
      const mission = await Mission.create({studentId:student._id,subjectId:subject._id,createdBy:teacher._id,title:'Synthetic evidence Q5',taskCodes:['P1'],sessionType:'morning',status:'published',availableOnDate:'2026-09-01',availableOnDay:'Tuesday',questions:Array.from({length:5},(_,i)=>({id:'q'+i,prompt:'Question '+i,options:['A','B','C','D'],correctIndex:0,allowStudentUpload:i===0}))});
      const scope = {actorId:student._id,actorRole:'student',missionId:mission._id,questionIndex:0};
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aewsAAAAASUVORK5CYII=', 'base64');
      const upload = name => service.uploadQuestionEvidence({...scope,append:true,file:{originalname:name,mimetype:'image/png',buffer:png}});
      const first = await upload('first.png');
      const second = await upload('second.png');
      const files = await service.listMissionQuestionEvidence(scope);
      assert.equal(files.length,2);
      assert.notEqual(first.id,second.id);
      await assert.rejects(service.removeDraftQuestionEvidence(scope),e=>e.code==='EVIDENCE_FILE_ID_REQUIRED');
      await assert.rejects(service.removeDraftQuestionEvidence({...scope,actorId:other._id,evidenceId:first.id}),e=>e.code==='EVIDENCE_ACCESS_DENIED');
      await service.removeDraftQuestionEvidence({...scope,evidenceId:first.id});
      const remaining = await service.listMissionQuestionEvidence(scope);
      assert.equal(remaining.length,1);
      assert.equal(remaining[0].id,second.id);
      const data = await service.openEvidenceDownload({...scope,evidenceId:second.id});
      const bytes=[]; for await (const chunk of data.stream) bytes.push(chunk);
      assert.deepEqual(Buffer.concat(bytes),png);
      await assert.rejects(service.uploadQuestionEvidence({...scope,questionIndex:1,append:true,file:{originalname:'denied.png',mimetype:'image/png',buffer:png}}),e=>e.code==='STUDENT_UPLOAD_DISABLED');
    });
  } finally {await mongoose.connection.dropDatabase();await mongoose.disconnect();}
});
