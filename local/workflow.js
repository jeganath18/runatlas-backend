'use strict'
const fs=require('node:fs')
const path=require('node:path')
const github=require('./github')
const {plan,check}=require('./plan')
const {api}=require('./github-app')
function assertCleanTree(tree){
  check(!tree.truncated,'Project tree is too large')
  const credentials=tree.tree.some(({path})=>{
    const name=path.split('/').at(-1).toLowerCase()
    return /^(?:credentials\.json|service-account[^/]*\.json)$/.test(name)||
      /^\.env(?:\..+)?$/.test(name)&&!/^\.env(?:\.[^.]+)*\.(?:example|sample|template)$/.test(name)
  })
  if(credentials)throw Object.assign(Error('Remove tracked .env or credential files before building. Rotate the committed credentials and set replacements in Runtime environment variables.'),{reason:'TRACKED_CREDENTIALS'})
}
function generate(root){
  const {dockerfile,info}=plan(root,{},true)
  const ignore=path.join(root,'.dockerignore')
  return {
    '.github/workflows/atlas-build.yml':fs.readFileSync(path.join(__dirname,'templates/atlas-build.yml'),'utf8'),
    '.github/atlas/Dockerfile':(info.start==='nginx'?dockerfile.replace('FROM node:', 'FROM --platform=$BUILDPLATFORM node:'):dockerfile).trimEnd()+'\n',
    '.github/atlas/Dockerfile.dockerignore':(fs.existsSync(ignore)?fs.readFileSync(ignore,'utf8'):'')+
      '\n**/.git\n**/.github\n**/.env*\n**/.npmrc\n**/.ssh\n**/.aws\n**/*.pem\n**/*.key\n**/credentials.json\n**/service-account*.json\n**/node_modules\n**/vendor\n**/bin\n**/obj\n'
  }
}
async function propose(session,p,dir){
  check(session.workflowAccess,'Sign in with workflow access to create a build pull request.')
  const meta=await github.authorize(session,p.github.repository)
  check(meta.id===p.github.repositoryId&&meta.owner.id===session.account.id&&meta.permissions.admin,'Repository owner required')
  const request=(route,data)=>api('repos/'+meta.full_name+'/'+route,session.access,data)
  const head='runatlas/build-'+p.id.slice(0,8)
  const summary=pr=>{
    check(Number.isSafeInteger(pr.number)&&pr.number>0,'GitHub did not return a pull request number')
    return {number:pr.number,branch:meta.default_branch,url:'https://github.com/'+meta.full_name+'/pull/'+pr.number}
  }
  const query=new URLSearchParams({state:'open',head:meta.owner.login+':'+head,base:meta.default_branch})
  const existing=(await request('pulls?'+query)).find(pr=>pr.head?.ref===head&&pr.head.repo?.id===meta.id)
  if(existing)return summary(existing)
  const parent=await request('commits/'+encodeURIComponent(meta.default_branch))
  const refreshed=parent.sha===p.github.sha?null:await require('./manifest').snapshot(dir,meta,session,api)
  let files
  const source=path.join(dir,'imports',refreshed?.source||p.source)
  try{
    check(!refreshed||refreshed.github.sha===parent.sha,'The default branch changed during setup. Try creating the build PR again.')
    files=generate(source)
  }finally{
    if(refreshed)fs.rmSync(source,{recursive:true,force:true})
  }
  const tree=await request('git/trees/'+parent.commit.tree.sha+'?recursive=1')
  assertCleanTree(tree)
  check(!tree.tree.some(t=>Object.hasOwn(files,t.path)),'RunAtlas files already exist. Check Actions in GitHub.')
  const next=await request('git/trees',{base_tree:parent.commit.tree.sha,tree:Object.entries(files).map(([path,content])=>({path,type:'blob',mode:'100644',content}))})
  const commit=await request('git/commits',{message:'Build RunAtlas images with GitHub Actions',parents:[parent.sha],tree:next.sha})
  await request('git/refs',{ref:'refs/heads/'+head,sha:commit.sha})
  const pr=await request('pulls',{base:meta.default_branch,head,title:'Publish RunAtlas images to GitHub Container Registry',body:'Review the generated Dockerfile and excluded files before merging. Default branch pushes use GitHub Actions minutes and GHCR storage in this account. RunAtlas waits for the merge commit to publish before starting the requested deployment. A private GHCR image requires package-read credentials.'})
  return summary(pr)
}
module.exports={generate,propose,assertCleanTree}
