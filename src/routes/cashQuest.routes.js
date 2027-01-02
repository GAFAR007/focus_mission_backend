/**
 * WHAT: Focus Mission authenticated Cash Quest room, PIN and connection-ticket API.
 * WHY: Only assigned students and authorized staff may create or enter games.
 * HOW: Existing auth middleware establishes the school scope; service owns validation.
 */
'use strict';
const express=require('express');const {protect,authorizeSourceRoles}=require('../middleware/auth.middleware');const service=require('../services/cashQuest.service');
const route=fn=>async(req,res,next)=>{try{res.set('Cache-Control','no-store');res.json(await fn(req))}catch(e){next(e)}};
function cashQuestRoutes(runtime,{schools=null}={}){const r=express.Router();r.use(protect);
 if(schools)r.use((req,res,next)=>schools.includes(String(req.user.schoolId))?next():res.status(404).json({message:"Game unavailable."}));
 r.get('/availability',authorizeSourceRoles('student','teacher','management'),route(req=>service.availability(req.user)));
 r.get('/access/:studentId',authorizeSourceRoles('teacher','management'),route(req=>service.studentAccess(req.user,req.params.studentId)));
 r.patch('/access/:studentId',authorizeSourceRoles('teacher','management'),route(req=>service.setAccess(req.user,req.params.studentId,req.body?.enabled)));
 r.post('/rooms',authorizeSourceRoles('teacher','management'),route(req=>service.createRoom(req.user,req.body?.studentIds)));
 r.get('/rooms',authorizeSourceRoles('student','teacher','management'),route(req=>service.listRooms(req.user)));
 r.put('/teacher-pin',authorizeSourceRoles('teacher','management'),route(req=>service.setPin(req.user,req.body?.pin)));
 r.post('/rooms/:roomId/ticket',authorizeSourceRoles('student'),route(req=>runtime.issue(req.user,req.params.roomId)));
 r.use((error,req,res,next)=>{if(res.headersSent)return next(error);res.status(error.statusCode||500).json({success:false,code:error.code||'CASH_QUEST_ERROR',message:error.statusCode&&error.statusCode<500?error.message:'Game unavailable.'})});return r}
module.exports=cashQuestRoutes;
