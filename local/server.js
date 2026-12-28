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
const hostedImportLimit=5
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
  const browserSessionMax=30*86400000
  const sessions=require('./sessions').sessionStore(dir,Buffer.from(loginSecret,'utf8'),production)
  const state=path.join(dir,'state.json')
  const db=cloud?cloud.read():fs.existsSync(state)?JSON.parse(fs.readFileSync(state)):{projects:[],jobs:[],domains:[]}
  const save=()=>{
    if(cloud)return cloud.save(db)
    fs.writeFileSync(state+'.tmp',JSON.stringify(db),{mode:0o600})
    fs.renameSync(state+'.tmp',state)
  }
  const hosted=cloud?.config.publicLaunch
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
      const key=addr+(req.method==='GET'?'read':'write')
      const count=(limits.get(key)||0)+1
      if(count>(req.method==='GET'?300:24)||limits.size>20000)return res.sendStatus(429)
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
  },express.json({limit:'8kb',verify(req,_res,raw){
    if(req.url==='/billing/razorpay/webhook')req.rawPayment=raw
  }}))
  const payment=hosted&&plans.attachWebhook(app,db,save,production,cloud.config.users)
  function issue(session,req,res){
    const token=secret()
    const startedAt=Date.now()
    sessions.set(hash(token).toString('hex'),{...session,startedAt,until:startedAt+sessionMs})
    const result={account:session.account,privateAccess:session.privateAccess,workflowAccess:session.workflowAccess===true,expiresIn:sessionMs/1000,plan:'free'}
    if(production&&req?.get('Origin')===require('./oauth').frontend){
      const previous=req.headers.cookie?.match(/(?:^|; *)__Host-atlas_session=([a-f0-9]{64})(?:;|$)/)?.[1]
      if(previous)sessions.delete(hash(previous).toString('hex'))
      res.cookie(cookieName,token,{...cookieOptions,maxAge:sessionMs})
      return result
    }
    return {...result,token}
  }
  setInterval(()=>sessions.sweep(Date.now()),60000).unref()
  app.get('/plans',(_req,res)=>res.json(plans.prices()))
  app.get('/healthz',(_req,res)=>res.json({ok:true}))
  require('./oauth').attach(app,issue,oauth)
  const clicks=hosted&&require('./one-click').create()
  if(clicks)app.post(require('./one-click').endpoint,clicks.handoff)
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
    if(useCookie&&webOrigin&&req.path!=='/logout'&&req.session.until-now<sessionMs-86400000){
      req.session.startedAt??=req.session.until-sessionMs
      const until=Math.min(now+sessionMs,req.session.startedAt+browserSessionMax)
      if(until>req.session.until){
        req.session.until=until
        sessions.set(req.key,req.session)
        res.cookie(cookieName,token,{...cookieOptions,maxAge:until-now})
      }
    }
    if(cloud&&!hosted&&!cloud.config.users.includes(req.session.account?.id))return res.sendStatus(403)
    next()
  })
  if(hosted)plans.attach(app,db,cloud,dir,save,payment)
  app.get('/me',(req,res)=>{
    const {account,privateAccess,workflowAccess}=req.session
    const access=hosted?plans.accountPlan(db,'github:'+account?.id):{plan:'free',paidUntil:null,activeLimit:null}
    res.json({account,privateAccess,workflowAccess:workflowAccess===true,...access,importLimit:hosted?hostedImportLimit:null})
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
  const change=(j,status)=>{
    j.status=status
    if(['STOPPED','FAILED'].includes(status)&&db.runtimeSnapshots)delete db.runtimeSnapshots[j.id]
    j.updatedAt=now()
    j.events.push({status,at:j.updatedAt})
    save()
  }
  let queue=Promise.resolve()
  function enqueue(j,key){
    queue=queue.then(async()=>{
      const p=project(j.slug)
      const work=path.join(dir,j.id)
      let build
      try{
        if(p.github){
          const session=sessions.get(key)
          check(session?.until>Date.now() && session.account?.id===p.github.userId,'Sign in again to redeploy')
          const repo=await github.authorize(session,p.github.repository)
          check(repo.id===p.github.repositoryId,'Repository identity changed')
          if(hosted){
            check(repo.owner.id===session.account.id&&repo.permissions.admin,'Repository ownership changed')
            const next=await require('./manifest').snapshot(dir,repo,session,github.api)
            if(j.expectedCommit&&next.github.sha!==j.expectedCommit){
              fs.rmSync(path.join(dir,'imports',next.source),{recursive:true,force:true})
              throw Error('The default branch moved. Review the latest image and deploy manually.')
            }
            const prev=p.source
            Object.assign(p,next);save()
            if(/^[a-f0-9-]{36}$/.test(prev))fs.rmSync(path.join(dir,'imports',prev),{recursive:true,force:true})
          }
          j.commitSha=p.github.sha
          if(j.oneClick){
            build=await clicks.start(j,p,repo,session,path.join(dir,'imports',p.source),s=>change(j,s))
            j.buildImage={arch:build.arch,digest:build.digest}
            cloud.packageAuth.set(j.id,{registryToken:build.registryToken})
          }
        }
        const sourceRoot=p.github?path.join(dir,'imports'):root
        const source=path.join(sourceRoot,p.source)
        if(cloud)await cloud.deploy(j,p,source,work,s=>change(j,s))
        else await require('./worker').deployInWorker(j,s=>change(j,s),source,work)
        if(hosted)plans.activate(db,p)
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
      }finally{
        cloud?.packageAuth?.delete(j.id)
        if(build)await build.finish()
        fs.rmSync(path.join(work,'context'),{recursive:true,force:true})
      }
    }).catch(()=>console.error('Local deployment storage error'))
  }
  for(const p of db.projects)delete p.stopping
  for(const j of db.jobs.filter(pending)){
    if(cloud){
      cloud.scheduler.stop(j.id)
      j.failureStage=j.status;j.error='Control restarted. Sign in and retry.';j.retryable=true;change(j,'FAILED')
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
  function startDeployment(p,key,session,options,packageToken,expectedCommit,watch,oneClick=false){
    const {slug}=p
    check(db.projects.includes(p)&&!db.jobs.some(j=>j.slug===slug&&pending(j)),'A deployment is already in progress')
    if(hosted){
      if(oneClick)check(session.workflowAccess,'Reconnect GitHub to grant workflow access')
      check(!p.stopping,'Stop in progress')
      plans.assertSlot(db,p)
      check(db.jobs.filter(pending).length<5,'Deployment queue full')
      check(db.jobs.filter(j=>j.slug===slug&&Date.parse(j.createdAt)>Date.now()-3600000).length<12,'Hourly deployment limit reached')
    }
    const j={id:randomUUID(),slug,createdAt:now(),options,expectedCommit,oneClick,events:[]}
    if(packageToken)cloud.packageAuth.set(j.id,Buffer.from(session.account.login+':'+packageToken).toString('base64'))
    if(watch)Object.assign(watch,{state:'queued',jobId:j.id})
    if(runtimeEnv)runtimeEnv.capture(j.id,p.id)
    db.jobs.push(j);change(j,'QUEUED');enqueue(j,key)
    return j
  }
  const autoBuild=hosted&&require('./auto-build').createAutoBuild({db,dir,sessions,save,startDeployment})
  const visible=(req,p)=>p && (p.github ? p.github.userId===req.session.account?.id : !req.session.account)
  app.use('/github',(req,res,next)=>req.session.account?next():res.sendStatus(401))
  app.get('/github/app/status',async(req,res)=>{
    const meta=await github.authorize(req.session,req.query.repository)
    check(meta.permissions?.admin,'Repository administrator required for setup')
    const result=await require('./github-app').inspect(meta.full_name)
    check(result.repositoryId===meta.id,'Repository changed')
    res.json(result)
  })
  app.get('/github/repos',async(req,res)=>res.json(await github.list(req.session,Number(req.query.page||1))))
  app.post('/github/import',async(req,res)=>{
    const {slug,repository,ref,prepareBuild}=req.body||{}
    const buildNow=hosted&&prepareBuild==='one-click'
    const buildOptions=hosted&&prepareBuild===true?deploymentOptions(req.body):null
    check(validSlug(slug)&&(!cloud||slug!=='edge'),'Invalid or reserved slug')
    if(project(slug))return res.sendStatus(409)
    let meta
    if(cloud?.config.published){
      meta=await github.authorize(req.session,repository)
      check(meta.owner.id===req.session.account.id&&meta.permissions.admin,'Import your own GitHub repository')
      check(!hosted||db.projects.filter(p=>p.github.userId===req.session.account.id).length<hostedImportLimit,'Five imported projects per account')
      check(!ref||ref===meta.default_branch,'Select the default branch for Actions builds')
    }
    if(cloud?.config.published)require('../cloud/published').registryFor(repository,cloud.config.registry)
    const imported=hosted?await require('./manifest').snapshot(dir,meta,req.session,github.api):await github.importRepo(dir,req.session,repository,ref)
    if(project(slug)||hosted&&(db.projects.length>=100||db.projects.filter(v=>v.github.userId===req.session.account.id).length>=hostedImportLimit||db.projects.some(v=>v.github.repositoryId===meta.id&&v.github.userId===req.session.account.id))){
      fs.rmSync(path.join(dir,'imports',imported.source),{recursive:true,force:true})
      return res.sendStatus(409)
    }
    const p={id:randomUUID(),owner:'github:'+req.session.account.id,slug,...imported,createdAt:now()}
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
    return {
      id:current.id,url:current.url,framework:current.plan?.framework,architecture:current.plan?.architecture,
      serving:cloud?.route?!!cloud.route(db,p.slug+'.'+cloud.config.base):true
    }
  }
  app.get('/projects',(req,res)=>{
    const latest=new Map()
    for(const j of db.jobs)latest.set(j.slug,{status:j.status,createdAt:j.createdAt})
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
  if(hosted){
    const envPath='/projects/:slug/environment'
    const envStatus=project=>{
      const saved=runtimeEnv.get(project.id)
      const active=runtimeEnv.forDeployment(project.active)
      const byName=entries=>entries.map(({name})=>name).sort()
      const activeByName=new Map(active.map(({name,value})=>[name,value]))
      return {names:byName(saved),activeNames:byName(active),declared:project.github?.declaredVariables,
        needsRedeploy:!!project.active&&(active.length!==saved.length||saved.some(({name,value})=>activeByName.get(name)!==value))}
    }
    app.get(envPath,(req,res)=>res.json(envStatus(req.project)))
    app.post(envPath,(req,res)=>{
      const id=req.project.id
      const {name,value}=req.body||{}
      check(!req.project.removing,'Project cleanup is in progress')
      runtimeEnv.set(id,[...runtimeEnv.get(id).filter(item=>item.name!==name),{name,value}])
      save();res.json(envStatus(req.project))
    })
    app.delete(envPath,(req,res)=>{
      const id=req.project.id
      check(!req.project.removing,'Project cleanup is in progress')
      runtimeEnv.set(id,runtimeEnv.get(id).filter(item=>item.name!==req.body?.name))
      save();res.json(envStatus(req.project))
    })
    app.get('/projects/:slug/analytics',(req,res)=>res.json({pages:cloud.analytics?.read(req.project.id)||[]}))
  }
  if(hosted)app.post('/projects/:slug/build-pr',async(req,res)=>{
    check(req.body?.confirm===req.project.github.repository,'Confirm the repository')
    const {options,packageToken}=deploymentOptions(req.body)
    const result=await autoBuild.prepare(req.project,req.session,req.key,options,packageToken)
    res.status(201).json(result)
  })
  if(hosted)app.get('/projects/:slug/build-status',(req,res)=>res.json(autoBuild.summary(req.project)))
  if(hosted)app.post('/projects/:slug/build-cancel',(req,res)=>res.json(autoBuild.cancel(req.project)))
  if(hosted)app.delete('/projects/:slug',async(req,res)=>{
    const p=req.project
    check(req.body?.confirm===p.slug,'Confirm the project slug')
    await plans.removeProject(db,cloud,dir,save,p)
    res.sendStatus(204)
  })
  if(hosted)app.get('/projects/:slug/logs',async(req,res)=>{
    const p=req.project,j=job(p.active)
    if(!j||j.status!=='RUNNING'||p.removing||p.stopping)return res.sendStatus(404)
    if(logReads.has(j.id))return res.sendStatus(429)
    logReads.add(j.id)
    try{
      const output=await cloud.logs(j.id)
      if(p.active!==j.id||p.removing||p.stopping)return res.sendStatus(404)
      res.json({output})
    }finally{logReads.delete(j.id)}
  })
  app.post('/projects/:slug/deployments',(req,res)=>{
    if(db.jobs.some(j=>j.slug===req.project.slug&&pending(j)))return res.sendStatus(409)
    const watch=hosted&&autoBuild.summary(req.project)
    check(!watch||!['preparing','waiting-merge','waiting-build'].includes(watch.state),'Cancel the pending automatic deploy before deploying manually')
    const {options,packageToken}=deploymentOptions(req.body||{})
    res.status(202).json(startDeployment(req.project,req.key,req.session,options,packageToken,undefined,undefined,hosted&&req.body?.oneClick===true))
  })
  app.get('/projects/:slug/deployments',(req,res)=>{
    const active=activeDeployment(req.project)
    res.json(db.jobs.filter(j=>j.slug===req.project.slug).map(j=>j.id===active?.id
      ? {...j,active:true,serving:active.serving}
      : {...j,active:false}))
  })
  app.get('/deployments/:id',(req,res)=>{
    const j=job(req.params.id)
    if(!j||!visible(req,project(j.slug)))return res.sendStatus(404)
    res.json(j)
  })
  app.post('/projects/:slug/stop',async(req,res)=>{
    const p=req.project,j=job(p.active)
    if(!j||p.removing||db.jobs.some(x=>x.slug===p.slug&&pending(x)))return res.sendStatus(409)
    p.stopping=true
    try{await provider.remove(j.id)}finally{delete p.stopping}
    if(p.active===j.id)delete p.active
    change(j,'STOPPED');res.json(j)
  })
  app.get('/projects/:slug/domains',(req,res)=>res.json(db.domains.filter(d=>d.projectId===req.project.id)))
  app.post('/projects/:slug/domains',(req,res)=>{
    const hostname=normalize(req.body?.hostname)
    if(cloud){
      const base=cloud.config.base
      check(!/^(?:.+\.)?runatlas\.tech$/.test(hostname)&&hostname!==base&&!hostname.endsWith('.'+base),'Reserved hostname')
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
    db.domains.push(d);save();res.status(201).json(d)
  })
  app.post('/projects/:slug/domains/:id/verify',async(req,res)=>{
    const d=db.domains.find(x=>x.projectId===req.project.id&&x.id===req.params.id)
    if(!d)return res.sendStatus(404)
    if(cloud){
      const ok=await require('../cloud/domains').verify(cloud.config.base,d).catch(()=>false)
      if(!ok){d.status='failed';d.tlsStatus='disabled';save();return res.status(409).json({error:'DNS ownership or edge destination not verified'})}
      d.verifiedAt=now();d.status='active';d.tlsStatus='pending';save();return res.json(d)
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
  app.delete('/projects/:slug/domains/:id',(req,res)=>{
    db.domains=db.domains.filter(d=>d.projectId!==req.project.id||d.id!==req.params.id)
    save();res.sendStatus(204)
  })
  app.use((e,req,res,next)=>res.status(400).json({error:e.code||e.type?'Invalid request or unavailable resource':e.message}))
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
