/* B2B Лукачёва: офлайн-сохранение в IndexedDB + подтверждаемая синхронизация */
'use strict';
const $=id=>document.getElementById(id);
const STORE='lukacheva-b2b-settings-v1';
const CACHE='lukacheva-b2b-remote-v1';
const API_VERSION=6, MIN_API=4, DETAIL_API=7;
const DETAIL_STORE='lukacheva-b2b-piece-details-v1', SOUND_STORE='lukacheva-b2b-sound-v1';
const DB_NAME='lukacheva-b2b-offline-v1';
let config=JSON.parse(localStorage.getItem(STORE)||'{}');
let remote=JSON.parse(localStorage.getItem(CACHE)||'{}');
let settingsOpen=false,syncing=false,jsonpSeq=0;let lastOfficeOpId='';let serverProbe={state:'not_checked',error:''};let lastDirectoryCheck=0,lastDirectoryAttempt=0,refreshTask=null,versionCheck=null;
let swRegistration=null,swUpdateInFlight=null,lastSWCheck=0;

let messageTimer;
let choices=[], selectedChoice=null, pickerOpen=false, highlighted=-1;
let draftClientId='', draftItems=new Map(), savingOffice=false, editingOfficeOpId='', changingConfig=false;
let retryTimer, retryDelay=5000, queuedView=[];
let audioContext=null, soundEnabled=localStorage.getItem(SOUND_STORE)!=='off', openDetails=new Set(), detailRequests=new Map();
let detailCache={};try{detailCache=JSON.parse(localStorage.getItem(DETAIL_STORE)||'{}')||{};}catch(_){}

function compatible(data=remote){return Number(data.apiVersion||0)>=MIN_API;}
function advanced(data=remote){return Number(data.apiVersion||0)>=API_VERSION;}
function clientName(client){return client.name||client.shortName;}
function samaraDay(value=new Date()){const d=new Date(value);return Number.isFinite(d.getTime())?new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Samara',year:'numeric',month:'2-digit',day:'2-digit'}).format(d):'';}
function buildChoices(clients){
  return clients.flatMap(client=>{
    const objects=client.objects||[];
    return (objects.length?objects:[null]).map(object=>({
      clientId:client.id,objectId:object?.id||'',objectName:object?.name||'',address:object?.address||'',
      label:clientName(client)+(objects.length>1?' · '+object.name:''),fullName:client.name
    }));
  }).sort((a,b)=>a.label.localeCompare(b.label,'ru'));
}
function normalizeSearch(value){
  return String(value||'').toLocaleLowerCase('ru').replace(/ё/g,'е').trim().replace(/\s+/g,' ');
}
function matchingChoices(list,query){
  const q=normalizeSearch(query);
  if(!q)return list;
  const prefix=[],partial=[];
  for(const choice of list){
    const label=normalizeSearch(choice.label);
    const fields=[label,choice.fullName,choice.objectName,choice.address].map(normalizeSearch);
    if(label.startsWith(q)||(q.length>1&&fields.some(field=>field.startsWith(q))))prefix.push(choice);
    else if(q.length>1&&fields.some(field=>field.includes(q)))partial.push(choice);
  }
  return prefix.concat(partial);
}
function sameChoice(a,b){return a.clientId===b.clientId&&a.objectId===b.objectId;}
function recentChoices(list,records,queue,limit=5){
 const events=[...records.filter(r=>r.source==='DIRECT'&&['WEIGHED','ACCEPTED_ITEMS'].includes(r.status)).map(r=>({clientId:r.clientId,objectId:r.objectId||'',at:r.date})),...queue.filter(r=>r.type==='DIRECT'&&r.localStatus!=='REJECTED').map(r=>({clientId:r.data.clientId,objectId:r.data.objectId||'',at:r.at}))].sort((a,b)=>String(b.at).localeCompare(String(a.at)));
 const recent=[];for(const ev of events){const candidate=list.find(c=>sameChoice(c,ev));if(candidate&&!recent.some(c=>sameChoice(c,candidate)))recent.push(candidate);if(recent.length>=limit)break;}return recent;
}
function pickerChoices(query){const matches=matchingChoices(choices,query);if(normalizeSearch(query))return matches;const recent=recentChoices(choices,remote.records||[],queuedView);return [...recent,...matches.filter(c=>!recent.some(r=>sameChoice(r,c)))];}
function unlockSound(){if(!soundEnabled)return;try{const C=window.AudioContext||window.webkitAudioContext;if(!C)return;audioContext||=(new C());if(audioContext.state==='suspended')audioContext.resume().catch(()=>{});}catch(_){} }
function playSuccess(){if(!soundEnabled||!audioContext||audioContext.state!=='running'||document.hidden)return;try{const osc=audioContext.createOscillator(),gain=audioContext.createGain(),t=audioContext.currentTime;osc.type='sine';osc.frequency.value=880;gain.gain.setValueAtTime(0,t);gain.gain.linearRampToValueAtTime(.12,t+.012);gain.gain.exponentialRampToValueAtTime(.001,t+.16);osc.connect(gain);gain.connect(audioContext.destination);osc.start(t);osc.stop(t+.18);}catch(_){} }
function detailKey(id){return (config.endpoint||'')+'|'+id;}
function cachedDetails(id){return detailCache[detailKey(id)]?.items||null;}
function saveDetails(id,items){if(!Array.isArray(items)||!items.length)return;detailCache[detailKey(id)]={items,updated:Date.now()};const keys=Object.keys(detailCache).sort((a,b)=>detailCache[b].updated-detailCache[a].updated);for(const k of keys.slice(300))delete detailCache[k];try{localStorage.setItem(DETAIL_STORE,JSON.stringify(detailCache));}catch(_){} }
function captureDetails(data){return (data.items||[]).map(i=>{const svc=(remote.services||[]).find(s=>s.clientId===data.clientId&&s.code===i.code);return {code:i.code,name:svc?.name||i.code,qty:i.qty,unit:svc?.unit||'шт'};});}
function pieceSignature(items){return Array.isArray(items)&&items.length?items.map(i=>String(i.code)+':'+Number(i.qty)).sort().join('|'):'';}
function findPossibleDuplicate(data,records,queue,now=Date.now(),exclude=''){
 const byId=new Map();for(const r of records){if(r.source==='DIRECT'&&['WEIGHED','ACCEPTED_ITEMS'].includes(r.status))byId.set(r.id,{id:r.id,clientId:r.clientId,objectId:r.objectId||'',accountDate:r.accountDate||samaraDay(r.date),at:r.date,bags:r.receivedBags,weight:r.weight,items:r.items||null,itemsCount:r.itemsCount,status:'Отправлено'});}
 for(const q of queue){if(q.type==='DIRECT'&&q.localStatus!=='REJECTED'&&!byId.has(q.recordId))byId.set(q.recordId,{id:q.recordId,...q.data,accountDate:q.data.accountDate||samaraDay(q.at),at:q.at,itemsCount:q.data.items?.reduce((s,i)=>s+Number(i.qty),0),status:'Ожидает отправки'});}
 const candidates=[...byId.values()].filter(r=>r.id!==exclude&&r.clientId===data.clientId&&(r.objectId||'')===(data.objectId||'')&&r.accountDate===data.accountDate&&now-new Date(r.at).getTime()>=-60000&&now-new Date(r.at).getTime()<=300000);
 return candidates.sort((a,b)=>String(b.at).localeCompare(String(a.at))).find(r=>data.items?.length?(pieceSignature(r.items)?pieceSignature(r.items)===pieceSignature(data.items):Number(r.itemsCount)===data.items.reduce((s,i)=>s+Number(i.qty),0)):!r.items?.length&&Number(r.weight)===Number(data.weight)&&Number(r.bags)===Number(data.bags))||null;
}

function message(s,warning=false){
  const el=$('message');clearTimeout(messageTimer);el.textContent=s;el.className='notice'+(warning?' warn':'');el.hidden=false;
  messageTimer=setTimeout(()=>{el.hidden=true;},9000);
}
function officeStatus(s,warning=false){const el=$('lastOfficeStatus');el.textContent=s;el.className='last-status'+(warning?' warn':'');el.hidden=false;}

function errorText(e){return (e&&e.message)||String(e||'Неизвестная ошибка');}
function role(){return String(remote.user?.role||'');}
function hasRole(r){return role()==='OWNER'||role()===r;}
function validSetup(){return /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec(?:\?.*)?$/.test(config.endpoint||'')&&typeof config.token==='string'&&config.token.length>=40;}
function localDate(iso){try{return new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Samara',day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'}).format(new Date(iso));}catch(_){return iso||'';}}
function nowId(){return crypto.randomUUID();}
function num(val,what,min,max,decimal){const n=Number(String(val).trim().replace(',','.'));if(!Number.isFinite(n)||n<min||n>max||(decimal?Math.round(n*10)!==n*10:!Number.isInteger(n)))throw Error('Некорректное значение «'+what+'»');return n;}
function dbOpen(){return new Promise((resolve,reject)=>{const req=indexedDB.open(DB_NAME,1);req.onupgradeneeded=()=>{req.result.createObjectStore('queue',{keyPath:'opId'});};req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);});}
async function dbRun(mode,func){const db=await dbOpen();return new Promise((resolve,reject)=>{
 const tx=db.transaction('queue',mode);const st=tx.objectStore('queue');let output;
 try{output=func(st);}catch(e){db.close();reject(e);return;}
 tx.oncomplete=()=>{db.close();resolve(output);};tx.onerror=()=>{db.close();reject(tx.error);};
 });}
