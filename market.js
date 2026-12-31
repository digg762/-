'use strict';
// Lutrix Game: кошелёк, объявления, заказы, аватары, магазин игр.
// Все суммы на сервере хранятся в копейках (целые числа), чтобы не копились ошибки округления.
//
// Временно: сделки маркетплейса без удержания денег на площадке.
// Покупатель и продавец подтверждают передачу товара/оплату вне сайта.
// Пополнение баланса и магазин игр площадки временно отключены.
const crypto = require('crypto');
const auth = require('./auth');
const A = auth.core;
const { mem, store } = A;

const MIN = 60 * 1000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const FEE = Math.max(0, Math.round((parseFloat(String(process.env.TOPUP_FEE || '1').replace(',', '.')) || 0) * 100)); // комиссия с пополнения, копеек
const TOPUP_MIN = 10 * 100, TOPUP_MAX = 100000 * 100;
const OWNER_CODE = (process.env.OWNER_CODE || '').trim();
const CATS = ['cur', 'acc', 'item', 'key', 'boost', 'sub', 'dlc', 'prop'];
const AUTO_CONFIRM = 72 * HOUR;
const MAX_ACTIVE_OFFERS = 60;
const MAX_AVATAR_BYTES = 60 * 1024;
const MAX_CHAT = 200;

/* ===== общие помощники ===== */
const rid = () => crypto.randomBytes(6).toString('hex');
const clean = (v, max, keepNl) => String(v == null ? '' : v)
  .replace(keepNl ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g : /[\u0000-\u001f\u007f]/g, '')
  .trim().slice(0, max);
function send(res, status, obj, extra) {
  res.writeHead(status, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, extra || {})).end(JSON.stringify(obj));
}
const fail = (res, status, error, message, extra) => send(res, status, Object.assign({ error, message }, extra || {}));
async function readJson(req, ctx, limit) {
  if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) return { bad: 415 };
  try { return { body: JSON.parse(await ctx.readBody(req, limit || 20000)) || {} }; } catch { return { bad: 400 }; }
}
// записать в базу; если база не отвечает, данные остаются в памяти и дописываются сами
async function commit() {
  try { await store.flush(); } catch (e) { if (!e.dbError) throw e; }
}
const dbDown = res => fail(res, 503, 'db_down', 'База данных временно недоступна. Попробуйте через минуту.');

/* ===== журнал операций и баланс ===== */
const byUserLedger = new Map(); // uid -> [записи], новые в конце
let indexed = false;
function indexLedger() {
  if (indexed) return; indexed = true;
  const all = [...mem.ledger.values()].sort((a, b) => a.at - b.at);
  for (const e of all) { if (!byUserLedger.has(e.uid)) byUserLedger.set(e.uid, []); byUserLedger.get(e.uid).push(e); }
}
function addLedger(u, type, amt, note, ref) {
  indexLedger();
  const e = { id: rid() + rid(), uid: u.id, type, amt, bal: u.bal, note: note || '', ref: ref || '', at: Date.now() };
  mem.ledger.set(e.id, e);
  if (!byUserLedger.has(u.id)) byUserLedger.set(u.id, []);
  byUserLedger.get(u.id).push(e);
  store.mark.doc('ledger', e.id);
}
// изменить баланс и записать операцию (всё синхронно, поэтому без гонок)
function move(u, amt, type, note, ref) {
  u.bal = (u.bal || 0) + amt;
  addLedger(u, type, amt, note, ref);
  store.mark.user(u.id);
}
const rub = kop => (kop / 100).toLocaleString('ru-RU', { minimumFractionDigits: kop % 100 ? 2 : 0, maximumFractionDigits: 2 }) + ' ₽';

function platform() {
  let p = mem.meta.get('platform');
  if (!p) { p = { id: 'platform', pending: 0, feesTotal: 0, shopTotal: 0 }; mem.meta.set('platform', p); }
  return p;
}
// счёт владельца: самый давний из тех, кто ввёл промокод владельца
function treasury() {
  let t = null;
  for (const u of Object.values(mem.users)) if (u.owner && u.verified && (!t || (u.ownerAt || 0) < (t.ownerAt || 0))) t = u;
  return t;
}
// доход платформы (комиссии, продажи магазина): владельцу или, пока владельца нет, в копилку
function platformIncome(amt, type, note, ref) {
  const p = platform();
  if (type === 'fee') p.feesTotal += amt; else p.shopTotal += amt;
  store.mark.doc('meta', 'platform');
  const t = treasury();
  if (t) move(t, amt, type, note, ref); else p.pending += amt;
}

/* ===== объявления ===== */
const offersCache = { n: -1, ver: 0, data: null };
const touchOffers = () => { offersCache.ver++; };
const liveOffer=o=>o.status==='active'&&o.stock>0&&!mem.users[o.uid]?.vacation&&!banned6(mem.users[o.uid]);

const online6=new Map(),typing6=new Map(),visitors6=new Map();
const now6=()=>Date.now(), banned6=u=>u?.until>now6();
const cfg6=()=>mem.meta.get('community')||{news:[],reports:[],audit:[],promos:[],days:{}};
function save6(c){mem.meta.set('community',c);store.mark.doc('meta','community')}
function notify6(id,text,link=''){
 const a=mem.users[id];if(!a)return;
 a.alerts=[{text,link,at:now6(),id:rid()},...a.alerts||[]].slice(0,80);store.mark.user(id)
}
function person6(u){return {...sellerView(u.id),bio:u.bio||'',handle:u.handle||u.id,frame:u.frame||0,cover:u.cover||0,
 since:u.createdAt,vacation:!!u.vacation,history:u.names||[],blocked:banned6(u)}}
function own6(u){return {profile:person6(u),fav:u.fav||[],follow:u.follow||[],blocked:u.blocked||[],pins:u.pins||[],archive:u.archive||[],
 alerts:u.alerts||[],lastRead:u.lastRead||0,logins:u.logins||[],otp:!!u.otp,mod:!!u.mod,quick:u.quick||[],recent:u.recent||[]}}
