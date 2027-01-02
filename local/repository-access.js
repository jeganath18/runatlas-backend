'use strict'
const github=require('./github')
const app=require('./github-app')
const {check}=require('./plan')

// OAuth establishes identity. Never use an installation token as a user credential.
function create(env,request=app.api,sign=app.jwt){
  const enabled=env.RUNATLAS_APP_ENABLED==='true'
  async function installation(session){
    check(!session.appOnly||enabled,'Reconnect GitHub to continue')
    if(!enabled||!session.workflowAccess)return
    const {id,login}=session.account
    check(Number.isSafeInteger(id)&&/^[a-z0-9-]+$/i.test(login),'Invalid GitHub identity')
    const token=sign(env)
    let info
    try{info=await request('users/'+login+'/installation',token)}
    catch(e){
      if(e.status===404&&!session.appOnly)return
      if(e.status===404)throw Error('Install the RunAtlas GitHub App on your account first.')
      throw e
    }
    check(info.app_id===Number(env.GITHUB_APP_ID)&&info.app_slug===env.GITHUB_APP_SLUG&&
      Number.isSafeInteger(info.id)&&info.account?.id===id&&info.account.type==='User'&&!info.suspended_at,
      'Check your GitHub App installation and account.')
    return async body=>{
      const data=await request('app/installations/'+info.id+'/access_tokens',token,body)
      check(data.token&&Date.parse(data.expires_at)>Date.now()+60000,'GitHub installation token unavailable')
      return data.token
    }
  }
  async function list(session,page){
    check(Number.isInteger(page)&&page>0&&page<=1000,'Invalid page')
    const mint=await installation(session)
    if(!mint)return github.list(session,page)
    const token=await mint({permissions:{metadata:'read'}})
    const {repositories}=await request('installation/repositories?per_page=30&page='+page,token)
    return repositories.filter(r=>r.owner?.id===session.account.id&&(!r.private||session.privateAccess))
      .map(r=>({id:r.id,repository:r.full_name,private:r.private,defaultBranch:r.default_branch}))
  }
  async function resolve(session,name,expectedId,write=false,pulls=false){
    check(github.isRepo(name),'Use owner/repository')
    const mint=await installation(session)
    if(!mint)return {session,repo:await github.authorize(session,name)}
    const [owner,repoName]=name.split('/')
    check(owner.toLowerCase()===session.account.login.toLowerCase()&&!['.','..'].includes(repoName),'Import your own GitHub repository')
    const permissions=write?{contents:'write',workflows:'write',actions:'read'}:pulls?{contents:'read',pull_requests:'read'}:{contents:'read'}
    const access=await mint({...expectedId?{repository_ids:[expectedId]}:{repositories:[repoName]},permissions})
    const repo=await request('repos/'+name,access)
    check(repo.owner?.id===session.account.id&&repo.full_name.toLowerCase()===name.toLowerCase()&&
      (!expectedId||repo.id===expectedId)&&(!repo.private||session.privateAccess),'Repository ownership or access changed')
    return {session:{...session,access},repo,installed:true}
  }
  async function permission(p,permissions){
    const {repository,userId,repositoryId}=p.github
    const session={account:{id:userId,login:repository.split('/')[0]},appOnly:true,workflowAccess:true}
    const mint=await installation(session)
    check(mint&&Number.isSafeInteger(repositoryId),'Install the GitHub App')
    return mint({repository_ids:[repositoryId],permissions})
  }
  return {list,resolve,enabled,permission}
}
module.exports={create}
