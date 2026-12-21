'use strict'
const {check}=require('./plan')
const github=require('./github')
const {api}=require('./github-app')

const waiting=state=>state==='waiting-merge'||state==='waiting-build'
const timeout=45*60*1000

function summary(record){
  return record?{state:record.state,url:record.url,error:record.error,jobId:record.jobId}:null
}

async function buildStatus(project,record,session,request=api){
  const route='repos/'+project.github.repository
  const pr=await request(route+'/pulls/'+record.number,session.access)
  check(pr.base?.ref===record.branch&&pr.base.repo?.id===project.github.repositoryId,'Build pull request no longer targets the imported repository')
  if(!pr.merged)return pr.state==='closed'?{state:'cancelled',error:'Build pull request closed without being merged.'}:{state:'waiting-merge'}
  const sha=pr.merge_commit_sha
  check(/^[a-f0-9]{40}$/.test(sha),'GitHub did not report the merged commit')
  const query=new URLSearchParams({head_sha:sha,branch:record.branch,per_page:'10'})
  const runs=await request(route+'/actions/workflows/atlas-build.yml/runs?'+query,session.access).catch(error=>{
    // GitHub may not recognize the added workflow immediately after the merge.
    if(error.message.includes('(404)'))return {workflow_runs:[]}
    throw error
  })
  const run=runs.workflow_runs?.find(item=>item.head_sha===sha&&item.head_branch===record.branch&&item.head_repository?.id===project.github.repositoryId&&['push','workflow_dispatch'].includes(item.event))
  if(!run||run.status!=='completed')return {state:'waiting-build'}
  if(run.conclusion!=='success')return {state:'failed',error:'GitHub Actions did not publish an image. Check the build run before deploying.'}
  const head=await request(route+'/commits/'+encodeURIComponent(record.branch),session.access)
  check(head.sha===sha,'The default branch moved after the merge. Review the latest build and deploy manually.')
  return {state:'ready',sha}
}

function createAutoBuild({db,dir,sessions,save,startDeployment,inspect=buildStatus,propose=require('./workflow').propose}){
  db.buildWatches??={}
  const packageTokens=new Map()
  let checking=false

  function setState(record,state,error){
    Object.assign(record,{state,error})
    if(!waiting(state))packageTokens.delete(record.id)
    save()
  }

  async function prepare(project,session,sessionKey,options,packageToken){
    check(!project.removing&&!project.stopping,'Project cleanup is in progress')
    check(session.workflowAccess,'Sign in again to grant GitHub repository and workflow permissions.')
    const known=db.buildWatches[project.id]
    if(known?.state==='preparing'||waiting(known?.state))return summary(known)
    const active=Object.values(db.buildWatches).filter(record=>record.state==='preparing'||waiting(record.state))
    check(active.length<20&&active.filter(record=>record.owner===project.owner).length<2,'Too many automatic builds in progress. Try again later.')
    const record={id:project.id,state:'preparing',owner:project.owner,sessionKey,options,until:Date.now()+timeout}
    db.buildWatches[project.id]=record
    save()
    try{
      Object.assign(record,await propose(session,project,dir))
      if(project.removing||!db.projects.includes(project))return null
      if(packageToken)packageTokens.set(project.id,packageToken)
      setState(record,'waiting-merge')
    }catch(error){
      setState(record,'failed',error.message)
    }
    return summary(record)
  }

  async function tick(){
    if(checking)return
    checking=true
    try{
      for(const id of packageTokens.keys())if(!waiting(db.buildWatches[id]?.state))packageTokens.delete(id)
      await Promise.all(Object.values(db.buildWatches).filter(record=>waiting(record.state)).map(async record=>{
        const project=db.projects.find(p=>p.id===record.id)
        if(!project||project.removing){setState(record,'cancelled');return}
        if(record.until<=Date.now()){setState(record,'failed','Automatic deploy expired. Check GitHub Actions and deploy manually.');return}
        const session=sessions.get(record.sessionKey)
        if(!session||session.until<=Date.now()||session.account?.id!==project.github.userId||!session.workflowAccess){
          setState(record,'failed','GitHub session ended. Sign in again and deploy manually.')
          return
        }
        try{
          const next=await inspect(project,record,session)
          if(!db.projects.includes(project)||project.removing||!waiting(record.state))return
          if(next.state==='ready'){
            const repo=await github.authorize(session,project.github.repository)
            check(repo.id===project.github.repositoryId&&repo.owner.id===session.account.id&&repo.permissions.admin&&repo.default_branch===record.branch,'Repository ownership or default branch changed')
            if(!db.projects.includes(project)||project.removing||!waiting(record.state))return
            const job=startDeployment(project,record.sessionKey,session,record.options,packageTokens.get(record.id),next.sha,record)
            record.jobId=job.id
            setState(record,'queued')
          }else if(next.state!==record.state)setState(record,next.state,next.error)
        }catch(error){
          // Retry transient service failures within the same bounded watch window.
          if(!waiting(record.state)||!db.projects.includes(project))return
          if(/\((429|5\d\d)\)|timed out|fetch failed/i.test(error.message))return
          setState(record,'failed',error.message)
        }
      }))
    }finally{checking=false}
  }

  for(const record of Object.values(db.buildWatches))if(record.state==='preparing')setState(record,'failed','Build setup was interrupted. Check GitHub before retrying.')
  const timer=setInterval(()=>void tick().catch(()=>console.error('Automatic build polling failed')),15000)
  timer.unref()
  function cancel(project){
    const record=db.buildWatches[project.id]
    check(waiting(record?.state),'No automatic deployment is waiting')
    setState(record,'cancelled')
    return summary(record)
  }
  return {prepare,tick,cancel,summary:project=>summary(db.buildWatches[project.id])}
}

module.exports={buildStatus,createAutoBuild}