const denied6=(a,b)=>a?.blocked?.includes(b?.id)||b?.blocked?.includes(a?.id)
function media6(o,m,n){return m.voice?'/api/orders/voice?id='+encodeURIComponent(o.id)+'&n='+n:null}
function communityGet(req,res,url,ctx){
 const u=A.userFromReq(req),c=cfg6(),key=url.searchParams.get('id')||'',op=url.searchParams.get('op');
 const ok=x=>send(res,200,x),bad=()=>fail(res,404,'missing','Недоступно.');
 if(op==='feed'){
   const day=new Date().toISOString().slice(0,10);
   const visit=crypto.createHash('sha256').update(day+ctx.clientIp(req)).digest('hex');
   if(!visitors6.has(visit)){
     if(visitors6.size>20000)visitors6.clear();
     visitors6.set(visit,true);c.days[day]=(c.days[day]||0)+1;save6(c);commit().catch(()=>{});
   }
   const week=new Map();
   for(const o of mem.orders.values())if(o.kind==='market'&&o.status==='completed'&&o.completedAt>now6()-7*DAY)week.set(o.offerId,(week.get(o.offerId)||0)+1);
   return ok({news:c.news,week:[...week].sort((a,b)=>b[1]-a[1]).map(([id])=>mem.offers.get(id)).filter(o=>o&&liveOffer(o)).slice(0,6).map(offerPublic),maintenance:!!c.maintenance});
 }
 if(op==='find'){
   const q=key.toLowerCase().slice(0,50);
   return ok({people:Object.values(mem.users).filter(x=>x.verified&&!banned6(x)&&[x.name,x.handle||x.id].some(n=>n?.toLowerCase().includes(q))).slice(0,40).map(person6)})
 }
 if(op==='profile'){
   const a=Object.values(mem.users).find(x=>x.verified&&(x.id===key||x.handle===key.toLowerCase()));
   if(!a)return bad()
   const reviews=[...mem.orders.values()].filter(o=>o.seller===a.id&&o.review&&o.status==='completed').map(o=>({
     id:o.review.ref||crypto.createHash('sha256').update(o.id).digest('hex').slice(0,24),...o.review,title:o.title,buyer:sellerView(o.buyer)
   })).sort((a,b)=>b.at-a.at)
   const offers=[...mem.offers.values()].filter(o=>o.uid===a.id&&liveOffer(o)).sort((a,b)=>b.sold-a.sold).map(offerPublic)
   return ok({person:person6(a),reviews,offers,followers:Object.values(mem.users).filter(x=>x.follow?.includes(a.id)).length})
 }
 if(op==='items')return ok({offers:key.split(',').slice(0,100).map(i=>mem.offers.get(i)).filter(o=>o&&liveOffer(o)).map(offerPublic)})
 if(!u)return fail(res,401,'login_required','Войдите в аккаунт.')
 if(op==='me')return ok(own6(u))
 if(op==='admin'&&(u.owner||u.mod))return ok({people:Object.values(mem.users).filter(x=>x.verified).map(x=>({...person6(x),mod:!!x.mod})),reports:c.reports,audit:c.audit,days:c.days,maintenance:!!c.maintenance,news:c.news,promos:u.owner?c.promos.map(({key,limit,uses})=>({key,limit,count:uses.length})):[]})
 return bad()
}
async function communityPost(u,b,res,ctx){
 const c=cfg6(),op=b.op,id=String(b.id||''),target=Object.hasOwn(mem.users,id)?mem.users[id]:null;
 const o=mem.orders.get(id),item=mem.offers.get(id),text=clean(b.text,450,true);
 const no=(msg='Действие недоступно.')=>fail(res,400,'invalid',msg)
 const log=(what)=>{c.audit=[{actor:u.name,at:now6(),what},...c.audit].slice(0,200);save6(c)}
 if(op==='typing'){
   if(!orderRole(o,u)||denied6(u,mem.users[o.buyer===u.id?o.seller:o.buyer]))return no()
   typing6.set(id,{from:u.id,at:now6()});return send(res,200,{ok:true})
 }
 if(!store.healthy())return dbDown(res);
 if(ctx.blocked('community:'+u.id,65,MIN))return no('Подождите минуту.')
 ctx.bump('community:'+u.id,MIN)
 if(op==='profile'){
   const name=clean(b.name,30),handle=clean(b.handle,32).toLowerCase()
   if(name.length<2||!(/^[a-z0-9_]{3,30}$/).test(handle))return no('Имя от 2 символов. Адрес — 3–30 латинских букв, цифр или _.')
   if(Object.values(mem.users).some(x=>x.id!==u.id&&(x.handle===handle||x.id===handle||x.name?.toLowerCase()===name.toLowerCase()&&name!==u.name)))return no('Это имя или адрес заняты.')
   if(name!==u.name)u.names=[{name:u.name,at:now6()},...u.names||[]].slice(0,10)
   Object.assign(u,{name,handle,bio:clean(b.bio,340,true),frame:[1,2].includes(b.frame)?b.frame:0,cover:[1,2].includes(b.cover)?b.cover:0,vacation:!!b.vacation,quick:clean(b.quick,500,true).split('\n').filter(Boolean).slice(0,6)})
   touchOffers()
 }else if(['fav','follow','blocked','pins','archive'].includes(op)){
   if(op==='fav'?!item:['follow','blocked'].includes(op)?(!target||target===u):!orderRole(o,u))return no()
   const arr=u[op]||[];u[op]=arr.includes(id)?arr.filter(x=>x!==id):[id,...arr].slice(0,100)
 }else if(op==='seen'){u.lastRead=now6()}
 else if(op==='view'&&item&&liveOffer(item)){
   u.recent=[id,...(u.recent||[]).filter(i=>i!==id)].slice(0,30)
   if(item.uid!==u.id){item.views=(item.views||0)+1;store.mark.doc('offers',id)}
 }else if(op==='photos'&&item?.uid===u.id){
   if(!Array.isArray(b.pics)||b.pics.length>3||!b.pics.every(p=>typeof p==='string'&&parseAvatar(p)))return no('Допускается до трёх фотографий.')
   item.pics=b.pics;item.picVersion=Date.now();store.mark.doc('offers',id)
 }else if(op==='quote'&&item&&liveOffer(item)&&item.uid!==u.id){
   const amount=parsePrice(b.price)
   if(!Number.isFinite(amount)||amount<100||amount>=item.price||denied6(u,mem.users[item.uid]))return no('Цена должна быть от 1 ₽ и ниже текущей.')
   if(ctx.blocked('quote:'+u.id+id,1,HOUR))return no('Предложение уже отправлено.')
   ctx.bump('quote:'+u.id+id,HOUR);notify6(item.uid,u.name+' предлагает '+rub(amount)+' за «'+item.title+'»','user:'+u.id)
 }else if(op==='reply'){
   const sale=[...mem.orders.values()].find(x=>x.review&&x.seller===u.id&&crypto.createHash('sha256').update(x.id).digest('hex').slice(0,24)===id)
   if(!sale||!text)return no()
   sale.review.reply=text;store.mark.doc('orders',sale.id);notify6(sale.buyer,'Ответ на отзыв о «'+sale.title+'»','user:'+u.id)
 }else if(op==='react'&&orderRole(o,u)){
   const m=Number.isInteger(b.n)&&o.chat?.[b.n]
   if(!m||!['👍','❤️','🔥','😂','😮','👎'].includes(b.icon)||denied6(mem.users[o.buyer],mem.users[o.seller]))return no()
   m.reacts ||= {};if(m.reacts[u.id]===b.icon)delete m.reacts[u.id];else m.reacts[u.id]=b.icon
   store.mark.doc('orders',id)
 }else if(op==='report'&&text&&target){
   if(ctx.blocked('report:'+u.id,6,HOUR))return no('Лимит обращений на час исчерпан.')
   ctx.bump('report:'+u.id,HOUR)
   c.reports=[{id:rid(),by:u.id,who:id,text,at:now6()},...c.reports].slice(0,200);save6(c)
 }else if((u.owner||u.mod)&&op==='resolve'){
   const r=c.reports.find(x=>x.id===id);if(!r)return no()
   r.done=true;notify6(r.by,'Обращение рассмотрено. '+text);log('Рассмотрено обращение '+id)
 }else if((u.owner||u.mod)&&op==='ban'&&target&&!target.owner&&target!==u&&(u.owner||!target.mod)){
   if(![0,1,7,30,-1].includes(b.days))return no()
   target.until=b.days===-1?8640000000000000:b.days?now6()+b.days*DAY:0
   if(target.until)for(const [k,v] of mem.sessions)if(v.uid===id){mem.sessions.delete(k);store.mark.session(k)}
   store.mark.user(id);touchOffers();log('Блокировка '+target.name+' · дней '+b.days)
 }else if(u.owner&&['badge','mod'].includes(op)&&target&&!target.owner){
   target[op]=!target[op];store.mark.user(id);log(op+' · '+target.name+' · '+target[op])
 }else if(u.owner&&op==='pause'){
   c.maintenance=!c.maintenance;log('Технический перерыв · '+c.maintenance)
 }else if(u.owner&&op==='news'){
   const media=String(b.image||''),link=String(b.link||'')
   if(!text||!b.title||![media,link].every(x=>/^https:\/\/[^\\s"<>]{3,600}$/.test(x)))return no('Укажите заголовок, текст и две HTTPS-ссылки.')
   c.news=[{id:rid(),app:!!b.app,row:['Lutrix',new Date().toLocaleDateString('ru-RU'),clean(b.title,120),text,link,media]},...c.news].slice(0,40);log('Публикация '+clean(b.title,120))
 }else if(u.owner&&op==='removeNews'){
   c.news=c.news.filter(x=>x.id!==id);log('Снята новость '+id)
 }else if(u.owner&&op==='promo'){
   const key=clean(b.key,32).toUpperCase()
   if(!/^[A-Z0-9_-]{4,32}$/.test(key)||key==='ROMCHIK228'||key===OWNER_CODE.toUpperCase()||!text||!Number.isInteger(b.limit)||b.limit<1||b.limit>500||c.promos.some(x=>x.key===key)||c.promos.length>=100)return no('Укажите уникальный код, текст и лимит 1–500.')
   c.promos.push({key,limit:b.limit,text,uses:[]});log('Создан промокод')
 }else return no()
 store.mark.user(u.id);await commit();return send(res,200,{ok:true,...own6(u)})
}


function sellerView(uid) {
  if (!uid) return { id: '', name: 'Lutrix Game', av: 0, deals: 0, owner: true };
  const s = mem.users[uid];
  return s ? { id: s.id, badge:!!s.badge, frame:s.frame||0, lastActive:s.lastActive||0, name: s.name, av: s.avv || 0, deals: s.sales || 0, owner: !!s.owner, reviews: s.rcount || 0, rating: s.rcount ? Math.round(s.rsum / s.rcount * 10) / 10 : 0 } : { id: uid, name: 'Удалён', av: 0, deals: 0 };
}
function offerPublic(o) {
  return {views:o.views||0,oldPrice:o.oldPrice||0,photos:(o.pics||[]).map((_,n)=>'/api/market/photo?id='+o.id+'&n='+n+'&v='+(o.picVersion||0)), id: o.id, gid: o.gid, cat: o.cat, title: o.title, desc: o.desc, price: o.price, attrs: o.attrs, delivery: o.delivery, stock: o.stock, sold: o.sold, createdAt: o.createdAt, seller: sellerView(o.uid) };
}
function offerMine(o) {
  return Object.assign(offerPublic(o), { status: o.status, auto: o.delivery === 'Автовыдача' });
}
function summary() {
  if (offersCache.data && offersCache.n === offersCache.ver && Date.now()-(offersCache.at||0)<30000) return offersCache.data;
  const items = {};
  for (const o of mem.offers.values()) {
    if (!liveOffer(o)) continue;
    const it = items[o.gid] || (items[o.gid] = { n: {}, min: 0 });
    it.n[o.cat] = (it.n[o.cat] || 0) + 1;
    if (!it.min || o.price < it.min) it.min = o.price;
  }
  offersCache.at=Date.now();offersCache.data = { items }; offersCache.n = offersCache.ver;
  return offersCache.data;
}
function cleanAttrs(a) {
  const out = {};
  if (!a || typeof a !== 'object' || Array.isArray(a)) return out;
  for (const [k, v] of Object.entries(a).slice(0, 14)) {
    if (!/^[a-z]{2,16}$/.test(k)) continue;
    if (v === true) out[k] = true;
    else if (typeof v === 'string' && v.trim()) out[k] = clean(v, 40);
  }
  return out;
}
const parsePrice = v => { const n = Math.round(parseFloat(String(v).replace(',', '.')) * 100); return Number.isFinite(n) ? n : NaN; };
const splitItems = text => String(text || '').split('\n').map(l => clean(l, 500)).filter(Boolean);

/* ===== заказы ===== */
function orderBuyerView(o) {
  const v = { id: o.id, kind: o.kind, title: o.title, gid: o.gid, cat: o.cat, price: o.price, status: o.status, delivery: o.delivery, createdAt: o.createdAt, deliveredAt: o.deliveredAt || 0, completedAt: o.completedAt || 0, seller: sellerView(o.seller) };
  if (o.secret) v.secret = o.secret;
  if (o.msg) v.msg = o.msg;
  if (o.note) v.note = o.note;
  return Object.assign(v, orderExtra(o));
}
// спор, отзыв и число сообщений в чате
function orderExtra(o) {
  return { dispute: o.dispute || null, review: o.review || null, msgs: (o.chat || []).length };
}
function orderSellerView(o) {
  const b = mem.users[o.buyer];
  return Object.assign({ id: o.id, kind: o.kind, title: o.title, gid: o.gid, cat: o.cat, price: o.price, status: o.status, delivery: o.delivery, createdAt: o.createdAt, deliveredAt: o.deliveredAt || 0, completedAt: o.completedAt || 0, buyer: b ? { id: b.id, name: b.name, av: b.avv || 0 } : { id: o.buyer, name: 'Удалён', av: 0 }, msg: o.msg || '' }, orderExtra(o));
}
function completeOrder(o, why) {
  const seller = mem.users[o.seller];
  o.status = 'completed'; o.completedAt = Date.now();
  // Временно без движения денег на площадке — только статус и счётчик продаж
  if (seller) { seller.sales = (seller.sales || 0) + 1; store.mark.user(seller.id); }
  store.mark.doc('orders', o.id);
}
function refundOrder(o) {
  o.status = 'canceled'; o.completedAt = Date.now();
  // Временно без возврата на баланс — только отмена и возврат остатка в объявление
  const off = mem.offers.get(o.offerId);
  if (off) {
    off.sold = Math.max(0, off.sold - 1);
    if (off.delivery !== 'Автовыдача') off.stock += 1; // выданные автоматически данные обратно не кладём
    store.mark.doc('offers', off.id); touchOffers();
  }
  store.mark.doc('orders', o.id);
}
// кто участвует в заказе: покупатель, продавец или владелец (владелец только там, где был спор)
function orderRole(o, u) {
  if (!o || o.kind !== 'market') return '';
  if (o.buyer === u.id) return 'buyer';
  if (o.seller === u.id) return 'seller';
  return u.owner && o.dispute ? 'owner' : '';
}
function summary(o,u){
  const peer=sellerView(o.buyer===u.id?o.seller:o.buyer);
  const items=o.chat||[], last=items.at(-1), seen=o.seen?.[u.id]||0;
  return {id:o.id,title:o.title,gid:o.gid,offerId:o.offerId,peer,at:last?.at||o.createdAt,
    unread:items.slice(seen).filter(m=>m.from!==u.id).length,
    preview:last?(last.text||(last.voice?'Голосовое':'Фото')).slice(0,110):'Начните переписку',
    mine:last?.from===u.id, read:(o.seen?.[peer.id]||0)>=items.length};
}
function chatView(o,u){
  return (o.chat||[]).map((m,i)=>{
    const peer=m.from===o.buyer?o.seller:o.buyer;
    return {mine:m.from===u.id,name:mem.users[m.from]?.name||'Удалён',
      role:m.from===o.buyer?'покупатель':m.from===o.seller?'продавец':'владелец',
      voice:media6(o,m,i),reply:m.reply,reacts:Object.values(m.reacts||{}),read:(o.seen?.[peer]||0)>i,text:m.text,at:m.at,
      image:m.image?'/api/orders/photo?id='+encodeURIComponent(o.id)+'&n='+i:null};
  });
}


// письмо участнику; не больше 20 в час на человека, чтобы не съесть дневной лимит писем
function mailUser(ctx, uid, subject, lines) {
  const to = mem.users[uid];
  if (!to || ctx.blocked('ntf:' + uid, 20, HOUR)) return;
  ctx.bump('ntf:' + uid, HOUR);
  A.notify(to.email, subject, lines);
}

// 72 часа тишины после выдачи: деньги уходят продавцу
setInterval(() => {
  if (!A.isReady() || !store.healthy()) return;
  const now = Date.now(); let n = 0;
  for (const o of mem.orders.values()) if (o.status === 'delivered' && o.kind === 'market' && now - o.deliveredAt > AUTO_CONFIRM) { completeOrder(o, 'автоподтверждение'); n++; }
  if (n) store.flush().catch(() => {});
}, 10 * MIN).unref();

/* ===== аватары ===== */
function parseAvatar(data) {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(String(data || ''));
  if (!m) return null;
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length < 100 || buf.length > MAX_AVATAR_BYTES) return null;
  const ok = m[1] === 'image/jpeg' ? buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff
    : m[1] === 'image/png' ? buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    : buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP';
  return ok ? { mime: m[1], buf } : null;
}

/* ===== запросы ===== */
async function handle(req, res, url, ctx) {
  try { return await route(req, res, url, ctx); }
  catch (e) {
    if (e && e.dbError && !res.headersSent) return dbDown(res);
    throw e;
  }
}

async function route(req, res, url, ctx) {
  const p = url.pathname, post = req.method === 'POST', get = req.method === 'GET';
  if (!A.isReady()) return fail(res, 503, 'db_down', 'Сервис запускается, попробуйте через несколько секунд.');

  /* --- аватар (виден всем, кто прошёл пароль сайта) --- */
  if (p === '/api/avatar' && get) {
    const u = mem.users[String(url.searchParams.get('u') || '')];
    const a = u && u.avatar && parseAvatar(u.avatar);
    if (!a) { res.writeHead(404).end('no avatar'); return; }
    res.writeHead(200, { 'Content-Type': a.mime, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'" }).end(a.buf);
    return;
  }

  if(get&&p==='/api/market/community')return communityGet(req,res,url,ctx);
  if(get&&p==='/api/market/photo'){
    const item=mem.offers.get(url.searchParams.get('id')),n=Number(url.searchParams.get('n'));
    const img=item&&Number.isInteger(n)&&(liveOffer(item)||A.userFromReq(req)?.id===item.uid)&&parseAvatar(item.pics?.[n]);
    if(!img)return fail(res,404,'missing','Нет фото.');
    return res.writeHead(200,{'Content-Type':img.mime,'Cache-Control':'private,max-age=120','Content-Security-Policy':"sandbox; default-src 'none'"}).end(img.buf)
  }
  if (p === '/api/market/summary' && get) return send(res, 200, summary());
  if (p === '/api/market/offers' && get) {
    const gid = Number(url.searchParams.get('gid')), cat = String(url.searchParams.get('cat') || '');
    if (!Number.isInteger(gid) || gid < 0 || gid >= ctx.totalItems || !CATS.includes(cat)) return fail(res, 400, 'bad_request', 'Некорректный запрос');
    const list = [...mem.offers.values()].filter(o => o.gid === gid && o.cat === cat && liveOffer(o)).sort((a, b) => b.createdAt - a.createdAt).slice(0, 300).map(offerPublic);
    return send(res, 200, { offers: list });
  }

  if (p === '/api/market/reviews' && get) {
    const sid = String(url.searchParams.get('seller') || '');
    const list = [...mem.orders.values()].filter(o => sid && o.seller === sid && o.review).sort((a, b) => b.review.at - a.review.at).slice(0, 50)
      .map(o => ({ rating: o.review.rating, text: o.review.text, at: o.review.at, title: o.title, buyer: (mem.users[o.buyer] || {}).name || 'Удалён' }));
    return send(res, 200, { seller: sellerView(sid || 'none'), reviews: list });
  }

  /* --- дальше только для вошедших в аккаунт --- */
  const u = A.userFromReq(req);
  if (!u) return fail(res, 401, 'login_required', 'Войдите в аккаунт.');

  if (p === '/api/me/wallet' && get) {
    indexLedger();
    const out = { balance: u.bal || 0, owner: !!u.owner, fee: FEE, ledger: (byUserLedger.get(u.id) || []).slice(-60).reverse().map(e => ({ id: e.id, type: e.type, amt: e.amt, bal: e.bal, note: e.note, at: e.at })) };
    if (u.owner) {
      const pl = platform();
      out.stats = { users: Object.keys(mem.users).length, offers: mem.offers.size, orders: mem.orders.size, feesTotal: pl.feesTotal, shopTotal: pl.shopTotal, pending: pl.pending, isTreasury: (treasury() || {}).id === u.id };
    }
    return send(res, 200, out);
  }
  if (p === '/api/me/offers' && get) {
    const list = [...mem.offers.values()].filter(o => o.uid === u.id).sort((a, b) => b.createdAt - a.createdAt).map(offerMine);
    return send(res, 200, { offers: list });
  }
  if (p === '/api/me/chats' && get) {
    const chats = [...mem.orders.values()].filter(o => o.kind === 'market' && (o.buyer === u.id || o.seller === u.id))
      .map(o=>summary(o,u)).sort((a,b)=>b.at-a.at);
    return send(res,200,{chats});
  }
  if (p === '/api/me/orders' && get) {
    const all = [...mem.orders.values()].sort((a, b) => b.createdAt - a.createdAt);
    return send(res, 200, {
      buys: all.filter(o => o.buyer === u.id).slice(0, 100).map(orderBuyerView),
      sales: all.filter(o => o.seller === u.id && o.kind === 'market').slice(0, 100).map(orderSellerView)
    });
  }

  if (p === '/api/me/disputes' && get) {
    if (!u.owner) return fail(res, 403, 'forbidden', 'Только для владельца.');
    const list = [...mem.orders.values()].filter(o => o.dispute).sort((a, b) => (a.status === 'dispute' ? 0 : 1) - (b.status === 'dispute' ? 0 : 1) || b.dispute.at - a.dispute.at).slice(0, 100)
      .map(o => Object.assign(orderSellerView(o), { seller: sellerView(o.seller), secret: o.secret || '' }));
    return send(res, 200, { disputes: list });
  }
  if(get&&p==='/api/orders/voice'){
    const o=mem.orders.get(url.searchParams.get('id')),n=Number(url.searchParams.get('n'));
    const v=orderRole(o,u)&&Number.isInteger(n)&&o.chat?.[n]?.voice;
    if(!v)return fail(res,404,'missing','Нет записи.');
    return res.writeHead(200,{'Content-Type':'audio/webm','Cache-Control':'no-store','Content-Security-Policy':'sandbox'}).end(Buffer.from(v,'base64'));
  }
  if (p === '/api/orders/photo' && get) {
    const o=mem.orders.get(url.searchParams.get('id'));
    const n=Number(url.searchParams.get('n'));
    const img=orderRole(o,u)&&Number.isInteger(n)&&parseAvatar(o.chat?.[n]?.image);
    if(!img) return fail(res,404,'missing','Фото недоступно.');
    res.writeHead(200,{'Content-Type':img.mime,'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; sandbox"});
    return res.end(img.buf);
  }
  if (p === '/api/orders/chat' && get) {
    const o=mem.orders.get(url.searchParams.get('id'));
    if(!orderRole(o,u)) return fail(res,404,'not_found','Заказ не найден.');
    const t=typing6.get(o.id);
    return send(res,200,{...summary(o,u),typing:!!t&&t.from!==u.id&&Date.now()-t.at<4200,messages:chatView(o,u)});
  }


  if (!post) return fail(res, 404, 'not_found', 'Не найдено');
  const parsed = await readJson(req, ctx, p==='/api/market/community'?270000:p==='/api/orders/message'?210000:p==='/api/me/avatar'?120000:20000);
  if (parsed.bad) return fail(res, parsed.bad, 'bad_request', 'Некорректный запрос');
  const b = parsed.body;

  if(p==='/api/market/community')return communityPost(u,b,res,ctx);
  /* --- аватар --- */
  if (p === '/api/me/avatar') {
    if (ctx.blocked('av:' + u.id, 20, HOUR)) return fail(res, 429, 'too_many', 'Слишком часто. Попробуйте позже.');
    ctx.bump('av:' + u.id, HOUR);
    if (b.image === null) { delete u.avatar; u.avv = (u.avv || 0) + 1; }
    else {
      if (!parseAvatar(b.image)) return fail(res, 400, 'bad_image', 'Картинка не подошла: нужен JPEG, PNG или WebP до 60 КБ.');
      u.avatar = b.image; u.avv = (u.avv || 0) + 1;
    }
    store.mark.user(u.id); await store.flush();
    return send(res, 200, { ok: true, user: A.pub(u) });
  }

  /* --- пополнение баланса временно отключено --- */
  if (p === '/api/wallet/topup') {
    return fail(res, 503, 'topup_disabled', 'Пополнение баланса временно недоступно.');
  }

  /* --- промокод (код владельца задаётся переменной OWNER_CODE) --- */
  if (p === '/api/wallet/promo') {
    const key = 'promo:' + ctx.clientIp(req);
    if (ctx.blocked(key, 5, 10 * MIN) || ctx.blocked('promo:' + u.id, 8, 10 * MIN)) return fail(res, 429, 'too_many', 'Слишком много попыток. Подождите 10 минут.');
    const code = clean(b.code, 100);
    const cfg=cfg6(),gift=cfg.promos.find(x=>x.key===code.toUpperCase());
    if(gift){
      if(!gift.uses.includes(u.id)){
        if(gift.uses.length>=gift.limit)return fail(res,409,'spent','Лимит исчерпан.');
        gift.uses.push(u.id);save6(cfg);notify6(u.id,gift.text);await commit()
      }
      return send(res,200,{ok:true,user:A.pub(u),message:gift.text})
    }
    if(code === 'ROMCHIK228'){
      if(!store.healthy()) return dbDown(res);
      const id='romchik-v1', claims=mem.meta.get(id)||[];
      if(!claims.includes(u.id)){
        if(claims.length>=2) return fail(res,409,'spent','Оба билета уже выданы.');
        claims.push(u.id);
        mem.meta.set(id,claims);
        store.mark.doc('meta',id);
      }
      if(store.kind==='file'){
        if(!store.flushNow()) return dbDown(res);
      }else{
        try { await store.flush(); } catch { return dbDown(res); }
      }
      return send(res,200,{ticket:claims.indexOf(u.id)+1,user:A.pub(u)});
    }
    const hash = s => crypto.createHash('sha256').update(s).digest();
    const okCode = OWNER_CODE.length > 0 && crypto.timingSafeEqual(hash(code), hash(OWNER_CODE));
    if (!okCode) { ctx.bump(key, 10 * MIN); ctx.bump('promo:' + u.id, 10 * MIN); return fail(res, 404, 'bad_promo', 'Такого промокода нет.'); }
    if (u.owner) return send(res, 200, { ok: true, already: true, message: 'Вы уже владелец.', user: A.pub(u) });
    if (!store.healthy()) return dbDown(res);
    u.owner = true; u.ownerAt = Date.now(); store.mark.user(u.id);
    const pl = platform();
    if (pl.pending > 0 && (treasury() || {}).id === u.id) { const amt = pl.pending; pl.pending = 0; store.mark.doc('meta', 'platform'); move(u, amt, 'fee', 'Накопленные доходы платформы до появления владельца'); }
    await commit();
    return send(res, 200, { ok: true, message: 'Готово: теперь вы владелец. Комиссии с пополнений будут приходить на ваш баланс.', user: A.pub(u) });
  }
  if (p === '/api/me/owner-off') {
    if (!u.owner) return send(res, 200, { ok: true, user: A.pub(u) });
    u.owner = false; delete u.ownerAt; store.mark.user(u.id); await commit();
    return send(res, 200, { ok: true, user: A.pub(u) });
  }

  /* --- объявления --- */
  if (p === '/api/market/offers') {
    if (!store.healthy()) return dbDown(res);
    if (ctx.blocked('mk:' + u.id, 30, HOUR)) return fail(res, 429, 'too_many', 'Слишком много объявлений за час. Попробуйте позже.');
    const gid = Number(b.gid), cat = String(b.cat || '');
    if (!Number.isInteger(gid) || gid < 0 || gid >= ctx.totalItems) return fail(res, 400, 'bad_game', 'Выберите игру или приложение.');
    if (!CATS.includes(cat)) return fail(res, 400, 'bad_cat', 'Выберите раздел.');
    const title = clean(b.title, 120);
    if (title.length < 5) return fail(res, 400, 'bad_title', 'Название: от 5 символов.');
    const desc = clean(b.desc, 1000, true);
    const price = parsePrice(b.price);
    if (!Number.isFinite(price) || price < 100 || price > 1000000 * 100) return fail(res, 400, 'bad_price', 'Цена: от 1 ₽ до 1 000 000 ₽.');
    const delivery = b.delivery === 'Автовыдача' ? 'Автовыдача' : 'Вручную';
    let stock, items = [];
    if (delivery === 'Автовыдача') {
      items = splitItems(b.items);
      if (!items.length) return fail(res, 400, 'bad_items', 'Для автовыдачи впишите данные для покупателя: одна позиция на строку.');
      if (items.length > 200) return fail(res, 400, 'bad_items', 'Не больше 200 позиций за раз.');
      stock = items.length;
    } else {
      stock = Math.floor(Number(b.stock));
      if (!Number.isInteger(stock) || stock < 1 || stock > 9999) return fail(res, 400, 'bad_stock', 'Количество: от 1 до 9999.');
    }
    if ([...mem.offers.values()].filter(o => o.uid === u.id).length >= MAX_ACTIVE_OFFERS) return fail(res, 400, 'too_many_offers', 'У вас уже ' + MAX_ACTIVE_OFFERS + ' объявлений. Удалите ненужные.');
    ctx.bump('mk:' + u.id, HOUR);
    const attrs = cleanAttrs(b.attrs); attrs.delivery = delivery;
    const o = { id: rid(), uid: u.id, gid, cat, title, desc, price, attrs, delivery, stock, items, sold: 0, status: 'active', createdAt: Date.now() };
    for(const x of Object.values(mem.users))if(x.follow?.includes(u.id)&&!denied6(u,x))notify6(x.id,u.name+' · '+o.title,'item:'+o.id);
    mem.offers.set(o.id, o); store.mark.doc('offers', o.id); touchOffers();
    await commit();
    return send(res, 200, { ok: true, offer: offerMine(o) });
  }
  if (p === '/api/market/offers/edit' || p === '/api/market/offers/status') {
    if (!store.healthy()) return dbDown(res);
    const o = mem.offers.get(String(b.id || ''));
    if (!o || (o.uid !== u.id && !u.owner)) return fail(res, 404, 'not_found', 'Объявление не найдено.');
    if (p.endsWith('/status')) {
      if (b.status === 'deleted') { mem.offers.delete(o.id); }
      else if (b.status === 'active' || b.status === 'paused') o.status = b.status;
      else return fail(res, 400, 'bad_request', 'Некорректный запрос');
    } else {
      if (b.price !== undefined) { const pr = parsePrice(b.price); if (!Number.isFinite(pr) || pr < 100 || pr > 1000000 * 100) return fail(res, 400, 'bad_price', 'Цена: от 1 ₽ до 1 000 000 ₽.'); if(pr<o.price){o.oldPrice=o.price;for(const x of Object.values(mem.users))if(x.fav?.includes(o.id))notify6(x.id,"Цена снижена до "+rub(pr)+" · "+o.title,"item:"+o.id)}else if(pr>o.price)o.oldPrice=0; o.price = pr; }
      if (b.title !== undefined) { const t = clean(b.title, 120); if (t.length < 5) return fail(res, 400, 'bad_title', 'Название: от 5 символов.'); o.title = t; }
      if (b.desc !== undefined) o.desc = clean(b.desc, 1000, true);
      if (o.delivery === 'Автовыдача' && b.addItems) {
        const add = splitItems(b.addItems); if (o.items.length + add.length > 500) return fail(res, 400, 'bad_items', 'В объявлении не больше 500 позиций.');
        o.items.push(...add); o.stock = o.items.length;
      } else if (o.delivery !== 'Автовыдача' && b.stock !== undefined) {
        const st = Math.floor(Number(b.stock)); if (!Number.isInteger(st) || st < 0 || st > 9999) return fail(res, 400, 'bad_stock', 'Количество: от 0 до 9999.'); o.stock = st;
      }
    }
    store.mark.doc('offers', o.id); touchOffers();
    await commit();
    return send(res, 200, { ok: true });
  }

  /* --- покупка и заказы (временно без списания с баланса) --- */
  if (p === '/api/orders/buy') {
    if (!store.healthy()) return dbDown(res);
    if (ctx.blocked('buy:' + u.id, 40, HOUR)) return fail(res, 429, 'too_many', 'Слишком много покупок за час.');
    const o = mem.offers.get(String(b.offerId || ''));
    if (!o || !liveOffer(o)) return fail(res, 404, 'gone', 'Это предложение уже недоступно.');
    if (o.uid === u.id) return fail(res, 400, 'own', 'Нельзя купить своё объявление.');
    ctx.bump('buy:' + u.id, HOUR);
    const ord = { id: rid(), kind: 'market', buyer: u.id, seller: o.uid, offerId: o.id, gid: o.gid, cat: o.cat, title: o.title, price: o.price, delivery: o.delivery, status: 'paid', createdAt: Date.now() };
    if(denied6(u,mem.users[o.uid]))return fail(res,403,'blocked','Сделка недоступна.');
    notify6(o.uid,'Новый заказ · '+o.title,'chat:'+ord.id);
    o.sold += 1;
    if (o.delivery === 'Автовыдача') { ord.secret = o.items.shift(); o.stock = o.items.length; ord.status = 'delivered'; ord.deliveredAt = Date.now(); }
    else o.stock -= 1;
    mem.orders.set(ord.id, ord);
    store.mark.doc('orders', ord.id); store.mark.doc('offers', o.id); touchOffers();
    await commit();
    mailUser(ctx, ord.seller, 'У вас купили товар на Lutrix Game', [
      'Покупка: ' + ord.title, 'Цена: ' + rub(ord.price), 'Покупатель: ' + u.name,
      ord.status === 'delivered' ? 'Товар выдан автоматически, делать ничего не нужно.' : 'Выдайте товар в профиле, в разделе «Продажи».'
    ]);
    return send(res, 200, { ok: true, order: orderBuyerView(ord), balance: u.bal || 0 });
  }
  if (p === '/api/orders/deliver') {
    if (!store.healthy()) return dbDown(res);
    const o = mem.orders.get(String(b.id || ''));
    if (!o || o.seller !== u.id || o.kind !== 'market') return fail(res, 404, 'not_found', 'Заказ не найден.');
    const msg = clean(b.message, 1000, true);
    if (o.status !== 'paid') return fail(res, 400, 'state', 'Этот заказ уже нельзя выдать.');
    if (!msg) return fail(res, 400, 'bad_message', 'Напишите покупателю данные или инструкцию.');
    o.msg = msg; o.status = 'delivered'; o.deliveredAt = Date.now();
    store.mark.doc('orders', o.id); await commit();
    return send(res, 200, { ok: true });
  }
  if (p === '/api/orders/confirm') {
    if (!store.healthy()) return dbDown(res);
    const o = mem.orders.get(String(b.id || ''));
    if (!o || o.buyer !== u.id || o.kind !== 'market') return fail(res, 404, 'not_found', 'Заказ не найден.');
    if (o.status !== 'delivered' && o.status !== 'dispute') return fail(res, 400, 'state', 'Подтвердить можно после выдачи.');
    if (o.status === 'dispute') o.dispute.result = 'seller';
    completeOrder(o); await commit();
    return send(res, 200, { ok: true });
  }
  if (p === '/api/orders/cancel') {
    if (!store.healthy()) return dbDown(res);
    const o = mem.orders.get(String(b.id || ''));
    if (!o || o.kind !== 'market' || (o.seller !== u.id && o.buyer !== u.id)) return fail(res, 404, 'not_found', 'Заказ не найден.');
    // в споре продавец может сам вернуть деньги
    const sellerRefund = o.status === 'dispute' && o.seller === u.id;
    if (o.status !== 'paid' && !sellerRefund) return fail(res, 400, 'state', 'Отменить можно только заказ, который ещё не выдан.');
    if (sellerRefund) o.dispute.result = 'buyer';
    refundOrder(o); await commit();
    return send(res, 200, { ok: true });
  }

  /* --- споры: пока спор открыт, деньги не уходят и таймер 72 часов не работает --- */
  if (p === '/api/orders/dispute') {
    if (!store.healthy()) return dbDown(res);
    const o = mem.orders.get(String(b.id || ''));
    if (!o || o.buyer !== u.id || o.kind !== 'market') return fail(res, 404, 'not_found', 'Заказ не найден.');
    if (o.status !== 'delivered') return fail(res, 400, 'state', 'Спор можно открыть после выдачи и до подтверждения.');
    const reason = clean(b.reason, 1000, true);
    if (reason.length < 10) return fail(res, 400, 'bad_reason', 'Опишите проблему: хотя бы 10 символов.');
    o.status = 'dispute'; o.dispute = { reason, at: Date.now(), result: '' };
    store.mark.doc('orders', o.id); await commit();
    mailUser(ctx, o.seller, 'Открыт спор по заказу на Lutrix Game', ['Заказ: ' + o.title, 'Причина: ' + reason, 'Ответьте покупателю в чате заказа.']);
    const t = treasury();
    if (t) mailUser(ctx, t.id, 'Новый спор на Lutrix Game', ['Заказ: ' + o.title, 'Сумма: ' + rub(o.price), 'Причина: ' + reason, 'Решить спор: профиль, раздел «Споры».']);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/orders/resolve') {
    if (!u.owner) return fail(res, 403, 'forbidden', 'Только для владельца.');
    if (!store.healthy()) return dbDown(res);
    const o = mem.orders.get(String(b.id || ''));
    if (!o || o.status !== 'dispute') return fail(res, 404, 'not_found', 'Открытый спор не найден.');
    if (b.winner !== 'buyer' && b.winner !== 'seller') return fail(res, 400, 'bad_request', 'Некорректный запрос');
    o.dispute.result = b.winner; o.dispute.resolvedAt = Date.now();
    if (b.winner === 'buyer') refundOrder(o); else completeOrder(o, 'решение по спору');
    await commit();
    const verdict = b.winner === 'buyer' ? 'деньги возвращены покупателю' : 'деньги переведены продавцу';
    for (const id of [o.buyer, o.seller]) mailUser(ctx, id, 'Спор на Lutrix Game решён', ['Заказ: ' + o.title, 'Решение: ' + verdict + '.']);
    return send(res, 200, { ok: true });
  }

  /* --- чат заказа --- */
  if(p==='/api/orders/read'){
    const o=mem.orders.get(b.id);
    if(!orderRole(o,u))return fail(res,404,'missing','Чат недоступен.');
    if(!Number.isInteger(b.count)||b.count<0||b.count>(o.chat||[]).length)return fail(res,400,'count','Неверная отметка.');
    o.seen ||= {};
    if((o.seen[u.id]||0)<b.count){
      o.seen[u.id]=b.count;
      store.mark.doc('orders',o.id);await commit();
    }
    return send(res,200,{ok:true});
  }
  if (p === '/api/orders/message') {
    if (!store.healthy()) return dbDown(res);
    const o = mem.orders.get(String(b.id || ''));
    if (!orderRole(o, u)) return fail(res, 404, 'not_found', 'Заказ не найден.');
    if (ctx.blocked('msg:' + u.id, 40, 5 * MIN)) return fail(res, 429, 'too_many', 'Слишком много сообщений. Подождите немного.');
    const text = clean(b.text, 1000, true);
    if(denied6(mem.users[o.seller],mem.users[o.buyer]))return fail(res,403,'blocked','Переписка ограничена.');
    const voice=b.voice||null;
    if(voice&&(typeof voice!=='string'||voice.length>180000||!/^GkXfo[A-Za-z0-9+/=]*$/.test(voice)||b.image||(o.chat||[]).filter(m=>m.voice).length>=5))return fail(res,400,'voice','Нужна запись WebM до 130 КБ. До 5 записей на чат.');
    const image=b.image||null;
    if(image && (typeof image!=='string'||!parseAvatar(image)))return fail(res,400,'image','Нужно изображение JPEG, PNG или WebP до 60 КБ после сжатия.');
    if(image && (o.chat||[]).filter(m=>m.image).length>=6)return fail(res,400,'limit','В этом чате уже есть 6 фото.');
    if(!text&&!image&&!voice)return fail(res,400,'empty','Введите текст или добавьте фото.');
    o.chat = o.chat || [];
    if (o.chat.length >= MAX_CHAT) return fail(res, 400, 'chat_full', 'В чате заказа не больше ' + MAX_CHAT + ' сообщений.');
    ctx.bump('msg:' + u.id, 5 * MIN);
    const reply=Number.isInteger(b.reply)&&o.chat[b.reply]?b.reply:null;
    o.chat.push({ from: u.id, text, image,voice,reply,at: Date.now() });
    typing6.delete(o.id);
    for(const uid of [o.buyer,o.seller])if(uid!==u.id)notify6(uid,'Сообщение от '+u.name+' · '+o.title,'chat:'+o.id);
    store.mark.doc('orders', o.id); await commit();
    return send(res, 200, { ok: true, messages: chatView(o, u) });
  }

  /* --- отзыв: один на заказ, только после завершения --- */
  if (p === '/api/orders/review') {
    if (!store.healthy()) return dbDown(res);
    const o = mem.orders.get(String(b.id || ''));
    if (!o || o.buyer !== u.id || o.kind !== 'market') return fail(res, 404, 'not_found', 'Заказ не найден.');
    if (o.status !== 'completed') return fail(res, 400, 'state', 'Отзыв можно оставить после завершения заказа.');
    if (o.review) return fail(res, 400, 'exists', 'Отзыв уже оставлен.');
    const rating = Number(b.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) return fail(res, 400, 'bad_rating', 'Поставьте оценку от 1 до 5.');
    if(o.seller===u.id)return fail(res,403,'own','Нельзя оценивать себя.');
    notify6(o.seller,'Новый отзыв · '+rating+' ★ · '+o.title,'user:'+o.seller);
    o.review = { rating, text: clean(b.text, 500, true), at: Date.now() };
    const seller = mem.users[o.seller];
    if (seller) { seller.rsum = (seller.rsum || 0) + rating; seller.rcount = (seller.rcount || 0) + 1; store.mark.user(seller.id); }
    store.mark.doc('orders', o.id); await commit();
    return send(res, 200, { ok: true });
  }

  /* --- магазин игр временно отключён --- */
  if (p === '/api/shop/checkout') {
    return fail(res, 503, 'shop_disabled', 'Магазин игр временно недоступен.');
  }

  return fail(res, 404, 'not_found', 'Не найдено');
}

module.exports = { handle, FEE, ownerConfigured: !!OWNER_CODE };
