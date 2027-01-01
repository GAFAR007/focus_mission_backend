// Private revision workspace: intentionally separate from ResultPackage,
// Mission, StudentProgress, teacher drafts and portfolio exports.
const mongoose = require('mongoose');
const schema = new mongoose.Schema({
  studentId:{type:mongoose.Schema.Types.ObjectId,ref:'User',required:true,immutable:true},
  resultPackageId:{type:mongoose.Schema.Types.ObjectId,ref:'ResultPackage',required:true,immutable:true},
  answers:[new mongoose.Schema({index:{type:Number,required:true,min:0},text:{type:String,default:'',maxlength:12000}},{_id:false})],
},{timestamps:true});
require('../utils/schoolScope').schoolScopedSchema(schema);
schema.index({schoolId:1,studentId:1,resultPackageId:1},{unique:true,name:'unique_student_improvement_result'});
module.exports = mongoose.model('StudentImprovementDraft',schema);
