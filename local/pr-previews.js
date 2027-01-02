'use strict'
const {check}=require('./plan')

function eligible(pr,p,branch){
  return pr?.state==='open'&&!pr.draft&&pr.user?.id===p.github.userId&&
    pr.base?.repo?.id===p.github.repositoryId&&pr.base.ref===branch&&
    pr.head?.repo?.id===p.github.repositoryId&&pr.head.ref!==branch&&
    !pr.head.ref.startsWith('runatlas/')&&Number.isSafeInteger(pr.number)&&
    /^[a-f0-9]{40}$/.test(pr.head.sha)
}
function create({db,resolve,read,save,start,ready,discard,clock=Date.now}){
  let polling=false
  function identity(p){
    return {account:{login:p.github.repository.split('/')[0],id:p.github.userId},appOnly:true,workflowAccess:true,privateAccess:true}
  }
  async function open(p){
    const {repo,session,installed}=await resolve(identity(p),p.github.repository,p.github.repositoryId,false,true)
    check(installed&&repo.id===p.github.repositoryId&&repo.owner.id===p.github.userId,'Install the GitHub App on this repository')
    const path='repos/'+repo.full_name+'/pulls?state=open&sort=updated&direction=desc&per_page=100&base='+encodeURIComponent(repo.default_branch)
    return {prs:(await read(path,session.access)).filter(pr=>eligible(pr,p,repo.default_branch)),access:session.access}
  }
  async function configure(p,enabled){
    check(typeof enabled==='boolean'&&!p.removing,'Invalid preview settings')
    if(enabled&&!p.prPreviews){
      const {prs}=await open(p)
      check(db.projects.includes(p)&&!p.removing,'Project removed')
      // Do not unexpectedly build old PRs on first enable.
      p.prPreviews={seen:Object.fromEntries(prs.map(pr=>[pr.number,pr.head.sha])),checkedAt:clock()}
    }else if(!enabled)delete p.prPreviews
    save()
    return status(p)
  }
  function status(p){
    const config=p.prPreviews
    return {enabled:!!config,checkedAt:config?.checkedAt,error:config?.error,last:config?.last}
  }
  async function tick(){
    if(polling)return
    polling=true
    try{
      for(const p of db.projects){
        const config=p.prPreviews
        if(!config||p.removing||p.stopping||!p.active)continue
        try{
          const {prs,access}=await open(p)
          if(config!==p.prPreviews||!db.projects.includes(p)||p.removing||p.stopping||!p.active)continue
          config.checkedAt=clock()
          delete config.error
          const current=db.jobs.find(j=>j.id===p.preview)
          if(current?.pullNumber&&!prs.some(pr=>pr.number===current.pullNumber)&&prs.length<100&&ready(p)){
            delete p.preview
            save()
            await discard(current)
            continue
          }
          const next=prs.find(pr=>config.seen[pr.number]!==pr.head.sha)
          if(next&&(!current||current.pullNumber)&&ready(p)){
            const changed=await require('./insights').changed(p.github.repository,next.base.sha,next.head.sha,p.github.root,read,access)
            if(config!==p.prPreviews||p.removing||p.stopping||!p.active||!ready(p)||!db.projects.includes(p))continue
            if(!changed){
              config.seen[next.number]=next.head.sha
              if(current?.pullNumber===next.number){delete p.preview;await discard(current)}
              save()
              continue
            }
            const job=start(p,identity(p),next)
            config.seen[next.number]=next.head.sha
            config.last={number:next.number,sha:next.head.sha,id:job.id}
          }
          if(prs.length<100)for(const number of Object.keys(config.seen)){
            if(!prs.some(pr=>pr.number===Number(number)))delete config.seen[number]
          }
        }catch(e){
          config.error='Preview check delayed. Check the GitHub App, plan and available capacity.'
        }
        save()
      }
    }finally{polling=false}
  }
  async function verify(p,job){
    check(p.prPreviews&&p.active&&!p.stopping&&!p.removing,'Automatic previews are paused')
    const {prs}=await open(p)
    check(p.prPreviews&&prs.some(pr=>pr.number===job.pullNumber&&pr.head.sha===job.expectedCommit),
      'Pull request changed or closed. Preview skipped.')
  }
  return {tick,configure,status,verify}
}
module.exports={create,eligible}
