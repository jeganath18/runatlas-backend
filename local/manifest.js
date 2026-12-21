'use strict'
const {randomUUID}=require('node:crypto')
const fs=require('node:fs/promises')
const path=require('node:path')
const {check}=require('./plan')
const keep=/^(\.dockerignore|Dockerfile|package\.json|composer\.json|requirements\.txt|pyproject\.toml|pom\.xml|build\.gradle(\.kts)?|[\w.-]+\.csproj)$/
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
    for(const item of tree){
      const name=item.path
      if(item.type!=='blob'||item.mode==='120000')continue
      if(keep.test(name)){
        check(item.size<=262144&&/^[0-9a-f]{40}$/.test(item.sha),'Manifest too large')
        const blob=await get('git/blobs/'+item.sha)
        await fs.writeFile(path.join(dest,name),Buffer.from(blob.content,'base64'),{flag:'wx',mode:0o600})
      }else if(/^(artisan|composer\.lock|package-lock\.json|(app|main|server)\.py|\w+\/wsgi\.py)$/.test(name)){
        await fs.mkdir(path.dirname(path.join(dest,name)),{recursive:true})
        await fs.writeFile(path.join(dest,name),'present',{flag:'wx'})
      }
    }
    return {source,github:{userId:session.account.id,repositoryId:meta.id,repository:repo,private:meta.private,ref:branch,sha}}
  }catch(e){await fs.rm(dest,{recursive:true,force:true});throw e}
}
module.exports={snapshot}
