'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const {EventEmitter}=require('node:events')
const {CloudRuntime}=require('../cloud/control')
const {Scheduler}=require('../cloud/scheduler')
const {config}=require('../cloud/config')
const {providers}=require('../cloud/providers')
const {attach}=require('./notifications')

test('notifications are isolated, redacted, persisted and ack only specified events',()=>{
  const p={owner:'github:7',slug:'web'}
  const db={projects:[p,{owner:'github:8',slug:'api'}],jobs:['web','api'].map(slug=>({
    id:slug,slug,error:'secret',events:[{at:'1',status:'RUNNING',release:'Preview ready'},{at:'2',status:'FAILED'}]}))}
  const app={get(_,handler){this.list=handler},post(_,handler){this.read=handler}}
  let saved=false
  attach(app,db,()=>saved=true)
  const req={session:{account:{id:7}},body:{ids:['web:0','api:1']}}
  const res={json:v=>v}
  const initial=app.list(req,res)
  assert.equal(initial.length,2)
  assert.equal(initial[1].title,'Preview ready')
  assert.doesNotMatch(JSON.stringify(initial),/secret|api/)
  assert.deepEqual(app.read(req,res).map(v=>v.read),[false,true])
  assert.ok(saved)
  req.session.account.id=8
  assert.ok(app.list(req,res).every(v=>!v.read))
})
test('traffic stays on the active version when the candidate fails a repeated probe',async()=>{
  const rt=Object.create(CloudRuntime.prototype)
  const p={slug:'web',active:'stable'}
  rt.config={base:'example.org'}
  rt.healthyDeployment=()=>({id:'node'})
  let n=0
  rt.probeCandidate=async(node,id,host,path)=>{
    assert.equal(host,'web.example.org')
    assert.equal(path,'/ready')
    if(++n===2)throw Error('unhealthy')
  }
  await assert.rejects(rt.verifyCandidate({id:'new',options:{healthPath:'/ready'}},p),/unhealthy/)
  assert.equal(p.active,'stable')
  assert.equal(n,2)
})
test('drain waits for the last response on the selected deployment only',async()=>{
  const rt=Object.create(CloudRuntime.prototype)
  const a=new EventEmitter(),b=new EventEmitter()
  rt.trackRequest('old',a);rt.trackRequest('old',b);rt.trackRequest('new',a)
  let done=false
  const drain=rt.drainRequests('old').then(()=>done=true)
  a.emit('close')
  await new Promise(r=>setTimeout(r,110))
  assert.equal(done,false)
  b.emit('close')
  await drain
  assert.equal(rt.inFlight.size,0)
})
test('standalone ARM scale out and in require opt-in, spare budget and idle state',async t=>{
  const arm='i-11111111111111111',extra='i-22222222222222222'
  const env={ATLAS_MODE:'aws-standalone',AWS_REGION:'ap-south-1',AWS_ARM64_INSTANCE_ID:arm,
    AWS_ARM64_WORKER_IDS:extra,ATLAS_BUDGET_USD_HOUR:'0.02'}
  assert.equal(config(env).write,false)
  assert.throws(()=>config({...env,AWS_ARM64_WORKER_IDS:arm}))
  const c=config({...env,ATLAS_MANAGE_ARM_WORKERS:'true'})
  let now=1e7,running=false
  const changes=[]
  c.client={send:async cmd=>{
    const id=cmd.input.InstanceIds[0]
    if(cmd.constructor.name!=='DescribeInstancesCommand'){
      assert.equal(id,extra)
      changes.push(cmd.constructor.name)
      running=cmd.constructor.name==='StartInstancesCommand'
      return {}
    }
    return {Reservations:[{Instances:[{InstanceId:id,InstanceType:'t4g.small',Architecture:'arm64',
      State:{Name:id===arm||running?'running':'stopped'},Tags:[{Key:'AtlasRole',Value:c.pools.find(p=>p.name===id).id}]}]}]}
  }}
  const s=new Scheduler(':memory:',providers(c),c,()=>now)
  t.after(()=>s.db.close())
  const beat=(i,freeRam)=>s.heartbeat(c.pools[i].id,c.pools[i].name,'10.0.0.1',{arch:'arm64',cpu:2000,ram:1800,freeCpu:1400,freeRam,disk:4096})
  const spec={arch:'arm64',ram:256,cpu:330}
  beat(0,100)
  assert.equal(s.canExpand({...spec,requiredNode:'pinned'}),false)
  s.submit('app','owner',spec)
  await s.scale()
  assert.deepEqual(changes,[])
  c.budget=.034
  await s.scale()
  beat(1,1400);s.place()
  assert.equal(s.job('app').node,c.pools[1].id+'~'+extra)
  for(let i=0;i<100;i++){now+=20000;beat(0,100);beat(1,1400)}
  await s.scale()
  assert.deepEqual(changes,['StartInstancesCommand'])
  s.finish(s.job('app'),'stopped')
  for(let i=0;i<100;i++){now+=20000;beat(0,100);beat(1,1400)}
  await s.scale()
  assert.deepEqual(changes,['StartInstancesCommand','StopInstancesCommand'])
})
test('continuous proxy traffic survives release, rollback and old request drain',async t=>{
  const http=require('node:http')
  const {once}=require('node:events')
  const {create}=require('./releases')
  const servers=[]
  t.after(()=>servers.forEach(server=>server.close()))
  async function listen(handler){
    const server=http.createServer(handler)
    servers.push(server)
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    return server.address().port
  }
  let unblock
  const started=new EventEmitter()
  const ports={}
  for(const id of ['blue','green'])ports[id]=await listen((req,res)=>{
    if(req.url==='/slow'){unblock=()=>res.end(id);started.emit('ready')}
    else res.end(id)
  })
  const p={id:'id',slug:'site',active:'blue'}
  const db={domains:[],projects:[p],jobs:['blue','green'].map(id=>({id,status:'RUNNING'}))}
  const removed=[]
  const cloud=Object.assign(Object.create(CloudRuntime.prototype),{
    config:{base:'apps.example.org'},healthyDeployment:id=>({id}),
    agentConnection:node=>({hostname:'127.0.0.1',port:ports[node.id]}),
    remove:async id=>removed.push(id)
  })
  const releases=create({cloud,db,save(){},change(j,status){j.status=status}})
  const port=await listen((req,res)=>cloud.edge(db,req,res))
  const get=path=>new Promise((resolve,reject)=>{
    http.get({hostname:'127.0.0.1',port,path,headers:{host:'site.apps.example.org'}},res=>{
      let body=''
      res.on('data',chunk=>body+=chunk)
      res.on('end',()=>res.statusCode===200?resolve(body):reject(Error(String(res.statusCode))))
    }).on('error',reject)
  })
  const requests=[]
  let slow
  for(let i=0;i<100;i++){
    if(i===25)releases.publish(p,db.jobs[1])
    if(i===50){
      const ready=once(started,'ready')
      slow=get('/slow')
      await ready
    }
    if(i===75)releases.publish(p,db.jobs[0],{retainPrevious:false})
    requests.push(get('/'))
    if(i%5===0)await new Promise(r=>setTimeout(r,3))
  }
  const responses=await Promise.all(requests)
  assert.equal(responses.length,100)
  assert.equal(responses[0],'blue')
  assert.equal(responses[45],'green')
  assert.equal(responses[99],'blue')
  assert.ok(responses.every(id=>['blue','green'].includes(id)))
  assert.deepEqual(removed,[])
  unblock()
  assert.equal(await slow,'green')
  await new Promise(r=>setTimeout(r,200))
  assert.deepEqual(removed,['green'])
})
test('a failed release write restores the live pointer and rollback history',()=>{
  const live={id:'live',status:'RUNNING'}
  const green={id:'green',events:[],status:'HEALTH_CHECKING'}
  const p={slug:'app',active:'live',rollback:'older'}
  const releases=require('./releases').create({db:{jobs:[live,green]},cloud:{config:{base:'example.org'}},
    change(j){j.events.push({});throw Error('storage failure')}})
  assert.throws(()=>releases.publish(p,green),/storage failure/)
  assert.deepEqual(p,{slug:'app',active:'live',rollback:'older'})
  assert.deepEqual(green,{id:'green',events:[],status:'HEALTH_CHECKING'})
  assert.equal(live.expiresAt,undefined)
})
