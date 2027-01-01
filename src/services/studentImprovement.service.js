const Draft = require('../models/StudentImprovementDraft');
const resultService = require('./result.service');
const fail=(statusCode,message)=>Object.assign(new Error(message),{statusCode});
async function validateResult(studentId,resultPackageId) {
  const result=await resultService.getResultPackageForStudent({studentId,resultPackageId});
  const count=result.missionType==='ESSAY_BUILDER'?1:result.missionType==='THEORY'&&Array.isArray(result.evidence?.questions)?result.evidence.questions.length:0;
  if(!count) throw fail(400,'Only saved Theory and Essay answers can be improved here.');
  return count;
}
async function getDraft({studentId,resultPackageId}) {
  await validateResult(studentId,resultPackageId);
  const draft=await Draft.findOne({studentId,resultPackageId}).lean();
  return {answers:(draft?.answers||[]).map(a=>({index:a.index,text:a.text})),updatedAt:draft?.updatedAt||null};
}
async function saveDraft({studentId,resultPackageId,answers}) {
  const count=await validateResult(studentId,resultPackageId);
  if(!Array.isArray(answers)||answers.length>count||answers.length>100) throw fail(422,'Invalid improvement answers.');
  const indexes=new Set();
  let length=0;
  for(const answer of answers){
    if(!answer||Object.keys(answer).some(k=>!['index','text'].includes(k))||!Number.isInteger(answer.index)||answer.index<0||answer.index>=count||indexes.has(answer.index)||typeof answer.text!=='string'||answer.text.length>12000) throw fail(422,'Invalid improvement answer.');
    indexes.add(answer.index);length+=answer.text.length;
  }
  if(length>60000) throw fail(422,'Improvement draft exceeds the text limit.');
  // No grading or mission service is called; this is a separate upsert only.
  const row=await Draft.findOneAndUpdate({studentId,resultPackageId},{$set:{answers},$setOnInsert:{studentId,resultPackageId}},{upsert:true,new:true,runValidators:true}).lean();
  return {answers:row.answers.map(a=>({index:a.index,text:a.text})),updatedAt:row.updatedAt};
}
module.exports={getDraft,saveDraft};
