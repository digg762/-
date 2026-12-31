'use strict';
// Lutrix Game: статический сайт + прокси обложек RAWG. Ключ живёт только в переменной окружения RAWG_KEY.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const auth = require('./auth');
const market = require('./market');

const SITE_PASSWORD = (process.env.SITE_PASSWORD || '').trim();

const PORT = process.env.PORT || 3000;
const KEY = (process.env.RAWG_KEY || '').trim();
const BASE = process.env.RAWG_BASE || 'https://api.rawg.io';
const CLIENT = (process.env.BRANDFETCH_CLIENT_ID || '').trim();
const PUBLIC = path.join(__dirname, 'public');
const DAY = 24 * 3600 * 1000;

// id -> название (только игры)
const games = new Map();
for (const line of fs.readFileSync(path.join(__dirname, 'games.txt'), 'utf8').split('\n')) {
  if (!line.trim() || line.startsWith('#')) continue;
  const i = line.indexOf('|');
  games.set(line.slice(0, i), line.slice(i + 1).trim());
}

// id -> домен сайта приложения (для логотипов Brandfetch)
const apps = new Map();
for (const line of fs.readFileSync(path.join(__dirname, 'apps.txt'), 'utf8').split('\n')) {
  if (!line.trim() || line.startsWith('#')) continue;
  const [id, , domain] = line.split('|');
  if (domain && domain.trim()) apps.set(id, domain.trim());
}

// сколько всего позиций (игры + приложения): ид идут подряд от 0
let totalItems = 0;
for (const k of [...games.keys(), ...fs.readFileSync(path.join(__dirname, 'apps.txt'), 'utf8').split('\n').filter(l => /^\d/.test(l)).map(l => l.split('|')[0])]) totalItems = Math.max(totalItems, +k + 1);

