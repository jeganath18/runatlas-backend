const test=require('node:test')
const assert=require('node:assert/strict')
const {activate,status,assertSlot,expire,review,month}=require('./plans')
const {removeUnused,pull}=require('./images')
const app={owner:'github:123',github:{userId:123,repositoryId:20},slug:'demo',id:'project',source:'fixture'}
const ref='ghcr.io/owner/atlas-demo@sha256:'+'1'.repeat(64)
test('per-repository seven-day trial is not restarted on stop or reimport',()=>{
  const db={},start=Date.now()
  activate(db,app,start)
  activate(db,{...app,slug:'other'},start+5000)
  const until=start+7*86400000
  assert.equal(status(db,app).expiresAt,until)
  assert.throws(()=>activate(db,app,until))
  assert.equal(status(db,{...app,github:{repositoryId:21}}).expiresAt,null)
})
test('free accounts can run three apps including queued deployments',()=>{
  const projects=Array.from({length:4},(_,index)=>({...app,slug:'site'+index,id:'site'+index}))
  const db={projects,jobs:projects.slice(0,2).map(p=>({slug:p.slug,status:'RUNNING'}))}
  assertSlot(db,projects[2])
  db.jobs.push({slug:projects[2].slug,status:'QUEUED'})
  assert.throws(()=>assertSlot(db,projects[3]),/3 active app/)
  db.jobs[2].status='RUNNING'
  assert.throws(()=>assertSlot(db,projects[3]),/3 active app/)
  assertSlot(db,projects[0])
  db.jobs[0].status='STOPPED'
  assertSlot(db,projects[3])
})
test('legacy UPI payment can be approved once and calendar month clamps',()=>{
  const now=Date.UTC(2028,0,31)
  const o={id:'legacy',owner:app.owner,utr:'123456789012',amount:1411,state:'pending',submitted:now}
  const db={projects:[],jobs:[],payments:[o]}
  assert.equal(status(db,app,now).plan,'free')
  review(db,o.id,'approve',42,now)
  assert.equal(status(db,app,now).expiresAt,Date.UTC(2028,1,29))
  assert.throws(()=>review(db,o.id,'approve',42,now))
  assert.equal(month(Date.UTC(2026,11,1)),Date.UTC(2027,0,1))
})
test('expired app retains ownership until cleanup ack then drops route and records',async()=>{
  const db={projects:[{...app}],domains:[{projectId:app.id}],jobs:[{slug:app.slug,status:'RUNNING',id:'job'}]}
  activate(db,app,0)
  let ok=false
  const svc={remove:async()=>{if(!ok)throw Error('offline')},scheduler:{run:()=>{}}}
  await expire(db,svc,'/tmp',()=>{},8*86400000)
  assert.equal(db.projects[0].removing,true)
  ok=true
  await expire(db,svc,'/tmp',()=>{},8*86400000)
  assert.equal(db.projects.length+db.jobs.length+db.domains.length,0)
  assert.equal(status(db,app).expired,true)
})
test('cleanup protects shared containers and never prunes other images',async()=>{
  let used=true
  const commands=[]
  const run=async(...a)=>{commands.push(a);return a[1]==='ls'?ref.split('@')[1]:used?'existing':''}
  await removeUnused(ref,run)
  assert.equal(commands.length,2)
  used=false
  await removeUnused(ref,run)
  assert.deepEqual(commands.at(-1),['image','rm',ref])
})
test('package credentials removed on pull failure and absent from CLI args',async()=>{
  const fs=require('fs')
  let dir
  await assert.rejects(pull({image:ref,arch:'arm64'},'dGVzdA==',async(...args)=>{
    dir=args[1]
    assert(!args.includes('dGVzdA=='))
    assert.equal(fs.statSync(dir+'/config.json').mode&0o777,0o600)
    throw Error('failure')
  }))
  assert.equal(fs.existsSync(dir),false)
})
test('paid accounts have no per-account cap and do not block other accounts',()=>{
  const db={jobs:[],projects:[],subscriptions:{[app.owner]:Date.now()+86400000}}
  for(let n=0;n<7;n++){
    const item={...app,id:String(n),slug:'site'+n,github:{...app.github,repositoryId:n}}
    assertSlot(db,item)
    db.projects.push(item)
    db.jobs.push({slug:item.slug,status:'RUNNING'})
    activate(db,item)
    assert.equal(status(db,item).plan,'monthly')
  }
  assertSlot(db,app)
  assert.doesNotThrow(()=>assertSlot(db,{...app,owner:'github:456'}))
})
test('public sign in, private import, owner isolation and admin billing authorization',async t=>{
  const github=require('../local/github')
  const fs=require('fs')
  const dir=fs.mkdtempSync(require('path').join(require('os').tmpdir(),'billing-'))
  const db={jobs:[],projects:[],domains:[]}
  const cloud={config:{publicLaunch:true,published:true,base:'apps.runatlas.tech',registry:'ghcr.io/runatlas/managed',users:[42]},read:()=>db,save(){},start(){},remove:async()=>{},scheduler:{run(){},inventory:()=>[{status:'ready',arch:'arm64',disk:12000,availableCpu:660,availableRam:512}]},healthyDeployment:()=>true,logs:async id=>id==='active'?'runtime output':''}
  const oauth={config:()=>({client_id:'test'}),exchange:async(cfg,code)=>({access_token:code,scope:'repo,read:user'})}
  t.mock.method(github,'account',async access=>({id:Number(access),login:'user'+access}))
  t.mock.method(github,'authorize',async()=>({owner:{id:10},permissions:{admin:true},full_name:'user10/site',id:123,default_branch:'main',private:true}))
  t.mock.method(github,'api',async route=>route.includes('/commits/')?{sha:'0'.repeat(40)}:{tree:[]})
  const {app:api}=require('../local/server').create({dir,cloud,oauth})
  const server=api.listen(0,'127.0.0.1')
  t.after(()=>{server.close();fs.rmSync(dir,{recursive:true,force:true})})
  await require('events').once(server,'listening')
  const base='http://127.0.0.1:'+server.address().port
  const call=(route,token,data,method=data?'POST':'GET')=>fetch(base+route,{method,
    headers:{'content-type':'application/json',authorization:'Bearer '+token,'x-real-ip':'test-client-'+token.slice(0,16)},
    body:JSON.stringify(data)})
  async function login(id){
    const r=await fetch(base+'/auth/github/start?client=postman&access=private',{redirect:'manual'})
    const params=new URL(r.headers.get('location')).searchParams
    assert.match(params.get('scope'),/repo/)
    const reply=await fetch(base+'/auth/github/callback?state='+params.get('state')+'&code='+id,{headers:{cookie:r.headers.get('set-cookie').split(';')[0]}})
    const code=(await reply.text()).split('\n').pop()
    const user=await (await call('/auth/github/exchange','',{code})).json()
    assert.equal(user.privateAccess,true)
    return user.token
  }
  const first=await login(10),second=await login(11),admin=await login(42)
  assert.equal((await call('/github/import',first,{slug:'example',repository:'user10/site'})).status,201)
  const free=await (await call('/me',first)).json()
  assert.equal(free.plan,'free')
  assert.equal(free.importLimit,null)
  assert.equal(free.activeLimit,3)
  const paidUntil=Date.now()+86400000
  db.subscriptions={'github:10':paidUntil}
  const paid=await (await call('/me',first)).json()
  assert.equal(paid.plan,'monthly')
  assert.equal(paid.paidUntil,paidUntil)
  assert.equal(paid.activeLimit,null)
  assert.equal((await (await call('/me',second)).json()).plan,'free')
  delete db.subscriptions
  assert.equal((await call('/projects/example/deployments',second)).status,404)
  const network='/projects/example/network'
  assert.deepEqual(await (await call(network,first)).json(),{available:false,enabled:false,active:false})
  assert.equal((await call(network,first,{enabled:true})).status,400)
  cloud.config.publicEgress=true
  assert.equal((await call(network,second,{enabled:true})).status,404)
  assert.equal((await call(network,first,{enabled:'true'})).status,400)
  assert.deepEqual(await (await call(network,first,{enabled:true})).json(),{available:true,enabled:true,active:false})
  assert.deepEqual(await (await call(network,first,{enabled:false})).json(),{available:true,enabled:false,active:false})

  assert.equal((await call('/billing/123/review',second,{decision:'approve'})).status,403)
  assert.equal((await (await call('/billing',admin)).json()).admin,true)
  assert.equal((await call('/billing/example/submit',first,{utr:'123456789012'})).status,410)
  assert.equal((await call('/admin/users',second)).status,403)
  assert.equal((await call('/admin/users/github:10/plan',second,{days:30})).status,403)
  assert.equal((await call('/admin/projects/example','',{confirm:'example'},'DELETE')).status,401)
  assert.equal((await call('/admin/projects/example',second,{confirm:'example'},'DELETE')).status,403)
  const directory=await (await call('/admin/users?q=user10',admin)).json()
  assert.deepEqual(directory.users,[{owner:'github:10',login:'user10'}])
  assert.equal((await call('/admin/users/github:10/note',admin,{note:'Account checked'})).status,204)
  assert.equal((await call('/admin/users/github:10/plan',admin,{days:10})).status,204)
  const detail=await (await call('/admin/users/github:10',admin)).json()
  assert.equal(detail.note,'Account checked')
  assert.equal(detail.plan.activeLimit,null)
  assert.equal(detail.plan.paidUntil,null)
  assert.equal(detail.projects[0].repository,'user10/site')
  assert.equal((await call('/admin/users/github:10/plan',admin,{days:0})).status,204)
  assert.equal((await (await call('/me',first)).json()).plan,'free')
  assert.equal((await (await call('/admin/audit',admin)).json()).length,3)
  const metadata='/admin/projects/example/metadata'
  assert.equal((await call(metadata,second,{displayName:'Intruder'})).status,403)
  assert.equal((await call(metadata,admin,{displayName:'Production app'})).status,204)
  assert.equal((await (await call('/projects',first)).json())[0].displayName,'Production app')
  const newDomain=await (await call('/admin/projects/example/domains',admin,{hostname:'original.example.com'})).json()
  const hostname='/admin/projects/example/domains/'+newDomain.id+'/hostname'
  assert.equal((await call(hostname,second,{hostname:'intruder.example.com'})).status,403)
  assert.equal((await call(hostname,admin,{hostname:'reserved.runatlas.tech'})).status,400)
  assert.equal((await call(hostname,admin,{hostname:'updated.example.com'})).status,204)
  assert.equal(db.domains[0].hostname,'updated.example.com')
  assert.notEqual(db.domains[0].verificationToken,newDomain.verificationToken)
  db.domains[0].status='active'
  assert.equal((await call(hostname,admin,{hostname:'another.example.com'})).status,400)
  assert.equal((await call('/projects/example','',{confirm:'example'},'DELETE')).status,401)
  assert.equal((await call('/projects/example',second,{confirm:'example'},'DELETE')).status,404)
  assert.equal((await call('/projects/example/logs',second)).status,404)
  assert.equal((await call('/projects/example/logs',first)).status,404)
  const variables='/projects/example/environment'
  assert.equal((await call(variables,second,{name:'APP_SECRET',value:'fake-secret'})).status,404)
  assert.equal((await call(variables,first,{name:'PORT',value:'25'})).status,400)
  assert.deepEqual(await (await call(variables,first,{name:'APP_SECRET',value:'fake-secret'})).json(),{names:['APP_SECRET'],activeNames:[],declared:[],needsRedeploy:false})
  assert.deepEqual(await (await call(variables,first)).json(),{names:['APP_SECRET'],activeNames:[],declared:[],needsRedeploy:false})
  assert.ok(!JSON.stringify(db).includes('fake-secret'))
  const project=db.projects[0]
  project.active='active'
  db.jobs.push({id:'active',slug:'example',status:'RUNNING',url:'https://example.apps.runatlas.tech',plan:{framework:'Express',architecture:'arm64'}})
  const failedAt='2026-12-21T00:00:00.000Z'
  db.jobs.push({id:'retry',slug:'example',status:'FAILED',createdAt:failedAt})
  db.domains.push({projectId:project.id})
  activate(db,project)
  const trial=status(db,project).expiresAt
  assert.deepEqual(await (await call('/projects/example/logs',first)).json(),{output:'runtime output'})
  const [summary]=await (await call('/projects',first)).json()
  assert.deepEqual(summary.deployment,
    {id:'active',url:'https://example.apps.runatlas.tech',framework:'Express',architecture:'arm64',serving:true})
  assert.deepEqual(summary.latestDeployment,{status:'FAILED',createdAt:failedAt})
  const history=await (await call('/projects/example/deployments',first)).json()
  assert.deepEqual(history.map(({id,active,serving})=>[id,active,serving]),[
    ['active',true,true],['retry',false,undefined]
  ])
  assert.deepEqual(await (await call('/projects',second)).json(),[])
  assert.equal((await call(variables,first,{name:'APP_SECRET'},'DELETE')).status,200)
  db.jobs[0].events=[]
  db.jobs.push({id:'preview',slug:'example',status:'RUNNING',commitSha:'b'.repeat(40),
    environment:'preview',expiresAt:Date.now()+60000,events:[]})
  project.preview='preview'
  const releases='/projects/example/releases'
  assert.equal((await call(releases+'/open',second,{})).status,404)
  assert.match((await (await call(releases+'/open',first,{})).json()).url,/preview-preview/)
  assert.equal((await call(releases+'/promote',first,{deploymentId:'wrong'})).status,400)
  assert.equal((await call(releases+'/promote',first,{deploymentId:'preview'})).status,200)
  assert.equal(project.active,'preview')
  assert.equal(project.rollback,'active')
  assert.equal((await call(releases+'/rollback',second,{deploymentId:'active'})).status,404)
  assert.equal((await call(releases+'/rollback',first,{deploymentId:'active'})).status,200)
  assert.equal((await call(releases+'/rollback',first,{deploymentId:'active'})).status,200)
  assert.equal(project.active,'active')
  assert.equal(project.rollback,undefined)
  assert.equal((await call('/projects/example',first,{confirm:'wrong'},'DELETE')).status,400)
  assert.equal((await call('/projects/example',first,{confirm:'example'},'DELETE')).status,204)
  assert.equal(db.jobs.length+db.projects.length+db.domains.length,0)
  assert.deepEqual(db.runtimeVariables,{})
  assert.equal(status(db,project).expiresAt,trial)
})

