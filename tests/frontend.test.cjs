const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const source=fs.readFileSync('app.js','utf8').replace(/init\(\)\.catch\(e=>message\('Ошибка запуска: '\+errorText\(e\),true\)\);\s*$/,'');
const {buildChoices,matchingChoices,recentChoices,findPossibleDuplicate}=new Function('localStorage',source+'\nreturn {buildChoices,matchingChoices,recentChoices,findPossibleDuplicate};')({getItem:()=>null,setItem:()=>{}});
const choices=buildChoices([{id:'A',name:'Радуга',objects:[{id:'one',name:'Лукачёва'},{id:'two',name:'Димитрова'}]},{id:'B',name:'Егорова'}]);
const now=Date.parse('2026-12-29T12:00:00Z');
const date='2026-12-29';
const record={id:'rec',clientId:'A',objectId:'one',source:'DIRECT',status:'WEIGHED',date:new Date(now-60000).toISOString(),accountDate:date,receivedBags:2,weight:12.3};
const data={clientId:'A',objectId:'one',accountDate:date,bags:2,weight:12.3};
test('recent list prioritizes actual object, ignores cancelled or inactive choices and search works',()=>{
 assert.equal(recentChoices(choices,[record],[])[0].objectId,'one');
 assert.equal(recentChoices(choices,[{...record,status:'VOIDED'}],[]).length,0);
 assert.equal(recentChoices(choices.filter(x=>x.objectId!=='one'),[record],[]).length,0);
 assert.equal(matchingChoices(choices,'Е')[0].label,'Егорова');
});
test('duplicate detection is a narrow positive match, not a ban on same-day receipts',()=>{
 assert.equal(findPossibleDuplicate(data,[record],[],now).id,'rec');
 assert.equal(findPossibleDuplicate({...data,objectId:'two'},[record],[],now),null);
 assert.equal(findPossibleDuplicate({...data,weight:12.4},[record],[],now),null);
 assert.equal(findPossibleDuplicate({...data,accountDate:'2026-12-28'},[record],[],now),null);
 assert.equal(findPossibleDuplicate(data,[{...record,date:new Date(now-300001).toISOString()}],[],now),null);
 assert.equal(findPossibleDuplicate(data,[{...record,status:'VOIDED'}],[],now),null);
 assert.equal(findPossibleDuplicate(data,[record],[],now,'rec'),null);
});
test('local waiting records are checked and piece comparison ignores order',()=>{
 const items=[{code:'X',qty:2},{code:'Y',qty:1}];
 const q={recordId:'local',type:'DIRECT',at:record.date,localStatus:'WAITING',data:{...data,items}};
 assert.equal(findPossibleDuplicate({...data,items:[...items].reverse()},[],[q],now).id,'local');
 assert.equal(findPossibleDuplicate({...data,items:[{code:'Z',qty:3}]},[],[q],now),null);
 assert.equal(findPossibleDuplicate({...data,items},[],[{...q,localStatus:'REJECTED'}],now),null);
});