async function queueAll(){const db=await dbOpen();return new Promise((resolve,reject)=>{
 const tx=db.transaction('queue','readonly'),req=tx.objectStore('queue').getAll();
 req.onsuccess=()=>{const x=req.result||[];x.sort((a,b)=>String(a.at).localeCompare(String(b.at)));resolve(x);};req.onerror=()=>reject(req.error);tx.oncomplete=()=>db.close();
 });}
async function queueAdd(op){await dbRun('readwrite',st=>st.put(op));}
async function queueDelete(id){await dbRun('readwrite',st=>st.delete(id));}
async function queueMark(op,status,error){const updated={...op,localStatus:status,localError:error||''};await queueAdd(updated);}
// Atomic compare/update: an operation may only be edited while provably never transmitted.
async function mutateQueue(id,transform){const db=await dbOpen();return new Promise((resolve,reject)=>{
 const tx=db.transaction('queue','readwrite'),st=tx.objectStore('queue'),req=st.get(id);let result=null;
 req.onsuccess=()=>{try{const current=req.result;if(current){result=transform(current);if(result)st.put(result);}}catch(e){tx.abort();reject(e);}};
 tx.oncomplete=()=>{db.close();resolve(result);};tx.onerror=tx.onabort=()=>{db.close();reject(tx.error||Error('Не удалось изменить запись'));};
 });}
function queueClaim(id){return mutateQueue(id,op=>op.localStatus==='REJECTED'?null:{...op,attempted:true});}
function queueEdit(id,data){return mutateQueue(id,op=>op.attempted===false&&op.localStatus==='WAITING'?{...op,data,itemDetails:captureDetails(data),localError:''}:null);}
function jsonp(action,params={},timeoutMs=12000){
 return new Promise((resolve,reject)=>{
  if(!validSetup())return reject(Error('Сначала настройте URL и токен'));
  const cb='b2bcb_'+(++jsonpSeq)+'_'+Math.floor(Math.random()*10000000),tag=document.createElement('script');
  const u=new URL(config.endpoint);u.searchParams.set('action',action);u.searchParams.set('token',config.token);
  u.searchParams.set('callback',cb);u.searchParams.set('_',Date.now().toString());
  Object.entries(params).forEach(([k,v])=>u.searchParams.set(k,String(v)));
  let timer;const finish=(err,data)=>{clearTimeout(timer);delete window[cb];tag.remove();err?reject(err):resolve(data);};
  window[cb]=data=>finish(null,data);tag.onerror=()=>finish(Error('Нет связи с Google Apps Script'));
  timer=setTimeout(()=>finish(Error('Тайм-аут ответа сервера ('+Math.round(timeoutMs/1000)+' сек.)')),timeoutMs);
  tag.src=u.toString();document.head.appendChild(tag);
 });
}
async function postOpaque(op){const payload=JSON.stringify({token:config.token,ops:[{opId:op.opId,recordId:op.recordId,type:op.type,at:op.at,data:op.data}]});
 const ctl=new AbortController(),timeout=setTimeout(()=>ctl.abort(),20000);
 try{await fetch(config.endpoint,{method:'POST',mode:'no-cors',body:new URLSearchParams({payload}),headers:{'Content-Type':'application/x-www-form-urlencoded'},signal:ctl.signal});}finally{clearTimeout(timeout);}
}
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function ack(id){for(let i=0;i<3;i++){
  const r=await jsonp('status',{ids:id});if(!r.ok)throw Error(r.error||'Ошибка сервера');
  const item=(r.ops||[]).find(x=>x.id===id);
  if(item&&['APPLIED','REJECTED','ERROR'].includes(item.status))return item;
  await delay(1200);
 }return {id,status:'NOT_FOUND'};}
function scheduleRetry(wait){clearTimeout(retryTimer);if(!navigator.onLine||document.hidden||changingConfig)return;
 retryTimer=setTimeout(()=>syncQueue(),wait);}
