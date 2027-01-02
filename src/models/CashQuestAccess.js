/** School-scoped Cash Quest permission; independent of academic records and Pong. */
const mongoose = require('mongoose');
const schema=new mongoose.Schema({
 studentId:{type:mongoose.Schema.Types.ObjectId,ref:'User',required:true},
 enabled:{type:Boolean,default:false},
 updatedBy:{type:mongoose.Schema.Types.ObjectId,ref:'User',required:true}
},{timestamps:true});
require('../utils/schoolScope').schoolScopedSchema(schema);
schema.index({schoolId:1,studentId:1},{unique:true});
module.exports=mongoose.model('CashQuestAccess',schema);
