self.addEventListener('install',e=>e.waitUntil(self.skipWaiting()))
self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()))
self.addEventListener('fetch',e=>{
 if(e.request.mode==='navigate'&&e.request.method==='GET')e.respondWith(fetch(e.request).catch(()=>new Response('<meta charset=utf-8><meta name=viewport content="width=device-width"><body style="background:#100e1a;color:white;text-align:center;padding:20vh 2em;font:18px system-ui"><h1>Lutrix Game</h1>Нет подключения к сети.<p><a style="color:#bb99ff" href="/">Повторить попытку</a></p>',{status:503,headers:{'Content-Type':'text/html;charset=utf-8'}})))
})
