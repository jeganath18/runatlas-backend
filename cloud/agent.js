'use strict'
const images=require('./images')
const os=require('node:os')
const fs=require('node:fs')
const {setTimeout:wait}=require('node:timers/promises')
const {LocalComputeProvider,docker}=require('../local/provider')
const {check}=require('../local/plan')
const {imagePattern,load}=require('./config')
const {tls,listener,privateIP,peer,poll,proxy}=require('./transport')
const arch=process.arch==='arm64'?'arm64':'amd64'
function availableMiB(read=()=>fs.readFileSync('/proc/meminfo','utf8'),fallback=os.freemem){
  // Linux can reclaim cached pages for workloads. Keep the scheduler's host reserve.
  try{
    const match=/^MemAvailable:[ \t]+(\d+) kB$/m.exec(read())
    if(match)return Math.min(Math.floor(os.totalmem()/1048576),Math.floor(Number(match[1])/1024))
  }catch{/* Older kernels or restricted procfs */}
  return Math.floor(fallback()/1048576)
}
function metrics(){
  const disk=fs.statfsSync(process.env.ATLAS_DISK_PATH||'/var/lib/docker')
  const cpu=os.availableParallelism()*1000
  return {arch,cpu,ram:Math.floor(os.totalmem()/1048576),freeCpu:Math.max(0,cpu-Math.ceil(os.loadavg()[0]*1000)),
    freeRam:availableMiB(),disk:Math.floor(disk.bavail*disk.bsize/1048576)}
}
function validate(id,s,registry){
  check(/^[a-f0-9-]{36}$/.test(id)&&imagePattern.test(registry)&&(s.image.split('@')[0]===registry||
    (registry==='ghcr.io/runatlas/managed'&&images.digest.test(s.image)&&/^[0-9a-f]{40}$/.test(s.revision))||
    (/^ghcr\.io\/[a-z0-9-]+\/atlas$/.test(registry)&&s.image.startsWith(registry+'-')&&imagePattern.test(s.image.split('@')[0])&&/^[0-9a-f]{40}$/.test(s.revision)))&&
    /^sha256:[a-f0-9]{64}$/.test(s.image.split('@')[1])&&s.image.split('@').length===2,'Unapproved image')
  check(s.arch===arch&&(!s.emulate||arch==='arm64')&&((s.cpu===750&&[512,1024].includes(s.ram))||(s.cpu===330&&s.ram===256))&&Number.isInteger(s.port)&&s.port>0&&s.port<65536,'Invalid runtime request')
  check(/^\/[a-zA-Z0-9_./-]{0,150}$/.test(s.healthPath),'Invalid health path')
  check(s.publicEgress === undefined || s.publicEgress === true,'Invalid outbound policy')
  if(s.publicEgress)check(require('./egress').enabled(),'Outbound network guard is unavailable')
}
function emulation(image,override){
  const args=override||[...(image.Config.Entrypoint||[]),...(image.Config.Cmd||[])]
  check(Array.isArray(args)&&args.length&&args.every(a=>typeof a==='string')&&args[0].startsWith('/'),'QEMU requires an absolute executable')
  return args
}
function runtimeLogs(id){
  check(/^[a-f0-9-]{36}$/.test(id),'Invalid runtime')
  return new Promise((resolve,reject)=>{
    const child=require('node:child_process').spawn('docker',['logs','--timestamps','--tail','100','atlas-'+id])
    let output=Buffer.alloc(0)
    const collect=chunk=>{output=Buffer.concat([output,chunk]).subarray(-48*1024)}
    child.stdout.on('data',collect)
    child.stderr.on('data',collect)
    const timer=setTimeout(()=>child.kill(),5000)
    child.once('error',reject)
    child.once('close',code=>{
      clearTimeout(timer)
      if(code===0)resolve(output.toString('utf8'))
      else reject(Error('Container logs are temporarily unavailable'))
    })
  })
}
class Agent {
  constructor(registry){this.registry=registry;this.emulated=new Set();this.jobs=new Map();this.state=new Map();this.busy=new Set()}
  reports(){return Object.fromEntries(Array.from(this.state,([id,value])=>[this.emulated.has(id)?id+'-qemu':id,value]))}
  async apply({id,action,spec,emulate,image:stopImage,auth,environment},adoptOnly=false){
    if(!/^[a-f0-9-]{36}$/.test(id)||this.busy.has(id))return
    if(adoptOnly)check(action==='run','Invalid recovery request')
    this.busy.add(id)
    const runtime=new LocalComputeProvider()
    let preserve=action==='run'&&!this.jobs.has(id)
    try{
      if(action==='stop'){
        if(emulate)this.emulated.add(id)
        await runtime.remove(id)
        await images.removeUnused(stopImage)
        this.jobs.delete(id);this.state.set(id,'stopped');return
      }
      if(this.state.get(id)==='failed'&&this.emulated.has(id)===!!spec.emulate)return
      if(spec.emulate)this.emulated.add(id)
      else this.emulated.delete(id)
      validate(id,spec,this.registry)
      const previous=this.jobs.get(id)
      if(previous){
        this.state.set(id,await require('./recovery').monitor(previous,runtime,docker))
        return
      }
      this.state.set(id,'starting')
      const running=await docker('ps','-q','--filter','name=^/atlas-'+id+'$','--filter','label=atlas.local='+id)
      if(adoptOnly)check(running,'Existing container required')
      preserve=!!running
      const platform=spec.emulate?'amd64':arch
      if(running||spec.privateImage&&!auth){
        const cached=await docker('image','ls','--quiet',spec.image)
        check(cached,'Private package authorization expired')
      }else await images.pull(spec,auth)
      const image=JSON.parse(await docker('image','inspect','--format','{{json .}}',spec.image))
      check(image.Architecture===platform&&image.Os==='linux'&&!Object.keys(image.Config.Volumes||{}).length,'Image validation failed')
      if(spec.revision)check(image.Config.Labels?.['org.opencontainers.image.revision']===spec.revision,'Commit mismatch')
      const plan={architecture:platform,qemu:spec.emulate?emulation(image,spec.qemuArgs):null,memory:spec.ram,cpu:spec.cpu,port:spec.port,publicEgress:spec.publicEgress,existing:spec.nginx,start:spec.staticSite?'nginx':null}
      const job={id,plan,image:image.Id,options:{healthPath:spec.healthPath}}
      // An agent restart must not recreate an existing, verified sandbox.
      if(running){
        const current=JSON.parse(await docker('inspect','--type','container','--format','{{json .}}','atlas-'+id))
        job.bridgeIP=require('../local/provider').bridgeAddress(current,job)
        job.hostPort=plan.port
        job.recovering=true
        job.grace=Date.now()+120000
        this.jobs.set(id,job)
        this.state.set(id,await require('./recovery').monitor(job,runtime,docker))
        return
      }
      await runtime.remove(id)
      await runtime.start(job,plan,spec.nginx?'FROM nginx:alpine':'',()=>{},true,environment)
      this.jobs.set(id,job);this.state.set(id,'healthy')
    }catch{
      if(preserve){
        this.state.set(id,'starting')
        console.error('Existing sandbox could not be verified, retrying without removing it')
        return
      }
      this.jobs.delete(id)
      try{
        await runtime.remove(id)
        await images.removeUnused(action==='stop'?stopImage:spec?.image)
        this.state.set(id,action==='stop'?'stopped':'failed')
      }
      catch{this.state.set(id,'cleanup')}
    }finally{this.busy.delete(id)}
  }
}
async function main(){
  const e=load('.env.agent'),credentials=tls(e),ip=e.ATLAS_NODE_IP
  check(process.platform==='linux'&&['arm64','x64'].includes(process.arch)&&privateIP(ip)&&imagePattern.test(e.ATLAS_IMAGE_REPO||''),'Agent requires a private Linux node')
  const url=new URL('/heartbeat',e.ATLAS_CONTROL_URL)
  check(url.protocol==='https:','HTTPS required')
  const agent=new Agent(e.ATLAS_IMAGE_REPO)
  // One-shot upgrade handoff: verify the current containers before reporting availability.
  if(e.ATLAS_RESUME_FILE){
    const entries=JSON.parse(fs.readFileSync(e.ATLAS_RESUME_FILE,'utf8'))
    await Promise.all(entries.map(command=>agent.apply(command,true)))
    check(entries.every(({id})=>agent.state.get(id)==='healthy'),'Could not adopt running sandboxes')
    if(process.argv.includes('--verify-resume'))return
  }
  const sample=require('./resource-metrics').sampler(docker)
  let last=0
  listener(credentials,async(req,res)=>{
    try{
      check(peer(req)==='atlas-control'&&Date.now()-last<45000,'Stale control plane')
      const job=agent.jobs.get(req.headers['x-atlas-instance'])
      check(job&&await new LocalComputeProvider().running(job),'Unavailable runtime')
      if(req.method==='GET'&&req.url==='/_atlas/runtime-metrics'&&req.headers['x-atlas-runtime-operation']==='metrics'){
        const output=await sample(job.id)
        res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'})
        return res.end(JSON.stringify(output))
      }
      if(req.method==='GET'&&req.url==='/_atlas/runtime-logs'&&req.headers['x-atlas-runtime-operation']==='logs'){
        const output=await runtimeLogs(job.id)
        res.writeHead(200,{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'})
        res.end(output)
        return
      }
      proxy(req,res,{hostname:job.bridgeIP,port:job.hostPort})
    }catch{res.writeHead(503);res.end()}
  }).listen(9444,ip)
  for(;;){
    try{
      const desired=await poll(credentials,url,{metrics:metrics(),reports:agent.reports(),address:ip})
      last=Date.now()
      for(const id of agent.state.keys())if(!desired.some(d=>d.id===id)&&!agent.jobs.has(id)&&!agent.busy.has(id)){agent.state.delete(id);agent.emulated.delete(id)}
      for(const command of desired)void agent.apply(command)
    }catch{console.error('Heartbeat unavailable. Retrying.')}
    await wait(10000)
  }
}
if(require.main===module)main().catch(()=>{console.error('Agent configuration or startup failed');process.exitCode=1})
module.exports={Agent,validate,metrics,emulation,availableMiB}
