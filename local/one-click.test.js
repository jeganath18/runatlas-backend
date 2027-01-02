'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const os=require('node:os')
const path=require('node:path')
const {create}=require('./one-click')
const {matches}=require('./action-identity')
const sourceSha='a'.repeat(40),workflowSha='b'.repeat(40)
const id='01234567-6789-4567-a123-012345678901'
const branch='runatlas/deploy-'+id
const claims={
  repository:'owner/app',repository_id:'3',repository_owner_id:'7',ref:'refs/heads/'+branch,sha:workflowSha,
  event_name:'push',workflow_ref:'owner/app/.github/workflows/atlas-one-click.yml@refs/heads/'+branch,
  exp:2000000000,run_id:'456'
}
test('handoff identity is bound to the repository and isolated workflow commit',()=>{
  const metadata={branch,workflowSha,repository:'owner/app',repositoryId:3,ownerId:7}
  assert.equal(matches(claims,metadata),true)
  for(const field of ['repository','repository_id','repository_owner_id','ref','sha','event_name','workflow_ref','run_id'])
    assert.equal(matches({...claims,[field]:'wrong'},metadata),false)
})
test('one click builds a temporary branch, accepts a verified pull grant, and cleans up the ref',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'runatlas-click-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  fs.writeFileSync(path.join(dir,'package.json'),'{"scripts":{"start":"node index.js"}}')
  const calls=[]
  const job={id,commitSha:sourceSha,options:{}}
  const request=async(url,_token,body,method)=>{
    calls.push({url,body,method})
    if(url.endsWith('git/commits/'+sourceSha))return {tree:{sha:'base'}}
    if(url.endsWith('git/trees/base?recursive=1'))return {tree:[{path:'.github/workflows/old.yml',mode:'100644'}]}
    if(url.endsWith('/git/trees'))return {sha:body.base_tree==='base'?'clean':'final'}
    if(url.endsWith('/git/commits'))return {sha:body.tree==='clean'?'isolated':workflowSha}
    if(url.includes('/git/ref/heads/'))return {object:{sha:workflowSha}}
    if(url.includes('/actions/runs?'))return {workflow_runs:[]}
    return {}
  }
  const controller=create({request,verify:async()=>claims,sleep:async()=>{
    const response=await controller.handoff({
      get:()=> 'Bearer fake-oidc',
      body:{registryToken:'fixture-pull-token',arch:'arm64',digest:'sha256:'+'f'.repeat(64)}
    },{json:body=>body,sendStatus:status=>status})
    assert.deepEqual(response,{state:'waiting'})
  }})
  const result=await controller.start(job,{active:'previous',github:{repository:'owner/app',root:'apps/web'}},{id:3,owner:{id:7}},{access:'fixture'},dir,()=>{},{id:'previous',status:'RUNNING',environment:'production',buildImage:{arch:'arm64',digest:'sha256:'+'a'.repeat(64)}})
  const workflow=calls.flatMap(c=>c.body?.tree||[]).find(f=>f.path==='.github/workflows/atlas-one-click.yml')
  assert.ok(workflow.content.includes("CACHE_DIGEST: 'sha256:"+'a'.repeat(64)+"'"))
  assert.ok(workflow.content.includes('--cache-to type=inline'))
  assert.ok(workflow.content.includes('--cache-from'))
  assert.match(workflow.content,/BUILD_ROOT: 'apps\/web'/)
  assert.ok(workflow.content.includes('"$BUILD_ROOT"'))
  assert.equal(result.arch,'arm64')
  assert.equal(result.run,'456')
  assert.ok(calls.some(c=>c.body?.tree?.some?.(f=>f.path==='.github/workflows/old.yml'&&f.sha===null)))
  assert.ok(calls.some(c=>c.method==='PATCH'&&c.body.force===false))
  assert.ok(!JSON.stringify(job).includes('fixture-pull-token'))
  await result.finish()
  assert.ok(calls.some(c=>c.method==='DELETE'&&c.url.endsWith(branch)))
})
