'use strict'
const {randomUUID}=require('node:crypto')
const fs=require('node:fs/promises')
const path=require('node:path')
const {check,nodeEntries}=require('./plan')
const keep=/^(\.dockerignore|Dockerfile|package\.json|composer\.json|requirements\.txt|pyproject\.toml|pom\.xml|build\.gradle(\.kts)?|[\w.-]+\.csproj)$/
const environmentTemplate=/^\.env(?:\.[a-z0-9_-]+)*\.(?:example|sample|template)$/i
async function revision(meta,session,api,ref){
  const repo=meta.full_name
  const branch=ref||meta.default_branch
  const get=s=>api('repos/'+repo+'/'+s,session.access)
  const {sha}=await get('commits/'+encodeURIComponent(branch))
  check(/^[a-f0-9]{40}$/.test(sha),'Invalid SHA')
  const {tree,truncated}=await get('git/trees/'+sha+'?recursive=1')
  check(!truncated,'Project tree is too large')
  return {sha,tree,branch}
}
async function snapshot(dir,meta,session,api,ref,root='',loaded){
  const repo=meta.full_name
  const get=s=>api('repos/'+repo+'/'+s,session.access)
  const {sha,tree:full,branch}=loaded||await revision(meta,session,api,ref)
  const {scoped,roots}=require('./discovery')
  const tree=scoped(full,root)
  if(root)check(roots(full).includes(root),'Service folder not found')
  const source=randomUUID(),dest=path.join(dir,'imports',source)
  await fs.mkdir(dest,{recursive:true,mode:0o700})
  try{
    let entries=[]
    const declared=new Set()
    let templatesChecked=0
    for(const item of tree){
      const name=item.path
      if(item.type!=='blob'||item.mode==='120000')continue
      if(environmentTemplate.test(name)&&item.size<=16384&&templatesChecked<8&&/^[a-f0-9]{40}$/.test(item.sha)){
        templatesChecked++
        const blob=await get('git/blobs/'+item.sha)
        const values=require('dotenv').parse(Buffer.from(blob.content,'base64'))
        Object.keys(values).filter(require('./runtime-env').validName).forEach(name=>declared.add(name))
      }else if(keep.test(name)){
        check(item.size<=262144&&/^[0-9a-f]{40}$/.test(item.sha),'Manifest too large')
        const blob=await get('git/blobs/'+item.sha)
        const contents=Buffer.from(blob.content,'base64')
        await fs.writeFile(path.join(dest,name),contents,{flag:'wx',mode:0o600})
        if(name==='package.json'){
          try{entries=nodeEntries(JSON.parse(contents))}catch{/* Let the planner report an invalid manifest. */}
        }
      }else if(/^(artisan|composer\.lock|package-lock\.json|(app|main|server)\.py|\w+\/wsgi\.py)$/.test(name)){
        await fs.mkdir(path.dirname(path.join(dest,name)),{recursive:true})
        await fs.writeFile(path.join(dest,name),'present',{flag:'wx'})
      }
    }
    const files=new Set(tree.filter(item=>item.type==='blob'&&item.mode!=='120000').map(item=>item.path))
    for(const name of entries.filter(name=>files.has(name))){
      await fs.mkdir(path.dirname(path.join(dest,name)),{recursive:true})
      await fs.writeFile(path.join(dest,name),'present',{flag:'wx',mode:0o600})
    }
    const staticSite=root.split('/').at(-1)==='runatlas-static'
    const server=tree.find(v=>v.type==='blob'&&v.mode!=='120000'&&/^(server|app|index)\.[cm]?js$/.test(v.path)&&v.size<=65536&&/^[a-f0-9]{40}$/.test(v.sha))
    let portHint,loopback
    if(server&&files.has('package.json')&&!files.has('Dockerfile')&&!staticSite){
      const pkg=JSON.parse(await fs.readFile(path.join(dest,'package.json'),'utf8'))
      if(!pkg.scripts?.build&&(!pkg.scripts?.start||pkg.scripts.start.includes(server.path))){
        const text=Buffer.from((await get('git/blobs/'+server.sha)).content,'base64').toString('utf8')
        portHint=require('./insights').portHint(text)
        loopback=/\.listen\([^)]*['"](?:localhost|127\.0\.0\.1)['"]/.test(text)||undefined
      }
    }
    return {source,github:{...(staticSite?{staticSite}:{}),...(portHint?{portHint}:{}),...(loopback?{loopback}:{}),...(root?{root}:{}),userId:session.account.id,repositoryId:meta.id,repository:repo,private:meta.private,ref:branch,sha,
      declaredVariables:[...declared].sort().slice(0,100)}}
  }catch(e){await fs.rm(dest,{recursive:true,force:true});throw e}
}
module.exports={snapshot,revision}
