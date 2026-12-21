'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const {config}=require('./config')
const {providers}=require('./providers')
const {CloudRuntime}=require('./control')
const {Scheduler}=require('./scheduler')
const {emulation}=require('./agent')
const {buildPreferred}=require('./architecture')
const env={ATLAS_MODE:'aws-standalone',AWS_REGION:'ap-south-1',AWS_ARM64_INSTANCE_ID:'i-11111111111111111',
  AWS_AMD64_INSTANCE_ID:'i-22222222222222222',ATLAS_BUDGET_USD_HOUR:'0.034',ATLAS_ALLOW_SCALING:'true',AZURE_ARM64_POOL:'ignored'}
test('only tagged standalone x86 can start and stop on demand',async()=>{
  const c=config({...env,ATLAS_MANAGE_X86:'true'})
  assert.equal(config(env).write,false)
  assert.equal(c.pools.length,2)
  const changes=[]
  let state='stopped',tag=true,now=5000000
  c.client={send:async command=>{
    const id=command.input.InstanceIds[0]
    const arm=id===env.AWS_ARM64_INSTANCE_ID
    const op=command.constructor.name
    if(op!=='DescribeInstancesCommand'){
      changes.push([op,id])
      state=op==='StartInstancesCommand'?'running':'stopped'
      return
    }
    return {Reservations:[{Instances:[{InstanceId:id,State:{Name:arm?'running':state},
      InstanceType:arm?'t4g.small':'t3a.small',Architecture:arm?'arm64':'x86_64',
      Tags:tag?[{Key:'AtlasRole',Value:arm?'aws-arm64':'aws-amd64'}]:[]}]}]}
  }}
  const ps=providers(c)
  const s=new Scheduler(':memory:',ps,c,()=>now)
  await assert.rejects(ps[0].provisionNode(0))
  tag=false
  await assert.rejects(ps[1].provisionNode(0))
  tag=true
  const beat=()=>s.heartbeat('aws-amd64',env.AWS_AMD64_INSTANCE_ID,'10.0.0.2',{arch:'amd64',cpu:2000,ram:1800,freeCpu:1500,freeRam:1200,disk:9000})
  const spec={arch:'amd64',cpu:750,ram:512}
  s.submit('app','owner',spec)
  await s.scale()
  beat()
  s.place()
  now+=2000000
  beat()
  await s.scale()
  assert.equal(changes.length,1)
  s.finish(s.job('app'),'failed')
  for(let n=0;n<100;n++){now+=20000;beat()}
  await s.scale()
  now+=400000
  s.submit('next','owner',spec)
  await s.scale()
  beat()
  s.place()
  assert.equal(s.job('next').status,'assigned')
  assert.deepEqual(changes,['Start','Stop','Start'].map(op=>[op+'InstancesCommand',env.AWS_AMD64_INSTANCE_ID]))
  s.db.close()
})
test('runtime fallback builds twice, reuses amd64 digest and never requests a third build',async()=>{
  const runtime=Object.create(CloudRuntime.prototype)
  runtime.config=config(env)
  const builds=[],runs=[]
  runtime.buildImage=async j=>{
    const arch=j.options.architecture||'arm64'
    builds.push(arch)
    return {arch,image:'digest-'+arch}
  }
  runtime.attempt=async(j,p,s)=>{runs.push([s.arch,s.image,!!s.emulate]);return runs.length===3}
  await runtime.deploy({options:{},plan:{}},{},'src','dir',()=>{})
  assert.deepEqual(builds,['arm64','amd64'])
  assert.deepEqual(runs,[['arm64','digest-arm64',false],['arm64','digest-amd64',true],['amd64','digest-amd64',false]])
})
test('ARM build failure retries once and QEMU preserves arguments',async()=>{
  const r=await buildPreferred({dockerfile:'FROM node',available:['arm64','amd64'],retryArm:true},async arch=>{
    if(arch==='arm64')throw Error('build failed')
  })
  assert.equal(r.arch,'amd64')
  assert.deepEqual(emulation({Config:{Entrypoint:['/app'],Cmd:['--port','8080']}}),['/app','--port','8080'])
  assert.throws(()=>emulation({Config:{Cmd:['app']}}))
})
test('SQLite ignores a stale ARM failure during QEMU and routes native retry only after health',async t=>{
  const c=config(env),ps=providers(c)
  const s=new Scheduler(':memory:',ps,c)
  t.after(()=>s.db.close())
  const rt=Object.assign(Object.create(CloudRuntime.prototype),{config:c,scheduler:s,members:new Map()})
  const beat=(p,reports={})=>s.heartbeat(p.id,p.name,'10.0.0.1',{arch:p.arch,cpu:2000,ram:1800,freeCpu:1800,freeRam:1600,disk:8192},reports)
  for(const p of c.pools){
    rt.members.set(p.id,{ids:[p.name],until:Date.now()+30000})
    beat(p)
  }
  const [arm,x86]=c.pools
  rt.buildImage=async j=>({arch:j.options.architecture||'arm64',image:'test',cpu:750,ram:512})
  const job={id:'demo',options:{},plan:{}}
  const work=rt.deploy(job,{owner:'owner'},'src','dir',()=>{})
  await new Promise(resolve=>setImmediate(resolve))
  beat(arm,{demo:'failed'})
  await new Promise(resolve=>setTimeout(resolve,2200))
  assert.equal(beat(arm,{demo:'failed'})[0].spec.emulate,true)
  beat(arm,{'demo-qemu':'failed'})
  await new Promise(resolve=>setTimeout(resolve,2200))
  assert.equal(s.route('demo'),undefined)
  beat(x86,{demo:'healthy'})
  await work
  assert.equal(s.route('demo').pool,'aws-amd64')
  assert.equal(job.plan.execution,'native-amd64')
})
test('Linux agent counts reclaimable memory and falls back safely',()=>{
  const {availableMiB}=require('./agent')
  const fallback=()=>186*1048576
  assert.equal(availableMiB(()=>'MemFree: 190464 kB\nMemAvailable:  1363148 kB\n',fallback),1331)
  assert.equal(availableMiB(()=>'MemAvailable: 0 kB',fallback),0)
  assert.equal(availableMiB(()=>{throw Error('unavailable')},fallback),186)
})
