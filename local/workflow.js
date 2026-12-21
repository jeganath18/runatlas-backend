'use strict'
const fs=require('node:fs')
const path=require('node:path')
const github=require('./github')
const {plan,check}=require('./plan')
const {api}=require('./github-app')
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
  const parent=await request('commits/'+encodeURIComponent(meta.default_branch))
  check(parent.sha===p.github.sha,'Branch changed. Refresh with Deploy before creating a build PR.')
  const files=generate(path.join(dir,'imports',p.source))
  const tree=await request('git/trees/'+parent.commit.tree.sha+'?recursive=1')
  check(!tree.tree.some(({path})=>/(^|\/)(\.env|credentials\.json|service-account[^/]*\.json)$/.test(path)), 'Remove tracked .env or credential files before publishing a container. Rotate any credentials that were committed.')
  check(!tree.truncated&&!tree.tree.some(t=>Object.hasOwn(files,t.path)),'RunAtlas files already exist. Check Actions in GitHub.')
  const next=await request('git/trees',{base_tree:parent.commit.tree.sha,tree:Object.entries(files).map(([path,content])=>({path,type:'blob',mode:'100644',content}))})
  const commit=await request('git/commits',{message:'Build RunAtlas images with GitHub Actions',parents:[parent.sha],tree:next.sha})
  const head='runatlas/build-'+p.id.slice(0,8)
  await request('git/refs',{ref:'refs/heads/'+head,sha:commit.sha})
  const pr=await request('pulls',{base:meta.default_branch,head,title:'Publish RunAtlas images to GitHub Container Registry',body:'Review the generated Dockerfile and excluded files before merging. Default branch pushes use GitHub Actions minutes and GHCR storage in this account. Check package visibility before using private code. After the run succeeds, deploy from RunAtlas.'})
  return {url:pr.html_url}
}
module.exports={generate,propose}
