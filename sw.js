/* B2B: prefer a fresh app shell online, keep the installed release intact offline. */
const CACHE='lukacheva-b2b-v1.4.4';
const STATIC=['./index.html','./styles.css?v=1.4.4','./app.js?v=1.4.4','./manifest.webmanifest','./icon.svg','./icon-192.png','./icon-512.png'];
self.addEventListener('install',event=>{
  event.waitUntil(caches.open(CACHE).then(cache=>cache.addAll(STATIC.map(url=>new Request(url,{cache:'reload'})))).then(()=>self.skipWaiting()));
});
self.addEventListener('activate',event=>{
  event.waitUntil((async()=>{
    // Only application shell caches; IndexedDB and localStorage (queue/settings) are untouched.
    const keys=await caches.keys();
    await Promise.all(keys.filter(k=>k.startsWith('lukacheva-b2b-v')&&k!==CACHE).map(k=>caches.delete(k)));
    await self.clients.claim();
  })());
});
async function navigation(request){
  const controller=new AbortController();
  const timeout=setTimeout(()=>controller.abort(),6000);
  try{
    const response=await fetch(request,{cache:'no-store',signal:controller.signal});
    if(response.ok)return response;
    const saved=await (await caches.open(CACHE)).match('./index.html');
    return saved||response;
  }catch(_){
    return (await (await caches.open(CACHE)).match('./index.html'))||Response.error();
  }finally{clearTimeout(timeout);}
}
self.addEventListener('fetch',event=>{
  if(event.request.method!=='GET')return;
  const u=new URL(event.request.url);
  if(u.origin!==self.location.origin)return; // Never intercept Google Apps Script or its tokens.
  if(event.request.mode==='navigate'){
    event.respondWith(navigation(event.request));
    return;
  }
  // Serve versioned static assets from the installed release only. Fetch newer URLs online.
  event.respondWith((async()=>{
    const cache=await caches.open(CACHE);
    const saved=await cache.match(event.request);
    return saved||fetch(event.request);
  })());
});
