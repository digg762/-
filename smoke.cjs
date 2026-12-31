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
console.log('promo + chats + disk ok')
}
setTimeout(()=>run().then(()=>process.exit(0)).catch(e=>{console.error(e);process.exit(1)}),300)

