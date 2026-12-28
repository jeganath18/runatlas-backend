'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const os=require('node:os')
const path=require('node:path')
const {createHash,randomBytes}=require('node:crypto')
const {sessionStore}=require('./sessions')

test('persist encrypted sessions across reopening, expiry and revocation',t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'runatlas-sessions-'))
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}))
  const secret=randomBytes(32)
  const initial=sessionStore(directory,secret,true)
  const record={until:Date.now()+60000,access:'test-private-github-token',account:{id:42}}
  initial.set('hashed-session-key',record)
  const restarted=sessionStore(directory,secret,true)
  assert.deepEqual(restarted.get('hashed-session-key'),record)
  assert.equal(fs.readFileSync(path.join(directory,'sessions.sqlite')).includes(record.access),false)
  assert.equal(fs.statSync(path.join(directory,'sessions.sqlite')).mode&0o777,0o600)
  restarted.sweep(record.until)
  assert.equal(initial.get('hashed-session-key'),undefined)
  initial.set('revoked',record)
  restarted.delete('revoked')
  assert.equal(initial.get('revoked'),undefined)
})

test('production browser cookies survive a controller restart and reject cross-origin writes',async t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'runatlas-cookie-'))
  const previous=process.env.NODE_ENV
  const previousPublic=process.env.ATLAS_PUBLIC
  process.env.NODE_ENV='production'
  process.env.ATLAS_PUBLIC='true'
  const servers=[]
  t.after(()=>{
    if(previous===undefined)delete process.env.NODE_ENV
    else process.env.NODE_ENV=previous
    if(previousPublic===undefined)delete process.env.ATLAS_PUBLIC
    else process.env.ATLAS_PUBLIC=previousPublic
    for(const server of servers)server.close()
    fs.rmSync(directory,{recursive:true,force:true})
  })
  const origin='https://app.runatlas.tech'
  const github=require('./github')
  t.mock.method(github,'account',async()=>({id:12,login:'test'}))
  const {create}=require('./server')
  const cloud={config:{publicLaunch:true,users:[]},read:()=>({jobs:[],projects:[],domains:[]}),save(){},start(){}}
  const oauth={config:()=>({client_id:'test'}),exchange:async()=>({access_token:'mock-provider',scope:'read:user repo workflow'})}
  async function listen(){
    const server=create({dir:directory,cloud,oauth}).app.listen(0,'127.0.0.1')
    servers.push(server)
    await require('node:events').once(server,'listening')
    return {server,url:'http://127.0.0.1:'+server.address().port}
  }
  const first=await listen()
  const verifier=randomBytes(32).toString('base64url')
  const challenge=createHash('sha256').update(verifier).digest('base64url')
  const start=await fetch(first.url+'/auth/github/start?challenge='+challenge,{redirect:'manual'})
  const authorization=new URL(start.headers.get('location')).searchParams
  assert.equal(authorization.get('scope'),'read:user repo workflow')
  const flow=authorization.get('state')
  const parallel=await fetch(first.url+'/auth/github/start?challenge='+challenge,{redirect:'manual'})
  const flowCookies=[start,parallel].map(response=>response.headers.get('set-cookie').split(';')[0])
  assert.notEqual(flowCookies[0].split('=')[0],flowCookies[1].split('=')[0])
  const callback=await fetch(first.url+'/auth/github/callback?state='+flow+'&code=fake',{redirect:'manual',headers:{cookie:flowCookies.join('; ')}})
  const code=new URL(callback.headers.get('location')).hash.slice(1)
  const exchange=await fetch(first.url+'/auth/github/exchange',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({code,verifier})})
  assert.equal(exchange.status,200)
  assert.equal((await exchange.json()).token,undefined)
  const raw=exchange.headers.get('set-cookie')
  assert.match(raw,/__Host-atlas_session=.*HttpOnly.*Secure.*SameSite=Lax/)
  const cookie=raw.split(';')[0]
  first.server.close()
  const second=await listen()
  const me=await fetch(second.url+'/me',{headers:{origin,cookie}})
  assert.equal(me.status,200)
  assert.equal((await me.json()).account.id,12)
  const clock=Date.now()
  const date=t.mock.method(Date,'now',()=>clock+6*86400000)
  const refreshed=await fetch(second.url+'/me',{headers:{origin,cookie}})
  assert.match(refreshed.headers.get('set-cookie'),/Max-Age=604800/)
  date.mock.mockImplementation(()=>clock+8*86400000)
  assert.equal((await fetch(second.url+'/me',{headers:{origin,cookie}})).status,200)
  date.mock.restore()
  assert.equal((await fetch(second.url+'/logout',{method:'POST',headers:{origin:'https://other.runatlas.tech',cookie}})).status,403)
  assert.equal((await fetch(second.url+'/logout',{method:'POST',headers:{cookie}})).status,403)
  assert.equal((await fetch(second.url+'/logout',{method:'POST',headers:{origin,cookie}})).status,204)
  assert.equal((await fetch(second.url+'/me',{headers:{origin,cookie}})).status,401)
})
