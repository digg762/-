const assert=require('node:assert/strict'),password=crypto.randomUUID()
Object.assign(process.env,{PORT:'39467',DATA_DIR:require('fs').mkdtempSync(require('path').join(require('os').tmpdir(),'lutrix-')),SITE_PASSWORD:password,OPEN_AT:'2020-01-01',PUBLIC_RELEASE:'false',DATABASE_URL:''})
require(process.cwd()+'/server')
async function run(){
const get=(p,opt)=>fetch('http://127.0.0.1:39467'+p,opt)
let page=await (await get('/')).text()
assert(page.includes('Технический перерыв')&&!page.includes('viewChats'))
new Function(page.split('<script>')[1].split('</script>')[0])
assert.equal((await get('/api/me/chats')).status,401)
const login=password=>get('/api/login',{method:'POST',body:JSON.stringify({password})})
assert.equal((await login('wrong')).status,401)
const r=await login(password)
assert.equal(r.status,200)
assert.equal((await login(password)).status,409)
const cookie=r.headers.get('set-cookie').split(';')[0]
assert((await (await get('/',{headers:{cookie}})).text()).includes('viewChats'))
console.log('gate ok')
const A=require(process.cwd()+'/auth').core
const market=require(process.cwd()+'/market')
let user
A.userFromReq=()=>user
async function api(id,path='/api/wallet/promo'){
user={id,balance:0}
let status,data
await market.handle({method:path.includes('promo')?'POST':'GET',headers:{'content-type':'application/json'}},{writeHead(n){status=n;return this},end(s){data=JSON.parse(s)}},{pathname:path},{clientIp:()=>'',blocked:()=>false,readBody:async()=>JSON.stringify({code:'ROMCHIK228'})})
assert.equal(user.balance,0)
return data.ticket||status
}
assert.equal(await api('a'),1);assert.equal(await api('a'),1);assert.equal(await api('b'),2);assert.equal(await api('c'),409)
assert.equal(await api('a','/api/me/chats'),200)
assert.deepEqual(JSON.parse(require('fs').readFileSync(process.env.DATA_DIR+'/users.json')).meta['romchik-v1'],['a','b'])
assert.equal((await get('/lg.svg')).headers.get('content-type'),'image/svg+xml')
A.mem.users.seller={id:'seller',name:'Seller'}
A.mem.users.buyer={id:'buyer',name:'Buyer'}
A.mem.orders.set('test',{id:'test',seller:'seller',buyer:'buyer',title:'Test',kind:'market',createdAt:Date.now()})
async function request(id,path,body){
 user=A.mem.users[id]||{id};let code,payload
 await market.handle({method:body?'POST':'GET',headers:{'content-type':'application/json'}},{writeHead(n){code=n;return this},end(s){payload=Buffer.isBuffer(s)?s:JSON.parse(s)}},new URL('/api/'+path,'http://localhost'),{clientIp:()=>1,blocked:()=>false,bump:()=>{},readBody:async()=>JSON.stringify(body)})
 return {code,payload}
}
const message='orders/message',photo='orders/photo?id=test&n=0',chats='me/chats',read='orders/read',chat='orders/chat?id=test'
assert.equal((await request('third',message,{id:'test',text:'Hi'})).code,404)
assert.equal((await request('seller',message,{id:'test',image:'fake'})).code,400)
const img=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')
const buf=Buffer.concat([img,Buffer.alloc(40)])
assert.equal((await request('seller',message,{id:'test',image:'data:image/png;base64,'+buf.toString('base64')})).code,200)
assert.equal((await request('third',photo)).code,404)
assert.deepEqual((await request('buyer',photo)).payload,buf)
assert.equal((await request('buyer',chats)).payload.chats[0].unread,1)
assert.equal((await request('seller',chat)).payload.messages[0].read,false)
assert.equal((await request('third',read,{id:'test',count:1})).code,404)
assert.equal((await request('buyer',read,{id:'test',count:1})).code,200)
assert.equal((await request('seller',chat)).payload.messages[0].read,true)
assert.equal((await request('buyer',chats)).payload.chats[0].unread,0)
assert.equal((await request('buyer',message,{id:'test',text:'Спасибо!'})).code,200)
assert.equal((await request('seller',chats)).payload.chats[0].preview,'Спасибо!')
assert.equal((await request('buyer','shop/checkout',{})).code,503)
for(const p of ['/icon192.png','/icon512.png','/sw.js','/manifest.webmanifest'])assert.equal((await get(p)).status,200)
const route='market/community',act=(who,op,data={})=>request(who,route,{op,...data})
const seller=A.mem.users.seller,buyer=A.mem.users.buyer
seller.verified=buyer.verified=true
assert.equal((await act('seller','pause')).code,400)
assert.equal((await act('buyer','badge',{id:'seller'})).code,400)
assert.equal((await act('seller','profile',{name:'Seller',handle:'shop123'})).code,200)
const profile=()=>request('buyer',route+'?op=profile&id=shop123')
const test=A.mem.orders.get('test')
test.review={rating:5,text:'OK',at:Date.now()}
assert.equal((await profile()).payload.reviews.length,0)
test.status='completed';seller.rcount=1;seller.rsum=5
const data=(await profile()).payload
assert.equal(data.person.rating,5)
const answer={id:data.reviews[0].id,text:'Thank you'}
assert.equal((await act('buyer','reply',answer)).code,400)
assert.equal((await act('seller','reply',answer)).code,200)
assert.equal((await profile()).payload.reviews[0].reply,answer.text)
assert.equal((await act('buyer','react',{id:'test',n:0,icon:'👍'})).code,200)
assert.equal((await request('buyer',route+'?op=feed')).code,200)
seller.owner=true
assert.equal((await act('seller','badge',{id:'buyer'})).code,200)
assert.equal(buyer.badge,true)
assert.equal((await act('seller','pause')).code,200)
assert.equal((await act('seller','pause')).code,200)
console.log('profile, reviews, permissions, reactions, feed, PWA OK')
console.log('chat ACL, preview, photo, receipts, favicon, shop OK')

}
setTimeout(()=>run().then(()=>process.exit(0)).catch(e=>{console.error(e);process.exit(1)}),300)

