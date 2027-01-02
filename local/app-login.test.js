const test=require('node:test')
const assert=require('node:assert/strict')
const crypto=require('node:crypto')
const fs=require('node:fs')
process.env.NODE_ENV='production'
process.env.ATLAS_PUBLIC='true'
process.env.RUNATLAS_APP_ENABLED='true'
process.env.GITHUB_APP_SLUG='sample-app'
test('App sign-in requests only identity, keeps no OAuth token, persists secure cookie and honors logout',async t=>{
  const dir=fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'ra-signin-'))
  const db={jobs:[],projects:[],domains:[]}
  const cloud={config:{publicLaunch:true,published:true,base:'runatlas.tech',users:[]},read:()=>db,save(){},start(){},scheduler:{run(){}},healthyDeployment:()=>true}
  const oauth={config:()=>({client_id:'test'}),exchange:async()=>({access_token:'dummy',scope:'read:user'})}
  t.mock.method(require('./github'),'account',async()=>({id:55,login:'tester'}))
  const {app}=require('./server').create({dir,cloud,oauth})
  const server=app.listen(0,'127.0.0.1')
  t.after(()=>{server.close();fs.rmSync(dir,{recursive:true,force:true})})
  await require('events').once(server,'listening')
  const base='http://127.0.0.1:'+server.address().port
  const verifier='verifier'
  const challenge=crypto.createHash('sha256').update(verifier).digest('base64url')
  const start=await fetch(base+'/auth/github/start?access=app&challenge='+challenge,{redirect:'manual'})
  const params=new URL(start.headers.get('location')).searchParams
  assert.equal(params.get('scope'),'read:user')
  const callback=await fetch(base+'/auth/github/callback?state='+params.get('state')+'&code=dummy',{headers:{cookie:start.headers.get('set-cookie').split(';')[0]},redirect:'manual'})
  const code=new URL(callback.headers.get('location')).hash.slice(1)
  const origin='https://app.runatlas.tech'
  const result=await fetch(base+'/auth/github/exchange',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({code,verifier})})
  const set=result.headers.get('set-cookie')
  assert.match(set,/HttpOnly; Secure; SameSite=Lax/)
  assert.equal((await result.json()).token,undefined)
  const cookie=set.split(';')[0]
  const session=require('./sessions').sessionStore(dir,Buffer.from(fs.readFileSync(dir+'/login','utf8').trim()),true)
    .get(crypto.createHash('sha256').update(cookie.split('=')[1]).digest('hex'))
  assert.equal(session.access,undefined)
  assert.equal(session.appOnly,true)
  assert.equal((await fetch(base+'/me',{headers:{origin,cookie}})).status,200)
  assert.equal((await fetch(base+'/logout',{method:'POST',headers:{origin,cookie}})).status,204)
  assert.equal((await fetch(base+'/me',{headers:{origin,cookie}})).status,401)
})
