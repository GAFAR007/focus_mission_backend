const test=require("node:test"),assert=require("node:assert/strict"),mongoose=require("mongoose");
const {runInSchool}=require("../src/utils/schoolScope");
const schoolService=require("../src/services/school.service");
const User=require("../src/models/User"),Subject=require("../src/models/Subject"),Unit=require("../src/models/Unit"),Mission=require("../src/models/Mission"),Timetable=require("../src/models/Timetable"),ResultPackage=require("../src/models/ResultPackage");
const {reuseMissionDraft}=require("../src/services/teacher.service");
const uri=process.env.FOCUS_TEST_MONGO_URI;
test("assigned mission reuse creates an independent target draft and protects original result, content, unit and permissions",{skip:!uri},async()=>{
 assert.match(uri,/^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\//);
 const dbName="assigned_mission_reuse_"+Date.now();
 await mongoose.connect(uri,{dbName});
 try {
  await schoolService.migrateCurrentSchool(); const school=await schoolService.currentSchool();
  await runInSchool(school._id,async()=>{
   const learner=await User.create({role:"student",name:"Synthetic original",email:"original@fixture.invalid",passwordHash:"fixture"});
   const target=await User.create({role:"student",name:"Synthetic target",email:"target@fixture.invalid",passwordHash:"fixture"});
   const other=await User.create({role:"student",name:"Synthetic unassigned",email:"other@fixture.invalid",passwordHash:"fixture"});
   const teacher=await User.create({role:"teacher",name:"Synthetic teacher",email:"teacher@fixture.invalid",passwordHash:"fixture",assignedStudents:[learner._id,target._id],subjectSpecialty:"Business"});
   const wrongTeacher=await User.create({role:"teacher",name:"Other teacher",email:"wrong@fixture.invalid",passwordHash:"fixture",assignedStudents:[learner._id,target._id],subjectSpecialty:"Business"});
   const subject=await Subject.create({name:"Business",icon:"business"});
   const unit=await Unit.create({subjectId:subject._id,unitNumber:11,title:"Business Online"});
   await Timetable.create({studentId:target._id,day:"Monday",morningSubject:subject._id,morningTeacherId:teacher._id,afternoonSubject:subject._id,afternoonTeacherId:teacher._id});
   const questions=Array.from({length:5},(_,i)=>({prompt:"Question "+i,options:["Correct","Wrong 1","Wrong 2","Wrong 3"],correctIndex:0,learningText:"Learn "+i,allowStudentUpload:i===0}));
   const source=await Mission.create({studentId:learner._id,createdBy:teacher._id,subjectId:subject._id,unitId:unit._id,learningObjective:"Shared P1 learning objective",title:"Objective questions",status:"published",sessionType:"morning",draftFormat:"QUESTIONS",taskCodes:["P1"],questions,completedAt:new Date(),latestScoreCorrect:5,latestScoreTotal:5,latestScorePercent:100,latestXpEarned:30});
   const originalResult=await ResultPackage.create({studentId:learner._id,teacherId:teacher._id,subjectId:subject._id,missionId:source._id,missionType:"QUESTIONS",meta:{studentName:"Synthetic original",studentId:String(learner._id),missionTitle:"Objective questions",submitTime:new Date(),score:{correct:5,total:5,percent:100}},evidence:{format:"QUESTIONS",questions:[{studentAnswer:"PRIVATE ORIGINAL ANSWER"}]}});
   await Mission.updateOne({_id:source._id},{$set:{latestResultPackageId:originalResult._id}});
   const before=await Mission.findById(source._id).lean();
   const resultBefore=await ResultPackage.findById(originalResult._id).lean();
   const args={targetStudentId:String(target._id),targetDate:"2099-01-05",sessionType:"morning",shuffleQuestionOrder:false,shuffleAnswerOptions:false};
   await assert.rejects(reuseMissionDraft(String(wrongTeacher._id),String(source._id),args),/not found/);
   await assert.rejects(reuseMissionDraft(String(teacher._id),String(source._id),{...args,targetStudentId:String(other._id)}),/assigned students/);
   const copy=await reuseMissionDraft(String(teacher._id),String(source._id),args);
   const saved=await Mission.findById(copy.id).lean();
   assert.notEqual(copy.id,String(source._id)); assert.equal(saved.status,"draft");assert.equal(String(saved.studentId),String(target._id));assert.equal(String(saved.unitId),String(unit._id));assert.equal(saved.learningObjective,before.learningObjective);assert.deepEqual(saved.taskCodes,before.taskCodes);
   assert.deepEqual(saved.questions.map(q=>({prompt:q.prompt,options:q.options,correctIndex:q.correctIndex,allowStudentUpload:q.allowStudentUpload})),before.questions.map(q=>({prompt:q.prompt,options:q.options,correctIndex:q.correctIndex,allowStudentUpload:q.allowStudentUpload})));
   assert.equal(saved.latestResultPackageId,null);assert.equal(saved.latestXpEarned,0);assert.equal(saved.latestScoreTotal,0);assert.equal(saved.publishedAt,null);assert.ok(!saved.completedAt);
   assert.deepEqual(await Mission.findById(source._id).lean(),before);assert.deepEqual(await ResultPackage.findById(originalResult._id).lean(),resultBefore);assert.equal(await ResultPackage.countDocuments({missionId:saved._id}),0);
   await assert.rejects(reuseMissionDraft(String(teacher._id),String(source._id),args),/already been reused/);
  });
 } finally {await mongoose.connection.dropDatabase();await mongoose.disconnect();}
});
