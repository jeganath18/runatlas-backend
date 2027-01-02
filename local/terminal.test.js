'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {once}=require('node:events')
const express=require('express')
const {createHash,randomBytes}=require('node:crypto')
const {attach}=require('./mcp')
const {inspect}=require('../cloud/domains')

test('CLI approval is project-bound, agent tokens cannot ship, diagnostics are explicit, revocation is immediate',async t=>{
  const p={id:'one',slug:'app',github:{userId:1,repository:'one/app'}}
  const db={projects:[p],jobs:[{slug:'app',id:'old',status:'FAILED',error:'health secret=never-read'},{slug:'app',id:'new',status:'RUNNING'},{slug:'two',id:'foreign'}]}
  const session={account:{id:1},until:Date.now()+60000,workflowAccess:true}
  const req={project:p,session,key:'key',method:'POST'}
  const sessions=new Map([['key',session]])
  const app=express()
  app.use(express.json())
  const actions=[]
  const api=attach(app,{db,sessions,save(){},releases:{status:()=>({})},read:async(p,s,n)=>({name:n}),
    production(project,key,s,cmd){actions.push([project.slug,cmd]);return db.jobs[1]}})
  app.use((err,req,res,next)=>res.sendStatus(400))
  const server=app.listen(0,'127.0.0.1')
  t.after(()=>server.close())
  await once(server,'listening')
  const send=(token,url,body)=>fetch('http://127.0.0.1:'+server.address().port+url,{method:'POST',headers:{authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body)})
  const call=async(token,name,args={})=>(await (await send(token,'/mcp',{id:1,jsonrpc:'2.0',method:'tools/call',params:{name,arguments:args}})).json()).result
  let agent
  const response={status(){return this},json(data){agent=data.token}}
  api.issue(req,response)
  assert.equal((await call(agent,'get_logs')).isError,true)
  api.issue({...req,body:{diagnostics:true}},response)
  for(const name of ['inspect_repository','get_logs','get_metrics','check_environment'])assert.match((await call(agent,name)).content[0].text,new RegExp(name))
  for(const name of ['diagnose_deployment','suggest_fix'])assert.doesNotMatch((await call(agent,name,{deploymentId:'old'})).content[0].text,/never-read/)
  assert.equal((await call(agent,'compare_deployments',{from:'old',to:'foreign'})).isError,true)
  assert.match((await call(agent,'compare_deployments',{from:'old',to:'new'})).content[0].text,/changed/)
  assert.equal((await send(agent,'/cli/deploy',{confirm:'app'})).status,401)
  const token='rac_'+randomBytes(32).toString('hex')
  const digest=createHash('sha256').update(token).digest('hex')
  api.pair({...req,body:{confirm:'app',digest}},response)
  assert.equal((await send(token,'/cli/deploy',{confirm:'two'})).status,400)
  assert.equal((await send(token,'/cli/deploy',{confirm:'app'})).status,200)
  assert.deepEqual(actions,[['app','deploy']])
  assert.equal((await send(token,'/cli/logout',{})).status,204)
  assert.equal((await send(token,'/cli/deploy',{confirm:'app'})).status,401)
})
test('only a verified, correctly routed domain may probe a local certificate',async()=>{
  const d={hostname:'www.demo.org',verificationMethod:'dns-txt',verificationToken:'abc',status:'active',verifiedAt:new Date().toISOString()}
  const resolver={resolve4:async()=>['8.8.8.8'],resolve6:async()=>[],resolveTxt:async()=>[['a','bc']]}
  let probes=0
  const run=()=>inspect('apps.demo.org',d,resolver,async()=>{probes++;return 'Jan 30 2028'})
  assert.equal((await run()).expires,'Jan 30 2028')
  resolver.resolve6=async()=>['::1']
  assert.equal((await run()).routed,false)
  resolver.resolve6=async()=>[]
  resolver.resolveTxt=async()=>[['wrong']]
  assert.equal((await run()).ownership,false)
  resolver.resolveTxt=async()=>{throw Error('timeout')}
  assert.equal((await run()).ownership,null)
  assert.equal(probes,1)
})
test('restore drill opens an independent backup after the source database changes',t=>{
  const fs=require('node:fs'),path=require('node:path'),{DatabaseSync}=require('node:sqlite')
  const {backup,verify}=require('../cloud/backups')
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'restore-test-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const db=new DatabaseSync(path.join(dir,'cloud.sqlite'))
  db.exec('create table control(id integer primary key,body text)')
  db.prepare('insert into control values(1,?)').run(JSON.stringify({projects:[{id:'sample'}],jobs:[],domains:[]}))
  backup(dir,new Date('2026-10-01'))
  db.exec('delete from control')
  db.close()
  const copy=path.join(dir,'restore.sqlite')
  fs.copyFileSync(path.join(dir,'backups','2026-10-01.sqlite'),copy)
  assert.deepEqual(verify(copy),{projects:1,jobs:0})
  const restored=new DatabaseSync(copy)
  assert.equal(JSON.parse(restored.prepare('select body from control').get().body).projects[0].id,'sample')
  restored.close()
})
test('parallel domain status requests share one DNS inspection and never activate pending mappings',async t=>{
  const dns=require('node:dns/promises')
  let lookups=0
  t.mock.method(dns,'resolveTxt',async()=>{lookups++;return [['owned']]})
  t.mock.method(dns,'resolve4',async()=>{lookups++;return ['8.8.8.8']})
  t.mock.method(dns,'resolve6',async()=>{lookups++;return []})
  const check=require('../cloud/domains').monitor({...dns})
  const d={id:'one',hostname:'demo.org',verificationMethod:'dns-txt',verificationToken:'owned',status:'pending'}
  const readings=await Promise.all(Array.from({length:100},()=>check('apps.demo.org',d)))
  assert.equal(lookups,4)
  assert.ok(readings.every(r=>r.ownership&&r.routed&&!r.expires))
  assert.equal(d.status,'pending')
  assert.equal((await check('apps.demo.org',{...d,verificationToken:'changed'})).ownership,false)
  assert.equal(lookups,8)
})