async function syncQueue(manual=false){if(syncing||changingConfig||!validSetup()||(!manual&&!navigator.onLine))return;
 clearTimeout(retryTimer);
 syncing=true;$('syncBtn').disabled=true;$('syncBtn').textContent='Отправка…';let sent=0;let rejected=0;let retryNeeded=false;let directSent=false;
 try{
  const all=await queueAll();let checkedVersion=null;
  if(!all.length){if(manual)message('Очередь пуста — отправлять нечего.');return;}
  for(let op of all){
   if(op.localStatus==='REJECTED'||op.opId===editingOfficeOpId)continue;
   try{
    // Даже если POST ответил opaque, операция НЕ считается отправленной без status=APPLIED.
    if(!checkedVersion){
      const version=await jsonp('version');
      if(!version.ok||!compatible(version))throw Error(version.error||'Для отправки нужен сервер API 4');
      checkedVersion=version;
    }
    if(!advanced(checkedVersion)&&(op.type==='VOID'||(op.data.accountDate&&op.data.accountDate!==samaraDay(op.at)))){
      retryNeeded=true;continue; // do not send dates or cancellations to a server that would ignore them
    }
    if(op.opId===editingOfficeOpId)continue;
    op=await queueClaim(op.opId);if(!op)continue;
    await postOpaque(op);const r=await ack(op.opId);
    if(r.status==='APPLIED'){
      rememberConfirmed(op);await queueDelete(op.opId);sent++;if(op.type==='DIRECT')directSent=true;
      if(op.opId===lastOfficeOpId)officeStatus('Отправлено в Google Таблицу. Операция подтверждена сервером.');
      if(op.type==='VOID')message('Отмена подтверждена. Теперь можно внести правильное поступление.');
    }
    else if(r.status==='REJECTED'||r.status==='ERROR'){
      rejected++;await queueMark(op,'REJECTED',r.error||'Ошибка обработки на сервере');
      if(op.opId===lastOfficeOpId)officeStatus('Ошибка отправки: '+(r.error||'Сервер отклонил запись'),true);
    }
    else{await queueMark(op,'WAITING','Сервер пока не подтвердил операцию');retryNeeded=true;break;}
   }catch(e){if(op?.attempted)await queueMark(op,'WAITING',errorText(e));retryNeeded=true;break;}
  }
  const rest=(await queueAll()).length;
  if(sent){
    if(directSent)playSuccess();
    message('Успешно отправлено в Google Таблицу: '+sent+'. В очереди осталось: '+rest+(rejected?'. Ошибок: '+rejected:'')+'.',!!rest);
    // APPLIED confirmation is independent of directory refresh.
    refreshRemote(true).catch(()=>{});
  }else if(rest && (manual||rejected))message('Не отправлено. На телефоне сохранено: '+rest+'; серверных ошибок: '+rejected+'.',true);
 }catch(e){retryNeeded=true;message('Синхронизация: '+errorText(e),true);}
 finally{syncing=false;$('syncBtn').disabled=false;$('syncBtn').textContent='Отправить';await renderQueue();
  if(queuedView.some(x=>x.localStatus!=='REJECTED'&&x.opId!==editingOfficeOpId)){
    retryDelay=retryNeeded?Math.min(retryDelay*2,60000):5000;scheduleRetry(retryDelay);
  }else retryDelay=5000;
 }
}
function refreshRemote(afterExisting=false){
  const identity=JSON.stringify(config),historyDate=$('historyDate').value||samaraDay(),key=identity+'|'+historyDate;
  if(refreshTask){
    if(refreshTask.key===key&&!afterExisting)return refreshTask.promise;
    return refreshTask.promise.catch(()=>{}).then(()=>refreshRemote());
  }
  lastDirectoryAttempt=Date.now();
  serverProbe={state:'checking',error:''};renderNetwork();setAvailability();
  const promise=(async()=>{
    try{
      const r=await jsonp('bootstrap',{historyDate},30000);
      if(identity!==JSON.stringify(config))throw Error('Подключение изменилось');
      if(!r.ok)throw Error(r.error||'Ошибка доступа');
      if(!Array.isArray(r.clients)||!Array.isArray(r.records)||!r.user)throw Error('Неполный ответ сервера');
      if(historyDate!==($('historyDate').value||samaraDay()))return;
      serverProbe={state:'live',error:'',apiVersion:r.apiVersion??null};
      versionCheck={ok:true,apiVersion:r.apiVersion??null,at:Date.now()};
      remote=r;lastDirectoryCheck=Date.now();
      try{localStorage.setItem(CACHE,JSON.stringify(r));}catch(_){}
      renderIdentity();renderClientOptions();
    }catch(e){
      if(identity===JSON.stringify(config))serverProbe={state:'error',error:errorText(e)};
      throw e;
    }finally{
      refreshTask=null;renderNetwork();setAvailability();renderOfficeHistory();
    }
  })();
  refreshTask={key,promise};
  return promise;
}
async function checkConnection(){
  if(!navigator.onLine){message('Нет интернета. Подключитесь к Wi-Fi.',true);return;}
  if(changingConfig)return;
  const btn=$('recheck');btn.disabled=true;const identity=JSON.stringify(config);
  try{
    const v=await jsonp('version',{},15000);
    if(identity!==JSON.stringify(config))return;
    if(!v.ok)throw Error(v.error||'Ошибка доступа');
    versionCheck={ok:true,apiVersion:v.apiVersion??null,at:Date.now()};
    renderNetwork();renderDirectoryStatus();
    message('Сервер отвечает. API: '+(v.apiVersion??'не определена')+'. Проверяем данные…',!compatible(v));
    try{
      await refreshRemote();
      message('Соединение работает. API '+(v.apiVersion??'не определена')+'. Справочник обновлён.',!compatible(v));
    }catch(e){message('API '+(v.apiVersion??'не определена')+' отвечает, но данные не обновились: '+errorText(e),true);}
  }catch(e){
    if(identity!==JSON.stringify(config))return;
    versionCheck={ok:false,error:errorText(e),at:Date.now()};
    message('Сервер не подтвердил подключение: '+errorText(e),true);
  }finally{btn.disabled=false;renderNetwork();renderDirectoryStatus();}
}
function setAvailability(){
 const setup=!validSetup()||!remote.user,office=!setup&&hasRole('OFFICE');
 $('setup').hidden=!setup;$('office').hidden=!office;$('today').hidden=!office;
 $('pending').hidden=!(queuedView.length>0)||setup;
 $('settings').hidden=!settingsOpen||setup;
 $('settingsUser').textContent=remote.user?`${remote.user.name} (${remote.user.role})`:'';
 updateOfficeSubmit();renderDirectoryStatus();
 $('apiCompatibility').hidden=setup||advanced();
 $('apiCompatibilityText').textContent=compatible()?'Нужен API 6 для прошлых дат и отмены. Обычная приёмка доступна.':'Для приёмки нужен сервер API 4 или новее. Проверьте подключение.';
}
function renderIdentity(){const u=remote.user;$('identity').textContent=u?u.name+' · '+u.role:'Не настроено';}
function networkLabel(online,configured,probe,version){
  if(!online)return 'Офлайн';
  if(!configured)return 'Не настроено';
  if(probe.state==='checking')return 'Проверка связи';
  if(version?.ok===false)return 'Ошибка подключения';
  if(probe.state==='live')return 'Подключено';
  if(probe.state==='error')return version?.ok&&Date.now()-version.at<60000?'Данные не обновились':'Ошибка связи';
  return 'Связь не проверена';
}
function renderNetwork(){$('network').textContent=networkLabel(navigator.onLine,validSetup(),serverProbe,versionCheck);}
function captureDraftItems(){
  for(const input of document.querySelectorAll('#officeItems input[data-service]')){
    draftItems.set(input.dataset.service,input.value);
  }
}
function renderClientOptions(){
  captureDraftItems();
  choices=buildChoices(remote.clients||[]);
  if(selectedChoice){
    selectedChoice=choices.find(choice=>sameChoice(choice,selectedChoice))||null;
    if(selectedChoice){
      $('officeClient').value=selectedChoice.label;
    }else{
      $('officeClient').value='';
      message('Выбранный клиент или объект больше недоступен. Выберите из обновлённого списка.',true);
    }
  }
  highlighted=-1;
  renderPicker();
  renderOfficeFields();
}
function renderPicker(){
  const input=$('officeClient'),list=$('officeClientOptions');
  const query=selectedChoice?'':input.value;
  const matches=pickerOpen?pickerChoices(query):[];
  const recentCount=pickerOpen&&!normalizeSearch(query)?recentChoices(choices,remote.records||[],queuedView).length:0;
  list.replaceChildren();
  input.removeAttribute('aria-activedescendant');
  input.setAttribute('aria-expanded',String(pickerOpen&&matches.length>0));
  list.hidden=!matches.length;
  $('officeClientEmpty').hidden=!pickerOpen||!!matches.length;
  for(const [index,choice] of matches.entries()){
    if(recentCount&&(index===0||index===recentCount)){const heading=selectText('div',index===0?'Недавние':'Остальные клиенты');heading.className='picker-heading';heading.setAttribute('role','presentation');list.append(heading);}
    const option=button(choice.label,()=>pickChoice(choice));
    option.id='client-option-'+index;
    option.className='client-option';
    option.tabIndex=-1;
    option.setAttribute('role','option');
    option.setAttribute('aria-selected',String(index===highlighted));
    if(choice.address&&choice.label.includes(' · '))option.append(selectText('small',choice.address));
    option.addEventListener('mousedown',event=>event.preventDefault());
    list.append(option);
    if(index===highlighted)input.setAttribute('aria-activedescendant',option.id);
  }
}
function closePicker(){
  pickerOpen=false;
  highlighted=-1;
  renderPicker();
}
function pickChoice(choice){
  captureDraftItems();
  if(draftClientId&&draftClientId!==choice.clientId){
    $('officeWeight').value='';$('officeBags').value='1';$('officeNote').value='';
    draftItems.clear();
  }
  selectedChoice=choice;
  draftClientId=choice.clientId;
  $('officeClient').value=choice.label;
  closePicker();
  renderOfficeFields();
  if(accountType(clientById(choice.clientId))==='WEIGHT')$('officeWeight').focus();
  else $('officeClient').blur();
}
function bindPicker(){
  const input=$('officeClient');
  const open=()=>{pickerOpen=true;highlighted=-1;renderPicker();};
  input.addEventListener('focus',open);
  input.addEventListener('click',()=>{if(!pickerOpen)open();});
  input.addEventListener('input',()=>{
    if(selectedChoice){
      captureDraftItems();
      selectedChoice=null;
      renderOfficeFields();
    }
    open();
  });
  input.addEventListener('keydown',event=>{
    if(event.isComposing)return;
    if(event.key==='Escape'){closePicker();return;}
    if(event.key==='Tab'){closePicker();return;}
    if(!['ArrowDown','ArrowUp','Enter'].includes(event.key))return;
    if(event.key==='Enter'&&!pickerOpen)return;
    event.preventDefault();
    if(!pickerOpen)open();
    const matches=pickerChoices(selectedChoice?'':input.value);
    if(!matches.length)return;
    if(event.key==='Enter'){
      if(highlighted>=0)pickChoice(matches[highlighted]);
      else if(matches.length===1)pickChoice(matches[0]);
      return;
    }
    if(event.key==='ArrowDown')highlighted=Math.min(highlighted+1,matches.length-1);
    else highlighted=highlighted<0?matches.length-1:Math.max(0,highlighted-1);
    renderPicker();
    $('client-option-'+highlighted)?.scrollIntoView({block:'nearest'});
  });
  document.addEventListener('focusin',event=>{if(pickerOpen&&!$('officePicker').contains(event.target))closePicker();});
  document.addEventListener('pointerdown',event=>{if(pickerOpen&&!$('officePicker').contains(event.target))closePicker();});
}
function renderDirectoryStatus(){
  const el=$('clientDirectoryStatus');if(!el)return;
  const stamp=remote.clientDirectoryTime||remote.serverTime;
  const n=(remote.clients||[]).length;
  if(serverProbe.state==='live'&&navigator.onLine){
    el.textContent='Клиентов: '+n+' · обновлено '+localDate(stamp)+' · источник: B2B-справочник';
  }else{
    el.textContent=(n?'Клиентов в сохранённом справочнике: '+n:'Клиентский справочник пока не загружен')+
      (stamp?' · данные от '+localDate(stamp):'')+
      (!navigator.onLine?' · офлайн':serverProbe.state==='checking'?' · обновляем…':serverProbe.error?' · '+serverProbe.error:' · актуальность не проверена');
  }
  $('connectionDetails').textContent=versionCheck?
    (versionCheck.ok?'Последний ответ API: '+(versionCheck.apiVersion??'не определён')+' · '+localDate(versionCheck.at):
    'Ошибка проверки API: '+versionCheck.error+' · '+localDate(versionCheck.at)):
    'API ещё не проверен при этом запуске.';
}
async function refreshOnReturn(){
  if(refreshTask||changingConfig||!validSetup()||!navigator.onLine||document.hidden)return;
  if(Date.now()-Math.max(lastDirectoryCheck,lastDirectoryAttempt)<15000)return;
  try{await refreshRemote();}
  catch(e){/* Persistent diagnostic in settings, without replacing an operation confirmation. */}
}
function clientById(id){return(remote.clients||[]).find(c=>c.id===id);}
function accountType(c){return c?.accountType==='PIECE'?'PIECE':c?.accountType==='WEIGHT'?'WEIGHT':'UNKNOWN';}
function updateOfficeSubmit(){
  const client=selectedChoice&&clientById(selectedChoice.clientId);
  $('officeSubmit').disabled=savingOffice||changingConfig||!hasRole('OFFICE')||!compatible()||accountType(client)==='UNKNOWN';
}
function renderOfficeFields(){
  const c=selectedChoice&&clientById(selectedChoice.clientId),mode=accountType(c),piece=mode==='PIECE',unknown=!!c&&mode==='UNKNOWN';
  $('officeUnknownMode').hidden=!unknown;
  $('officeWeightFields').hidden=!c||piece||unknown;$('officePieceFields').hidden=!piece;
  $('officeBags').required=!!c&&!piece&&!unknown;$('officeWeight').required=!!c&&!piece&&!unknown;
  updateOfficeSubmit();
  const list=$('officeItems');list.replaceChildren();
  if(!piece)return;
  const services=(remote.services||[]).filter(s=>s.clientId===c.id);
  if(!services.length){list.append(selectText('p','Для клиента не настроена номенклатура. Обратитесь к руководителю.'));return;}
  for(const svc of services){
    const row=document.createElement('div');row.className='itemrow';
    const name=document.createElement('div');name.className='itemname';name.textContent=svc.name+' ('+(svc.unit||'шт')+')';row.append(name);
    const controls=document.createElement('div');controls.className='itemcontrols';
    const input=document.createElement('input');input.type='number';input.min='0';input.max='1000';input.step='1';input.value=draftItems.get(svc.code)??'0';input.inputMode='numeric';input.dataset.service=svc.code;input.setAttribute('aria-label','Количество: '+svc.name);
    const minus=button('−',()=>{input.value=String(Math.max(0,Number(input.value||0)-1));updateItemCount();});
    const plus=button('+',()=>{input.value=String(Math.min(1000,Number(input.value||0)+1));updateItemCount();});
    minus.className='itembutton';plus.className='itembutton';input.addEventListener('input',updateItemCount);
    controls.append(minus,input,plus);row.append(controls);list.append(row);
  }
  updateItemCount();
}
function updateItemCount(){
  const inputs=[...document.querySelectorAll('#officeItems input[data-service]')];
  const n=inputs.reduce((total,x)=>total+(Number.isInteger(Number(x.value))&&Number(x.value)>0?Number(x.value):0),0);
  $('officeItemCount').textContent='Всего изделий: '+n;
}
function collectItems(){
  const items=[];
  for(const input of document.querySelectorAll('#officeItems input[data-service]')){
    const qty=Number(input.value);
    if(!Number.isInteger(qty)||qty<0||qty>1000)throw Error('Количество изделий должно быть целым числом от 0 до 1000');
    if(qty>0)items.push({code:input.dataset.service,qty});
  }
  if(!items.length)throw Error('Укажите количество хотя бы одного изделия');
  return items;
}
function resetOfficeForm(){
  selectedChoice=null;draftClientId='';draftItems.clear();editingOfficeOpId='';$('cancelEdit').hidden=true;$('officeSubmit').textContent='Сохранить поступление';$('noteDetails').open=false;
  $('officeForm').reset();$('receiptDate').value=samaraDay();$('receiptDate').max=samaraDay();
  $('officeClient').value='';
  closePicker();
  renderOfficeFields();
}
function switchTab(tab){setAvailability();if(tab==='office')$('office').scrollIntoView({block:'start'});}
function selectText(p,s){const el=document.createElement(p);el.textContent=s;return el;}
function button(text,fun){const b=document.createElement('button');b.className='outline small';b.textContent=text;b.type='button';b.addEventListener('click',fun);return b;}
function operationLabel(r){
 const c=clientById(r.data.clientId),obj=c?.objects?.find(o=>o.id===r.data.objectId);
 return (c?clientName(c):remote.clientNames?.[r.data.clientId]||r.data.clientName||r.data.clientId)+(r.data.objectId?' · '+(obj?.name||remote.objectNames?.[r.data.objectId]||r.data.objectName||r.data.objectId):'');
}
function operationVolume(r){
 return r.data.items?.length?r.data.items.reduce((sum,i)=>sum+Number(i.qty),0)+' изд.':(r.data.bags||0)+' меш. · '+(r.data.weight??'—')+' кг';
}
function queueCard(r){
 const card=selectText('div','');card.className='record';
 card.append(selectText('strong',operationLabel(r)),selectText('span',(r.type==='VOID'?'Отмена поступления':operationVolume(r))+' · '+(r.data.accountDate||localDate(r.at))));
 card.lastChild.className='meta';
 const rejected=r.localStatus==='REJECTED';
 card.append(selectText('span',rejected?'Требуется проверка: '+r.localError:'Сохранено на телефоне. '+(r.localError||'Ожидает отправки.')));
 card.lastChild.className=rejected?'error':'meta';
 if(r.attempted===false&&!rejected&&r.type==='DIRECT'&&hasRole('OFFICE'))card.append(button('Исправить до отправки',()=>editLocalReceipt(r.opId)));
 return card;
}
async function renderQueue(){
 let list;try{list=await queueAll();}catch(e){message('Нет доступа к локальному хранилищу. Не закрывайте приложение: '+errorText(e),true);$('queueCount').textContent='Очередь недоступна';return;}
 queuedView=list;
 const errors=list.filter(r=>r.localStatus==='REJECTED').length;
 $('queueCount').textContent=list.length?'Не отправлено: '+list.length+(errors?' · ошибок: '+errors:''):'Все записи отправлены';$('syncBtn').hidden=!list.length;setAvailability();
 const el=$('localQueue');el.replaceChildren();
 if(!list.length)el.append(selectText('div','Все операции на этом телефоне подтверждены сервером.'));
 for(const r of list)el.append(queueCard(r));
 renderOfficeHistory();
}
async function editLocalReceipt(id){
 if(savingOffice||syncing||editingOfficeOpId){message('Дождитесь окончания операции.',true);return;}
 const r=(await queueAll()).find(x=>x.opId===id);
 if(!r||r.attempted!==false||r.localStatus!=='WAITING'){message('Операция уже могла быть отправлена. Обратитесь к руководителю.',true);return;}
 const choice=choices.find(x=>x.clientId===r.data.clientId&&x.objectId===(r.data.objectId||''));
 if(!choice){message('Клиент или объект больше недоступен. Обратитесь к руководителю.',true);return;}
 if((r.data.items?.length>0)!==(accountType(clientById(choice.clientId))==='PIECE')){message('Способ учёта изменился. Обратитесь к руководителю.',true);return;}
 resetOfficeForm();editingOfficeOpId=id;switchTab('office');pickChoice(choice);$('receiptDate').value=r.data.accountDate||samaraDay(r.at);
 $('officeBags').value=r.data.bags||1;$('officeWeight').value=r.data.weight??'';$('officeNote').value=r.data.note||'';
 $('noteDetails').open=!!r.data.note;
 draftItems=new Map((r.data.items||[]).map(i=>[i.code,String(i.qty)]));renderOfficeFields();
 $('cancelEdit').hidden=false;$('officeSubmit').textContent='Сохранить исправление';message('Исправляете запись, которая ни разу не отправлялась.');
}
async function submitLocal(type,data,recordId){
 const op={opId:nowId(),recordId:recordId||nowId(),type,at:new Date().toISOString(),data,itemDetails:type==='DIRECT'?captureDetails(data):[],localStatus:'WAITING',localError:'',attempted:false,author:remote.user?.name||''};
 await queueAdd(op);await renderQueue();message('Сохранено на телефоне. Ожидает отправки в Google Таблицу.');
 return op;
}
function rememberConfirmed(op){
 // Keep the confirmed receipt visible when the acknowledgement arrives but bootstrap is temporarily unavailable.
 if(op.type==='VOID'){remote.records=(remote.records||[]).map(r=>r.id===op.recordId?{...r,status:'VOIDED'}:r);try{localStorage.setItem(CACHE,JSON.stringify(remote));}catch(_){}return;}
 if(op.type!=='DIRECT')return;
 const d=op.data,c=clientById(d.clientId);
 if(d.items?.length)saveDetails(op.recordId,op.itemDetails?.length?op.itemDetails:captureDetails(d));
 const r={id:op.recordId,clientId:d.clientId,client:c?clientName(c):d.clientName||d.clientId,
 objectId:d.objectId||'',objectName:d.objectName||'',source:'DIRECT',status:d.items?.length?'ACCEPTED_ITEMS':'WEIGHED',
 accountType:d.items?.length?'PIECE':'WEIGHT',receivedBags:d.bags,weight:d.weight,itemsCount:d.items?.reduce((sum,i)=>sum+Number(i.qty),0),
 date:op.at,accountDate:d.accountDate||samaraDay(op.at),author:op.author||remote.user?.name||''};
 remote.records=[r,...(remote.records||[]).filter(x=>x.id!==r.id)];
 try{localStorage.setItem(CACHE,JSON.stringify(remote));}catch(_){}
}
function paintItemDetails(el,items,total){el.replaceChildren();if(!items?.length){el.append(selectText('p','Состав не найден. Проверьте запись в журнале.'));return;}
 const list=document.createElement('ul');list.className='piece-breakdown';for(const item of items)list.append(selectText('li',item.name+' — '+item.qty+' '+(item.unit||'шт')));el.append(list);
 if(Number(total)!==items.reduce((s,i)=>s+Number(i.qty),0))el.append(selectText('p','Внимание: сумма позиций отличается от общего количества.'));
}
function renderItemDetails(r){const details=document.createElement('details');details.className='piece-details';details.open=openDetails.has(r.id);const summary=selectText('summary','Состав поступления');const contents=selectText('div','');contents.className='piece-content';details.append(summary,contents);
 const show=async()=>{const cached=cachedDetails(r.id);if(cached)paintItemDetails(contents,cached,r.itemsCount);else contents.textContent='Загрузка состава…';
 if(Number(remote.apiVersion||0)<DETAIL_API||!navigator.onLine){if(!cached)contents.textContent=Number(remote.apiVersion||0)<DETAIL_API?'Состав старых записей и других телефонов появится после обновления сервера.':'Состав недоступен без связи.';return;}
 const key=detailKey(r.id);let request=detailRequests.get(key);if(!request){request=jsonp('receiptItems',{recordId:r.id}).finally(()=>detailRequests.delete(key));detailRequests.set(key,request);}
 try{const response=await request;if(!response.ok)throw Error(response.error||'Состав недоступен');if(key!==detailKey(r.id))return;saveDetails(r.id,response.items);paintItemDetails(contents,response.items,r.itemsCount);}
 catch(e){if(!cached)contents.textContent='Не удалось получить состав: '+errorText(e);}
 };
 details.addEventListener('toggle',()=>{if(details.open){openDetails.add(r.id);show();}else openDetails.delete(r.id);});if(details.open)show();return details;}
