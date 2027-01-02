'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {createHmac,randomUUID}=require('node:crypto')
const {create}=require('./push-deploy')

test('authenticated pushes follow current default-branch HEAD and wait for capacity',async()=>{
  const older='a'.repeat(40),newer='b'.repeat(40),latest='c'.repeat(40)
  const project={id:randomUUID(),github:{repository:'user/site',repositoryId:50,ref:'main'}}
  const repository={id:50,full_name:'user/site',default_branch:'main',owner:{id:7},permissions:{admin:true}}
  const session={account:{id:7},privateAccess:true,workflowAccess:true,access:'private-oauth-access'}
  const current={commitSha:older,options:{healthPath:'/health'}}
  const db={projects:[project]},jobs=[]
  let head=older,available=true,hookSecret
  const deployment=create({db,master:Buffer.from('test-master'),save(){},active:()=>current,ready:()=>available,
    authorize:async()=>repository,read:async()=>({sha:head}),
    request:async(_route,access,body,method)=>{
      assert.equal(access,session.access)
      if(method==='DELETE')return
      if(!body)return []
      hookSecret=body.config.secret
      return {id:123}
    },
    start(_project,credentials,options,sha){ jobs.push({credentials,options,sha}) }
  })
  assert.equal((await deployment.configure(project,session,true)).enabled,true)
  assert.ok(!JSON.stringify(db).includes(hookSecret))
  assert.ok(!JSON.stringify(db).includes(session.access))
  await deployment.tick()
  assert.deepEqual(jobs,[])
  const push=(ref,after,delivery=randomUUID(),secret=hookSecret,id=50)=>{
    const body=Buffer.from(JSON.stringify({repository:{id},ref,after}))
    const signature=createHmac('sha256',secret).update(body).digest('hex')
    const headers={'X-Hub-Signature-256':'sha256='+signature,'X-GitHub-Event':'push','X-GitHub-Delivery':delivery}
    return deployment.receive({body,params:{id:project.id},get:key=>headers[key]},{sendStatus:code=>code})
  }
  assert.equal(push('refs/heads/main',newer,randomUUID(),'wrong'),401)
  assert.equal(push('refs/heads/main',newer,randomUUID(),hookSecret,51),204)
  assert.equal(push('refs/heads/runatlas/deploy-demo',newer),204)
  assert.equal(deployment.status(project).pending,false)
  available=false
  const delivery=randomUUID()
  assert.equal(push('refs/heads/main',newer,delivery),202)
  assert.equal(push('refs/heads/main',newer,delivery),204)
  head=latest
  await deployment.tick()
  assert.deepEqual(jobs,[])
  available=true
  await deployment.tick()
  assert.deepEqual(jobs,[{credentials:session,options:current.options,sha:latest}])
  assert.equal(push('refs/heads/main',newer),202)
  await deployment.tick()
  assert.equal(jobs.length,1)
  await deployment.configure(project,session,false)
  assert.equal(push('refs/heads/main',latest),404)
  assert.deepEqual(db.pushDeployments,{})
})
