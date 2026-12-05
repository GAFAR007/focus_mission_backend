/**
 * WHAT: Verifies dated ZIP layout, full criterion ordering and pending PDFs.
 * WHY: Portable folder names and explicit missing evidence prevent accidental
 * overwrites, missing files or reports that imply unfinished work is complete.
 * HOW: Build real PDFs/ZIPs from synthetic report payloads and inspect their text.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const JSZip = require('jszip');
const { PDFParse } = require('pdf-parse');
const service = require('../src/services/studentWorkArchive.service');
const { calculateWeightedScore } = require('../src/services/criterionReport.service');
function report(code) {
  const pending = { status:'pending',resultPackageId:'',missionId:'' };
  return { student:{id:'student',name:'Preview Student'},subject:{id:'business',name:'Business'},unit:{id:'unit-11',unitNumber:11,title:'Business Online'},title:'Business - Unit 11 - Business Online',taskCode:code,criterionWording:'Explain an online business.',criterionWordingAvailable:true,
    q5:{...pending,label:'Q5'},q8:{...pending,label:'Q8'},essay:{...pending,question:'Explain online selling.',finalEssayText:'Student writing.',teacherComment:'',nextTime:''},theory:{...pending,questions:[]},assessmentA:{...pending,label:'Assessment A'},assessmentB:{...pending,label:'Assessment B',status:'not_created'},calculation:calculateWeightedScore({}),criterionStatus:{passed:false,reason:'Pending evidence.'} };
}
test('download date follows London midnight including summer time',()=>{
  assert.equal(service.londonDate(new Date('2026-06-01T23:30:00Z')),'2026-06-02');
  assert.equal(service.londonDate(new Date('2026-12-05T23:30:00Z')),'2026-12-05');
});
test('folder components cannot introduce traversal, unsafe Windows names or control characters',()=>{
  for(const value of ['../student','a/b\\c','CON','..','a\nname','name?*:','trailing. ']) {
    const clean=service.safePart(value);
    assert.ok(!/[\\/<>:"|?*\u0000-\u001f]/.test(clean));
    assert.ok(!/^[. ]+$/.test(clean));
    assert.ok(!/[. ]$/.test(clean));
  }
  const longName=service.safeFileName('a'.repeat(220)+'.pptx');
  assert.ok(longName.endsWith('.pptx'));
  assert.ok(longName.length<=160);
});
test('archive includes every configured later P/M/D criterion in order and explicit pending evidence',async()=>{
  const portfolio={student:{id:'student',name:'Preview Student'},reports:['D3','M4','P10','P1'].map(report)};
  const result=await service.buildStudentWorkArchive(portfolio,{downloadedAt:new Date('2026-12-05T12:30:00Z'),loadEvidence:async()=>null});
  const zip=await JSZip.loadAsync(result.bytes);
  const root='Preview Student - Business - Unit 11 - Business Online - 2026-12-05/';
  assert.ok(zip.file(root+'Student Task Focus Work Report.pdf'));
  const criteria=Object.keys(zip.files).filter(name=>zip.files[name].dir&&name.startsWith(root)&&name.slice(root.length).split('/').length===2).map(name=>name.slice(root.length).replace('/',''));
  assert.deepEqual(criteria,['P1','P10','M4','D3']);
  for(const code of criteria) {
    assert.ok(zip.file(root+code+'/Focus Work Report.pdf'));
    for(const folder of new Set(service.STAGES.map(stage=>stage.folder))) assert.ok(zip.files[root+code+'/'+folder+'/']);
  }
  const parser=new PDFParse({data:await zip.file(root+'P1/Q5 Multiple Choice Question Evidence/Q5 - Evidence Status.pdf').async('nodebuffer')});
  try { const text=(await parser.getText()).text; assert.ok(text.includes('No current submitted evidence')); assert.ok(text.includes('2026-12-05')); } finally {await parser.destroy();}
});
test('no criteria returns an explicit error rather than a successful empty ZIP',async()=>{
  await assert.rejects(service.buildStudentWorkArchive({student:{name:'Preview'},reports:[]}),{code:'WORK_ARCHIVE_EMPTY',statusCode:404});
});
