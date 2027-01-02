'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {EventEmitter,once}=require('node:events')
const http=require('node:http')
const {Scheduler}=require('../cloud/scheduler')
const {CloudRuntime}=require('../cloud/control')
const {efficiency}=require('../cloud/efficiency')
const {publishStatic,redact,diagnose,relevant,changed,portHint,retry}=require('./insights')
const {randomUUID}=require('node:crypto')
function fixture(t){
  let now=1800000000000
  const pool={id:'aws-arm64',arch:'arm64'}
  const s=new Scheduler(':memory:',[{pool}],{publicLaunch:true},()=>now)
  t.after(()=>s.db.close())
  const e=efficiency(s,()=>now)
  const rt=Object.assign(Object.create(CloudRuntime.prototype),{scheduler:s,efficiency:e,config:{base:'apps.example.org'},members:new Map()})
  const id=randomUUID(),p={id:randomUUID(),slug:'site',active:id,trafficGuard:true}
  const db={projects:[p],jobs:[{id,status:'RUNNING',slug:p.slug}],domains:[]}
  return {s,e,rt,id,p,db,advance:n=>now+=n}
}
async function listen(t,serve){
  const edge=http.createServer(serve).listen(0,'127.0.0.1')
  await once(edge,'listening')
  t.after(()=>edge.close())
  return edge.address().port
}
function request(port,path='/',host='site.apps.example.org',method='GET'){
  return new Promise((resolve,reject)=>{
    const req=http.request({port,hostname:'127.0.0.1',path,method,headers:{host}},res=>{
      let data=''
      res.on('data',d=>data+=d)
      res.on('end',()=>resolve([res.statusCode,data]))
    })
    req.on('error',reject)
    req.end()
  })
}
test('static export through real HTTP uses only pinned public blobs and cleans up',async t=>{
  const {rt,id,db,e,s}=fixture(t)
  const edge=await listen(t,(req,res)=>rt.edge(db,req,res))
  const sha='a'.repeat(40),blob='b'.repeat(40)
  const job=db.jobs[0];job.commitSha=sha
  const tree=[{type:'blob',path:'runatlas-static/index.html',sha:blob,mode:'100644',size:4},{type:'blob',path:'src/private.js'}]
  const api=async path=>{
    if(path.endsWith('/git/trees/'+sha+'?recursive=1'))return {tree}
    assert.equal(path,'repos/me/app/git/blobs/'+blob)
    return {content:'bGl2ZQ==',encoding:'base64'}
  }
  const upload=()=>publishStatic({full_name:'me/app'},{},job,'runatlas-static',api,e)
  await upload()
  assert.equal(s.job(id),undefined)
  assert.deepEqual(await request(edge),[200,'live'])
  assert.deepEqual(await request(edge,'/src/private.js'),[404,''])
  assert.deepEqual(await request(edge,'/','other.apps.example.org'),[404,''])
  assert.equal((await request(edge,'/',undefined,'POST'))[0],405)
  await rt.remove(id)
  assert.equal((await request(edge))[0],404)
  tree[0].mode='120000'
  await assert.rejects(upload(),/assets/)
  assert.throws(()=>e.store(id,[{name:'index.html',body:Buffer.alloc(5250000)}]))
  assert.throws(()=>e.store(id,[{name:'index.html',body:Buffer.from('ok')},{name:'../private.js',body:Buffer.alloc(1)}]))
  assert.equal(e.exists(id),false)
})
test('idle park releases reservations, protects cached image and merges simultaneous HTTP wake requests',async t=>{
  const {s,e,id,rt,db}=fixture(t)
  const worker=await listen(t,(req,res)=>res.end('awake'))
  const edge=await listen(t,(req,res)=>rt.edge(db,req,res))
  rt.members.set('aws-arm64',{ids:['one'],until:Date.now()+60000})
  rt.agentConnection=()=>({hostname:'127.0.0.1',port:worker})
  const beat=(report,freeRam=1200)=>s.heartbeat('aws-arm64','one','10.0.0.1',{arch:'arm64',cpu:2000,ram:1800,freeCpu:1800,freeRam,disk:6000},{[id]:report})
  beat()
  s.submit(id,'me',{cpu:330,ram:256,arch:'arm64',privateImage:true,image:'exact-digest'})
  s.place();beat('healthy')
  assert.equal(s.inventory()[0].availableCpu,1420)
  e.park(id)
  const stop=beat('healthy')[0]
  assert.equal(stop.action,'stop')
  assert.equal(stop.image,undefined)
  beat('stopped',100)
  assert.equal(s.inventory()[0].availableCpu,1750)
  assert.equal((await request(edge))[0],503)
  assert.equal(s.job(id).status,'sleeping')
  beat(undefined)
  const results=Promise.all([request(edge),request(edge)])
  await new Promise(r=>setTimeout(r,80))
  assert.equal(s.job(id).status,'waking')
  const commands=beat()
  assert.equal(commands.length,1)
  assert.equal(commands[0].spec.image,'exact-digest')
  beat('healthy')
  assert.deepEqual(await results,[[200,'awake'],[200,'awake']])
  s.stop(id)
  assert.equal(beat('healthy')[0].image,'exact-digest')
})
test('traffic limits and resource history stay within the project and expire',t=>{
  const {e,p,id,advance}=fixture(t)
  for(let i=0;i<301;i++){
    const res=Object.assign(new EventEmitter(),{statusCode:i?200:503,writeHead(n){this.statusCode=n},end(){}})
    assert.equal(e.observe(p.id,id,res,true),i<300)
    res.emit('finish')
  }
  e.sample(p.id,true,{cpu:18,memoryPercent:22});e.flush()
  const [row]=e.history(p.id)
  assert.deepEqual([row.cpu,row.ram,row.client,row.server,row.requests],[18,22,1,1,301])
  assert.equal(e.history('other').length,0)
  advance(86400001);e.flush()
  assert.equal(e.history(p.id).length,0)
})
test('logs mask applied secrets, bearer tokens, connection strings and keys',()=>{
  const text=redact('line 1\nvalue secret123\nBearer example\npassword="xx"\npostgres://user:pw@example.com\napi_key: value',[{value:'secret123'}])
  assert.doesNotMatch(text,/secret123|Bearer example|xx|user:pw|: value/)
  assert.match(text,/line 1/)
  assert.equal(portHint('app.listen(process.env.PORT || 4567)'),4567)
  assert.equal(portHint('app.listen(98765)'),undefined)
  assert.match(diagnose('health check failed'),/0.0.0.0/)
})
test('GitHub filters skip docs and other services but fail open on incomplete diffs',async()=>{
  assert.equal(relevant('web',[{filename:'api/main.py'},{filename:'web/docs/a.md'}]),false)
  assert.equal(relevant('web',[{filename:'api/index.js',previous_filename:'web/index.js'}]),true)
  assert.equal(relevant('',Array(300).fill({filename:'README.md'})),true)
  assert.equal(await changed('me/app','a'.repeat(40),'b'.repeat(40),'web',async()=>{throw Error()}),true)
  let calls=0
  assert.equal(await retry(async()=>{if(!calls++)throw Object.assign(Error(),{status:503});return 'ok'}),'ok')
})
test('opt-in GitHub checks and one edited PR comment contain no access tickets or raw logs',async()=>{
  const actions=[]
  const access={permission:async()=> 'scoped'}
  const feedback=require('./feedback').create(access,async(path,token,body,method)=>{
    actions.push({path,body,method});return {id:44}
  },true)
  const p={github:{repository:'me/web'},slug:'web',prPreviews:{}}
  const job={id:'1',oneClick:true,pullNumber:7,commitSha:'a'.repeat(40),environment:'preview',error:'secret'}
  await feedback.notify(p,job,'BUILDING')
  assert.equal(actions.length,0)
  p.githubUpdates=true
  await Promise.all([feedback.notify(p,job,'BUILDING'),feedback.notify(p,job,'RUNNING')])
  assert.deepEqual(actions.map(a=>a.path),['repos/me/web/check-runs','repos/me/web/issues/7/comments','repos/me/web/check-runs/44','repos/me/web/issues/comments/44'])
  assert.equal(actions[2].body.conclusion,'success')
  assert.doesNotMatch(JSON.stringify(actions),/secret|ticket=/)
})
test('PR-only mode never asks for Checks access',async()=>{
  const permissions=[]
  const access={permission:async(p,scope)=>permissions.push(scope)}
  const feedback=require('./feedback').create(access,async()=>({id:42}),false)
  await feedback.notify({githubUpdates:true,prPreviews:{},slug:'site',github:{repository:'me/web'}},
    {id:'1',oneClick:true,commitSha:'b'.repeat(40),pullNumber:1},'BUILDING')
  assert.deepEqual(permissions,[{pull_requests:'write'}])
})
