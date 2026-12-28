'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const {Readable}=require('node:stream')
const {Scheduler}=require('./scheduler')
const {create}=require('./analytics')

test('aggregates same-origin clicks privately by project and path',async t=>{
  const scheduler=new Scheduler(':memory:',[],{})
  t.after(()=>scheduler.db.close())
  const analytics=create(scheduler)
  async function send(project,path,origin='https://site.example'){
    const req=Readable.from([Buffer.from(path)])
    req.method='POST'
    req.headers={origin,'sec-fetch-site':'same-origin'}
    return new Promise(resolve=>{
      let status
      const res={writeHead(value){status=value},end(){resolve(status)}}
      assert.equal(analytics.serve(project,'site.example',req,res,'/.well-known/runatlas/analytics'),true)
    })
  }
  assert.equal(await send('a','/docs'),204)
  assert.equal(await send('a','/docs'),204)
  assert.equal(await send('a','/docs?secret=value'),400)
  assert.equal(await send('a','/docs','https://other.example'),403)
  assert.equal(await send('b','/'),204)
  assert.deepEqual(analytics.read('a').map(row=>({...row})),[{path:'/docs',clicks:2}])
  assert.deepEqual(analytics.read('b').map(row=>({...row})),[{path:'/',clicks:1}])
  analytics.remove('a')
  assert.deepEqual(analytics.read('a'),[])
})
