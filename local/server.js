const express=require('express')
const http=require('node:http')
const fs=require('node:fs')
const path=require('node:path')
const {randomUUID,randomBytes,createHash,timingSafeEqual}=require('node:crypto')
const {LocalComputeProvider}=require('./provider')
const {check}=require('./plan')
const github=require('./github')
const {normalize}=require('./domains')
const now=()=>new Date().toISOString()
const secret=()=>randomBytes(32).toString('hex')
const hash=x=>createHash('sha256').update(String(x)).digest()
const match=(a,b)=>timingSafeEqual(hash(a),hash(b))
const loopback='127.0.0.1'
const cookieName='__Host-atlas_session'
const cookieOptions={secure:true,httpOnly:true,sameSite:'lax',path:'/'}
const validSlug=s=>typeof s==='string' && /^[a-z][a-z0-9-]{0,60}[a-z0-9]$/.test(s)
function create({dir,root,oauth,cloud,edgePort=80,provider=new LocalComputeProvider()}){
  check(cloud||process.env.NODE_ENV!=='production','Local mode only')
  fs.mkdirSync(dir,{recursive:true,mode:0o700})
  const key=path.join(dir,'login')
  if(!fs.existsSync(key))fs.writeFileSync(key,secret(),{mode:0o600,flag:'wx'})
  const loginSecret=fs.readFileSync(key,'utf8').trim()
  const passwordHash=hash(loginSecret)
  const production=!!cloud&&process.env.NODE_ENV==='production'
  const sessionMs=production?7*86400000:3600000
  const policy=require('./login-policy')
  const sessions=require('./sessions').sessionStore(dir,Buffer.from(loginSecret,'utf8'),production)
  const state=path.join(dir,'state.json')
  const db=cloud?cloud.read():fs.existsSync(state)?JSON.parse(fs.readFileSync(state)):{projects:[],jobs:[],domains:[]}
  const save=()=>{
    if(cloud)return cloud.save(db)
    fs.writeFileSync(state+'.tmp',JSON.stringify(db),{mode:0o600})
    fs.renameSync(state+'.tmp',state)
  }
  const hosted=cloud?.config.publicLaunch
  const repositoryAccess=require('./repository-access').create(hosted&&production?process.env:{})
  const insights=require('./insights')
  const feedback=hosted&&repositoryAccess.enabled&&require('./feedback').create(repositoryAccess)
  const releases=hosted&&cloud.healthyDeployment&&require('./releases').create({db,cloud,sessions,save,change})
  if(releases)cloud.previewAccess=releases.authorizePreview
  const adminModule=hosted&&require('./admin')
  const plans=require('../cloud/plans')
  const runtimeEnv=hosted&&require('./runtime-env').store(db,Buffer.from(loginSecret,'utf8'))
  if(runtimeEnv)cloud.runtimeEnv=runtimeEnv.forDeployment
  const app=express()
  const limits=new Map()
  const logReads=new Set()
  if(hosted){
    setInterval(()=>limits.clear(),60000).unref()
    app.use((req,res,next)=>{
      const addr=req.get('X-Real-IP')||req.socket.remoteAddress
      const webhook=req.path.startsWith('/webhooks/github/push/')
      const key=addr+(webhook?'github-push':req.method==='GET'?'read':'write')
      const count=(limits.get(key)||0)+1
      if(count>(webhook?120:req.method==='GET'?300:24)||limits.size>20000)return res.sendStatus(429)
      limits.set(key,count)
      next()
    })
  }
  app.disable('x-powered-by')
  app.use((req,res,next)=>{
    const origin=req.headers.origin
    if(!['127.0.0.1','localhost'].includes(req.hostname))return res.sendStatus(403)
    if(origin){
      const publicPlans=production&&origin==='https://runatlas.tech'&&req.method==='GET'&&req.path==='/plans'
      if(origin!==require('./oauth').frontend&&!publicPlans)return res.sendStatus(403)
      res.vary('Origin')
      res.set({'Access-Control-Allow-Origin':origin,'Access-Control-Allow-Headers':'Content-Type,Authorization','Access-Control-Allow-Methods':'GET,POST,DELETE,OPTIONS'})
      if(!publicPlans)res.set('Access-Control-Allow-Credentials','true')
      if(req.method==='OPTIONS')return res.sendStatus(204)
    }
    res.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'})
    next()
  })
  const pushModule=production&&hosted&&require('./push-deploy')
  const pushDeploy=pushModule&&pushModule.create({resolve:repositoryAccess.resolve,db,master:Buffer.from(loginSecret,'utf8'),save,
    active:p=>p.active&&job(p.active)?.status==='RUNNING'?job(p.active):null,
    ready:p=>{
      if(!p.active||job(p.active)?.status!=='RUNNING'||p.stopping||p.removing||
        ['preparing','waiting-merge','waiting-build'].includes(autoBuild.summary(p)?.state))return false
      try{assertDeployment(p);return true}catch{return false}
    },
    start:(p,session,options,sha)=>startDeployment(p,null,session,options,undefined,sha,undefined,true,true)})
  if(pushDeploy){
    app.post(pushModule.endpoint+'/:id',express.raw({type:'application/json',limit:'2mb',inflate:false}),pushDeploy.receive)
    cloud.removePushDeployment=pushDeploy.remove
  }
  app.use(express.json({limit:'8kb',verify(req,_res,raw){
    if(req.url==='/billing/razorpay/webhook')req.rawPayment=raw
  }}))
  const payment=hosted&&plans.attachWebhook(app,db,save,production,cloud.config.users,cloud)
  function issue(session,req,res){
    const token=secret()
    const startedAt=Date.now()
    const newKey=hash(token).toString('hex')
    sessions.set(newKey,{...session,startedAt,until:startedAt+sessionMs})
    if(adminModule)adminModule.remember(db,session,save)
    const result={account:session.account,privateAccess:session.privateAccess,workflowAccess:session.workflowAccess===true,expiresIn:sessionMs/1000,plan:'free'}
    if(production&&req?.get('Origin')===require('./oauth').frontend){
      const previous=req.headers.cookie?.match(/(?:^|; *)__Host-atlas_session=([a-f0-9]{64})(?:;|$)/)?.[1]
      if(previous){
        const oldKey=hash(previous).toString('hex')
        if(policy.reconnect(db,sessions.get(oldKey),session,oldKey,newKey,startedAt))save()
        sessions.delete(oldKey)
      }
      res.cookie(cookieName,token,{...cookieOptions,maxAge:sessionMs})
      return result
    }
    return {...result,token}
  }
  setInterval(()=>sessions.sweep(Date.now()),60000).unref()
  app.get('/plans',(_req,res)=>res.json(plans.prices()))
  if(hosted)app.get('/status',(_req,res)=>{
    const {runtime,checkedAt}=require('../cloud/reliability').report(db,cloud)
    const incidents=cloud.efficiency?.incidents?.()||[]
    const state=runtime?'Operational':'Degraded'
    res.set('Content-Security-Policy',"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'")
    res.type('html').send(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><meta http-equiv="refresh" content="60"><title>RunAtlas status</title><style>body{font:18px system-ui;background:#050505;color:white;margin:12vh auto;padding:24px;max-width:600px}p{border-top:1px solid #333;padding:20px 0}small{color:#aaa}</style><main><h1>RunAtlas status</h1><p>Control API · Operational</p><p>Deployment runtime · ${state}</p><h2>Readiness history · 24 hours</h2><p>${incidents.length?'Unavailable app samples (latest 12) · '+incidents.map(r=>new Date(r.at).toISOString()).join(' · '):'No unavailable app samples recorded.'}</p><small>Last checked ${checkedAt} · Updates every minute</small></main></html>`)
  })
  app.get('/healthz',(_req,res)=>res.json({ok:true}))
  require('./oauth').attach(app,issue,oauth)
  const clicks=hosted&&require('./one-click').create({cancel:async(p,id)=>{
    const token=await repositoryAccess.permission(p,{actions:'write'})
    await require('./github-app').api('repos/'+p.github.repository+'/actions/runs/'+id+'/cancel',token,{})
  }})
  if(clicks)app.post(require('./one-click').endpoint,clicks.handoff)
  const agentAccess=releases&&require('./mcp').attach(app,{db,sessions,save,releases,startPreview,
    production(p,key,session,command,body){
      if(command==='rollback')return rollback(p,body.deploymentId)
      check(command==='deploy'&&session.workflowAccess,'Unknown command or missing workflow access')
      check(!['preparing','waiting-merge','waiting-build'].includes(autoBuild.summary(p)?.state),'Build already pending')
      return startDeployment(p,key,session,{healthPath:job(p.active)?.options?.healthPath||'/'},undefined,undefined,undefined,true)
    },
    async read(p,session,name,args){
      if(name==='check_environment'){
        const configured=new Set(runtimeEnv.get(p.id+(args.environment==='preview'?':preview':'')).map(v=>v.name))
        const declared=p.github.declaredVariables||[]
        return {declared,missing:declared.filter(n=>!configured.has(n))}
      }
      if(name==='inspect_repository'){
        const source=await repositoryAccess.resolve(session,p.github.repository)
        check(source.repo.id===p.github.repositoryId,'Repository changed')
        const {framework,root,sha,architecture,port,runtime,warning,error}=await require('./discovery').inspect(dir,source.repo,source.session,github.api,p.github.root||'')
        return {framework,root,sha,architecture,port,runtime,warning,unsupported:!!error}
      }
      const j=job(p.active)
      check(j?.status==='RUNNING'&&!p.stopping,'No active deployment')
      const idle=j.staticSite||cloud.parked?.(j.id)
      if(name==='get_metrics')return {deploymentId:j.id,live:idle?null:await cloud.metrics(j.id),history:cloud.efficiency?.history(p.id)}
      check(name==='get_logs'&&!idle&&!logReads.has(j.id),'Logs unavailable')
      logReads.add(j.id)
      try{
        const output=await cloud.logs(j.id)
        check(p.active===j.id&&!p.stopping,'Deployment changed')
        return {deploymentId:j.id,output:insights.redact(output,runtimeEnv.forDeployment(j.id)).slice(-16000)}
      }finally{logReads.delete(j.id)}
    }
  })
  app.post('/login',(req,res)=>{
    if(cloud)return res.sendStatus(404)
    if(!timingSafeEqual(hash(req.body?.password),passwordHash))return res.sendStatus(401)
    res.json(issue({}))
  })
  app.use((req,res,next)=>{
    const bearer=req.get('authorization')?.match(/^Bearer ([a-f0-9]{64})$/)?.[1]
    const cookie=production&&req.headers.cookie?.match(/(?:^|; *)__Host-atlas_session=([a-f0-9]{64})(?:;|$)/)?.[1]
    const webOrigin=req.get('Origin')===require('./oauth').frontend
    const useCookie=cookie&&(webOrigin||!bearer)
    if(useCookie&&!['GET','HEAD'].includes(req.method)&&!webOrigin)return res.sendStatus(403)
    const token=useCookie?cookie:bearer
    if(!token)return res.status(401).json({code:'SESSION_REQUIRED',error:'Sign in to RunAtlas again.'})
    req.key=hash(token).toString('hex')
    req.session=sessions.get(req.key)
    const now=Date.now()
    if(!(req.session?.until>now))return res.status(401).json({code:'SESSION_REQUIRED',error:'Your RunAtlas session expired.'})
    if(useCookie&&webOrigin&&req.path!=='/logout'&&policy.renew(req.session,now,sessionMs)){
      sessions.set(req.key,req.session)
      res.cookie(cookieName,token,{...cookieOptions,maxAge:req.session.until-now})
    }
    if(cloud&&!hosted&&!cloud.config.users.includes(req.session.account?.id))return res.sendStatus(403)
    next()
  })
  if(hosted)require('./notifications').attach(app,db,save)
  if(hosted)plans.attach(app,db,cloud,dir,save,payment)
  const admin=adminModule&&adminModule.attach(app,{db,save,cloud,activeDeployment,payment})
  app.get('/me',(req,res)=>{
    const {account,privateAccess,workflowAccess}=req.session
    const access=hosted?plans.accountPlan(db,'github:'+account?.id):{plan:'free',paidUntil:null,activeLimit:null}
    res.json({account,privateAccess,workflowAccess:workflowAccess===true,githubApp:repositoryAccess.enabled?process.env.GITHUB_APP_SLUG:null,...access,admin:!!admin&&admin.isAdmin(req),importLimit:null})
  })
  app.post('/logout',(req,res)=>{
    sessions.delete(req.key)
    if(production)res.clearCookie(cookieName,cookieOptions)
    res.sendStatus(204)
  })
  if(cloud)app.get('/cloud/capacity',(req,res)=>{
    const scheduler=cloud.scheduler
    const pools=cloud.config.pools.map(p=>{
      const nodes=scheduler.inventory().filter(n=>n.pool===p.id&&n.status==='ready')
      return {provider:p.provider,architecture:p.arch,region:p.region,estimatedNodeUSDHour:p.price,ready:nodes.length,
        availableMilliCPU:nodes.reduce((sum,n)=>sum+Math.max(n.availableCpu,0),0),
        availableMemoryMiB:nodes.reduce((sum,n)=>sum+Math.max(n.availableRam,0),0)}
    })
    res.json({scaling:cloud.config.write,pools})
  })
  const job=id=>db.jobs.find(j=>j.id===id)
  const url=slug=>cloud?'https://'+slug+'.'+cloud.config.base:'http://'+slug+'.localhost'+(edge.address().port===80?'':':'+edge.address().port)
  const project=slug=>db.projects.find(p=>p.slug===slug)
  const pending=j=>!['RUNNING','FAILED','STOPPED'].includes(j.status)
  function change(j,status,release){
    j.status=status
    if(status==='FAILED')j.suggestion=insights.diagnose(j.error,j.failureStage)
    if(['STOPPED','FAILED'].includes(status)&&db.runtimeSnapshots)delete db.runtimeSnapshots[j.id]
    if(hosted&&j.environment!=='preview'){
      const account=db.adminAccounts?.[project(j.slug)?.owner]
      if(account){
        if(status==='QUEUED')account.firstQueue??=Date.now()
        if(status==='RUNNING')account.firstHealthy??=Date.now()
        if(status==='FAILED'&&!account.firstHealthy)account.firstFailure??=j.failureStage||'Unknown stage'
      }
    }
    j.updatedAt=now()
    j.events.push({status,at:j.updatedAt,...(release?{release}:{})})
    save()
    if(feedback&&['BUILDING','FAILED','RUNNING'].includes(status)){
      const current=db.projects.find(p=>p.slug===j.slug)
      if(current?.githubUpdates)void feedback.notify(current,j,status)?.then(save).catch(()=>console.error('GitHub feedback state deferred'))
    }
  }
  let queue=Promise.resolve()
  function enqueue(j,key,backgroundSession){
    queue=queue.then(async()=>{
      const p=project(j.slug)
      const work=path.join(dir,j.id)
      let build,temporarySource,checkHead
      try{
        if(j.promotion){
          const preview=releases.available(p,'preview')
          check(preview?.id===j.promotion,'Preview expired or became unhealthy')
          const reservation=cloud.scheduler.job(preview.id)
          check(reservation?.owner===p.owner&&reservation.status==='running'&&reservation.node,'Preview reservation is unavailable')
          const spec=JSON.parse(reservation.spec)
          check(spec.image===preview.image&&spec.revision===preview.commitSha,'Preview image changed')
          check(await cloud.attempt(j,p,{...spec,requiredNode:reservation.node},s=>change(j,s)),
            'Production health check failed. Your live deployment was kept.')
          if(cloud.verifyCandidate)await cloud.verifyCandidate(j,p)
          plans.activate(db,p)
          releases.publish(p,j)
          delete p.preview
          save()
          await releases.discard(preview)
          return
        }
        if(p.github){
          const session=backgroundSession||sessions.get(key)
          check((backgroundSession?(j.pullNumber?!!p.prPreviews:pushDeploy.status(p).enabled):session?.until>Date.now())&&
            session.account?.id===p.github.userId,'Reconnect GitHub to redeploy')
          if(j.pullNumber)await pullPreviews.verify(p,j)
          const {repo,session:sourceSession,installed}=await repositoryAccess.resolve(session,p.github.repository,p.github.repositoryId,j.oneClick)
          check(repo.id===p.github.repositoryId,'Repository identity changed')
          if(hosted){
            check(repo.owner.id===session.account.id&&(installed||repo.permissions?.admin),'Repository ownership changed')
            const next=await insights.retry(()=>require('./manifest').snapshot(dir,repo,sourceSession,github.api,j.ref,p.github.root))
            if(next.github.portHint&&!j.options.port)j.options.port=next.github.portHint
            if(j.automatic||j.pullNumber)checkHead=async()=>{
              if(j.pullNumber)return pullPreviews.verify(p,j)
              const head=await github.api('repos/'+repo.full_name+'/commits/'+encodeURIComponent(repo.default_branch),sourceSession.access)
              if(head.sha!==j.expectedCommit)throw Object.assign(Error('Superseded by a newer commit.'),{branchMoved:true})
            }
            if(j.expectedCommit&&next.github.sha!==j.expectedCommit){
              fs.rmSync(path.join(dir,'imports',next.source),{recursive:true,force:true})
              const error=Error(j.automatic?'The default branch moved. The latest commit will be checked again.':
                'The default branch moved. Review the latest image and deploy manually.')
              error.branchMoved=true
              throw error
            }
            if(j.environment==='preview'){
              temporarySource=next.source
              j.commitSha=next.github.sha
            }else{
              const prev=p.source
              Object.assign(p,next);save()
              if(/^[a-f0-9-]{36}$/.test(prev))fs.rmSync(path.join(dir,'imports',prev),{recursive:true,force:true})
            }
          }
          j.commitSha??=p.github.sha
          if(p.github.staticSite){
            check(j.oneClick&&cloud.efficiency,'Use one-click static publishing')
            change(j,'BUILDING')
            await insights.publishStatic(repo,sourceSession,j,p.github.root,github.api,cloud.efficiency)
          }else if(j.oneClick){
            build=await clicks.start(j,p,repo,sourceSession,path.join(dir,'imports',temporarySource||p.source),s=>change(j,s),job(p.active),checkHead)
            j.buildImage={arch:build.arch,digest:build.digest}
            cloud.packageAuth.set(j.id,{registryToken:build.registryToken})
          }
        }
        const sourceRoot=p.github?path.join(dir,'imports'):root
        const source=path.join(sourceRoot,temporarySource||p.source)
        if(j.staticSite)change(j,'HEALTH_CHECKING')
        else if(cloud)await cloud.deploy(j,p,source,work,s=>change(j,s))
        else await require('./worker').deployInWorker(j,s=>change(j,s),source,work)
        if(releases&&cloud.verifyCandidate)await cloud.verifyCandidate(j,p)
        if(checkHead)await checkHead()
        if(releases&&cloud.healthyDeployment)check(cloud.healthyDeployment(j.id),'Candidate lost readiness before release')
        if(j.environment==='preview'){releases.addPreview(p,j);return}
        if(hosted)plans.activate(db,p)
        if(releases){releases.publish(p,j);return}
        const old=job(p.active)
        p.active=j.id
        j.url=url(j.slug)
        change(j,'RUNNING')
        if(old){
          try{await provider.remove(old.id);change(old,'STOPPED')}
          catch{old.cleanupRequired=true;save()}
        }
      }catch(e){
        j.failureStage=e.reason||j.status
        j.error=e.code?'Cannot prepare local source or build workspace':e.message
        j.retryable=true
        try{await provider.remove(j.id)}catch{j.cleanupRequired=true}
        change(j,'FAILED')
        if(j.automatic&&e.branchMoved)pushDeploy.retry(p,j.expectedCommit)
      }finally{
        cloud?.packageAuth?.delete(j.id)
        if(build)await build.finish()
        if(temporarySource)fs.rmSync(path.join(dir,'imports',temporarySource),{recursive:true,force:true})
        fs.rmSync(path.join(work,'context'),{recursive:true,force:true})
      }
    }).catch(()=>console.error('Local deployment storage error'))
  }
  for(const p of db.projects)delete p.stopping
  for(const j of db.jobs.filter(pending)){
    if(cloud){
      cloud.scheduler.stop(j.id)
      j.failureStage=j.status;j.error=j.automatic?'Control restarted. Automatic redeploy will retry.':'Control restarted. Sign in and retry.'
      j.retryable=true;change(j,'FAILED')
      if(j.automatic)pushDeploy?.retry(project(j.slug),j.expectedCommit)
    }else if(j.status==='QUEUED')enqueue(j)
    else {j.failureStage=j.status;j.error='Worker interrupted';j.retryable=true;j.cleanupRequired=true;change(j,'FAILED')}
  }
  function deploymentOptions(body={}){
    const {healthPath='/',port,architecture,packageToken}=body
    check(!architecture||['amd64','arm64'].includes(architecture),'Invalid architecture')
    check(port==null||(Number.isInteger(port)&&port>0&&port<65536),'Invalid container port')
    check(typeof healthPath==='string'&&/^\/[a-zA-Z0-9_./-]{0,150}$/.test(healthPath),'Invalid healthPath')
    check(!packageToken||(hosted&&typeof packageToken==='string'&&/^ghp_[a-zA-Z0-9]{30,100}$/.test(packageToken)),'Use a classic read:packages token')
    return {options:{healthPath,port,architecture},packageToken}
  }
  function assertDeployment(p){
    const {slug}=p
    check(db.projects.includes(p)&&!db.jobs.some(j=>j.slug===slug&&pending(j)),'A deployment is already in progress')
    if(hosted){
      check(!p.stopping,'Stop in progress')
      plans.assertSlot(db,p)
      check(db.jobs.filter(pending).length<5,'Deployment queue full')
      check(db.jobs.filter(j=>j.slug===slug&&Date.parse(j.createdAt)>Date.now()-3600000).length<12,'Hourly deployment limit reached')
    }
  }
  function startDeployment(p,key,session,options,packageToken,expectedCommit,watch,oneClick=false,automatic=false,previewRef,agentRequest,pullNumber){
    assertDeployment(p)
    if(hosted&&oneClick)check(session.workflowAccess,'Reconnect GitHub to grant workflow access')
    const j={id:randomUUID(),slug:p.slug,createdAt:now(),options,expectedCommit,oneClick,events:[]}
    if(cloud?.config.publicEgress&&p.publicEgress&&previewRef===undefined)j.publicEgress=true
    if(pullNumber)j.pullNumber=pullNumber
    if(automatic)j.automatic=true
    if(previewRef!==undefined){j.ref=previewRef||undefined;j.environment='preview'}
    if(agentRequest)j.agentRequest=agentRequest
    if(packageToken)cloud.packageAuth.set(j.id,Buffer.from(session.account.login+':'+packageToken).toString('base64'))
    if(watch)Object.assign(watch,{state:'queued',jobId:j.id})
    if(runtimeEnv)runtimeEnv.capture(j.id,j.environment==='preview'?p.id+':preview':p.id)
    db.jobs.push(j);change(j,'QUEUED');enqueue(j,key,(automatic||pullNumber)?session:undefined)
    return j
  }
  const autoBuild=hosted&&require('./auto-build').createAutoBuild({db,dir,sessions,save,startDeployment})
  const pullPreviews=releases&&repositoryAccess.enabled&&require('./pr-previews').create({
    db,resolve:repositoryAccess.resolve,read:github.api,save,discard:releases.discard,
    ready:p=>{
      if(!job(p.active)?.serving||['preparing','waiting-merge','waiting-build'].includes(autoBuild.summary(p)?.state))return false
      try{assertDeployment(p);return true}catch{return false}
    },
    start:(p,session,pr)=>startDeployment(p,null,session,{healthPath:job(p.active)?.options?.healthPath||'/'},
      undefined,pr.head.sha,undefined,true,false,pr.head.sha,undefined,pr.number)
  })
  if(pullPreviews)setInterval(()=>pullPreviews.tick().catch(()=>console.error('PR check deferred')),90000).unref()
  if(pushDeploy)setInterval(()=>pushDeploy.tick().catch(()=>console.error('Automatic deployment reconciliation failed')),5000).unref()
  if(releases)setInterval(()=>releases.sweep().catch(()=>console.error('Release cleanup failed')),15000).unref()
  const visible=(req,p)=>p && (p.github ? p.github.userId===req.session.account?.id : !req.session.account)
  app.use('/github',(req,res,next)=>req.session.account?next():res.sendStatus(401))
  app.get('/github/app/status',async(req,res)=>{
    const meta=await github.authorize(req.session,req.query.repository)
    check(meta.permissions?.admin,'Repository administrator required for setup')
    const result=await require('./github-app').inspect(meta.full_name)
    check(result.repositoryId===meta.id,'Repository changed')
    res.json(result)
  })
  app.get('/github/repos',async(req,res)=>res.json(await repositoryAccess.list(req.session,Number(req.query.page||1))))
  if(hosted)app.post('/github/inspect',async(req,res)=>{
    const {repo,session,installed}=await repositoryAccess.resolve(req.session,req.body?.repository)
    check(repo.owner.id===req.session.account.id&&(installed||repo.permissions?.admin),'Import your own GitHub repository')
    res.json(await require('./discovery').inspect(dir,repo,session,github.api,req.body.root))
  })
  app.post('/github/import',async(req,res)=>{
    const {slug,repository,ref,prepareBuild}=req.body||{}
    const root=require('./discovery').rootDir(req.body?.root)
    check(!root||hosted&&prepareBuild!==true,'Use one-click builds for service folders')
    const buildNow=hosted&&prepareBuild==='one-click'
    const buildOptions=hosted&&prepareBuild===true?deploymentOptions(req.body):null
    check(validSlug(slug)&&(!cloud||slug!=='edge'),'Invalid or reserved slug')
    if(project(slug))return res.sendStatus(409)
    let meta,sourceSession=req.session,installed
    if(cloud?.config.published){
      ;({repo:meta,session:sourceSession,installed}=await repositoryAccess.resolve(req.session,repository))
      check(meta.owner.id===req.session.account.id&&(installed||meta.permissions?.admin),'Import your own GitHub repository')
      check(!ref||ref===meta.default_branch,'Select the default branch for Actions builds')
    }
    if(cloud?.config.published)require('../cloud/published').registryFor(repository,cloud.config.registry)
    const imported=hosted?await require('./manifest').snapshot(dir,meta,sourceSession,github.api,undefined,root):await github.importRepo(dir,req.session,repository,ref)
    if(hosted&&req.body.sha&&req.body.sha!==imported.github.sha){
      fs.rmSync(path.join(dir,'imports',imported.source),{recursive:true,force:true})
      return res.status(409).json({error:'The branch changed. Inspect the repository again.'})
    }
    if(project(slug)||hosted&&db.projects.some(v=>v.github.repositoryId===meta.id&&v.github.userId===req.session.account.id&&(v.github.root||'')===root)){
      fs.rmSync(path.join(dir,'imports',imported.source),{recursive:true,force:true})
      return res.sendStatus(409)
    }
    const p={id:randomUUID(),owner:'github:'+req.session.account.id,slug,...imported,createdAt:now()}
    if(hosted){
      p.trafficGuard=true
      p.idleSleep=req.body.idleSleep===true&&!p.github.staticSite
    }
    const account=db.adminAccounts?.[p.owner]
    if(account)account.firstImport??=Date.now()
    db.projects.push(p);save()
    let build
    if(buildNow){
      try{startDeployment(p,req.key,req.session,deploymentOptions(req.body).options,undefined,undefined,undefined,true)}
      catch(error){return res.status(201).json({...p,deployError:error.message})}
    }else if(buildOptions){
      try{build=await autoBuild.prepare(p,req.session,req.key,buildOptions.options,buildOptions.packageToken)}
      catch(error){build={state:'failed',error:error.message}}
    }
    res.status(201).json({...p,build})
  })
  function activeDeployment(p) {
    const current=job(p.active)
    if(current?.status!=='RUNNING'||!current.url||p.removing||p.stopping)return null
    const domain=hosted&&require('../cloud/domains').primary(db,p.id)
    return {
      id:current.id,url:domain?'https://'+domain.hostname:current.url,sleeping:cloud?.parked?.(current.id),framework:current.plan?.framework,architecture:current.plan?.architecture,
      serving:cloud?.route?!!cloud.route(db,p.slug+'.'+cloud.config.base):true
    }
  }
  app.get('/projects',(req,res)=>{
    const latest=new Map()
    for(const j of db.jobs)latest.set(j.slug,{status:j.status,createdAt:j.createdAt,restored:j.restored||undefined})
    res.json(db.projects.filter(p=>visible(req,p)).map(p=>({
      ...p,deployment:activeDeployment(p),latestDeployment:latest.get(p.slug)||null,
      ...(hosted?{term:plans.status(db,p),build:autoBuild.summary(p)}:{})
    })))
  })
  app.post('/projects',(req,res)=>{
    if(req.session.account)return res.sendStatus(403)
    const {slug,source}=req.body||{}
    check(validSlug(slug)&&validSlug(source),'Invalid slug or source')
    check(fs.readdirSync(root,{withFileTypes:true}).some(d=>d.isDirectory()&&d.name===source),'Source must be an approved local directory')
    if(project(slug))return res.sendStatus(409)
    const p={id:randomUUID(),owner:'local',source,slug,createdAt:now()}
    db.projects.push(p);save();res.status(201).json(p)
  })
  app.use('/projects/:slug',(req,res,next)=>{
    req.project=project(req.params.slug)
    if(!visible(req,req.project))return res.sendStatus(404)
    next()
  })
  if(hosted&&cloud.efficiency){
    const settings=p=>({idleSleep:!!p.idleSleep,trafficGuard:!!p.trafficGuard,githubUpdates:!!p.githubUpdates,
      feedbackError:p.feedbackError,sleeping:!!p.active&&cloud.parked(p.active),staticSite:!!p.github.staticSite})
    app.get('/projects/:slug/insights',(req,res)=>{
      const p=req.project
      const names=new Set(runtimeEnv.get(p.id).map(v=>v.name))
      const jobs=db.jobs.filter(j=>j.slug===p.slug)
      const times=jobs.map(j=>Date.parse(j.events?.find(e=>e.status==='RUNNING')?.at)-Date.parse(j.createdAt)).filter(n=>n>0)
      res.json({...settings(p),activity:(p.activity||[]).slice(-15).reverse(),history:cloud.efficiency.history(p.id),missing:(p.github.declaredVariables||[]).filter(name=>!names.has(name)),
        durations:times.slice(-8),recoveries:jobs.filter(j=>j.restored).length})
    })
    app.post('/projects/:slug/efficiency',async(req,res)=>{
      const p=req.project
      const option=req.body?.option
      check(!p.removing&&!p.stopping,'Project is busy')
      if(option==='sleep'){
        check(p.idleSleep&&p.active&&!p.preview&&!p.rollback&&!cloud.inFlight?.has(p.active)&&
          !db.jobs.some(j=>j.slug===p.slug&&pending(j)),'Enable idle sleep and wait for current releases to finish')
        cloud.efficiency.park(p.active)
      }else{
        check(['idleSleep','trafficGuard','githubUpdates'].includes(option)&&typeof req.body.enabled==='boolean','Invalid setting')
        check(option!=='idleSleep'||!p.github.staticSite,'Static sites are always available')
        if(option==='idleSleep'&&!req.body.enabled&&p.active&&cloud.parked(p.active))check(await cloud.efficiency.wake(p.active),'No capacity to wake')
        check(db.projects.includes(p)&&!p.removing,'Project removed')
        p[option]=req.body.enabled
        save()
      }
      p.activity=[...(p.activity||[]).slice(-49),{at:Date.now(),action:option,enabled:req.body.enabled===true}]
      save()
      res.json(settings(p))
    })
  }
  if(pullPreviews){
    const path='/projects/:slug/pr-previews'
    app.get(path,(req,res)=>res.json(pullPreviews.status(req.project)))
    app.post(path,async(req,res)=>{
      check(req.session.workflowAccess,'Sign in with the GitHub App')
      res.json(await pullPreviews.configure(req.project,req.body?.enabled))
    })
  }
  function rollback(p,deploymentId){
      check(!p.stopping&&!db.jobs.some(j=>j.slug===p.slug&&pending(j)),'Wait for the current deployment')
      plans.assertSlot(db,p)
      const previous=releases.available(p,'rollback')
      if(!previous&&p.active===deploymentId)return job(p.active)
      check(previous&&deploymentId===previous.id,'Rollback target changed or expired')
      check(!previous.publicEgress||(cloud.config.publicEgress&&p.publicEgress),'Enable outbound access before restoring this release')
      releases.publish(p,previous,{retainPrevious:false})
      return previous
  }
  if(releases){
    const route='/projects/:slug/releases'
    app.get(route,(req,res)=>res.json(releases.status(req.project)))
    app.post(route+'/preview',(req,res)=>{
      res.status(202).json(startPreview(req.project,req.key,req.session,req.body))
    })
    app.get(route+'/agent-access',(req,res)=>res.json(agentAccess.status(req.project)))
    app.post(route+'/agent-access',agentAccess.issue)
    app.delete(route+'/agent-access',agentAccess.revoke)
    app.post(route+'/open',(req,res)=>res.json(releases.issue(req.project,req.key)))
    app.post(route+'/promote',async(req,res)=>{
      const p=req.project
      assertDeployment(p)
      const preview=releases.available(p,'preview')
      check(preview&&req.body?.deploymentId===preview.id,'Preview changed. Refresh and select the deployment again.')
      const publicEgress=!!(cloud.config.publicEgress&&p.publicEgress)
      if(preview.staticSite||!runtimeEnv.forDeployment(preview.id).length&&runtimeEnv.get(p.id).length===0&&!publicEgress){
        if(cloud.verifyCandidate){
          const active=p.active
          await cloud.verifyCandidate(preview,p)
          assertDeployment(p)
          check(p.active===active&&releases.available(p,'preview')===preview&&
            (preview.staticSite||!runtimeEnv.forDeployment(preview.id).length&&!runtimeEnv.get(p.id).length&&
            !(cloud.config.publicEgress&&p.publicEgress)),'Project changed. Refresh before promoting.')
        }
        plans.activate(db,p)
        releases.publish(p,preview)
        return res.json(preview)
      }
      const j={id:randomUUID(),slug:p.slug,createdAt:now(),options:preview.options,commitSha:preview.commitSha,
        plan:{...preview.plan},image:preview.image,promotion:preview.id,environment:'production',events:[]}
      if(publicEgress)j.publicEgress=true
      runtimeEnv.capture(j.id,p.id)
      db.jobs.push(j);change(j,'QUEUED');enqueue(j)
      res.status(202).json(j)
    })
    app.post(route+'/rollback',(req,res)=>res.json(rollback(req.project,req.body?.deploymentId)))
    app.post(route+'/terminal',agentAccess.pair)
    app.delete(route+'/terminal',agentAccess.pair)
    app.delete(route+'/preview',async(req,res)=>{
      const p=req.project
      check(!db.jobs.some(j=>j.slug===p.slug&&pending(j)),'Wait for the current deployment')
      const draft=job(p.preview)
      check(draft&&req.body?.deploymentId===draft.id,'Preview changed or expired')
      delete p.preview
      save()
      await releases.discard(draft)
      res.sendStatus(204)
    })
  }
  function startPreview(p,key,session,body={},agentRequest){
    const ref=body.ref??''
    check(typeof ref==='string'&&(!ref||/^[a-z0-9_][a-z0-9_.\/-]{0,179}$/i.test(ref)&&!ref.includes('..')&&
      !ref.startsWith('runatlas/')),'Use a GitHub branch name')
    check(!['preparing','waiting-merge','waiting-build'].includes(autoBuild.summary(p)?.state),'Cancel the pending PR build first')
    const {options}=deploymentOptions(body)
    return startDeployment(p,key,session,options,undefined,undefined,undefined,true,false,ref,agentRequest)
  }
  if(admin)app.use('/admin/projects/:slug',(req,res,next)=>{
    req.project=project(req.params.slug)
    if(!req.project)return res.sendStatus(404)
    next()
  })
  if(admin)app.post('/admin/projects/:slug/metadata',(req,res)=>{
    const {displayName}=req.body||{}
    check(typeof displayName==='string'&&displayName.length<=80&&!/[\x00-\x1f]/.test(displayName),'Use a display name of up to 80 characters')
    check(!req.project.removing,'Project cleanup is in progress')
    if(displayName.trim())req.project.displayName=displayName.trim()
    else delete req.project.displayName
    admin.audit(req,'Update project display name',req.project.slug)
    res.sendStatus(204)
  })
  const projectRoutes=suffix=>admin?['/projects/:slug'+suffix,'/admin/projects/:slug'+suffix]:'/projects/:slug'+suffix
  if(pushDeploy){
    const endpoint='/projects/:slug/auto-deploy'
    app.get(endpoint,(req,res)=>res.json(pushDeploy.status(req.project)))
    app.post(endpoint,async(req,res)=>{
      check(typeof req.body?.enabled==='boolean','Set enabled to true or false')
      res.json(await pushDeploy.configure(req.project,req.session,req.body.enabled))
    })
  }
  if(hosted){
    const envPath=['/projects/:slug/environment','/projects/:slug/preview-environment']
    const previewEnv=req=>req.path.toLowerCase().split('/').includes('preview-environment')
    const envId=req=>req.project.id+(previewEnv(req)?':preview':'')
    const envStatus=req=>{
      const project=req.project
      const saved=runtimeEnv.get(envId(req))
      const target=previewEnv(req)?project.preview:project.active
      const active=runtimeEnv.forDeployment(target)
      const byName=entries=>entries.map(({name})=>name).sort()
      const activeByName=new Map(active.map(({name,value})=>[name,value]))
      return {names:byName(saved),activeNames:byName(active),declared:project.github?.declaredVariables,
        needsRedeploy:!!target&&(active.length!==saved.length||saved.some(({name,value})=>activeByName.get(name)!==value))}
    }
    app.get(envPath,(req,res)=>res.json(envStatus(req)))
    const networkPath='/projects/:slug/network'
    const networkStatus=p=>({
      available:!!cloud.config.publicEgress,
      enabled:!!(cloud.config.publicEgress&&p.publicEgress),
      active:!!job(p.active)?.publicEgress
    })
    app.get(networkPath,(req,res)=>res.json(networkStatus(req.project)))
    app.post(networkPath,(req,res)=>{
      const p=req.project
      check(cloud.config.publicEgress&&!p.removing,'Outbound networking is unavailable')
      check(typeof req.body?.enabled==='boolean','Choose whether to enable outbound networking')
      if(req.body.enabled)p.publicEgress=true
      else delete p.publicEgress
      save()
      res.json(networkStatus(p))
    })
    app.post(envPath,(req,res)=>{
      const id=envId(req)
      const {name,value}=req.body||{}
      check(!req.project.removing,'Project cleanup is in progress')
      runtimeEnv.set(id,[...runtimeEnv.get(id).filter(item=>item.name!==name),{name,value}])
      save();res.json(envStatus(req))
    })
    app.delete(envPath,(req,res)=>{
      const id=envId(req)
      check(!req.project.removing,'Project cleanup is in progress')
      runtimeEnv.set(id,runtimeEnv.get(id).filter(item=>item.name!==req.body?.name))
      save();res.json(envStatus(req))
    })
    app.get('/projects/:slug/analytics',(req,res)=>res.json({pages:cloud.analytics?.read(req.project.id)||[]}))
  }
  if(hosted)app.post('/projects/:slug/build-pr',async(req,res)=>{
    check(!req.project.github.root,'Use one-click builds for service folders')
    check(req.body?.confirm===req.project.github.repository,'Confirm the repository')
    const {options,packageToken}=deploymentOptions(req.body)
    const result=await autoBuild.prepare(req.project,req.session,req.key,options,packageToken)
    res.status(201).json(result)
  })
  if(hosted)app.get('/projects/:slug/build-status',(req,res)=>res.json(autoBuild.summary(req.project)))
  if(hosted)app.post('/projects/:slug/build-cancel',(req,res)=>res.json(autoBuild.cancel(req.project)))
  if(hosted)app.delete(projectRoutes(''),async(req,res)=>{
    const p=req.project
    check(req.body?.confirm===p.slug,'Confirm the project slug')
    await plans.removeProject(db,cloud,dir,save,p)
    admin?.audit?.(req,'Remove project',p.slug)
    res.sendStatus(204)
  })
  if(hosted)app.get('/projects/:slug/metrics',async(req,res)=>{
    const p=req.project,j=job(p.active)
    if(!j||j.status!=='RUNNING'||p.removing||p.stopping)return res.sendStatus(404)
    try{
      const sample=await cloud.metrics(j.id)
      if(p.active!==j.id||p.removing||p.stopping)return res.sendStatus(404)
      res.json({...sample,deploymentId:j.id})
    }catch{return res.status(503).json({error:'Resource readings unavailable. Retrying.'})}
  })
  if(hosted)app.get('/projects/:slug/logs',async(req,res)=>{
    const p=req.project,j=job(p.active)
    if(!j||j.status!=='RUNNING'||p.removing||p.stopping)return res.sendStatus(404)
    if(j.staticSite||cloud.parked?.(j.id))return res.json({output:j.staticSite?'Static site · see traffic history in Overview.':'Sleeping · open your live URL to wake the app.'})
    if(logReads.has(j.id))return res.sendStatus(429)
    logReads.add(j.id)
    try{
      if(req.query.stream==='1'){
        res.set({'Content-Type':'text/event-stream','Cache-Control':'no-store','X-Accel-Buffering':'no'})
        res.flushHeaders()
        let last
        for(let i=0;i<12&&!res.destroyed;i++){
          if(!sessions.get(req.key)||req.session.until<=Date.now()||p.active!==j.id||p.removing||p.stopping)break
          const output=await cloud.logs(j.id)
          if(!sessions.get(req.key)||p.active!==j.id||p.removing||p.stopping||res.destroyed||j.status!=='RUNNING')break
          const next=insights.redact(output,runtimeEnv.forDeployment(j.id))
          if(!res.write(next===last?': alive\n\n':'data: '+JSON.stringify(next)+'\n\n'))break
          last=next
          await new Promise(resolve=>setTimeout(resolve,3000))
        }
        return res.end()
      }
      const output=await cloud.logs(j.id)
      if(p.active!==j.id||p.removing||p.stopping)return res.sendStatus(404)
      res.json({output:insights.redact(output,runtimeEnv.forDeployment(j.id))})
    }catch(error){if(res.headersSent)return res.end();throw error}
    finally{logReads.delete(j.id)}
  })
  app.post('/projects/:slug/deployments',(req,res)=>{
    check(!req.project.github?.root||req.body?.oneClick===true,'Use one-click builds for service folders')
    if(db.jobs.some(j=>j.slug===req.project.slug&&pending(j)))return res.sendStatus(409)
    const watch=hosted&&autoBuild.summary(req.project)
    check(!watch||!['preparing','waiting-merge','waiting-build'].includes(watch.state),'Cancel the pending automatic deploy before deploying manually')
    const {options,packageToken}=deploymentOptions(req.body||{})
    res.status(202).json(startDeployment(req.project,req.key,req.session,options,packageToken,undefined,undefined,hosted&&req.body?.oneClick===true))
  })
  app.get('/projects/:slug/deployments',(req,res)=>{
    const active=activeDeployment(req.project)
    res.json(db.jobs.filter(j=>j.slug===req.project.slug).map(j=>j.id===active?.id
      ? {...j,url:active.url,active:true,serving:active.serving}
      : {...j,active:false}))
  })
  app.get('/deployments/:id',(req,res)=>{
    const j=job(req.params.id)
    if(!j||!visible(req,project(j.slug)))return res.sendStatus(404)
    res.json(j)
  })
  app.post(projectRoutes('/stop'),async(req,res)=>{
    const p=req.project,j=job(p.active)
    if(!j||p.removing||db.jobs.some(x=>x.slug===p.slug&&pending(x)))return res.sendStatus(409)
    p.stopping=true
    try{
      await provider.remove(j.id)
      if(releases){
        const alternates=[job(p.preview),job(p.rollback)]
        delete p.preview;delete p.rollback
        save()
        for(const alternate of alternates)await releases.discard(alternate)
      }
    }finally{delete p.stopping}
    if(p.active===j.id)delete p.active
    change(j,'STOPPED')
    admin?.audit?.(req,'Stop project',p.slug)
    res.json(j)
  })
  const dnsStatus=require('../cloud/domains').monitor()
  if(hosted)app.get('/projects/:slug/domains/:id/status',async(req,res)=>{
    const d=db.domains.find(x=>x.projectId===req.project.id&&x.id===req.params.id)
    if(!d)return res.sendStatus(404)
    res.json(await dnsStatus(cloud.config.base,d))
  })
  app.get('/projects/:slug/domains',(req,res)=>res.json(db.domains.filter(d=>d.projectId===req.project.id)))
  function customHostname(value){
    const hostname=normalize(value)
    if(cloud){
      const base=cloud.config.base
      check(!/^(?:.+\.)?runatlas\.tech$/.test(hostname)&&hostname!==base&&!hostname.endsWith('.'+base),'Reserved hostname')
    }
    return hostname
  }
  if(admin)app.post('/admin/projects/:slug/domains/:id/hostname',(req,res)=>{
    const p=req.project
    const d=db.domains.find(item=>item.projectId===p.id&&item.id===req.params.id)
    if(!d)return res.sendStatus(404)
    check(!p.removing&&['pending','failed'].includes(d.status)&&!d.verifiedAt,'Only unverified domains can be edited')
    const hostname=customHostname(req.body?.hostname)
    if(db.domains.some(item=>item!==d&&item.hostname===hostname))return res.sendStatus(409)
    if(hostname!==d.hostname){
      Object.assign(d,{hostname,status:'pending',verificationToken:secret(),verifiedAt:null,tlsStatus:'disabled',createdAt:now()})
      d.instructions=require('../cloud/domains').instructions(cloud.config.base,d)
      admin.audit(req,'Update unverified domain',p.slug+' / '+hostname)
    }
    res.sendStatus(204)
  })
  app.post(projectRoutes('/domains'),(req,res)=>{
    check(!req.project.removing,'Project cleanup is in progress')
    const hostname=customHostname(req.body?.hostname)
    if(cloud){
      const cutoff=Date.now()-86400000
      db.domains=db.domains.filter(d=>d.status==='active'||Date.parse(d.createdAt)>cutoff)
    }
    check(!hosted||db.domains.filter(d=>d.projectId===req.project.id).length<5,'Domain limit reached')
    if(db.domains.some(d=>d.hostname===hostname))return res.sendStatus(409)
    const d={id:randomUUID(),projectId:req.project.id,hostname,status:'pending',verificationToken:secret(),verificationMethod:'mock',verifiedAt:null,tlsStatus:'disabled',createdAt:now(),simulated:true}
    if(cloud){
      d.verificationMethod='dns-txt';d.simulated=false
      d.instructions=require('../cloud/domains').instructions(cloud.config.base,d)
    }
    db.domains.push(d);save()
    admin?.audit?.(req,'Add domain',req.project.slug+' / '+hostname)
    res.status(201).json(d)
  })
  app.post(projectRoutes('/domains/:id/verify'),async(req,res)=>{
    const d=db.domains.find(x=>x.projectId===req.project.id&&x.id===req.params.id)
    if(!d)return res.sendStatus(404)
    if(cloud){
      const hostname=d.hostname,token=d.verificationToken
      const ok=await require('../cloud/domains').verify(cloud.config.base,d).catch(()=>false)
      if(req.project.removing||!db.domains.includes(d)||d.hostname!==hostname||d.verificationToken!==token)return res.sendStatus(409)
      if(!ok){d.status='failed';d.tlsStatus='disabled';save();return res.status(409).json({error:'DNS ownership or edge destination not verified'})}
      d.verifiedAt=now();d.status='active';d.tlsStatus='pending';save()
      admin?.audit?.(req,'Verify domain',req.project.slug+' / '+d.hostname)
      return res.json(d)
    }
    if(!match(req.body?.token,d.verificationToken)){if(!d.verifiedAt)d.status='failed';save();return res.sendStatus(403)}
    d.verifiedAt=now();d.status='verified';save();res.json(d)
  })
  app.post('/projects/:slug/domains/:id/simulate-activation',(req,res)=>{
    if(cloud)return res.sendStatus(404)
    const d=db.domains.find(x=>x.projectId===req.project.id&&x.id===req.params.id)
    if(!d?.verifiedAt || d.verificationMethod!=='mock')return res.sendStatus(409)
    d.status='active';save();res.json(d)
  })
  app.delete(projectRoutes('/domains/:id'),(req,res)=>{
    const record=db.domains.find(d=>d.projectId===req.project.id&&d.id===req.params.id)
    db.domains=db.domains.filter(d=>d.projectId!==req.project.id||d.id!==req.params.id)
    save()
    if(record)admin?.audit?.(req,'Remove domain',req.project.slug+' / '+record.hostname)
    res.sendStatus(204)
  })
  app.use((e,req,res,next)=>e.githubUnauthorized?
    res.status(403).json({code:'GITHUB_RECONNECT',error:'GitHub access expired. Reconnect GitHub in Repositories. Your RunAtlas session is still active.'}):
    res.status(400).json({error:e.code||e.type?'Invalid request or unavailable resource':e.message}))
  if(cloud)cloud.start(db)
  const edge=http.createServer(async(req,res)=>{
    if(cloud)return cloud.edge(db,req,res)
    const slug=req.headers.host?.match(/^([a-z0-9-]+)\.localhost(?::\d+)?$/)?.[1]
    const j=job(project(slug)?.active)
    if(j?.status!=='RUNNING'||!req.url.startsWith('/')){res.writeHead(404);return res.end()}
    try {
      if(!await provider.running(j))throw Error()
    }catch{res.writeHead(503);return res.end()}
    const upstream=http.request({hostname:loopback,port:j.hostPort,path:req.url,method:req.method,headers:req.headers,timeout:30000},r=>{
      res.writeHead(r.statusCode,r.headers);r.pipe(res)
    })
    upstream.on('timeout',()=>upstream.destroy())
    upstream.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end()})
    req.pipe(upstream)
  })
  return {app,edge,idle:()=>queue}
}
module.exports={create}
if(require.main===module){
  const edgePort=Number(process.env.ATLAS_EDGE_PORT||80)
  check(Number.isInteger(edgePort)&&edgePort>0&&edgePort<65536&&edgePort!==5001,'Invalid routing port')
  const {app,edge}=create({dir:path.resolve(__dirname,'../.atlas'),root:path.resolve(process.env.ATLAS_SOURCES||path.join(__dirname,'../samples')),edgePort})
  let port=edgePort
  edge.on('error',error=>{
    if(port===80 && !process.env.ATLAS_EDGE_PORT && ['EACCES','EADDRINUSE'].includes(error.code)){
      port=8088
      console.warn('Loopback port 80 unavailable, using 8088')
      return edge.listen(port,loopback)
    }
    console.error('Router cannot bind loopback port',port,error.code)
    process.exitCode=1
  })
  edge.once('listening',()=>{
    app.listen(5001,loopback,()=>console.log('Atlas local API on 127.0.0.1:5001, router on',port))
      .on('error',error=>{
        console.error('API cannot bind loopback port 5001',error.code)
        edge.close()
        process.exitCode=1
      })
  })
  edge.listen(port,loopback)
}
