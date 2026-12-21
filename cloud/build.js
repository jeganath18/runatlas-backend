'use strict'
const fs=require('node:fs')
const path=require('node:path')
const {plan,check}=require('../local/plan')
const {snapshot,docker,peerRetry,runtimeArgs}=require('../local/provider')
const {buildPreferred,advice}=require('./architecture')
const {imagePattern}=require('./config')

// Executed in a fork with no cloud API or GitHub credentials.
async function build({job,source,dir,registry,available,builder,retryArm},change){
  check(imagePattern.test(registry),'Invalid registry')
  check(/^[\w-]+$/.test(builder),'Missing isolated builder')
  const context=path.join(dir,'context')
  change('ANALYZING')
  snapshot(source,context)
  const {info,dockerfile}=plan(context,job.options,true)
  job.plan=info
  change('PLAN_READY')
  const file=path.join(dir,'Dockerfile')
  const metadata=path.join(dir,'image.json')
  const ignore=path.join(context,'.dockerignore')
  const rules=fs.existsSync(ignore)?fs.readFileSync(ignore,'utf8'):''
  fs.writeFileSync(file+'.dockerignore',rules+'\n**/.github\n**/.env*\n**/*.pem\n**/*.key\n**/.git\n**/node_modules\n')
  change('BUILDING')
  const built=await buildPreferred({dockerfile,requested:job.options.architecture,available,retryArm},async arch=>{
    fs.writeFileSync(file,dockerfile)
    const run=()=>docker('buildx','build','--builder',builder,'--platform','linux/'+arch,'--progress=plain','--push',
      '--metadata-file',metadata,'-t',registry+':'+job.id+'-'+arch,'-f',file,context)
    try{await run()}catch(error){
      fs.writeFileSync(file,peerRetry(info,dockerfile,error))
      await run()
    }
    const digest=JSON.parse(fs.readFileSync(metadata,'utf8'))['containerimage.digest']
    check(/^sha256:[a-f0-9]{64}$/.test(digest),'Missing registry digest')
    return {image:registry+'@'+digest}
  })
  info.architecture=built.arch
  info.placementReason=built.reason
  info.upgradeAdvice=advice(info)
  job.image=built.image
  change('IMAGE_READY')
  let qemuArgs
  if(!info.existing&&built.arch==='amd64'){
    if(info.start==='nginx')qemuArgs=['/usr/sbin/nginx','-g','daemon off;']
    else if(Array.isArray(info.start)){
      const [command,...args]=info.start
      qemuArgs=['/usr/local/bin/python',...(command==='python'?[]:['-m',command]),...args]
    }else if(info.start==='java -jar /app.jar')qemuArgs=['/opt/java/openjdk/bin/java','-jar','/app.jar']
    else if(info.start==='npm start'){
      const start=JSON.parse(fs.readFileSync(path.join(context,'package.json'),'utf8')).scripts?.start||''
      const direct=/^node +([a-zA-Z0-9_./-]+)$/.exec(start)
      qemuArgs=direct?['/usr/local/bin/node',direct[1]]:['/usr/local/bin/node','/usr/local/lib/node_modules/npm/bin/npm-cli.js','start']
    }
  }
  return {qemuArgs,fixedArm:/^\s*FROM\s+--platform=linux\/arm64\b/im.test(dockerfile),image:job.image,arch:built.arch,cpu:750,ram:info.memory,port:info.port,
    healthPath:job.options.healthPath,nginx:runtimeArgs(info,dockerfile).length>0,staticSite:info.start==='nginx'}
}
if(require.main===module)process.once('message',async input=>{
  try{
    const spec=await build(input,status=>process.send({status,job:input.job}))
    process.send({spec,job:input.job})
  }catch(e){process.send({error:e.code?'Build workspace unavailable':e.message})}
  finally{process.disconnect()}
})
module.exports={build}
