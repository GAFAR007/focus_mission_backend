const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const {runInSchool} = require('../src/utils/schoolScope');
const Paper = require('../src/models/StandalonePaper');
const Subject = require('../src/models/Subject');
const User = require('../src/models/User');
const {addStandaloneDraftPictures} = require('../src/services/standalonePaper.service');
const uri = process.env.FOCUS_TEST_MONGO_URI;
const image = {imageDataUrl:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQ1sAAAAASUVORK5CYII=',imageDescription:'An accessible illustration'};
test('batch attaches 55 pictures atomically to a teacher-owned draft without changing content', {skip: !uri}, async () => {
  assert.match(uri, /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\//);
  await mongoose.connect(uri, {dbName: 'paper_image_batch_' + Date.now()});
  const ids = () => new mongoose.Types.ObjectId();
  const school = ids(), teacher = ids(), student = ids(), subject = ids();
  try {
    await User.collection.insertMany([{_id:teacher,schoolId:school,role:'teacher',name:'Teacher',email:'teacher@fixture.invalid'}, {_id:student,schoolId:school,role:'student',name:'Learner',email:'learner@fixture.invalid'}]);
    await Subject.collection.insertOne({_id:subject,schoolId:school,name:'Business'});
    await runInSchool(school, async () => {
      const paper = await Paper.create({teacherId:teacher, studentId:student, subjectId:subject,
        paperKind:'TEST', sessionType:'morning', title:'Fixture draft', status:'draft',
        items:Array.from({length:55}, (_, i) => ({itemType:'OBJECTIVE',prompt:'Choose ' + i,options:['A','B','C','D'],correctIndex:2}))});
      const pictures = Array.from({length:55}, (_, itemIndex) => ({...image,itemIndex}));
      const load = () => Paper.findById(paper._id).lean();
      const before = await load();
      const args = {teacherId:teacher,paperId:paper._id,payload:{expectedUpdatedAt:before.updatedAt.toISOString(),pictures}};
      await assert.rejects(addStandaloneDraftPictures({...args,teacherId:student}), {statusCode:403});
      await assert.rejects(runInSchool(ids(), () => addStandaloneDraftPictures(args)), {statusCode:404});
      await assert.rejects(addStandaloneDraftPictures({...args,payload:{...args.payload,pictures:[pictures[0], {...pictures[1],imageDescription:''}]}}), {statusCode:400});
      assert.deepEqual(await load(),before);
      const attempts = await Promise.allSettled([addStandaloneDraftPictures(args),addStandaloneDraftPictures(args)]);
      assert.equal(attempts.filter(r => r.status === 'fulfilled').length,1);
      assert.equal(attempts.filter(r => r.status === 'rejected' && r.reason.statusCode === 409).length,1);
      const after = await load();
      assert.equal(after.status,'draft'); assert.equal(after.title,before.title);
      assert.ok(after.updatedAt > before.updatedAt);
      assert.deepEqual(after.items.map(x => [x.prompt,x.options,x.correctIndex]),before.items.map(x => [x.prompt,x.options,x.correctIndex]));
      assert.ok(after.items.every(x => x.imageDataUrl === image.imageDataUrl && x.imageDescription === image.imageDescription));
      await Paper.updateOne({_id:paper._id},{$set:{status:'published',publishedAt:new Date()}});
      const published = await load();
      await assert.rejects(addStandaloneDraftPictures({...args,payload:{...args.payload,expectedUpdatedAt:published.updatedAt.toISOString()}}), {statusCode:409});
      assert.deepEqual(await load(),published);
    });
  } finally { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); }
});