function renderOfficeHistory(){
 const today=$('historyDate').value||samaraDay(),seen=new Set();
 const list=(remote.records||[]).filter(r=>r.source==='DIRECT'&&['WEIGHED','ACCEPTED_ITEMS'].includes(r.status)&&
  (r.accountDate||(r.date?samaraDay(r.date):''))===today&&!seen.has(r.id)&&seen.add(r.id));
 const pending=queuedView.filter(r=>r.type==='DIRECT'&&(r.data.accountDate||samaraDay(r.at))===today&&!seen.has(r.recordId));
 const el=$('officeHistory');el.replaceChildren();
 const weight=list.reduce((sum,r)=>sum+Math.round(Number(r.weight||0)*10),0)/10;
 const items=list.reduce((sum,r)=>sum+Number(r.itemsCount||0),0);
 $('todaySummary').textContent='Подтверждено: '+list.length+' · '+weight.toLocaleString('ru-RU')+' кг · '+items+' изд.';
 $('todayPending').textContent='Ожидают или требуют проверки на этом телефоне: '+pending.length;
 $('todayFresh').textContent=serverProbe.state==='live'&&navigator.onLine?(advanced()&&remote.historyDate===today?'Данные обновлены '+localDate(remote.serverTime):'Показаны загруженные записи; полнота за выбранный день не гарантирована.'):'Последние сохранённые данные; актуальность сервера не подтверждена.';
 const entries=[...list.map(r=>({date:r.date,r,local:false}))].sort((a,b)=>String(b.date).localeCompare(String(a.date)));
 if(!entries.length)el.append(selectText('div','За выбранную дату поступлений пока нет.'));
 for(const entry of entries){
  const r=entry.r;
  if(entry.local){el.append(queueCard(r));continue;}
  const row=selectText('div','');row.className='record historyrow';
  const client=clientById(r.clientId),object=client?.objects?.find(o=>o.id===r.objectId);
  row.append(selectText('strong',(client?clientName(client):r.client)+((object?.name||r.objectName)?' · '+(object?.name||r.objectName):'')));
  const volume=r.accountType==='PIECE'?r.itemsCount+' изд.':(r.receivedBags||0)+' меш. · '+(r.weight||0)+' кг';
  row.append(selectText('span',volume+' · '+localDate(r.date)+(r.author?' · '+r.author:'')+' · Отправлено'));
  row.lastChild.className='meta';
  if(r.accountType==='PIECE')row.append(renderItemDetails(r));
  if(role()==='OWNER'&&advanced()&&Number(r.revision)>0&&!queuedView.some(x=>x.type==='VOID'&&x.recordId===r.id))row.append(button('Отменить ошибочную запись',()=>voidReceipt(r)));
  el.append(row);
 }
}
async function voidReceipt(r){
 if(role()!=='OWNER'||!advanced()||savingOffice)return;
 const reason=prompt('Причина отмены. Затем можно внести правильное поступление за ту же дату.');
 if(!reason?.trim()||!confirm('Отменить поступление «'+r.client+'»? Оно останется в журнале, но будет исключено из итогов.'))return;
 savingOffice=true;updateOfficeSubmit();
 try{if((await queueAll()).some(x=>x.type==='VOID'&&x.recordId===r.id))throw Error('Отмена уже ожидает отправки');
 await submitLocal('VOID',{reason:reason.trim(),revision:r.revision,clientId:r.clientId,clientName:r.client,objectId:r.objectId,objectName:r.objectName,accountDate:r.accountDate},r.id);
 message('Отмена сохранена. Дождитесь подтверждения, прежде чем регистрировать замену.');if(navigator.onLine)syncQueue();
 }catch(e){message(errorText(e),true);}finally{savingOffice=false;updateOfficeSubmit();}
}
function buildForms(){
 $('officeForm').addEventListener('submit',async e=>{
  e.preventDefault();
  if($('officeSubmit').disabled)return;
  unlockSound();savingOffice=true;updateOfficeSubmit();
  try{
   if(!hasRole('OFFICE'))throw Error('Нет доступа к приёмке');
   const choice=selectedChoice,c=choice&&clientById(choice.clientId);
   if(!c)throw Error('Выберите клиента');
   if(accountType(c)==='UNKNOWN')throw Error('У клиента не уточнён способ расчёта в B2B-справочнике');
   const date=$('receiptDate').value;if(!date||date>samaraDay())throw Error('Выберите дату не позднее сегодняшней');
   if(date!==samaraDay()&&!advanced())throw Error('Для прошлой даты требуется обновление сервера до API 6');
   const data={accountDate:date,clientId:choice.clientId,clientName:clientName(c),objectId:choice.objectId,note:$('officeNote').value,directoryVersion:API_VERSION};
   if(accountType(c)==='PIECE'){data.items=collectItems();}
   else {data.bags=num($('officeBags').value,'мешки',1,200,false);data.weight=num($('officeWeight').value,'вес',.1,1000,true);}
   if(choice.objectId)data.objectName=choice.objectName;
   const local=await queueAll(),current=local.find(q=>q.opId===editingOfficeOpId);
   const records=(remote.records||[]).map(r=>({...r,items:cachedDetails(r.id)||r.items}));
   const duplicate=findPossibleDuplicate(data,records,local,Date.now(),current?.recordId||'');
   if(duplicate&&!confirm('Возможное повторное поступление: '+choice.label+' — '+localDate(duplicate.at)+' ('+duplicate.status+'). Данные совпадают'+(data.items?.length&&!duplicate.items?.length?' по общему количеству':'')+'. Это новое поступление?'))return;
   const op=editingOfficeOpId?await queueEdit(editingOfficeOpId,data):await submitLocal('DIRECT',data);
   if(!op)throw Error('Запись уже могла быть отправлена. Изменения не сохранены. Обратитесь к руководителю.');
   lastOfficeOpId=op.opId;
   const descr=accountType(c)==='PIECE'?data.items.reduce((a,i)=>a+i.qty,0)+' изд.':data.bags+' меш., '+data.weight+' кг';
   officeStatus('Сохранено на телефоне: '+choice.label+' — '+descr+'. Ожидает подтверждения сервера.');
   resetOfficeForm();$('historyDate').value=date;await renderQueue();
   if(navigator.onLine)syncQueue();
  }catch(err){message(errorText(err),true);}finally{savingOffice=false;updateOfficeSubmit();}
 });

}

