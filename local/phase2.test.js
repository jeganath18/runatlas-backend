const test=require('node:test')
const assert=require('node:assert/strict')
const path=require('node:path')
const fs=require('node:fs')
const {inspect,rootDir}=require('./discovery')
const {create,eligible}=require('./pr-previews')
const sha='a'.repeat(40)
const repo={id:7,owner:{id:5},default_branch:'main',full_name:'alice/web'}
const session={account:{id:5}}
test('service detection, isolated template names and cleanup',async t=>{
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'phase2-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const files={'services/api/requirements.txt':'fastapi==0.115.14','services/api/main.py':'','services/api/.env.example':'DATABASE_URL=secret','web/package.json':'{"scripts":{"start":"node server.js"}}','web/.env.example':'WEB_PORT=sample','node_modules/dep/package.json':'{}'}
  const tree=Object.keys(files).map((path,i)=>({path,sha:String(i).padStart(40,'0'),size:55,type:'blob'}))
  const api=async route=>route.includes('commits/')?{sha}:route.includes('trees/')?{tree}:
    {content:Buffer.from(Object.values(files)[Number(route.split('/').at(-1))]).toString('base64')}
  const result=await inspect(dir,repo,session,api)
  assert.deepEqual(result.folders,['services/api','web'])
  assert.equal(result.framework,'FastAPI')
  assert.deepEqual(result.variables,['DATABASE_URL'])
  assert.ok(!JSON.stringify(result).includes('secret'))
  assert.deepEqual((await inspect(dir,repo,session,api,'web')).variables,['WEB_PORT'])
  assert.deepEqual(fs.readdirSync(path.join(dir,'imports')),[])
  for(const root of ['/etc','../foo','app/../../tmp','web;foo','app/','a//b','apps/$(foo)','app\nrun'])assert.throws(()=>rootDir(root))
  tree.push({path:'web/.env',type:'blob'})
  assert.match((await inspect(dir,repo,session,api,'web')).error,/credential/)
})
test('automatic previews skip drafts and forks, deduplicate SHA, never displace manual preview and discard on close',async()=>{
  const p={active:'live',github:{repository:'alice/web',repositoryId:7,userId:5}}
  const pr={state:'open',number:12,head:{repo,sha,ref:'test'},base:{repo,ref:'main'},user:{id:5}}
  for(const patch of [{draft:true},{head:{...pr.head,repo:{id:20}}},{user:{id:8}},{state:'closed'}]){
    assert.equal(eligible({...pr,...patch},p,'main'),false)
  }
  let prs=[pr],count=0,discarded=false
  const db={projects:[p],jobs:[]}
  const auto=create({db,read:async()=>prs,resolve:async()=>({repo,session,installed:true}),save(){},ready:()=>true,
    start:(proj,s,item)=>{assert.ok(s.appOnly);return {id:String(++count)}},discard:async()=>{discarded=true}})
  await auto.configure(p,true)
  await auto.tick()
  assert.equal(count,0)
  pr.head.sha='b'.repeat(40)
  p.preview='manual'
  db.jobs.push({id:'manual'})
  await auto.tick()
  assert.equal(count,0)
  delete p.preview
  await auto.tick();await auto.tick()
  assert.equal(count,1)
  const job={id:'1',pullNumber:12,expectedCommit:pr.head.sha}
  await auto.verify(p,job)
  p.preview=job.id;db.jobs.push(job)
  prs=[]
  await assert.rejects(auto.verify(p,job),/closed/)
  await auto.tick()
  assert.ok(discarded)
  assert.equal(p.active,'live')
  await auto.configure(p,false)
  assert.equal(auto.status(p).enabled,false)
})
test('metrics coalesce requests and never return raw Docker metadata',async()=>{
  const id='a'.repeat(36)
  let calls=0
  const read=require('../cloud/resource-metrics').sampler(async()=>{
    calls++
    return JSON.stringify({Name:'atlas-'+id,CPUPerc:'2.31%',MemPerc:'4.21%',Other:'hidden'})
  })
  const [sample]=await Promise.all([read(id),read(id)])
  assert.equal(calls,1)
  assert.equal(sample.cpu,2.31)
  assert.equal(sample.Other,undefined)
  assert.throws(()=>read('invalid'))
})
