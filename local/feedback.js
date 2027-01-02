'use strict'
const {api}=require('./github-app')
function create(access,request=api,checks=process.env.RUNATLAS_GITHUB_CHECKS==='true'){
  const pipelines=new Map()
  function notify(p,j,state){
    if(!p?.githubUpdates||!j.oneClick||!j.commitSha||!['BUILDING','FAILED','RUNNING'].includes(state))return
    const pending=state==='BUILDING',ok=state==='RUNNING',sha=j.commitSha
    const title=pending?'Building':ok?(j.environment==='preview'?'Private preview ready':'Deployment live'):'Deployment failed'
    const url='https://app.runatlas.tech/deployments/'+p.slug
    const run=async()=>{
      if(!p.githubUpdates||p.removing)return
      const repo='repos/'+p.github.repository
      const warnings=[]
      if(checks)try{
        const token=await access.permission(p,{checks:'write'})
        const data={details_url:url,status:pending?'in_progress':'completed',...pending?{}:{conclusion:ok?'success':'failure'},
          output:{title,summary:'Open RunAtlas to review the release and logs.'}}
        if(j.checkId)await request(repo+'/check-runs/'+j.checkId,token,data,'PATCH')
        else j.checkId=(await request(repo+'/check-runs',token,{name:'RunAtlas / '+p.slug,head_sha:sha,...data})).id
      }catch{warnings.push('Checks')}
      if(j.pullNumber&&p.prPreviews){
        try{
          const token=await access.permission(p,{pull_requests:'write'})
          const body='**RunAtlas · '+p.slug+'** — '+title+' · `'+sha.slice(0,7)+'`\n\n[Open private preview and logs]('+url+') · Sign-in required. Previews expire after 30 minutes.'
          if(j.commentId)await request(repo+'/issues/comments/'+j.commentId,token,{body},'PATCH')
          else j.commentId=(await request(repo+'/issues/'+j.pullNumber+'/comments',token,{body})).id
        }catch{warnings.push('Pull requests')}
      }
      p.feedbackError=warnings.length?'GitHub update unavailable. Check write permissions for '+warnings.join(' and ')+'.':undefined
    }
    const task=(pipelines.get(j.id)||Promise.resolve()).then(run).catch(()=>{})
    pipelines.set(j.id,task)
    task.finally(()=>{if(pipelines.get(j.id)===task)pipelines.delete(j.id)})
    return task
  }
  return {notify}
}
module.exports={create}