function bindReport(){
  const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Samara',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
  $('reportFrom').value=today.slice(0,8)+'01';
  $('reportTo').value=today;
  $('reportForm').addEventListener('submit',async event=>{
    event.preventDefault();
    const status=$('reportStatus'),results=$('reportResults'),submit=event.submitter;
    results.replaceChildren();
    status.textContent='Загрузка…';
    if(submit)submit.disabled=true;
    try{
      const r=await jsonp('summary',{from:$('reportFrom').value,to:$('reportTo').value});
      if(!r.ok)throw Error(r.error||'Ошибка сервера');
      status.textContent=r.clients.length?'':'За этот период подтверждённых поступлений нет.';
      for(const client of r.clients){
        const card=selectText('div','');
        card.className='record';
        card.append(selectText('strong',client.name),selectText('div',reportVolume(client)));
        const objects=document.createElement('ul');
        objects.className='report-objects';
        for(const object of client.objects)objects.append(selectText('li',object.name+' — '+reportVolume(object)));
        card.append(objects);
        results.append(card);
      }
    }catch(err){status.textContent='Сводка недоступна. '+errorText(err);}
    finally{if(submit)submit.disabled=false;}
  });
}
function reportVolume(volume){
  const localized=new Intl.NumberFormat('ru-RU');
  return localized.format(volume.weightKg)+' кг · '+localized.format(volume.items)+' изд. · '+volume.receipts+' пост.';
}