// магазин игр: цены берём из того же списка, что показывается на сайте, чтобы они не расходились
const shop = [];
{
  const m = /const SHOP_LIST = `([^`]*)`/.exec(fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8'));
  for (const l of (m ? m[1] : '').split('\n')) {
    const [name, , price, , d] = l.split('|');
    if (name) shop.push({ name, price: Math.round(Math.round(+price * (1 - +d / 100)) * 100) });
  }
}

const norm = s => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
function similarity(a, b) {
  a = norm(a); b = norm(b);
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const grams = s => { const m = new Map(); for (let i = 0; i < s.length - 1; i++) { const k = s.slice(i, i + 2); m.set(k, (m.get(k) || 0) + 1); } return m; };
  const A = grams(a), B = grams(b); let hit = 0;
  for (const [k, v] of A) hit += Math.min(v, B.get(k) || 0);
  return (2 * hit) / (a.length + b.length - 2);
}

// не больше 3 одновременных запросов к RAWG
let active = 0; const waiting = [];
function limit(fn) {
  return new Promise((resolve, reject) => {
    const run = () => { active++; fn().then(resolve, reject).finally(() => { active--; const n = waiting.shift(); if (n) n(); }); };
    active < 3 ? run() : waiting.push(run);
  });
}

const cache = new Map();    // id -> { url, at }
const inflight = new Map(); // id -> Promise

/* ===== Защита паролем: сессии, куки, страница входа ===== */
const COOKIE = 'lutrix_auth';
const WEEK = 7 * DAY;
let betaSession;
function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie;
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) { try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* битая кука */ } }
  }
  return out;
}

function isAuthed(req) {
  return !!SITE_PASSWORD && betaSession?.expires > Date.now() &&
    parseCookies(req)[COOKIE] === betaSession.token;
}

// ограничение попыток: счётчики по ключу (IP, адрес почты и т.п.)
const MIN = 60 * 1000;
const buckets = new Map(); // key -> { n, reset }
function bucket(key, windowMs) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || b.reset < now) { b = { n: 0, reset: now + windowMs }; buckets.set(key, b); }
  return b;
}
const blocked = (key, max, windowMs) => bucket(key, windowMs).n >= max;
const bump = (key, windowMs) => { bucket(key, windowMs).n += 1; };
const clearBucket = key => { buckets.delete(key); };
// адрес посетителя: последний в X-Forwarded-For дописывает сам Render, подделать его нельзя
function clientIp(req) {
  const x = String(req.headers['x-forwarded-for'] || '').split(',').map(v => v.trim()).filter(Boolean);
  return x.length ? x[x.length - 1] : (req.socket.remoteAddress || '?');
}
const isHttps = req => String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of buckets) if (b.reset < now) buckets.delete(k);
}, 60000).unref();

function readBody(req, limit = 8192) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8'); let bytes=0;
    req.on('data', c => { bytes+=Buffer.byteLength(c); data += c; if (bytes > limit) { reject(new Error('body too big')); req.destroy(); } });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function setSessionCookie(req, res, token, maxAge) {
  res.setHeader('Set-Cookie', COOKIE + '=' + token + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + maxAge + (isHttps(req) ? '; Secure' : ''));
}

const LOGIN_PAGE = `<!doctype html>
<html lang="ru">
<head><link rel="icon" href="/lg.svg" type="image/svg+xml">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Lutrix Game</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Onest:wght@400;500;600;700&family=Unbounded:wght@500;700&display=swap">
<style>
:root{--bg:#090911;--surface:#12121e;--surface-2:#1a1a2a;--surface-3:#242439;--line:#2a2a40;--fg:#eef0fc;--muted:#9b9db8;--blue:#4da3ff;--violet:#9a5cff;--grad:linear-gradient(100deg,var(--blue),var(--violet));--on-grad:#07070f;--bad:#ff5d73;--shadow:0 14px 40px rgba(0,0,0,.45);color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;background:var(--bg);color:var(--fg);font-family:'Onest',system-ui,sans-serif;display:grid;place-items:center;padding:16px;-webkit-font-smoothing:antialiased}
body::before{content:"";position:fixed;inset:0;background:radial-gradient(60% 50% at 50% 0%,rgba(122,92,255,.16),transparent 70%);pointer-events:none}
.card{width:min(400px,100%);background:var(--surface);border:1px solid var(--line);border-radius:20px;padding:28px 26px;box-shadow:var(--shadow);display:flex;flex-direction:column;gap:16px;position:relative}
.logo{font-family:'Unbounded',sans-serif;font-weight:700;font-size:30px;letter-spacing:-.03em;text-align:center;background:var(--grad);-webkit-background-clip:text;background-clip:text;color:transparent}
.sub{text-align:center;color:var(--muted);font-size:14px;margin-top:-10px}
label{font-weight:600;font-size:14px;display:flex;flex-direction:column;gap:6px}
input{background:var(--surface-2);border:1px solid var(--line);border-radius:12px;padding:11px 14px;color:var(--fg);font:inherit;outline:none;width:100%}
input:focus{border-color:var(--blue)}
button{font:inherit;cursor:pointer}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;border:0;background:var(--grad);color:var(--on-grad);padding:11px 16px;border-radius:12px;font-weight:700;width:100%}
.btn:hover{filter:brightness(1.08)}
.btn[disabled]{opacity:.6;cursor:wait}
.err{display:none;background:rgba(255,93,115,.12);border:1px solid rgba(255,93,115,.4);color:var(--bad);border-radius:10px;padding:9px 12px;font-size:14px;font-weight:600}
.err.on{display:block}
.hint{text-align:center;color:var(--muted);font-size:12px}
.logo img{display:block;margin:0 auto;height:46px;width:auto;max-width:100%}
@keyframes shake{0%,100%{transform:translateX(0)}25%{transform:translateX(-7px)}75%{transform:translateX(7px)}}
.shake{animation:shake .25s ease 2}
</style>
</head>
<body>
<form class="card" id="f" autocomplete="off">
  <div class="logo"><div style="font:800 21px system-ui;letter-spacing:.13em;color:#eef0ff;margin-bottom:18px">LUTRIX <span style="color:#ac92ff">GAME</span></div></div>
  <div class="sub">Закрытая площадка. Введите пароль, чтобы войти.</div>
  <label>Пароль<input id="p" type="password" placeholder="••••••••" autofocus required></label>
  <div class="err" id="err">Неверный пароль. Попробуйте ещё раз.</div>
  <button class="btn" id="b" type="submit">Войти</button>
  <div class="hint">Доступ по паролю. Если вы здесь случайно — уходите.</div>
