/**
 * WHAT: School-scoped Cash Quest match and independent game state.
 * WHY: Game cash/properties must never affect academic progress or other schools.
 * HOW: Stable authenticated seats, atomic versioned snapshots and room lease.
 */
'use strict';
const mongoose=require('mongoose');
const {schoolScopedSchema}=require('../utils/schoolScope');
const seat=new mongoose.Schema({studentId:{type:mongoose.Schema.Types.ObjectId,ref:'User',required:true},displayName:{type:String,required:true,maxlength:80}},{_id:false});
const schema=new mongoose.Schema({
 roomId:{type:String,required:true,immutable:true},teacherId:{type:mongoose.Schema.Types.ObjectId,ref:'User',required:true,immutable:true},
 seats:{type:[seat],required:true,validate:v=>v.length>=2&&v.length<=6},matchVersion:{type:Number,required:true,min:0,default:0},
 state:{type:mongoose.Schema.Types.Mixed,required:true},status:{type:String,enum:['active','finished'],default:'active'},
 engineOwner:{type:String,default:null},leaseUntil:{type:Date,default:null},
 finishedAt:{type:Date,default:null},expiresAt:{type:Date,default:null}
},{timestamps:true,minimize:false});
schoolScopedSchema(schema);schema.index({schoolId:1,roomId:1},{unique:true});schema.index({schoolId:1,'seats.studentId':1,status:1});
// Only completed play-money game records expire; active matches and education records are untouched.
schema.index({expiresAt:1},{expireAfterSeconds:0,partialFilterExpression:{status:'finished'},name:'cashquest_completed_expiry'});
module.exports=mongoose.model('CashQuestMatch',schema);