function hasUnsavedDraft(){
  captureDraftItems();
  return savingOffice||changingConfig||!!editingOfficeOpId||!!selectedChoice||
    !!$('officeClient').value.trim()||!!$('officeWeight').value.trim()||!!$('officeNote').value.trim()||
    Number($('officeBags').value||1)!==1||$('receiptDate').value!==samaraDay()||
    [...draftItems.values()].some(v=>Number(v)>0);
}
function checkAppUpdate(force=false){
  if(!navigator.onLine||!swRegistration)return Promise.resolve();
  if(swUpdateInFlight)return swUpdateInFlight;
  if(!force&&Date.now()-lastSWCheck<60000)return Promise.resolve();
  lastSWCheck=Date.now();
  swUpdateInFlight=swRegistration.update().finally(()=>{swUpdateInFlight=null;});
  if(!force)swUpdateInFlight.catch(()=>{});
  return swUpdateInFlight;
}
function initAppUpdates(){
  $('updateApp').addEventListener('click',async()=>{
    if(!navigator.onLine){message('Для обновления приложения нужен интернет.',true);return;}
    if(hasUnsavedDraft()||syncing){message('Сначала завершите ввод и дождитесь окончания отправки.',true);return;}
    const btn=$('updateApp');btn.disabled=true;
    try{
      await checkAppUpdate(true);
      if(hasUnsavedDraft()||syncing){message('Завершите текущую операцию, затем повторите обновление.',true);return;}
      const u=new URL(location.href);u.searchParams.set('refresh',Date.now().toString());location.replace(u.href);
    }catch(e){message('Обновление не удалось: '+errorText(e),true);}
    finally{btn.disabled=false;}
  });
  if(!('serviceWorker' in navigator))return;
  let hadController=!!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange',()=>{
    if(hadController){
      $('appUpdateNotice').hidden=false;
      $('appUpdateNotice').textContent='Доступно обновление. Завершите ввод и нажмите «Обновить приложение» в настройках.';
    }
    hadController=true;
  });
  navigator.serviceWorker.register('./sw.js',{updateViaCache:'none'}).then(reg=>{
    swRegistration=reg;checkAppUpdate();
  }).catch(e=>{$('appUpdateNotice').hidden=false;$('appUpdateNotice').textContent='Не удалось включить офлайн-запуск: '+errorText(e);});
}