</form>
<script>
var f=document.getElementById('f'),p=document.getElementById('p'),b=document.getElementById('b'),err=document.getElementById('err');
f.addEventListener('submit',function(e){
  e.preventDefault();
  err.className='err'; b.disabled=true; b.textContent='Проверяем…';
  fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:p.value})})
    .then(function(r){
      if(r.ok){ location.reload(); return; }
      err.className='err on'; f.classList.remove('shake'); void f.offsetWidth; f.classList.add('shake');
      p.value=''; p.focus();
      if(r.status===429) err.textContent='Слишком много попыток. Подождите 10 минут.';
      b.disabled=false; b.textContent='Войти';
    })
    .catch(function(){ err.textContent='Нет связи с сервером. Обновите страницу.'; err.className='err on'; b.disabled=false; b.textContent='Войти'; });
});
</script>
</body>
</html>`;

/* ============================================================
   ЭКРАН «СКОРО ОТКРЫТИЕ»
   ------------------------------------------------------------
   После отсчёта действует технический перерыв до PUBLIC_RELEASE=true.
   Дату можно поменять тут или переменной окружения OPEN_AT на Render.
   +03:00 — это московское время.
   ============================================================ */
const OPEN_AT = Date.parse((process.env.OPEN_AT || '').trim() || '2026-12-31T23:59:00+03:00');
if (!Number.isFinite(OPEN_AT)) console.warn('OPEN_AT записан неверно: сайт останется под паролем.');
const isOpen = () => process.env.PUBLIC_RELEASE === 'true' && Date.now() >= OPEN_AT;

const TEASER_HEAD = `<style>
*{box-sizing:border-box}body{margin:0;background:#090919}#soon{overflow:auto}#soon .box{margin:auto}#soon form{margin-top:24px}#soon input,#soon button{padding:13px;border:1px solid #7366cb;border-radius:12px;background:#191932;color:white;font:inherit;min-width:0}#soon button{cursor:pointer;background:#6948de}#soon output{display:block;color:#ffbaca;margin-top:8px}
html,body{overflow:hidden!important;height:100%}
body>*:not(#soon){filter:grayscale(.9) brightness(.62) blur(1.5px);pointer-events:none!important;user-select:none;-webkit-user-select:none}
#soon{position:fixed;inset:0;z-index:1000;display:flex;flex-direction:column;align-items:center;justify-content:flex-start;padding:20px 16px;background:radial-gradient(70% 60% at 50% 42%,rgba(9,9,17,.72),rgba(9,9,17,.38));color:#eef0fc;font-family:'Onest',system-ui,sans-serif;text-align:center}
#soon canvas{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:2}
#soon .box{position:relative;z-index:1;width:min(560px,100%);padding:30px 22px 26px;border-radius:26px;background:rgba(15,15,27,.74);border:1px solid rgba(190,205,255,.16);backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);box-shadow:0 24px 70px rgba(0,0,0,.55),0 0 90px rgba(122,92,255,.16)}
#soon img{display:block;margin:0 auto 20px;height:46px;width:auto;max-width:80%}
#soon h1{margin:0;font-family:'Unbounded','Onest',sans-serif;font-weight:700;font-size:clamp(25px,6vw,38px);line-height:1.15;letter-spacing:-.02em;color:#fff}
#soon p{margin:10px 0 0;color:#a9abc6;font-size:15px}
#soon .t{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin:24px 0 20px}
#soon .c{background:rgba(255,255,255,.045);border:1px solid rgba(255,255,255,.08);border-radius:16px;padding:14px 2px 10px}
#soon .c b{display:block;font-family:'Unbounded','Onest',sans-serif;font-weight:500;font-size:clamp(26px,7.5vw,46px);line-height:1;font-variant-numeric:tabular-nums;background:linear-gradient(100deg,#4da3ff,#9a5cff);-webkit-background-clip:text;background-clip:text;color:transparent}
#soon .c span{display:block;margin-top:8px;font-size:11px;color:#9b9db8}
#soon .d{display:inline-block;padding:8px 14px;border-radius:999px;background:rgba(122,92,255,.14);border:1px solid rgba(154,92,255,.32);font-size:13px;font-weight:600}
</style>`;

const TEASER_BODY = `<div id="soon" role="dialog" aria-label="Скоро открытие">
  <div class="box">
    <div style="font:800 21px system-ui;letter-spacing:.13em;color:#eef0ff;margin-bottom:18px">LUTRIX <span style="color:#ac92ff">GAME</span></div>
    <h1>Скоро открытие</h1>
    <p>Маркетплейс для игр и приложений. До запуска осталось:</p>
    <div class="t">
      <div class="c"><b data-k="d">--</b><span>дней</span></div>
      <div class="c"><b data-k="h">--</b><span>часов</span></div>
      <div class="c"><b data-k="m">--</b><span>минут</span></div>
      <div class="c"><b data-k="s">--</b><span>секунд</span></div>
    </div>
    <div class="d">__DATE__</div>
    <form id="beta"><label for="key">Код бета-теста</label>
      <div style="display:flex;gap:8px;margin-top:10px"><input style="flex:1" id="key" type="password" maxlength="128" required autocomplete="off"><button>Войти</button></div>
      <output aria-live="polite"></output>
    </form>
  </div>
  <canvas aria-hidden="true"></canvas>
</div>
<script>
(function(){
  for (var i=0;i<document.body.children.length;i++){var el=document.body.children[i]; if(el.id!=='soon') el.inert=true;}
  // время считаем по часам сервера, чтобы неверные часы на телефоне не портили таймер
  var end=__OPEN_AT__, skew=__NOW__-Date.now(), done=false;
  function tick(){
    var left=Math.max(0,end-(Date.now()+skew)), t=Math.ceil(left/1000);
    var v={d:Math.floor(t/86400),h:Math.floor(t/3600)%24,m:Math.floor(t/60)%60,s:t%60};
    for (var k in v) document.querySelector('#soon [data-k='+k+']').textContent=(v[k]<10?'0':'')+v[k];
    if(left<=0&&!done){done=true;if(__RELEASE__) return location.reload();
      document.querySelector('#soon h1').textContent='Технический перерыв';
      document.querySelector('#soon p').textContent='Мы готовим площадку к открытию.';
      document.querySelectorAll('#soon .t,#soon .d').forEach(function(n){n.style.display='none'});}
  }
  tick(); if(!done) setInterval(tick,500);
  document.getElementById('beta').onsubmit=async function(e){
    e.preventDefault();
    var msg=this.querySelector('output'), key=document.getElementById('key');
    try{
      var r=await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:key.value})});
      key.value='';
      if(r.ok) return location.replace('/');
      msg.textContent=r.status===429?'Слишком много попыток. Подождите 10 минут.':r.status===409?'Бета-доступ уже занят.':'Неверный код';
    }catch(err){msg.textContent='Ошибка подключения';}
  };

  var cv=document.querySelector('#soon canvas'), g=cv.getContext('2d');
  var W=0,H=0,STEP=4,pile=[],cap=[],fl=[],last=0;
  var calm=matchMedia('(prefers-reduced-motion: reduce)').matches;
  function flake(anywhere){
    var z=Math.random();
    return {x:Math.random()*W,y:anywhere?Math.random()*H:-10,r:1+z*2.6,v:28+z*62,a:.35+z*.6,p:Math.random()*6.28};
  }
  function size(){
    var dpr=Math.min(devicePixelRatio||1,2), old=pile, oh=H;
    W=cv.clientWidth; H=cv.clientHeight;
    cv.width=W*dpr; cv.height=H*dpr; g.setTransform(dpr,0,0,dpr,0,0);
    var n=Math.ceil(W/STEP)+1; pile=[]; cap=[];
    for (var i=0;i<n;i++){
      var u=i/(n-1);
      var hill=.55+.25*Math.sin(u*7.3+.6)+.2*Math.sin(u*15.1+2);
      cap.push(H*(.07+.11*hill));
      pile.push(old.length?Math.min(cap[i],old[Math.round(u*(old.length-1))]*H/(oh||H)):cap[i]*(calm?.8:.12));
    }
    fl=[]; var c=Math.min(260,Math.round(W*H/5500));
    for (var j=0;j<c;j++) fl.push(flake(true));
  }
  function land(x,r){
    var c=Math.round(x/STEP), R=7;
    for (var k=-R;k<=R;k++){
      var i=c+k; if(i<0||i>=pile.length) continue;
      var room=1-pile[i]/cap[i]; if(room<=0) continue;
      pile[i]+=r*1.5*(1-Math.abs(k)/(R+1))*room;
    }
  }
  function ground(dy,fill){
    g.beginPath(); g.moveTo(0,H);
    for (var i=0;i<pile.length;i++) g.lineTo(i*STEP,H-Math.max(0,pile[i]-dy));
    g.lineTo(W,H); g.closePath(); g.fillStyle=fill; g.fill();
  }
  function frame(now){
    var dt=Math.min(.05,(now-last)/1000||.016); last=now;
    g.clearRect(0,0,W,H);
    for (var i=0;i<fl.length;i++){
      var f=fl[i];
      if(!calm){
        f.p+=dt; f.y+=f.v*dt; f.x+=Math.sin(f.p*1.3)*18*dt+8*dt;
        if(f.x>W) f.x-=W; if(f.x<0) f.x+=W;
        var col=Math.min(pile.length-1,Math.round(f.x/STEP));
        if(f.y>=H-pile[col]){land(f.x,f.r);fl[i]=f=flake(false);}
      }
      g.globalAlpha=f.a; g.fillStyle='#fff'; g.beginPath(); g.arc(f.x,f.y,f.r,0,6.2832); g.fill();
    }
    g.globalAlpha=1;
    var gr=g.createLinearGradient(0,H*.8,0,H);
    gr.addColorStop(0,'#f4f7ff'); gr.addColorStop(1,'#b9c6ee');
    ground(0,gr); ground(14,'rgba(160,178,230,.22)'); ground(38,'rgba(130,145,215,.2)');
    if(!calm) requestAnimationFrame(frame);
  }
  size(); requestAnimationFrame(frame);
  addEventListener('resize',function(){size(); if(calm) requestAnimationFrame(frame);});
})();
</script>`;

function teaserPage() {
  const date = 'Открываемся ' + new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }).format(OPEN_AT) + ' по Москве';
  const body = TEASER_BODY.replace('__DATE__', () => date).replace('__OPEN_AT__', OPEN_AT).replace('__NOW__', Date.now());
  return '<!doctype html><html lang="ru"><head><link rel="icon" href="/lg.svg" type="image/svg+xml"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Lutrix Game</title><link rel="manifest" href="/manifest.webmanifest"><style>@media(prefers-reduced-motion:no-preference){body:after{content:"";position:fixed;inset:0;pointer-events:none;background:radial-gradient(circle,#fff9 1px,transparent 2px) 0 0/177px 159px,radial-gradient(circle,#e5ebff77 2px,transparent 3px) 0 0/287px 253px;animation:drift 20s linear infinite}@keyframes drift{to{background-position:177px 636px,0 759px}}}</style>'+TEASER_HEAD+'</head><body>'+body.replace('__RELEASE__',String(process.env.PUBLIC_RELEASE === 'true'))+'</body></html>';
}

function lookup(id) {
  const c = cache.get(id);
  if (c && Date.now() - c.at < DAY) return Promise.resolve(c.url);
  if (inflight.has(id)) return inflight.get(id);
  const name = games.get(id);
  const p = limit(async () => {
    const u = new URL('/api/games', BASE);
    u.searchParams.set('key', KEY);
    u.searchParams.set('search', name);
    u.searchParams.set('page_size', '5');
    u.searchParams.set('search_precise', 'true');
    const r = await fetch(u, { headers: { 'User-Agent': 'LutrixGame/0.1' }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error('RAWG вернул статус ' + r.status);
    const data = await r.json();
    let best = null, score = 0;
    for (const g of data.results || []) {
      if (!g.background_image) continue;
      const s = similarity(name, g.name);
      if (s > score) { best = g; score = s; }
    }
    let url = best && score >= 0.62 ? best.background_image : null;
    if (url && url.includes('/media/') && !url.includes('/crop/')) url = url.replace('/media/', '/media/crop/600/400/');
    cache.set(id, { url, at: Date.now() });
    return url;
  }).finally(() => inflight.delete(id));
  inflight.set(id, p);
  return p;
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

const iconLG=fs.readFileSync(path.join(PUBLIC,'lg.svg'));
const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options','DENY');
  res.setHeader('Content-Security-Policy',"frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'");
  res.setHeader('Cache-Control','no-store');
  if(req.method==='POST'){
    if(req.headers.origin){
      try{if(new URL(req.headers.origin).host!==req.headers.host) return res.writeHead(403).end();}
      catch{return res.writeHead(403).end();}
    }
    if(req.headers['sec-fetch-site']==='cross-site') return res.writeHead(403).end();
    const key='post:'+clientIp(req);
    if(blocked(key,90,MIN)) return res.writeHead(429).end();
    bump(key,MIN);
  }
  let url;
  try { url = new URL(req.url, 'http://x'); } catch { res.writeHead(400).end('bad request'); return; }

  if (url.pathname === '/healthz') { res.writeHead(200).end('ok'); return; }

  if(['/lg.svg','/favicon.ico'].includes(url.pathname)){
    res.writeHead(200,{'Content-Type':'image/svg+xml','Cache-Control':'public,max-age=3600'});
    return res.end(iconLG);
  }
  if(['/manifest.webmanifest','/sw.js','/icon192.png','/icon512.png'].includes(url.pathname)){
    const type=url.pathname.endsWith('.png')?'image/png':url.pathname.endsWith('.js')?'application/javascript':'application/manifest+json';
    return fs.readFile(path.join(PUBLIC,url.pathname.slice(1)),(err,data)=>res.writeHead(err?404:200,{'Content-Type':type}).end(data))
  }
  if (url.pathname === '/logo.png') {
    fs.readFile(path.join(PUBLIC, 'logo.png'), (err, buf) => {
      if (err) { res.writeHead(404).end('not found'); return; }
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' }).end(buf);
    });
    return;
  }

  // ===== вход по паролю =====
  if (url.pathname === '/api/login' && req.method === 'POST') {
    const ip = clientIp(req);
    const JSONH = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
    // сначала лимит, потом проверка: верный пароль тоже не проходит, пока попытки исчерпаны
    if (blocked('gate:' + ip, 10, 10 * MIN) || blocked('gate:*', 60, 10 * MIN)) { res.writeHead(429, JSONH).end('{"error":"too many attempts"}'); return; }
    let body = '';
    try { body = await readBody(req); } catch { res.writeHead(400, JSONH).end('{"error":"bad request"}'); return; }
    let password = '';
    try { password = String(JSON.parse(body).password || ''); } catch { password = ''; }
    // сравниваем хэши: длина в байтах всегда одинаковая (русские буквы раньше роняли сервер)
    const sha = v => crypto.createHash('sha256').update(v).digest();
    const okPass = SITE_PASSWORD.length > 0 && crypto.timingSafeEqual(sha(password), sha(SITE_PASSWORD));
    if (!okPass) {
      bump('gate:' + ip, 10 * MIN); bump('gate:*', 10 * MIN);
      res.writeHead(401, JSONH).end('{"error":"wrong password"}'); return;
    }
    clearBucket('gate:' + ip);
    if(betaSession?.expires>Date.now() && !isAuthed(req)) return res.writeHead(409,JSONH).end('{}');
    betaSession={token:crypto.randomBytes(32).toString('hex'),expires:Date.now()+WEEK};
    setSessionCookie(req,res,betaSession.token,WEEK/1000);
    res.writeHead(200, JSONH).end('{"ok":true}');
    return;
  }

  if (url.pathname === '/api/logout' && req.method === 'POST') {
    if(isAuthed(req)) betaSession=null;
    setSessionCookie(req, res, '', 0);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end('{"ok":true}');
    return;
  }

  if (url.pathname === '/login') {
    if (isAuthed(req) || isOpen()) { res.writeHead(302, { Location: '/' }).end(); return; }
    if (req.method !== 'GET') { res.writeHead(405).end(); return; }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(LOGIN_PAGE);
    return;
  }

  // до открытия всё остальное — только для вошедших по паролю

  if (!isOpen() && !isAuthed(req)) {
    if (req.method === 'GET' && !url.pathname.startsWith('/api/')) {
      let page = LOGIN_PAGE;
      if (Number.isFinite(OPEN_AT)) { try { page = teaserPage(); } catch (e) { console.error('teaser', e.message); } }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(page);
      return;
    }
    res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end('{"error":"auth required"}');
    return;
  }

  if(auth.core.mem.meta.get('community')?.maintenance&&!auth.core.userFromReq(req)?.owner&&!url.pathname.startsWith('/api/auth/')&&url.pathname!=='/api/login'){
    if(url.pathname.startsWith('/api/'))return res.writeHead(503,{'Content-Type':'application/json'}).end(JSON.stringify({message:'Технический перерыв'}));
    if(url.pathname!=='/owner')return res.writeHead(503,{'Content-Type':'text/html;charset=utf-8'}).end('<meta name="viewport" content="width=device-width"><body style="background:#131128;color:white;display:grid;place-items:center;font:20px system-ui"><div><img width="66" src="/lg.svg"><h1>Lutrix Game</h1>Технический перерыв</div>');
  }
  if (/^\/api\/(market|orders|wallet|me|shop|avatar)(\/|$)/.test(url.pathname)) {
    try { await market.handle(req, res, url, { clientIp, readBody, blocked, bump, clear: clearBucket, totalItems, shop }); }
    catch (e) {
      console.error('market', e.message);
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' }).end('{"error":"server","message":"Ошибка сервера"}');
    }
    return;
  }

  if (url.pathname.startsWith('/api/auth/')) {
    try { await auth.handle(req, res, url, { clientIp, readBody, blocked, bump, clear: clearBucket }); }
    catch (e) {
      console.error('auth', e.message);
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' }).end('{"error":"server","message":"Ошибка сервера"}');
    }
    return;
  }

  if (url.pathname === '/api/icon') {
    const id = url.searchParams.get('id') || '';
    if (!/^\d{1,4}$/.test(id) || !apps.has(id)) { res.writeHead(404).end('not found'); return; }
    if (!CLIENT) { res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' }).end('BRANDFETCH_CLIENT_ID не задан на сервере'); return; }
    const loc = 'https://cdn.brandfetch.io/' + encodeURIComponent(apps.get(id)) + '/fallback/404?c=' + encodeURIComponent(CLIENT);
    res.writeHead(302, { Location: loc, 'Cache-Control': 'public, max-age=86400' }).end();
    return;
  }

  if (url.pathname === '/api/cover') {
    const id = url.searchParams.get('id') || '';
    if (!/^\d{1,4}$/.test(id) || !games.has(id)) { res.writeHead(404).end('not found'); return; }
    if (!KEY) { res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' }).end('RAWG_KEY не задан на сервере'); return; }
    try {
      const img = await lookup(id);
      if (!img) { res.writeHead(404, { 'Cache-Control': 'public, max-age=3600' }).end('no cover'); return; }
      res.writeHead(302, { Location: img, 'Cache-Control': 'public, max-age=86400' }).end();
    } catch (e) {
      console.error('cover', id, e.message);
      res.writeHead(502, { 'Cache-Control': 'no-store' }).end('upstream error');
    }
    return;
  }

  // статика
  let rel;
  try { rel = decodeURIComponent(url.pathname); } catch { res.writeHead(400).end('bad request'); return; }
  if (rel.includes('\0')) return res.writeHead(400).end();
  if(rel==='/owner'||/^\/@[a-zA-Z0-9_]{3,30}$/.test(rel))rel='/index.html';
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(404).end('not found'); return; }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Страница не найдена'); return; }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, { 'Content-Type': TYPES[ext] || 'application/octet-stream', 'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600' }).end(buf);
  });
});

server.requestTimeout=30000;
server.headersTimeout=15000;
server.maxRequestsPerSocket=200;
server.listen(PORT, '127.0.0.1', () => console.log('Lutrix Game запущен на порту ' + PORT + ' (вход по паролю: ' + (process.env.SITE_PASSWORD ? 'переменная окружения SITE_PASSWORD' : 'бета-вход отключён') + ')' + ' (владелец: ' + (market.ownerConfigured ? 'OWNER_CODE задан' : 'OWNER_CODE не задан, стать владельцем нельзя') + ') (комиссия пополнения: ' + (market.FEE / 100) + ' ₽) (почта: ' + (auth.mode === 'live' ? (auth.provider === 'brevo' ? 'Brevo' : 'Resend') + ' подключён' : 'не подключена') + ') (хранилище: ' + auth.storeNote + ')' + (KEY ? '' : ' (RAWG_KEY не задан: обложек игр не будет)') + (CLIENT ? '' : ' (BRANDFETCH_CLIENT_ID не задан: логотипов приложений не будет)')));
