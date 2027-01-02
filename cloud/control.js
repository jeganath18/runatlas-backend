'use strict'
const {fork}=require('node:child_process')
const path=require('node:path')
const {setTimeout:wait}=require('node:timers/promises')
const {X509Certificate}=require('node:crypto')
const https=require('node:https')
const {check}=require('../local/plan')
const {normalize}=require('../local/domains')
const {providers}=require('./providers')
const {Scheduler}=require('./scheduler')
const {listener,peer,privateIP,tls,proxy}=require('./transport')
const domains=require('./domains')

function build(job,source,dir,config,builder,change){
  return new Promise((resolve,reject)=>{
    const env={}
    for(const key of ['PATH','HOME','DOCKER_CONFIG','TMPDIR'])if(process.env[key])env[key]=process.env[key]
    const worker=fork(path.join(__dirname,'build.js'),[],{env,timeout:750000})
    worker.on('message',m=>{
      if(m.error)return reject(Error(m.error))
      Object.assign(job,{plan:m.job.plan,image:m.job.image})
      if(m.status)change(m.status)
      if(m.spec)resolve(m.spec)
    })
    worker.once('error',reject)
    worker.once('exit',()=>reject(Error('Build worker interrupted')))
    worker.send({job,source,dir,builder,registry:config.registry,retryArm:config.standalone,available:config.standalone?['arm64','amd64']:config.pools.map(p=>p.arch)})
  })
}

