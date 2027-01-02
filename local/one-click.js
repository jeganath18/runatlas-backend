'use strict'
const fs=require('node:fs')
const path=require('node:path')
const {setTimeout:wait}=require('node:timers/promises')
const {check,plan}=require('./plan')
const {api}=require('./github-app')
const {generate,assertCleanTree}=require('./workflow')
const identity=require('./action-identity')

const endpoint='/github/actions/handoff'
const branchPrefix='runatlas/deploy-'
const workflowPath='.github/workflows/atlas-one-click.yml'

function create({cancel,request=api,verify=identity.verify,sleep=wait}={}){
  const active=new Map()
  async function handoff(req,res){
    let claims
    try{claims=await verify(req.get('Authorization')?.match(/^Bearer (\S+)$/)?.[1])}
    catch{return res.sendStatus(401)}
    const build=active.get(claims.ref)
    if(!build||!identity.matches(claims,build))return res.sendStatus(403)
    if(build.done)return res.json({state:'done'})
    const {registryToken,arch,digest}=req.body||{}
    if(!/^[A-Za-z0-9._~+\/=\-]{16,4096}$/.test(registryToken||'')||
      !build.platforms.includes(arch)||!/^sha256:[a-f0-9]{64}$/.test(digest||''))return res.sendStatus(400)
    if(build.result&&(build.result.run!==claims.run_id||build.result.digest!==digest))return res.sendStatus(409)
    build.result??={registryToken,arch,digest,run:claims.run_id}
    return res.json({state:'waiting'})
  }

  async function start(job,project,meta,session,source,change,previous,checkHead){
    const ref='refs/heads/'+branchPrefix+job.id
    const branch=ref.slice('refs/heads/'.length)
    const repository=project.github.repository
    const repo='repos/'+repository
    const requestRepo=(route,body,method)=>request(repo+'/'+route,session.access,body,method)
    const build={branch,repository,repositoryId:meta.id,ownerId:meta.owner.id}
    const {info,dockerfile}=plan(source,job.options,true)
    const fixedArm=/^\s*FROM\s+--platform=linux\/arm64\b/im.test(dockerfile)
    const startArch=/^\s*FROM\s+--platform=linux\/(arm64|amd64)\b/im.exec(dockerfile)?.[1]||job.options.architecture||'arm64'
    const fallback=startArch==='arm64'&&!fixedArm&&!job.options.architecture
    build.platforms=fallback?['arm64','amd64']:[startArch]
    const base=await requestRepo('git/commits/'+job.commitSha)
    const tree=await requestRepo('git/trees/'+base.tree.sha+'?recursive=1')
    assertCleanTree(tree)
    // Keep unrelated GitHub workflows off the ephemeral branch, including broad push triggers.
    const workflowFiles=tree.tree.filter(file=>/^\.github\/workflows\/[^/]+\.ya?ml$/i.test(file.path))
    const clean=workflowFiles.length?await requestRepo('git/trees',{base_tree:base.tree.sha,
      tree:workflowFiles.map(file=>({path:file.path,type:'blob',mode:file.mode,sha:null}))}):base.tree
    const parent=await requestRepo('git/commits',{message:'Prepare isolated RunAtlas build branch',parents:[job.commitSha],tree:clean.sha})
    const files=generate(source)
    delete files['.github/workflows/atlas-build.yml']
    // Import only the active production image for this project, never an untrusted preview.
    const cache=previous?.id===project.active&&previous?.slug===job.slug&&previous?.environment==='production'&&
      previous.status==='RUNNING'&&/^sha256:[a-f0-9]{64}$/.test(previous.buildImage?.digest)&&
      build.platforms.includes(previous.buildImage.arch)?previous.buildImage:null
    files[workflowPath]=fs.readFileSync(path.join(__dirname,'templates/atlas-one-click.yml'),'utf8')
      .replace('@CACHE_DIGEST@',cache?.digest||'').replace('@CACHE_ARCH@',cache?.arch||'')
      .replace('@SCAN_ROOT@',require('./discovery').rootDir(project.github.root)||'.')
      .replace('@BUILD_ROOT@',require('./discovery').rootDir(project.github.root)||'.')
      .replace('@SOURCE_SHA@',job.commitSha).replace('@DEPLOYMENT@',job.id)
      .replace('@ARCH@',startArch).replace('@FALLBACK@',fallback?'yes':'no')
    const next=await requestRepo('git/trees',{base_tree:clean.sha,tree:Object.entries(files)
      .map(([path,content])=>({path,type:'blob',mode:'100644',content}))})
    const workflow=await requestRepo('git/commits',{message:'Build this deployment in GitHub Actions',parents:[parent.sha],tree:next.sha})
    build.workflowSha=workflow.sha
    let branchCreated=false
    const finish=async()=>{
      build.done=true
      delete build.result
      setTimeout(()=>active.delete(ref),60000).unref()
      if(!branchCreated)return
      try{
        const current=await requestRepo('git/ref/heads/'+branch)
        if([parent.sha,workflow.sha].includes(current.object?.sha))await requestRepo('git/refs/heads/'+branch,undefined,'DELETE')
      }catch{/* Preserve the result if branch cleanup is blocked by GitHub. */}
    }
    active.set(ref,build)
    try{
      await requestRepo('git/refs',{ref,sha:parent.sha})
      branchCreated=true
      await requestRepo('git/refs/heads/'+branch,{sha:workflow.sha,force:false},'PATCH')
      job.buildUrl='https://github.com/'+repository+'/actions?query=branch%3A'+encodeURIComponent(branch)
      job.plan=info
      change('BUILDING')
      const until=Date.now()+30*60*1000
      const query=new URLSearchParams({branch,event:'push',per_page:'5'})
      let verifyAt=Date.now()+20000
      while(Date.now()<until){
        if(checkHead&&Date.now()>=verifyAt&&!build.result){
          verifyAt=Date.now()+20000
          try{await checkHead()}catch(error){
            if(error.branchMoved||/changed or closed|paused/.test(error.message)){
              if(build.runId&&cancel)await cancel(project,build.runId).catch(()=>{})
              throw error
            }
          }
        }
        if(build.result){
          job.buildUrl='https://github.com/'+repository+'/actions/runs/'+build.result.run
          return {...build.result,finish}
        }
        const result=await requestRepo('actions/runs?'+query).catch(error=>{
          if(/\((429|5\d\d)\)|fetch failed|aborted|timeout/i.test(error.message))return {}
          throw error
        })
        const run=result.workflow_runs?.find(r=>r.head_sha===workflow.sha&&r.head_repository?.id===meta.id&&
          r.path?.split('@')[0]===workflowPath)
        if(run){
          if(Number.isSafeInteger(run.id))build.runId=run.id
          job.buildUrl='https://github.com/'+repository+'/actions/runs/'+run.id
          if(run.status==='completed')throw Error('GitHub Actions did not hand off the image. Open the build logs.')
        }
        await sleep(5000)
      }
      throw Error('GitHub Actions build timed out. Check Actions is enabled on this repository.')
    }catch(error){
      await finish()
      throw error
    }
  }
  return {start,handoff}
}
module.exports={create,endpoint}