test('checkout capacity uses live node headroom, queued builds and per-owner checkout holds',()=>{
  const {hasRoom}=require('./plans')
  const now=Date.now(),db={projects:[],jobs:[],adminGrants:{'github:123':now+100000}}
  const node={status:'ready',arch:'arm64',disk:4096,availableCpu:660,availableRam:512}
  const cloud={scheduler:{inventory:()=>[node],job:id=>id==='placed'?{node:'worker'}:null}}
  assert.equal(hasRoom(db,'github:new',now,cloud),true)
  db.gatewayOrders=[{owner:'github:other',state:'pending',expiresAt:now+10000}]
  assert.equal(hasRoom(db,'github:new',now,cloud),true)
  db.jobs=[{id:'building',status:'BUILDING'}]
  assert.equal(hasRoom(db,'github:new',now,cloud),false)
  db.gatewayOrders[0].expiresAt=now-1
  assert.equal(hasRoom(db,'github:new',now,cloud),true)
  db.jobs=[{id:'placed',status:'SCHEDULING'}]
  assert.equal(hasRoom(db,'github:new',now,cloud),true)
  node.availableRam=255
  assert.equal(hasRoom(db,'github:new',now,cloud),false)
  assert.equal(hasRoom(db,'github:123',now,cloud),true)
  node.availableRam=512;node.status='offline'
  assert.equal(hasRoom(db,'github:new',now,cloud),false)
  assert.equal(hasRoom(db,'github:new',now),false)
})
test('verified payment activation succeeds despite another account and full host',()=>{
  const owner='github:new',now=Date.now()
  const db={projects:[],jobs:[],adminGrants:{'github:123':now+100000},
    payments:[{id:'payment',owner,state:'pending'}]}
  review(db,'payment','approve',42,now)
  assert.equal(db.subscriptions[owner],month(now))
  assert.equal(db.payments[0].state,'approved')
})
