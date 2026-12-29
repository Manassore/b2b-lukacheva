const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const source=fs.readFileSync('app.js','utf8').replace(/init\(\)\.catch\(e=>message\('Ошибка запуска: '\+errorText\(e\),true\)\);\s*$/,'');
test('network states distinguish a failed read from a working API',()=>{
 const {networkLabel}=new Function('localStorage',source+'\nreturn {networkLabel};')({getItem:()=>null,setItem:()=>{}});
 assert.equal(networkLabel(false,true,{state:'live'},null),'Офлайн');
 assert.equal(networkLabel(true,true,{state:'error'},null),'Ошибка связи');
 assert.equal(networkLabel(true,true,{state:'error'},{ok:true,at:Date.now()}),'Данные не обновились');
 assert.equal(networkLabel(true,true,{state:'live'},null),'Подключено');
 assert.equal(networkLabel(true,true,{state:'live'},{ok:false}),'Ошибка подключения');
});
test('refresh is single-flight, errors keep the last directory, newer date wins',async()=>{
 const elems={historyDate:{value:'2026-12-29'}},storage={};
 const app=new Function('localStorage','document','navigator',source+`
   config={endpoint:'https://script.google.com/macros/s/test/exec',token:'x'.repeat(40)};
   let calls=[];jsonp=(action,params,timeout)=>new Promise((resolve,reject)=>calls.push({action,params,timeout,resolve,reject}));
   renderNetwork=()=>{};setAvailability=()=>{};renderIdentity=()=>{};renderClientOptions=()=>{};renderOfficeHistory=()=>{};
   return {refreshRemote,calls,probe:()=>serverProbe,remote:()=>remote};
 `)({getItem:()=>null,setItem:(k,v)=>storage[k]=v},{getElementById:id=>elems[id]},{onLine:true});
 const p1=app.refreshRemote(),p2=app.refreshRemote();
 assert.equal(p1,p2);assert.equal(app.calls.length,1);assert.equal(app.calls[0].timeout,30000);
 const r={ok:true,apiVersion:6,user:{name:'Test',role:'OFFICE'},clients:[{id:'one'}],records:[],historyDate:'2026-12-29'};
 app.calls[0].resolve(r);await p1;assert.equal(app.probe().state,'live');
 assert.ok(storage['lukacheva-b2b-remote-v1'].includes('"one"'));
 let p3=app.refreshRemote();app.calls[1].reject(Error('network down'));await assert.rejects(p3);
 assert.equal(app.probe().state,'error');assert.equal(app.probe().error,'network down');assert.equal(app.remote().clients.length,1);
 let p4=app.refreshRemote();elems.historyDate.value='2026-12-28';let p5=app.refreshRemote();
 app.calls[2].resolve(r);await p4;await Promise.resolve();await Promise.resolve();
 assert.equal(app.calls[3].params.historyDate,'2026-12-28');
 app.calls[3].resolve({...r,historyDate:'2026-12-28'});await p5;assert.equal(app.remote().historyDate,'2026-12-28');
});
test('worker installs a fresh shell, uses network-first navigation and retains offline operation',async()=>{
 const events={},saved={ok:true,body:'cached shell'},fresh={ok:true,body:'fresh release'},calls=[],deleted=[],precache=[];
 let offline=false,claimed=false,skipped=false;
 const cache={addAll:async list=>precache.push(...list),match:async q=>q==='./index.html'?saved:q.url?.includes('app.js?v=1.4.4')?{ok:true,body:'cached asset'}:undefined};
 const caches={open:async()=>cache,keys:async()=>['lukacheva-b2b-v1.4.3','lukacheva-b2b-v1.4.4','unrelated','lukacheva-b2b-offline-v1'],delete:async k=>{deleted.push(k);}};
 const self={location:{origin:'https://example.test'},addEventListener:(n,fn)=>events[n]=fn,skipWaiting:async()=>{skipped=true;},clients:{claim:async()=>{claimed=true;}}};
 const fetch=async(req,opts)=>{calls.push({req,opts});if(offline)throw Error('offline');return fresh};
 class Req{constructor(url,opts){this.url=url;this.options=opts;}}
 new Function('self','caches','fetch','Request',fs.readFileSync('sw.js','utf8'))(self,caches,fetch,Req);
 let wait;events.install({waitUntil:p=>wait=p});await wait;
 assert.equal(precache.length,7);assert.ok(precache.every(x=>x.options.cache==='reload'));assert.ok(skipped);
 events.activate({waitUntil:p=>wait=p});await wait;assert.deepEqual(deleted,['lukacheva-b2b-v1.4.3']);assert.ok(claimed);
 async function request(url,mode='navigate',method='GET'){let p;events.fetch({request:{url,mode,method},respondWith:promise=>p=promise});return p?await p:null;}
 assert.equal(await request('https://example.test/b2b-lukacheva/?refresh=123'),fresh);assert.equal(calls.at(-1).opts.cache,'no-store');
 offline=true;assert.equal(await request('https://example.test/b2b-lukacheva/'),saved);
 assert.equal((await request('https://example.test/b2b-lukacheva/app.js?v=1.4.4','cors')).body,'cached asset');
 assert.equal(await request('https://script.google.com/macros/s/test/exec','cors'),null);
 assert.equal(await request('https://example.test/x','cors','POST'),null);
});
