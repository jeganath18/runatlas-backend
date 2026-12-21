'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const {config,live}=require('./config')
const {simulate,metrics}=require('./cli')
const {providers,AWSComputeProvider,AzureComputeProvider,GCPComputeProvider}=require('./providers')
const {Scheduler,ttl}=require('./scheduler')
const {buildPreferred,compatibleError}=require('./architecture')
const {verify,valid,publicV4}=require('./domains')
const {validate}=require('./agent')
const {privateIP}=require('./transport')
const {randomUUID}=require('node:crypto')
const {mkdtempSync,rmSync}=require('node:fs')
const path=require('node:path')
const os=require('node:os')
const spec={arch:'arm64',ram:512,cpu:750}
const names=['arm64','amd64']
function fixture(t,count=1){
  const c=config({},true)
  const ps=providers(c)
  let now=100000000
  const s=new Scheduler(':memory:',ps,c,()=>now)
  t.after(()=>s.db.close())
  function beat(i=0,reports={},m={}){
    return s.heartbeat(ps[i].pool.id,'test-1','10.0.0.1',{...metrics,arch:ps[i].pool.arch,...m},reports)
  }
  for(let i=0;i<count;i++){ps[i].grow();beat(i)}
  return {s,c,ps,beat,advance:n=>now+=n}
}
test('six simulated pools run jobs on all clouds with native fallback',async()=>{
  const jobs=await simulate()
  assert.deepEqual(jobs.map(j=>j.pool),['aws-arm64','azure-arm64','gcp-arm64','aws-amd64'])
})
test('ARM first and only a platform error retries AMD',async()=>{
  const seen=[]
  const options={dockerfile:'FROM node',available:names}
  assert.equal((await buildPreferred(options,async arch=>{seen.push(arch)})).arch,'arm64')
  await assert.rejects(buildPreferred(options,async()=>{throw Error('network')}),/network/)
  assert.equal((await buildPreferred({...options,dockerfile:'FROM --platform=linux/amd64 node'},async a=>{seen.push(a)})).arch,'amd64')
  assert.deepEqual(seen,names)
  assert.ok(compatibleError.test('no matching manifest for linux/arm64'))
  assert.ok(!compatibleError.test('npm ERESOLVE'))
})
test('reservations prevent oversubscription and reject stale or busy nodes',t=>{
  const {s,advance,beat}=fixture(t)
  for(let i=0;i<3;i++)s.submit('a'+i,'a',spec)
  s.place()
  assert.equal(s.job('a2').status,'waiting')
  assert.throws(()=>s.drain(s.job('a0').node))
  beat(0,{a0:'healthy'})
  assert.ok(s.route('a0'))
  advance(ttl+1)
  assert.equal(s.route('a0'),undefined)
  assert.throws(()=>beat(0,{}, {arch:'amd64'}))
})
test('capacity released only after stop acknowledgement, owned nodes isolate tenants',t=>{
  const {s,beat}=fixture(t)
  s.submit('a','alice',spec);s.submit('b','bob',spec);s.place()
  assert.equal(s.job('b').status,'waiting')
  s.stop('a');s.place()
  assert.equal(s.job('b').status,'waiting')
  assert.equal(beat()[0].action,'stop')
  beat(0,{a:'stopped'});s.place()
  assert.equal(s.job('b').status,'assigned')
})
test('budget, scale-out, cooldown and targeted idle scale-in',async t=>{
  const {s,c,advance,ps,beat}=fixture(t,0)
  s.submit('demo','owner',spec)
  c.budget=0.001
  assert.equal(await s.scale(),undefined)
  c.budget=1
  assert.equal((await s.scale()).action,'up')
  beat();s.place()
  s.stop('demo');beat(0,{demo:'stopped'})
  assert.equal(await s.scale(),undefined)
  for(let i=0;i<62;i++){advance(30000);beat()}
  assert.equal((await s.scale()).action,'down')
  assert.equal((await ps[0].describe()).size,0)
})
test('jobs and reservations survive restart',t=>{
  const dir=mkdtempSync(path.join(os.tmpdir(),'atlas-db-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const c=config({},true),file=path.join(dir,'db')
  const open=()=>new Scheduler(file,providers(c),c)
  const s=open()
  s.submit('one','owner',spec)
  s.heartbeat('aws-arm64','vm','10.0.0.1',{...metrics,arch:'arm64'})
  s.place();s.db.close()
  const restored=open()
  assert.equal(restored.job('one').node,'aws-arm64~vm')
  restored.db.close()
})
test('reject public agent IP, unapproved registry and mutable images',()=>{
  assert.ok(privateIP('10.0.0.4'));assert.ok(!privateIP('127.0.0.1'))
  const repo='ghcr.io/example/atlas'
  const input={...spec,arch:process.arch==='arm64'?'arm64':'amd64',healthPath:'/',port:3000,image:repo+'@sha256:'+'a'.repeat(64)}
  validate(randomUUID(),input,repo)
  assert.throws(()=>validate(randomUUID(),input,'ghcr.io/other/atlas'))
  assert.throws(()=>validate(randomUUID(),{...input,image:repo+':latest'},repo))
})
test('custom domain needs fresh ownership and exclusively public edge addresses',async()=>{
  const d={hostname:'site.customer.com',verificationMethod:'dns-txt',verificationToken:'value',status:'active',verifiedAt:new Date().toISOString()}
  const dns={resolveTxt:async()=>[['val','ue']],resolve4:async()=>['8.8.8.8'],resolve6:async()=>[]}
  assert.equal(await verify('apps.atlas.example.org',d,dns),true)
  assert.equal(await verify('apps.atlas.example.org',d,{...dns,resolveTxt:async()=>[['wrong']]}),false)
  assert.equal(await verify('apps.atlas.example.org',d,{...dns,resolve4:async()=>['10.0.0.1']}),false)
  assert.ok(valid(d));assert.ok(!valid({...d,verificationMethod:'mock'}));assert.ok(!valid(d,Date.now()+610000))
  assert.ok(!publicV4('169.254.169.254'))
})
test('AWS SDK commands include desired capacity and exact instance ID',async()=>{
  const calls=[]
  const client={send:async cmd=>{calls.push(cmd.input);return {AutoScalingGroups:[{AutoScalingGroupName:'asg',MinSize:0,MaxSize:2,DesiredCapacity:1,Instances:[{InstanceId:'i-1',LifecycleState:'InService',HealthStatus:'Healthy'}]}]}}}
  const pool={name:'asg',min:0,max:2}
  await assert.rejects(new AWSComputeProvider(pool,{client}).provisionNode(1))
  const p=new AWSComputeProvider(pool,{client,write:true})
  await p.provisionNode(1);await p.terminateNode('i-1',1)
  assert.equal(calls[1].DesiredCapacity,2)
  assert.equal(calls[3].InstanceId,'i-1')
  await assert.rejects(p.terminateNode('i-other',1))
})
test('Azure uses uniform VMSS and polls operations',async()=>{
  const calls=[]
  const record=(...args)=>({pollUntilDone:async()=>calls.push(args)})
  const client={virtualMachineScaleSets:{get:async()=>({location:'eastus',orchestrationMode:'Uniform',sku:{capacity:1}}),update:record,deleteInstances:record},
    virtualMachineScaleSetVMs:{async *list(){yield {instanceId:'0',provisioningState:'Succeeded'}}}}
  const p=new AzureComputeProvider({region:'eastus',name:'vmss',min:0,max:2},{write:true,resourceGroup:'rg',client})
  await p.provisionNode(1);await p.terminateNode('0',1)
  assert.deepEqual(calls,[['rg','vmss',{sku:{capacity:2}}],['rg','vmss',{instanceIds:['0']}]])
})
test('GCP targets zonal managed group and exact instance',async()=>{
  const calls=[]
  const client={get:async()=>[{targetSize:1}],async *listManagedInstancesAsync(){yield {instance:'zones/z/instances/vm',instanceStatus:'RUNNING',currentAction:'NONE'}},
    resize:r=>calls.push(r),deleteInstances:r=>calls.push(r)}
  const p=new GCPComputeProvider({name:'mig',region:'z',min:0,max:2},{write:true,client,project:'proj'})
  await p.provisionNode(1);await p.terminateNode('vm',1)
  assert.equal(calls[0].size,2)
  assert.deepEqual(calls[1].instanceGroupManagersDeleteInstancesRequestResource.instances,['zones/z/instances/vm'])
})
test('live access and scaling default off',()=>{
  assert.throws(()=>live({}))
  assert.throws(()=>config({ATLAS_ALLOW_SCALING:'true'}))
  assert.equal(config({}).write,false)
})
test('offline preflight reports field names without exposing secret contents',()=>{
  const {readiness}=require('./readiness')
  const issues=readiness({AWS_ACCESS_KEY_ID:'test-only-credential',ATLAS_CONTROL_IP:'0.0.0.0',AZURE_CLIENT_SECRET:'test-only-credential'})
  assert.match(issues.join(' '),/AWS key pair/)
  assert.match(issues.join(' '),/private IPv4/)
  assert.match(issues.join(' '),/Azure service principal/)
  assert.doesNotMatch(issues.join(' '),/test-only-credential/)
})
