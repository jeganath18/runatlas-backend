'use strict'
const {randomUUID}=require('node:crypto')
const fs=require('node:fs/promises')
const path=require('node:path')
const {check,nodeEntries}=require('./plan')
const keep=/^(\.dockerignore|Dockerfile|package\.json|composer\.json|requirements\.txt|pyproject\.toml|pom\.xml|build\.gradle(\.kts)?|[\w.-]+\.csproj)$/
const environmentTemplate=/^\.env(?:\.[a-z0-9_-]+)*\.(?:example|sample|template)$/i
async function snapshot(dir,meta,session,api){
  const repo=meta.full_name
  const branch=meta.default_branch
  const get=s=>api('repos/'+repo+'/'+s,session.access)
  const {sha}=await get('commits/'+encodeURIComponent(branch))
  check(/^[a-f0-9]{40}$/.test(sha),'Invalid SHA')
  const {tree,truncated}=await get('git/trees/'+sha+'?recursive=1')
  check(!truncated,'Project tree is too large')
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
    return {source,github:{userId:session.account.id,repositoryId:meta.id,repository:repo,private:meta.private,ref:branch,sha,
      declaredVariables:[...declared].sort().slice(0,100)}}
  }catch(e){await fs.rm(dest,{recursive:true,force:true});throw e}
}
module.exports={snapshot}
