const fs=require('node:fs')
const path=require('node:path')
const {promisify}=require('node:util')
const exec=promisify(require('node:child_process').execFile)
const {plan,check}=require('./plan')
const wait=promisify(setTimeout)
const ignore=/^(?:\.git|\.env.*|\.aws|\.ssh|\.npmrc|\.netrc|\.docker|\.atlas|\.crush|\.venv|node_modules|__pycache__|.*\.(pem|key|p12|pfx)|credentials.*|id_rsa.*)$/i

function snapshot(src,dst){
  let bytes=0,count=0
  fs.cpSync(src,dst,{recursive:true,filter:file=>{
    if(ignore.test(path.basename(file)))return false
    const stat=fs.lstatSync(file)
    check(stat.isDirectory()||stat.isFile(),'Links and special files are prohibited')
    bytes+=stat.size
    check(bytes<128*1024*1024 && ++count<15000,'Project exceeds local build limits')
    return true
  }})
  // GitHub archives are stored owner-only. Restore ordinary Git modes inside
  // the isolated build context so a non-root runtime can read COPY output.
  function normalize(file){
    const stat=fs.lstatSync(file)
    if(stat.isDirectory()){
      fs.chmodSync(file,0o755)
      for(const name of fs.readdirSync(file))normalize(path.join(file,name))
    }else if(stat.isFile())fs.chmodSync(file,stat.mode&0o111?0o755:0o644)
    else throw Error('Unexpected link in build context')
  }
  normalize(dst)
}
async function docker(...args){
  try{
    const {stdout}=await exec('docker',args,{timeout:['buildx','pull'].includes(args[0])||args[0]==='--config'?300000:15000,maxBuffer:4*1024*1024})
    return stdout.trim()
  }catch(e){
    if(args[0]==='buildx' && require('../cloud/architecture').compatibleError.test(e.stderr||'')){
      throw Object.assign(Error('Image or package does not support the selected architecture'),{incompatible:true})
    }
    if(args[0]==='buildx' && /npm (?:error|ERR!) code ERESOLVE/.test(e.stderr||'')){
      throw Object.assign(Error('npm dependency conflict. Check package peer versions.'),{peerConflict:true})
    }
    throw Error(e.killed?'Docker timed out':'Docker '+args[0]+' failed. Check Docker Desktop, platform and project configuration')}
}
function peerRetry(info,recipe,error){
  if(!error.peerConflict || info.existing || info.runtime!=='node' || !recipe.includes('RUN npm ci --no-audit'))throw error
  info.warnings=['npm reported a peer dependency conflict. Atlas retried npm ci with --legacy-peer-deps using the same lockfile. Verify compatibility.']
  return recipe.replace('RUN npm ci --no-audit','RUN npm ci --legacy-peer-deps --no-audit')
    .replace('RUN npm prune --omit=dev','RUN npm prune --legacy-peer-deps --omit=dev')
}
function runtimeArgs(info,recipe){
  if(!info.existing || !/^FROM\s+(?:docker\.io\/(?:library\/)?)?nginx(?:[:@]|$)/i.test(recipe.match(/^\s*FROM[ \t]+.+/gim)?.at(-1)?.trim()||''))return []
  const options='rw,noexec,nosuid,nodev,uid=10001,gid=10001,mode=0750'
  return ['--tmpfs','/var/cache/nginx:'+options+',size=32m','--tmpfs','/run:'+options+',size=2m']
}
async function publishedPort(name,port){
  for(let i=0;i<20;i++){
    const state=JSON.parse(await docker('inspect','--format','{{json .}}',name))
    if(!state.State.Running){
      if(state.State.OOMKilled)throw Error('Container exceeded its memory limit during startup')
      throw Error('Container exited before becoming ready (exit '+state.State.ExitCode+'). Check startup command and non-root filesystem permissions.')
    }
    const binding=state.NetworkSettings.Ports[port+'/tcp']?.find(x=>x.HostIp==='127.0.0.1')
    if(Number(binding?.HostPort)>0)return Number(binding.HostPort)
    await wait(150)
  }
  throw Error('Docker did not publish a loopback binding for container port '+port)
}
function bridgeAddress(c,job){
  const name='atlas-'+job.id
  const networks=c.NetworkSettings.Networks
  const ip=networks[name]?.IPAddress
  check(c.State.Running&&c.Image===job.image&&c.Config.Labels['atlas.local']===job.id&&
    c.HostConfig.Runtime==='runsc'&&Object.keys(networks).length===1&&
    require('../cloud/transport').privateIP(ip),'Unexpected sandbox address or identity')
  return ip
}
class LocalComputeProvider {
  async running(job){
    const state=await docker('inspect','--type','container','--format','{{json .}}','atlas-'+job.id)
    const c=JSON.parse(state)
    if(job.bridgeIP)return bridgeAddress(c,job)===job.bridgeIP&&job.hostPort===job.plan.port
    const binding=c.NetworkSettings.Ports[job.plan.port+'/tcp']?.[0]
    return c.State.Running && c.Config.Labels['atlas.local']===job.id &&
      c.Image===job.image && binding?.HostIp==='127.0.0.1' && Number(binding.HostPort)===job.hostPort
  }
  async remove(id){
    const name='atlas-'+id
    const found=await docker('ps','-aq','--filter','name=^/'+name+'$','--filter','label=atlas.local='+id)
    if(found)await docker('rm','-f',found)
    const network=await docker('network','ls','-q','--filter','label=atlas.local='+id)
    if(network)await docker('network','rm',network)
  }
  async deploy(job,change,source,dir){
    const context=path.join(dir,'context')
    change('ANALYZING')
    snapshot(source,context)
    // Reconstruct only the safe npm option. Never copy registry credentials.
    const npmrc=path.join(source,'.npmrc')
    if(fs.existsSync(npmrc)&&fs.lstatSync(npmrc).isFile()&&/^ignore-scripts=true$/.test(fs.readFileSync(npmrc,'utf8').trim())){
      fs.writeFileSync(path.join(context,'.npmrc'),'ignore-scripts=true\n')
    }
    const {info,dockerfile}=plan(context,job.options)
    info.upgradeAdvice=require('../cloud/architecture').advice(info)
    job.plan=info
    const platform='linux/'+info.architecture
    change('PLAN_READY')
    const file=path.join(dir,'Dockerfile')
    fs.writeFileSync(file,dockerfile)
    fs.writeFileSync(file+'.dockerignore',(fs.existsSync(path.join(context,'.dockerignore'))?fs.readFileSync(path.join(context,'.dockerignore'),'utf8'):'')+'\n**/.env*\n**/*.pem\n**/*.key\n**/.git\n**/node_modules\n')
    change('BUILDING')
    const iid=path.join(dir,'iid')
    const build=()=>docker('buildx','build','--progress=plain','--platform',platform,'--load','--iidfile',iid,'-f',file,context)
    try{await build()}catch(error){
      fs.writeFileSync(file,peerRetry(info,dockerfile,error))
      await build()
    }
    const ref=fs.readFileSync(iid,'utf8').trim()
    check(/^sha256:[a-f0-9]{64}$/.test(ref),'Invalid image identity')
    const result=JSON.parse(await docker('image','inspect','--format','{{json .}}',ref))
    check(result.Architecture===info.architecture && result.Os==='linux','Incorrect image platform')
    check(!Object.keys(result.Config.Volumes||{}).length,'Image volumes are disabled')
    job.image=result.Id
    info.architectureVerified=true
    change('IMAGE_READY')
    change('SCHEDULING')
    const [cpu,ram]= (await docker('info','--format','{{.NCPU}} {{.MemTotal}}')).split(' ').map(Number)
    const used=(await docker('ps','-q','--filter','label=atlas.local')).split('\n').filter(Boolean).length
    check(used<Math.min(5,Math.floor(cpu*0.75),Math.floor(ram/1048576/1024)-2),'Local workload capacity reached')
    job.node='docker-desktop'
    return this.start(job,info,dockerfile,change)
  }
  async start(job,info,dockerfile,change,cloud=false,environment=[]){
    const name='atlas-'+job.id
    const platform='linux/'+info.architecture
    change('DEPLOYING')
    const egress = cloud && info.publicEgress
    const network = egress ? require('../cloud/egress').networkArgs(job.id) : cloud ? ['--internal'] : []
    await docker('network','create',...network,'--label','atlas.local='+job.id,name)
    const qemu=cloud&&info.qemu
    const emulator='/usr/bin/qemu-x86_64-static'
    let envDir,envFile
    try{
      if(environment.length){
        require('./runtime-env').validate(environment)
        envDir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'atlas-runtime-'))
        envFile=path.join(envDir,'env')
        fs.writeFileSync(envFile,environment.map(({name,value})=>name+'='+value+'\n').join(''),{mode:0o600,flag:'wx'})
      }
      await docker('run','-d','--network',name,'--name',name,'--label','atlas.local='+job.id,'--platform',platform,
        ...runtimeArgs(info,dockerfile),...(cloud?['--runtime','runsc']:[]),'--user',info.start==='nginx'?'101:101':'10001:10001','--cpus',info.cpu===330?'0.33':'0.75','--memory',info.memory+'m',
        ...(cloud&&info.cpu===330?['--read-only','--tmpfs','/tmp:rw,nosuid,nodev,noexec,size=64m,mode=1777']:[]),
        '--memory-swap',info.memory+'m','--pids-limit','128','--restart','no','--cap-drop','ALL',
        '--security-opt','no-new-privileges','--log-opt','max-size=2m','--log-opt','max-file=2',
        ...(cloud?[]:['-p','127.0.0.1::'+info.port]),
        ...(egress?['--mount','type=bind,src='+require('../cloud/egress').resolver+',dst=/etc/resolv.conf,readonly']:[]),...(envFile?['--env-file',envFile]:[]),'-e','PORT='+info.port,'-e','SERVER_PORT='+info.port,
        ...(qemu?['--mount','type=bind,src='+emulator+',dst=/atlas-qemu,readonly','--entrypoint','/atlas-qemu']:[]),
        job.image,...(qemu||[]))
    }finally{
      if(envDir)fs.rmSync(envDir,{recursive:true,force:true})
    }
    if(cloud){
      // Docker internal networks have no published ports. Only the host agent uses this bridge.
      const c=JSON.parse(await docker('inspect','--type','container','--format','{{json .}}',name))
      job.bridgeIP=bridgeAddress(c,job)
      job.hostPort=info.port
    }else job.hostPort=await publishedPort(name,info.port)
    check(job.hostPort,'No loopback port')
    change('HEALTH_CHECKING')
    const until=Date.now()+Number(process.env.ATLAS_HEALTH_MS||45000)
    while(Date.now()<until){
      try{
        const r=await fetch('http://'+(job.bridgeIP||'127.0.0.1')+':'+job.hostPort+job.options.healthPath,{redirect:'manual',signal:AbortSignal.timeout(1500)})
        await r.body?.cancel()
        if(r.status>=200 && r.status<400)return
        if(r.status===403 && info.existing && runtimeArgs(info,dockerfile).length)job.healthStatus=403
      }catch{
        if(cloud)check(await this.running(job),'Sandbox stopped during health check')
        else await publishedPort(name,info.port)
      }
      await wait(500)
    }
    if(job.healthStatus===403)throw Error('Nginx returned HTTP 403. Check file permissions and index.html.')
    throw Error('Health check timed out. Check port, bind address and healthPath')
  }
}
module.exports={docker,LocalComputeProvider,snapshot,runtimeArgs,peerRetry,bridgeAddress}
