'use strict'
const fs=require('node:fs/promises')
const path=require('node:path')
const {check,plan}=require('./plan')
const {assertCleanTree}=require('./workflow')
const markers=/^(Dockerfile|package\.json|pom\.xml|build\.gradle(?:\.kts)?|requirements\.txt|pyproject\.toml|server\.py|artisan|[\w.-]+\.csproj)$/
function rootDir(root=''){
  check(typeof root==='string'&&root.length<=180&&(!root||root.split('/').every(part=>
    /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(part)&&!['node_modules','vendor','dist','target','__pycache__'].includes(part))),
    'Choose a supported project folder')
  return root
}
function roots(tree){
  const candidates=new Set()
  for(const item of tree){
    if(item.type!=='blob'||item.mode==='120000')continue
    const parts=item.path.split('/')
    const file=parts.pop()
    if(parts.at(-1)==='runatlas-static'?file!=='index.html':!markers.test(file))continue
    try{candidates.add(rootDir(parts.join('/')))}catch{/* skip unsupported folders */}
  }
  return [...candidates].sort()
}
function scoped(tree,root){
  const prefix=rootDir(root)?root+'/':''
  return tree.filter(item=>item.path.startsWith(prefix)).map(item=>({...item,path:item.path.slice(prefix.length)}))
}
async function inspect(dir,repo,session,api,selected){
  const manifest=require('./manifest')
  const revision=await manifest.revision(repo,session,api)
  const folders=roots(revision.tree)
  if(!folders.length)return {folders,error:'No deployable folder found. Add a supported manifest or Dockerfile.'}
  check(folders.length<=250,'Too many service folders. Use a smaller repository.')
  const root=selected===undefined?folders[0]:rootDir(selected)
  check(folders.includes(root),'The selected folder is no longer available')
  const result={folders,root,sha:revision.sha}
  let draft
  try{
    assertCleanTree(revision)
    draft=await manifest.snapshot(dir,repo,session,api,undefined,root,revision)
    if(draft.github.staticSite)return {...result,framework:'Static site',runtime:'static',warning:'All supported web assets in this folder will be public. No container or build step is needed.'}
    const {info}=plan(path.join(dir,'imports',draft.source),{port:draft.github.portHint},true)
    const names=new Set(scoped(revision.tree,root).map(i=>i.path))
    return {...result,framework:info.framework||'Dockerfile',runtime:info.runtime,port:info.port,
      build:info.build,start:Array.isArray(info.start)?info.start.join(' '):info.start,
      variables:draft.github.declaredVariables,architecture:info.architecture,
      warning:draft.github.loopback?'This app may listen on localhost. Bind to 0.0.0.0 to accept traffic.':info.runtime==='node'&&!names.has('package-lock.json')?'No npm lockfile. Commit one for reproducible builds.':undefined}
  }catch(error){
    return {...result,error:error.code?'Could not inspect this folder.':error.message}
  }finally{
    if(draft)await fs.rm(path.join(dir,'imports',draft.source),{recursive:true,force:true})
  }
}
module.exports={rootDir,roots,scoped,inspect}
