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
      if(!reservation||['failed','stopped'].includes(reservation.status)){
        j.status=reservation?.status==='stopped'?'STOPPED':'FAILED'
        if(j.status==='FAILED'){
          j.failureStage='RUNNING';j.error='Runtime unavailable. Inspect the node and retry.';j.retryable=true
        }
        const p=db.projects.find(p=>p.active===j.id)
        if(p)delete p.active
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
    void reconcile()
    setInterval(reconcile,60000).unref()
    setInterval(()=>{
      s.place()
      this.reconcileJobs(db)
    },3000).unref()
    setInterval(async()=>{
      for(const d of db.domains.filter(d=>d.status==='active')){
        try{
          if(!await domains.verify(this.config.base,d))throw Error()
          d.verifiedAt=new Date().toISOString()
        }catch{d.status='failed';d.tlsStatus='disabled'}
        this.save(db)
      }
    },240000).unref()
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
  async attempt(job,project,spec,change){
    const s=this.scheduler
    delete job.node
    change('SCHEDULING')
    s.transaction(()=>{
      if(this.config.standalone)s.run("DELETE FROM jobs WHERE id=? AND status='failed'",job.id)
      s.submit(job.id,project.owner,spec)
    })
    s.place()
    if(this.config.publicLaunch&&!s.job(job.id).node){
      s.stop(job.id)
      throw Error('No free capacity for this deployment. Retry later.')
    }
    const until=Date.now()+900000
    while(Date.now()<until){
      const row=s.job(job.id)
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
    if(!s.job(id))return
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
  async logs(id){
    const node=this.scheduler.route(id)
    const group=node&&this.members.get(node.pool)
    check(group?.until>Date.now()&&group.ids.includes(node.instance),'Runtime is unavailable')
    return new Promise((resolve,reject)=>{
      const request=https.get({...this.agentConnection(node),path:'/_atlas/runtime-logs',
        headers:{'x-atlas-instance':id,'x-atlas-runtime-operation':'logs'},signal:AbortSignal.timeout(8000)},response=>{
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
    const p=domain?db.projects.find(p=>p.id===domain.projectId):
      host.endsWith(suffix)&&host!=='edge'+suffix?db.projects.find(p=>p.slug===host.slice(0,-suffix.length)):null
    if(p&&(p.removing||this.config.publicLaunch&&require('./plans').status(db,p).expired))return
    const node=p?.active&&this.scheduler.route(p.active)
    if(!node)return
    const group=this.members.get(node.pool)
    if(group?.until>Date.now()&&group.ids.includes(node.instance))return {node,id:p.active,domain,projectId:p.id}
  }
  edge(db,req,res){
    try{
      const url=new URL(req.url,'http://localhost')
      if(url.pathname==='/_atlas/ask'){
        const allowed=this.route(db,normalize(url.searchParams.get('domain')))
        res.writeHead(allowed?200:403);return res.end()
      }
      const host=normalize(req.headers.host)
      const route=this.route(db,host)
      check(route&&req.url.startsWith('/'),'Unknown route')
      if(this.analytics?.serve(route.projectId,host,req,res,url.pathname))return
      if(route.domain&&req.headers['x-forwarded-proto']==='https'&&route.domain.tlsStatus!=='issued'){
        route.domain.tlsStatus='issued';this.save(db)
      }
      const {node,id}=route
      proxy(req,res,{...this.agentConnection(node),
        headers:{'x-atlas-instance':id}})
    }catch{res.writeHead(404);res.end()}
  }
}
module.exports={CloudRuntime}
