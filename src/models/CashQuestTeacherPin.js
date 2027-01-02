/**
 * WHAT: Stores one reusable, hashed teacher PIN per school and staff identity.
 * WHY: A four-digit code authorizes game-specific actions without exposing login passwords.
 * HOW: Only authenticated staff updates own hash; never return it to clients.
 */
'use strict';const mongoose=require('mongoose');const {schoolScopedSchema}=require('../utils/schoolScope');
const schema=new mongoose.Schema({teacherId:{type:mongoose.Schema.Types.ObjectId,ref:'User',required:true,immutable:true},salt:{type:String,required:true,select:false},hash:{type:String,required:true,select:false}},{timestamps:true});
schoolScopedSchema(schema);schema.index({schoolId:1,teacherId:1},{unique:true});
module.exports=mongoose.model('CashQuestTeacherPin',schema);
