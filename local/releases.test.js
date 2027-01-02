'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {randomUUID}=require('node:crypto')
const {create}=require('./releases')

test('private preview access, promotion and rollback preserve exact running deployments',async()=>{
  let now=1000
  const live={id:randomUUID(),status:'RUNNING',commitSha:'a'.repeat(40),image:'image-a'}
  const preview={id:randomUUID(),status:'RUNNING',commitSha:'b'.repeat(40),image:'image-b',environment:'preview'}
  const p={slug:'site',active:live.id,github:{userId:7}}
  const db={projects:[p],jobs:[live,preview]}
  const removed=[]
  const sessions=new Map([
    ['owner',{account:{id:7},until:10000000}],
    ['other',{account:{id:8},until:10000000}]
  ])
  const releases=create({db,cloud:{config:{base:'apps.runatlas.tech'},healthyDeployment:()=>true,remove:async id=>removed.push(id)},
    sessions,save(){},change(j,state){j.status=state},clock:()=>now})
  releases.addPreview(p,preview)
  assert.equal(p.active,live.id)
  assert.equal(releases.status(p).preview.image,'image-b')
  const capture=key=>{
    const url=new URL(releases.issue(p,key).url)
    let headers
    const res={writeHead(status,value){assert.equal(status,303);headers=value},end(){}}
    const consume=()=>releases.authorizePreview(preview.id,{headers:{},method:'GET'},res,url)
    return {consume,cookie:()=>headers?.['Set-Cookie'].split(';')[0]}
  }
  assert.equal(capture('other').consume(),false)
  const owner=capture('owner')
  assert.equal(owner.consume(),null)
  assert.equal(owner.consume(),false)
  const access=()=>releases.authorizePreview(preview.id,{headers:{cookie:owner.cookie()},method:'GET'},{},new URL('https://test/'))
  assert.equal(access(),true)
  sessions.delete('owner')
  assert.equal(access(),false)
  releases.publish(p,preview)
  assert.equal(p.active,preview.id)
  assert.equal(p.preview,undefined)
  assert.equal(releases.status(p).rollback.id,live.id)
  releases.publish(p,live,{retainPrevious:false})
  assert.equal(p.active,live.id)
  assert.equal(releases.status(p).rollback,null)
  now+=60*60000+1
  await releases.sweep()
  assert.deepEqual(removed,[preview.id])
  assert.equal(releases.status(p).rollback,null)
  assert.equal(live.status,'RUNNING')
})
