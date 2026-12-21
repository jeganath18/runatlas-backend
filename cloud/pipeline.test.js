'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const {once}=require('node:events')
const fs=require('node:fs')
const os=require('node:os')
const path=require('node:path')
const {CloudRuntime}=require('./control')
const {Scheduler}=require('./scheduler')
const {config}=require('./config')
const {providers}=require('./providers')
const {create}=require('../local/server')
const github=require('../local/github')
const domains=require('./domains')
const {metrics}=require('./cli')

test('staging API through SQLite, simulated native node, route activation, failed redeploy and stop',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'atlas-control-'))
  const c={...config({},true),users:[42],base:'apps.example.org'}
  const ps=providers(c)
  const scheduler=new Scheduler(path.join(dir,'control.db'),ps,c)
  const runtime=Object.assign(Object.create(CloudRuntime.prototype),{config:c,scheduler,members:new Map()})
  let rejectBuild=false
  runtime.buildImage=async(job,source,work,change)=>{
    change('ANALYZING')
    job.plan={framework:'React',architecture:'arm64'}
    change('PLAN_READY');change('BUILDING')
    if(rejectBuild)throw Error('Fixture build error')
    job.image='registry.example.org/atlas@sha256:'+'a'.repeat(64)
    change('IMAGE_READY')
    return {image:job.image,arch:'arm64',cpu:750,ram:512,port:8080}
  }
  let reports={}
  const beat=()=>{
    const desired=scheduler.heartbeat('aws-arm64','test-1','10.1.0.3',{...metrics,arch:'arm64'},reports)
    reports=Object.fromEntries(desired.map(d=>[d.id,d.action==='run'?'healthy':'stopped']))
  }
  await ps[0].provisionNode(0)
  await runtime.syncMembers()
  runtime.start=()=>beat()
  const timer=setInterval(beat,60)
  t.mock.method(github,'account',async()=>({id:42,login:'operator'}))
  t.mock.method(github,'authorize',async()=>({id:12}))
  t.mock.method(github,'importRepo',async()=>({source:'fixture',github:{userId:42,repositoryId:12,repository:'test/project',sha:'f'.repeat(40)}}))
  const oauth={config:()=>({client_id:'fixture'}),exchange:async()=>({access_token:'mock-token-only',scope:'repo'})}
  const {app,edge,idle}=create({dir,provider:runtime,cloud:runtime,oauth})
  const api=app.listen(0,'127.0.0.1')
  edge.listen(0,'127.0.0.1')
  t.after(()=>{clearInterval(timer);edge.close();api.close();scheduler.db.close();fs.rmSync(dir,{recursive:true,force:true})})
  await once(api,'listening')
  const base='http://127.0.0.1:'+api.address().port
  const start=await fetch(base+'/auth/github/start?client=postman&access=private',{redirect:'manual'})
  const state=new URL(start.headers.get('location')).searchParams.get('state')
  const callback=await fetch(base+'/auth/github/callback?state='+state+'&code=test',{headers:{cookie:start.headers.get('set-cookie').split(';')[0]}})
  const code=(await callback.text()).split('\n').pop()
  let token
  const send=async(url,body,status=200)=>{
    const r=await fetch(base+url,{method:body?'POST':'GET',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify(body)})
    assert.equal(r.status,status,url)
    if(r.ok)return r.json()
  }
  const ask=async name=>(await fetch('http://127.0.0.1:'+edge.address().port+'/_atlas/ask?domain='+name)).status
  token=(await send('/auth/github/exchange',{code})).token
  const capacity=await send('/cloud/capacity')
  assert.equal(capacity.pools.length,6)
  assert.equal(capacity.pools[0].ready,1)
  assert.ok(!JSON.stringify(capacity).includes('10.1.0.3'))
  await send('/login',{},404)
  await send('/github/import',{slug:'hello',repository:'test/project'},201)
  const deploy=async()=>{
    const j=await send('/projects/hello/deployments',{},202)
    await idle()
    return send('/deployments/'+j.id)
  }
  const j=await deploy()
  assert.equal(j.status,'RUNNING')
  assert.equal(j.provider,'aws')
  assert.equal(j.url,'https://hello.apps.example.org')
  assert.equal(await ask('hello.apps.example.org'),200)
  assert.equal(await ask('unknown.apps.example.org'),403)
  const d=await send('/projects/hello/domains',{hostname:'shop.example.org'},201)
  assert.equal(await ask(d.hostname),403)
  const endpoint='/projects/hello/domains/'+d.id
  await send(endpoint+'/simulate-activation',{},404)
  const verify=t.mock.method(domains,'verify',async()=>false)
  await send(endpoint+'/verify',{},409)
  verify.mock.mockImplementation(async()=>true)
  await send(endpoint+'/verify',{})
  assert.equal(await ask(d.hostname),200)
  rejectBuild=true
  assert.equal((await deploy()).status,'FAILED')
  assert.equal(await ask(d.hostname),200)
  runtime.members.clear()
  assert.equal(await ask(d.hostname),403)
  await runtime.syncMembers()
  const stopped=await send('/projects/hello/stop',{})
  assert.equal(stopped.status,'STOPPED')
  assert.equal(await ask(d.hostname),403)
  assert.ok(!JSON.stringify(runtime.read()).includes('mock-token-only'))
})
