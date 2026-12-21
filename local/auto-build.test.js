'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const {buildStatus,createAutoBuild}=require('./auto-build')

const sha='a'.repeat(40)
const project={id:'project',owner:'github:12',github:{userId:12,repository:'user/example',repositoryId:42}}
const record={number:3,branch:'main'}
const session={account:{id:12},access:'example-token',until:Date.now()+3600000,workflowAccess:true}

test('auto deploy waits for a merged PR and its successful build on the exact commit',async()=>{
  const pull={base:{ref:'main',repo:{id:42}},merged:false,state:'open'}
  const build={head_sha:sha,head_branch:'main',head_repository:{id:42},event:'push',status:'completed',conclusion:'success'}
  let head=sha
  let workflowRuns=[]
  const request=async route=>{
    if(route.includes('/pulls/'))return pull
    if(route.includes('/runs?')){
      assert.match(route,/head_sha=a{40}/)
      return {workflow_runs:workflowRuns}
    }
    if(route.endsWith('/commits/main'))return {sha:head}
    throw Error('Unexpected request')
  }
  assert.deepEqual(await buildStatus(project,record,session,request),{state:'waiting-merge'})
  pull.state='closed'
  assert.equal((await buildStatus(project,record,session,request)).state,'cancelled')
  pull.merged=true
  pull.merge_commit_sha=sha
  assert.equal((await buildStatus(project,record,session,request)).state,'waiting-build')
  workflowRuns=[{...build,head_sha:'b'.repeat(40)}]
  assert.equal((await buildStatus(project,record,session,request)).state,'waiting-build')
  workflowRuns=[{...build,conclusion:'failure'}]
  assert.equal((await buildStatus(project,record,session,request)).state,'failed')
  workflowRuns=[build]
  assert.deepEqual(await buildStatus(project,record,session,request),{state:'ready',sha})
  head='b'.repeat(40)
  await assert.rejects(()=>buildStatus(project,record,session,request),/default branch moved/)
})

test('persist a waiting build and schedule it once without storing the package token',async t=>{
  const github=require('./github')
  t.mock.method(github,'authorize',async()=>({id:42,owner:{id:12},permissions:{admin:true},default_branch:'main'}))
  const db={projects:[project]}
  let stage={state:'waiting-merge'},deploys=0
  const watcher=createAutoBuild({
    db,dir:'/tmp',sessions:new Map([['hashed-session',session]]),save(){},
    propose:async()=>({...record,url:'https://github.com/user/example/pull/3'}),
    inspect:async()=>stage,
    startDeployment(p,key,owner,options,token,expected){
      assert.equal(p,project)
      assert.equal(key,'hashed-session')
      assert.equal(owner,session)
      assert.deepEqual(options,{healthPath:'/'})
      assert.equal(token,'fixture-private-token')
      assert.equal(expected,sha)
      deploys++
      return {id:'job'}
    }
  })
  await watcher.prepare(project,session,'hashed-session',{healthPath:'/'},'fixture-private-token')
  assert.equal(JSON.stringify(db).includes('fixture-private-token'),false)
  assert.equal(JSON.stringify(watcher.summary(project)).includes('hashed-session'),false)
  stage={state:'waiting-build'}
  await watcher.tick()
  assert.equal(watcher.summary(project).state,'waiting-build')
  stage={state:'ready',sha}
  await watcher.tick()
  await watcher.tick()
  assert.equal(deploys,1)
  assert.equal(watcher.summary(project).jobId,'job')
})
