'use strict'
const {check,plan}=require('../local/plan')
const {isRepo}=require('../local/github')
const {advice}=require('./architecture')
function registryFor(repo,allow){
  check(isRepo(repo),'Invalid repository')
  const [owner,name]=repo.toLowerCase().split('/')
  const registry='ghcr.io/'+owner+'/atlas-'+name
  check(allow==='ghcr.io/runatlas/managed'||allow===registry||allow==='ghcr.io/'+owner+'/atlas','This GHCR owner is not enabled')
  return registry
}
async function resolveImage(job,source,allow,change,request=fetch,packageAuth){
  change('ANALYZING')
  const registry=registryFor(job.repository,allow)
  check(/^[0-9a-f]{40}$/.test(job.commitSha),'Missing GitHub commit')
  const {info,dockerfile}=plan(source,job.options,true)
  if(allow==='ghcr.io/runatlas/managed')info.memory=256
  job.plan=info
  change('PLAN_READY')
  const path=registry.slice(8)
  const get=(url,headers)=>request(url,{headers,redirect:'error',signal:AbortSignal.timeout(20000)})
  let token=packageAuth?.registryToken
  if(!token){
    const auth=await get('https://ghcr.io/token?service=ghcr.io&scope=repository:'+path+':pull',packageAuth?{Authorization:'Basic '+packageAuth}:{})
    check(auth.ok,packageAuth
      ? 'GHCR denied the package token. Check read:packages access and package ownership.'
      : 'GHCR image unavailable. Use Deploy to build and pull through GitHub Actions.')
    token=(await auth.json()).token
  }
  check(token,'Missing registry authorization')
  const fixed=dockerfile.match(/^\s*FROM\s+--platform=linux\/(arm64|amd64)\b/im)?.[1]
  const target=job.options.architecture||fixed||job.buildImage?.arch
  change('RESOLVING_IMAGE')
  for(const arch of target?[target]:['arm64','amd64']){
    const url='https://ghcr.io/v2/'+path+'/manifests/'+job.commitSha+'-'+arch+(job.buildImage?'-'+job.id:'')
    const r=await get(url,{Authorization:'Bearer '+token,Accept:'application/vnd.oci.image.manifest.v1+json, application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.docker.distribution.manifest.list.v2+json'})
    if(r.status===404)continue
    check(r.ok,'GHCR denied the image request. Check package visibility.')
    const digest=r.headers.get('docker-content-digest')
    check(/^sha256:[a-f0-9]{64}$/.test(digest),'Missing GHCR image digest')
    check(!job.buildImage||job.buildImage.digest===digest,'The published digest does not match the GitHub Actions build')
    if(allow==='ghcr.io/runatlas/managed'){
      let manifest=await r.json()
      if(manifest.manifests){
        const child=manifest.manifests.find(m=>m.platform?.os==='linux'&&m.platform?.architecture===arch)
        check(/^sha256:[0-9a-f]{64}$/.test(child?.digest),'Missing target architecture')
        const sub=await get('https://ghcr.io/v2/'+path+'/manifests/'+child.digest,{Authorization:'Bearer '+token,Accept:'application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json'})
        check(sub.ok,'Unable to inspect platform image')
        manifest=await sub.json()
      }
      check(Array.isArray(manifest.layers)&&manifest.layers.every(l=>!l.urls&&Number.isSafeInteger(l.size)&&l.size>=0)&&manifest.layers.reduce((n,l)=>n+l.size,0)<=400*1024*1024,'Use an image under 400 MiB with registry-hosted layers')
    }
    job.image=registry+'@'+digest
    Object.assign(info,{architecture:arch,placementReason:'GitHub Actions image for '+job.commitSha.slice(0,8)})
    info.upgradeAdvice=advice(info)
    change('IMAGE_READY')
    return {privateImage:!!packageAuth,image:job.image,revision:job.commitSha,arch,fixedArm:fixed==='arm64',cpu:info.memory===256?330:750,ram:info.memory,port:info.port,healthPath:job.options.healthPath,staticSite:info.start==='nginx'}
  }
  throw Error('No published image for this commit. Check GitHub Actions and the GHCR tag for '+job.commitSha.slice(0,8))
}
module.exports={resolveImage,registryFor}
