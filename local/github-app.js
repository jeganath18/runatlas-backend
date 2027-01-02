'use strict'
const fs=require('node:fs')
const path=require('node:path')
const {sign}=require('node:crypto')
const {check}=require('./plan')
const {isRepo}=require('./github')
function settings(){
  const file=path.resolve(__dirname,'../.env.local')
  const local=process.env.NODE_ENV!=='production'&&fs.existsSync(file)?require('dotenv').parse(fs.readFileSync(file)):{}
  return {...local,...process.env}
}
function jwt(env){
  const file=env.GITHUB_APP_PRIVATE_KEY_PATH
  check(file&&/^\d+$/.test(env.GITHUB_APP_ID),'Configure the GitHub App ID and key path')
  const stat=fs.lstatSync(file)
  check(stat.isFile()&&!(stat.mode&0o077),'GitHub App key must be owner-only')
  const now=Math.floor(Date.now()/1000)
  const encode=x=>Buffer.from(JSON.stringify(x)).toString('base64url')
  const data=encode({alg:'RS256',typ:'JWT'})+'.'+encode({iat:now-60,exp:now+480,iss:env.GITHUB_APP_ID})
  return data+'.'+sign('RSA-SHA256',Buffer.from(data),fs.readFileSync(file)).toString('base64url')
}
async function api(route,token,body,method=body?'POST':'GET'){
  const res=await fetch('https://api.github.com/'+route,{
    method,redirect:'error',signal:AbortSignal.timeout(20000),
    headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json','Content-Type':'application/json'},
    body:body?JSON.stringify(body):undefined})
  if(!res.ok)throw Object.assign(Error('GitHub App request failed ('+res.status+'). Check the installation and selected repository.'),{status:res.status})
  return res.status===204?undefined:res.json()
}
async function inspect(repo,env=settings(),request=api,auth=jwt){
  check(isRepo(repo),'Use owner/repository')
  const token=auth(env)
  const installation=await request('repos/'+repo+'/installation',token)
  check(installation.app_id===Number(env.GITHUB_APP_ID)&&installation.app_slug===env.GITHUB_APP_SLUG&&
    !installation.suspended_at&&installation.account.login.toLowerCase()===repo.split('/')[0].toLowerCase(),'Unexpected or suspended installation')
  const missing=['actions','contents','workflows','pull_requests'].filter(k=>installation.permissions[k]!=='write')
  const {token:read}=await request('app/installations/'+installation.id+'/access_tokens',token,
    {repositories:[repo.split('/')[1]],permissions:{contents:'read'}})
  check(read,'Read token unavailable')
  const data=await request('repos/'+repo,read)
  check(data.full_name.toLowerCase()===repo.toLowerCase(),'Repository changed')
  return {repository:data.full_name,repositoryId:data.id,branch:data.default_branch,private:data.private,missingWritePermissions:missing}
}
module.exports={inspect,settings,jwt,api}
if(require.main===module)inspect(process.argv[2]).then(console.log).catch(e=>{console.error(e.code||e.message);process.exitCode=1})