class CloudRuntime {
  constructor(dir,config,e){
    this.config=config
    this.credentials=tls(e)
    this.bind=e.ATLAS_CONTROL_IP
    this.builder=e.ATLAS_BUILDER
    check(privateIP(this.bind)&&this.builder&&this.builder!=='default','Private control address and named isolated builder required')
    this.scheduler=new Scheduler(path.join(dir,'cloud.sqlite'),providers(config),config)
    this.members=new Map()
    this.packageAuth=new Map()
    if(config.publicLaunch)this.efficiency=require('./efficiency').efficiency(this.scheduler)
    if(config.publicLaunch)this.analytics=require('./analytics').create(this.scheduler)
  }
  read(){
    const row=this.scheduler.get('SELECT body FROM control WHERE id=1')
    return row?JSON.parse(row.body):{jobs:[],projects:[],domains:[]}
  }
  save(db){this.scheduler.run('INSERT OR REPLACE INTO control VALUES (1,?)',JSON.stringify(db))}
  async syncMembers(){
    await Promise.all(this.scheduler.providers.map(async provider=>{
      try{
        const {ids}=await provider.describe()
        this.members.set(provider.pool.id,{ids,until:Date.now()+120000})
      }catch{console.error(provider.pool.id,'inventory unavailable')}
    }))
  }
  reconcileJobs(db){
    const s=this.scheduler
    let changed=false
    for(const j of db.jobs){
      if(j.status!=='RUNNING')continue
      const reservation=s.job(j.id)
      const route=this.route(db,j.slug+'.'+this.config.base)
      const serving=route?.id===j.id
      if(j.serving!==serving){j.serving=serving;changed=true}
      if(j.staticSite&&this.efficiency?.exists(j.id))continue
      if(!reservation||['failed','stopped'].includes(reservation.status)){
        j.status=reservation?.status==='stopped'?'STOPPED':'FAILED'
        if(j.status==='FAILED'){
          j.failureStage='RUNNING';j.error='Runtime unavailable. Inspect the node and retry.';j.retryable=true
        }
        const p=db.projects.find(p=>p.active===j.id)
        if(p&&!require('./reliability').restore(db,p,j,this))delete p.active
        if(db.runtimeSnapshots)delete db.runtimeSnapshots[j.id]
        j.updatedAt=new Date().toISOString()
        j.events.push({status:j.status,at:j.updatedAt});changed=true
      }
    }
    if(changed)this.save(db)
  }
  start(db){
    const s=this.scheduler
    const express=require('express')
    const app=express()
    app.use(express.json({limit:'64kb'}))
    app.post('/heartbeat',(req,res)=>{
      try{
        const identity=peer(req)
        const [pool,instance]=identity.split('~')
        check(identity===pool+'~'+instance,'Invalid identity')
        const group=this.members.get(pool)
        check(group?.until>Date.now()&&group.ids.includes(instance),'Unregistered instance')
        const {metrics,reports,address}=req.body
        check(privateIP(address)&&req.socket.remoteAddress===address&&new X509Certificate(req.socket.getPeerCertificate().raw).checkIP(address),'Invalid agent IP')
        const commands=s.heartbeat(pool,instance,address,metrics,reports)
        for(const command of commands){
          if(command.spec?.privateImage&&this.packageAuth.has(command.id))command.auth=this.packageAuth.get(command.id)
          if(command.action==='run'&&reports?.[command.spec.emulate?command.id+'-qemu':command.id]!=='healthy'){
            const environment=this.runtimeEnv?.(command.id)
            if(environment?.length)command.environment=environment
          }
        }
        res.json(commands)
      }catch{res.sendStatus(403)}
    })
    listener(this.credentials,app).listen(9443,this.bind)
    let syncing=false
    const reconcile=async()=>{
      if(syncing)return
      syncing=true
      try{await this.syncMembers();await s.scale()}
      catch{console.error('Scaling deferred. Check provider inventory and permissions.')}
      finally{syncing=false}
    }
    if(this.efficiency){
      const e=this.efficiency
      // Recover assets left by an interrupted publish before a route was committed.
      for(const row of s.all('SELECT DISTINCT release FROM assets')){
        if(!db.jobs.some(j=>j.id===row.release&&j.status==='RUNNING'&&j.staticSite))s.run('DELETE FROM assets WHERE release=?',row.release)
      }
      let sampling=false
      const collect=async()=>{
        if(sampling)return
        sampling=true
        try{
          e.flush()
          for(const p of db.projects.filter(p=>p.active&&!p.stopping&&!p.removing)){
            const id=p.active,row=s.job(id)
            const up=!!this.healthyDeployment(id)
            const sample=up&&row?await this.metrics(id).catch(()=>null):null
            if(!db.projects.includes(p)||p.active!==id||p.removing)continue
            if(!this.parked(id))e.sample(p.id,up,sample)
            if(p.idleSleep&&row?.status==='sleeping'&&require('./plans').status(db,p).plan!=='free'&&
              p.activity?.at(-1)?.action!=='sleep')void e.wake(id).catch(()=>{})
            if(!e.seen.has(id))e.seen.set(id,Date.now())
            if(p.idleSleep&&!p.preview&&!p.rollback&&row?.status==='running'&&!this.inFlight?.has(id)&&
              Date.now()-e.seen.get(id)>=1200000&&require('./plans').status(db,p).plan==='free'&&
              !db.jobs.some(j=>j.slug===p.slug&&!['RUNNING','STOPPED','FAILED'].includes(j.status))&&
              s.job(id)?.status==='running'&&JSON.parse(row.spec).privateImage)e.park(id)
          }
        }finally{sampling=false}
      }
      setInterval(()=>collect().catch(()=>console.error('Sampling deferred')),60000).unref()
      setInterval(()=>{try{e.flush()}catch{console.error('Traffic summary deferred')}},15000).unref()
    }
    void reconcile()
    setInterval(reconcile,60000).unref()
    setInterval(()=>{
      s.place()
      this.reconcileJobs(db)
    },3000).unref()
    let checkingDomains=false
    const refreshDomains=async()=>{
      if(checkingDomains)return
      checkingDomains=true
      try{await domains.refresh(this.config.base,db,()=>this.save(db))}
      catch{console.error('Domain verification will retry')}
      finally{checkingDomains=false}
    }
    setInterval(refreshDomains,30000).unref()
    setImmediate(refreshDomains)
  }
  buildImage(job,source,dir,change){
    if(this.config.published)return require('./published').resolveImage(job,source,this.config.registry,change,fetch,this.packageAuth?.get(job.id))
    return build(job,source,dir,this.config,this.builder,change)}
  async deploy(job,project,source,dir,change){
    if(this.config.published)job.repository=project.github.repository
    let spec=await this.buildImage(job,source,dir,change)
    if(!this.config.standalone)return this.attempt(job,project,spec,change)
    if(spec.arch==='arm64'){
      if(await this.attempt(job,project,spec,change))return
      check(!job.buildImage,'ARM64 container failed its health check. Review the app settings or build for AMD64.')
      check(!spec.fixedArm&&!job.options.architecture,'Explicit ARM64 deployment failed')
      const retry={...job,options:{...job.options,architecture:'amd64'}}
      spec=await this.buildImage(retry,source,dir,change)
      Object.assign(job,{plan:retry.plan,image:retry.image})
      job.plan.placementReason='ARM64 runtime failed'
    }
    job.plan.execution='qemu-x86_64'
    if(await this.attempt(job,project,{...spec,arch:'arm64',emulate:true},change))return
    check(this.config.pools.some(p=>p.arch==='amd64'),'QEMU failed. Configure the native AMD64 instance.')
    job.plan.execution='native-amd64'
    job.plan.placementReason='QEMU failed on ARM64'
    check(await this.attempt(job,project,spec,change),'Native AMD64 deployment failed')
  }
  async verifyCandidate(job,project){
    if(job.staticSite)return check(this.efficiency.exists(job.id),'Static export unavailable')
    const path=job.options?.healthPath||'/'
    const host=project.slug+'.'+this.config.base
    const node=this.healthyDeployment(job.id)
    const stillReady=()=>node&&this.healthyDeployment(job.id)?.id===node.id&&!project.removing&&!project.stopping
    for(let i=0;i<3;i++){
      if(i)await wait(1000)
      check(stillReady(),'Candidate lost readiness before release')
      await this.probeCandidate(node,job.id,host,path)
    }
    check(stillReady(),'Candidate lost readiness before release')
  }
  probeCandidate(node,id,host,path){
    return new Promise((resolve,reject)=>{
      const fail=()=>reject(Error('New container failed its release check. Traffic was not switched.'))
      const request=https.get({...this.agentConnection(node),path,signal:AbortSignal.timeout(5000),
        headers:{host,'x-atlas-instance':id}},response=>{
          const ok=response.statusCode>=200&&response.statusCode<400
          response.on('error',fail)
          response.on('end',()=>ok?resolve():fail())
          response.resume()
        })
      request.on('error',fail)
    })
  }
  async attempt(job,project,spec,change){
    const s=this.scheduler
    delete job.node
    change('SCHEDULING')
    s.transaction(()=>{
      if(this.config.standalone)s.run("DELETE FROM jobs WHERE id=? AND status='failed'",job.id)
      const networkSpec = {...spec}
      delete networkSpec.publicEgress
      if(this.config.publicEgress && job.publicEgress)networkSpec.publicEgress=true
      s.submit(job.id,project.owner,networkSpec)
    })
    s.place()
    if(this.config.publicLaunch&&!s.job(job.id).node){
      if(!s.canExpand(spec)){
        s.stop(job.id)
        throw Error('No spare capacity. Existing apps are unchanged. Retry when a slot opens.')
      }
      change('SCALING')
      void s.scale().catch(()=>console.error('Capacity request deferred'))
    }
    const placementDeadline=Date.now()+140000
    const until=Date.now()+900000
    while(Date.now()<until){
      const row=s.job(job.id)
      if(this.config.publicLaunch&&!row.node&&Date.now()>=placementDeadline){
        s.stop(job.id)
        throw Error('Worker capacity did not become available in time. Retry later.')
      }
      if(row.status==='failed'&&this.config.standalone)return false
      if(row.status==='failed')throw Error('Agent rejected the image or workload failed its health check')
      if(row.node&&!job.node){
        job.node=row.node
        job.provider=s.pool(row.node.split('~')[0]).provider
        change('DEPLOYING');change('HEALTH_CHECKING')
      }
      if(s.route(job.id)){
        const node=s.route(job.id)
        const pool=s.pool(node.pool)
        check(this.members.get(node.pool)?.ids.includes(node.instance)&&this.members.get(node.pool).until>Date.now(),'Provider membership expired')
        job.plan.architectureVerified=true
        job.region=pool.region
        job.nodeHourlyUSD=pool.price
        return true
      }
      await wait(2000)
    }
    throw Error('Placement or health timed out. Check agent heartbeats, capacity and registry access.')
  }
  async remove(id){
    const s=this.scheduler
    if(!s.job(id)){
      if(this.efficiency)s.run('DELETE FROM assets WHERE release=?',id)
      return
    }
    s.stop(id)
    for(let i=0;i<45;i++){
      if(['failed','stopped'].includes(s.job(id)?.status))return
      await wait(1000)
    }
    throw Error('Agent cleanup not yet acknowledged')
  }
  agentConnection(node){
    return {...this.credentials,hostname:node.address,port:9444,agent:false,
      checkServerIdentity:(host,cert)=>cert.subject.CN===node.id&&new X509Certificate(cert.raw).checkIP(node.address)?undefined:Error('Agent identity mismatch')}
  }
  logs(id){return this.runtimeRead(id,'logs')}
  async metrics(id){return JSON.parse(await this.runtimeRead(id,'metrics'))}
  async runtimeRead(id,operation){
    const node=this.scheduler.route(id)
    const group=node&&this.members.get(node.pool)
    check(group?.until>Date.now()&&group.ids.includes(node.instance),'Runtime is unavailable')
    return new Promise((resolve,reject)=>{
      const request=https.get({...this.agentConnection(node),path:'/_atlas/runtime-'+operation,
        headers:{'x-atlas-instance':id,'x-atlas-runtime-operation':operation},signal:AbortSignal.timeout(8000)},response=>{
        let bytes=0
        const chunks=[]
        response.on('data',chunk=>{
          bytes+=chunk.length
          if(bytes>64*1024)response.destroy(Error('Log response is too large'))
          else chunks.push(chunk)
        })
        response.on('error',reject)
        response.on('end',()=>{
          if(response.statusCode!==200)reject(Error('Runtime logs are unavailable'))
          else resolve(Buffer.concat(chunks).toString('utf8'))
        })
      })
      request.on('error',()=>reject(Error('Runtime logs are unavailable')))
    })
  }
  route(db,host){
    const suffix='.'+this.config.base
    const domain=db.domains.find(d=>d.hostname===host&&domains.valid(d))
    const preview=host.endsWith(suffix)&&/^preview-([a-f0-9-]{36})$/.exec(host.slice(0,-suffix.length))?.[1]
    const p=domain?db.projects.find(p=>p.id===domain.projectId):
      preview?db.projects.find(p=>p.preview===preview):
      host.endsWith(suffix)&&host!=='edge'+suffix?db.projects.find(p=>p.slug===host.slice(0,-suffix.length)):null
    if(p&&(p.removing||this.config.publicLaunch&&require('./plans').status(db,p).expired))return
    if(preview&&(!p||p.stopping||!db.jobs.some(j=>j.id===preview&&j.status==='RUNNING'&&j.expiresAt>Date.now())))return
    const id=preview||p?.active
    const node=id&&this.healthyDeployment(id)
    if(node||id&&this.parked(id))return {node,id,domain,projectId:p.id,preview:!!preview,limited:!!p.trafficGuard}
  }
  parked(id){
    return !!this.efficiency&&['parking','sleeping','waking'].includes(this.scheduler.job(id)?.status)
  }
  healthyDeployment(id){
    const node=this.scheduler.route(id)
    if(!node)return this.efficiency?.exists(id)?{staticSite:true}:undefined
    const group=this.members.get(node.pool)
    if(group?.until>Date.now()&&group.ids.includes(node.instance))return node
  }
  trackRequest(id,res){
    this.inFlight??=new Map()
    const flights=this.inFlight
    flights.set(id,(flights.get(id)||0)+1)
    res.once('close',()=>{
      const remaining=flights.get(id)-1
      if(remaining)flights.set(id,remaining)
      else flights.delete(id)
    })
  }
  async drainRequests(id){
    const deadline=Date.now()+30000
    while(this.inFlight?.has(id)&&Date.now()<deadline)await wait(100)
  }
  edge(db,req,res,resumed=false){
    try{
      const url=new URL(req.url,'http://localhost')
      if(url.pathname==='/_atlas/ask'){
        const allowed=this.route(db,normalize(url.searchParams.get('domain')))
        res.writeHead(allowed?200:403);return res.end()
      }
      const host=normalize(req.headers.host)
      const route=this.route(db,host)
      check(route&&req.url.startsWith('/'),'Unknown route')
      let headers={}
      if(route.preview){
        const access=this.previewAccess?.(route.id,req,res,url)
        if(access===null)return
        check(access,'Preview requires authorization')
        headers={cookie:(req.headers.cookie||'').split(';').filter(cookie=>!cookie.trim().startsWith('__Host-atlas_preview=')).join(';')}
      }else if(this.analytics?.serve(route.projectId,host,req,res,url.pathname))return
      if(route.domain&&req.headers['x-forwarded-proto']==='https'&&route.domain.tlsStatus!=='issued'){
        route.domain.tlsStatus='issued';this.save(db)
      }
      const {node,id}=route
      if(!resumed&&this.efficiency&&!this.efficiency.observe(route.projectId,id,res,route.limited))return
      if(!node){
        if(resumed||this.inFlight?.get(id)>=24){res.writeHead(503,{'Retry-After':'10'});return res.end()}
        this.trackRequest(id,res)
        return this.efficiency.wake(id).then(ok=>{
          if(res.destroyed)return
          const next=this.route(db,host)
          if(ok&&next?.id===id&&next.projectId===route.projectId)return this.edge(db,req,res,true)
          res.writeHead(503,{'Retry-After':'10'});res.end('App starting or waiting for capacity. Please retry.')
        }).catch(()=>{if(!res.headersSent)res.writeHead(503);res.end()})
      }
      if(!resumed)this.trackRequest(id,res)
      if(node.staticSite)return this.efficiency.serve(id,url.pathname,req,res,route.preview?{'Cache-Control':'private, no-store','X-Robots-Tag':'noindex','Referrer-Policy':'no-referrer'}:{})
      proxy(req,res,{...this.agentConnection(node),
        headers:{...headers,'x-atlas-instance':id}},route.preview?{'cache-control':'private, no-store','x-robots-tag':'noindex','referrer-policy':'no-referrer'}:{})
    }catch{res.writeHead(404);res.end()}
  }
}
module.exports={CloudRuntime}
