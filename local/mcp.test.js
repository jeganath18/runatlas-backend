'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const express=require('express')
const {attach}=require('./mcp')

test('MCP negotiates tools, scopes deployment reads, deduplicates previews and revokes access',async t=>{
  const p={id:'one',slug:'one',github:{repository:'user/one',userId:7}}
  const other={id:'two',slug:'two',github:{repository:'user/two',userId:7}}
  const db={projects:[p,other],jobs:[{id:'another-job',slug:'two',status:'RUNNING'}]}
  const session={account:{id:7},workflowAccess:true,until:Date.now()+60000}
  const sessions=new Map([['test-session',session]])
  const app=express()
  app.use(express.json())
  let builds=0
  const integration=attach(app,{db,sessions,save(){},releases:{status:()=>({preview:null,rollback:null})},
    startPreview(project,key,caller,body,agentRequest){
      assert.equal(project,p)
      assert.equal(key,'test-session')
      assert.equal(caller,session)
      builds++
      const job={id:'preview-id',slug:p.slug,status:'QUEUED',environment:'preview',ref:body.ref,agentRequest}
      db.jobs.push(job)
      return job
    }
  })
  const server=app.listen(0,'127.0.0.1')
  t.after(()=>server.close())
  await require('node:events').once(server,'listening')
  const url='http://127.0.0.1:'+server.address().port+'/mcp'
  let issued
  integration.issue({project:p,session,key:'test-session'},{status:()=>({json:value=>{issued=value}})})
  assert.ok(!JSON.stringify(db.agentAccess).includes(issued.token))
  assert.equal(integration.status(p).connected,true)
  const post=(method,params,token=issued.token)=>fetch(url,{method:'POST',
    headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})})
  const call=async(name,args)=>await (await post('tools/call',{name,arguments:args})).json()
  assert.equal((await post('tools/list',{},'invalid')).status,401)
  const hello=await (await post('initialize',{protocolVersion:'2025-11-25'})).json()
  assert.equal(hello.result.protocolVersion,'2025-11-25')
  const listing=await (await post('tools/list')).json()
  assert.deepEqual(listing.result.tools.map(tool=>tool.name),['get_project','deploy_preview','get_deployment'])
  assert.match((await call('get_project',{})).result.content[0].text,/user\/one/)
  assert.equal((await call('get_deployment',{deploymentId:'another-job'})).result.isError,true)
  const args={ref:'main',requestKey:'request-abcdefgh'}
  assert.deepEqual(await call('deploy_preview',args),await call('deploy_preview',args))
  assert.equal((await call('deploy_preview',{...args,ref:'other'})).result.isError,true)
  assert.equal(builds,1)
  integration.revoke({project:p},{sendStatus:status=>assert.equal(status,204)})
  assert.equal((await post('tools/list')).status,401)
})