async function init(){
 $('receiptDate').value=samaraDay();$('receiptDate').max=samaraDay();$('historyDate').value=samaraDay();$('historyDate').max=samaraDay();
 $('soundEnabled').checked=soundEnabled;
 $('soundEnabled').addEventListener('change',()=>{soundEnabled=$('soundEnabled').checked;try{localStorage.setItem(SOUND_STORE,soundEnabled?'on':'off');}catch(_){}if(soundEnabled){unlockSound();}});
 $('gear').addEventListener('click',()=>{settingsOpen=!settingsOpen;setAvailability();if(settingsOpen)$('settings').scrollIntoView({block:'start'});});
 $('closeSettings').addEventListener('click',()=>{settingsOpen=false;setAvailability();});
 $('historyDate').addEventListener('change',()=>{renderOfficeHistory();if(navigator.onLine)refreshRemote().catch(e=>message(errorText(e),true));});
 initAppUpdates();
 $('endpoint').value=config.endpoint||'';$('token').value=config.token||'';
 $('saveSetup').addEventListener('click',async()=>{
  if(syncing||savingOffice||editingOfficeOpId||refreshTask||changingConfig||$('recheck').disabled){message('Дождитесь окончания текущей операции.',true);return;}
  changingConfig=true;updateOfficeSubmit();clearTimeout(retryTimer);
  const old={...config},oldRemote=remote,oldProbe=serverProbe,oldVersion=versionCheck;
  try{const next={endpoint:$('endpoint').value.trim(),token:$('token').value.trim()};
   if((next.endpoint!==old.endpoint||next.token!==old.token)&&(await queueAll()).length)throw Error('Сначала отправьте или разберите все записи очереди. Нельзя сменить владельца очереди.');
   config=next;versionCheck=null;if(!validSetup())throw Error('Неверный адрес /exec или короткий токен.');
   await refreshRemote();localStorage.setItem(STORE,JSON.stringify(config));if(navigator.storage?.persist)await navigator.storage.persist();
   message('Подключено. Справочник загружен.');switchTab(hasRole('OFFICE')?'office':'pending');
  }catch(e){config=old;remote=oldRemote;serverProbe=oldProbe;versionCheck=oldVersion;renderNetwork();localStorage.setItem(CACHE,JSON.stringify(remote));renderIdentity();renderClientOptions();setAvailability();message('Не удалось сменить подключение: '+errorText(e),true);}
  finally{changingConfig=false;updateOfficeSubmit();if(navigator.onLine)syncQueue();}
 });
 $('syncBtn').addEventListener('click',()=>{unlockSound();syncQueue(true);});$('refreshBtn').addEventListener('click',async()=>{try{await refreshRemote();message('Справочник и очередь обновлены.');}catch(e){message(errorText(e),true);}});
 $('refreshClientsBtn').addEventListener('click',async()=>{const btn=$('refreshClientsBtn');btn.disabled=true;try{await refreshRemote();message('Список клиентов обновлён: '+(remote.clients||[]).length+'.');}catch(e){message('Обновить клиентов не удалось: '+errorText(e),true);}finally{btn.disabled=false;}});
 $('recheck').addEventListener('click',checkConnection);
 $('apiRetry').addEventListener('click',async()=>{const btn=$('apiRetry');btn.disabled=true;try{await refreshRemote();if(advanced()){message('Сервер API 6 подтверждён. Приёмка, прошлые даты и отмена доступны.');}else if(compatible()){message('Обычная приёмка доступна, для прошлых дат и отмены нужен API 6.',true);}else{message('Сервер вернул устаревшую версию API: '+(remote.apiVersion??'не определена')+'. Проверьте развёртывание Apps Script.',true);}}catch(e){message('Не удалось проверить сервер: '+errorText(e),true);}finally{btn.disabled=false;}});
 $('showSetup').addEventListener('click',()=>{$('setup').hidden=false;message('Перед заменой токена дождитесь нулевой очереди.',true);});
 
 bindPicker();bindReport();
 $('bagMinus').addEventListener('click',()=>$('officeBags').value=Math.max(1,Number($('officeBags').value||1)-1));
 $('bagPlus').addEventListener('click',()=>$('officeBags').value=Math.min(200,Number($('officeBags').value||1)+1));
 $('cancelEdit').addEventListener('click',()=>{resetOfficeForm();message('Исправление отменено. Исходная запись сохранена.');if(navigator.onLine)syncQueue();});
 $('todayRefresh').addEventListener('click',async()=>{try{await refreshRemote();await renderQueue();}catch(e){message(errorText(e),true);}});
 setInterval(()=>{if(!document.hidden){renderOfficeHistory();if(navigator.onLine&&Date.now()-lastDirectoryCheck>60000)refreshOnReturn();}},60000);
 window.addEventListener('online',()=>{renderNetwork();refreshOnReturn();syncQueue();checkAppUpdate();});
 window.addEventListener('offline',()=>{renderNetwork();renderDirectoryStatus();renderOfficeHistory();});
 document.addEventListener('visibilitychange',()=>{if(!document.hidden){refreshOnReturn();checkAppUpdate();if(navigator.onLine)syncQueue();}});
 window.addEventListener('pageshow',()=>{refreshOnReturn();});
 window.addEventListener('focus',()=>{refreshOnReturn();checkAppUpdate();});
 renderNetwork();renderIdentity();renderClientOptions();buildForms();setAvailability();await renderQueue();
 if(validSetup()&&navigator.onLine){
  syncQueue();refreshRemote().catch(e=>{if(!lastOfficeOpId)message('Работаем с сохранённым справочником. '+errorText(e),true);});
  
 }
}
init().catch(e=>message('Ошибка запуска: '+errorText(e),true));
