'use strict'
const {createCipheriv,createDecipheriv,createHmac,hkdfSync,randomBytes,timingSafeEqual}=require('node:crypto')
const {check}=require('./plan')
const github=require('./github')
const {api:hooks}=require('./github-app')

const endpoint='/webhooks/github/push'
const shaPattern=/^[a-f0-9]{40}$/
const now=()=>Date.now()
const hookUrl=id=>'https://api.runatlas.tech'+endpoint+'/'+id

function create({resolve,db,master,save,active,ready,start,authorize=github.authorize,read=github.api,request=hooks}){
  const key=hkdfSync('sha256',master,'runatlas','push deployment credentials v1',32)
  const records=db.pushDeployments??={}
  const configuring=new Set()
  let polling=false

  function seal(id,credentials){
    const nonce=randomBytes(12)
    const cipher=createCipheriv('aes-256-gcm',key,nonce)
    cipher.setAAD(Buffer.from(id))
    const body=Buffer.concat([cipher.update(JSON.stringify(credentials)),cipher.final()])
    return Buffer.concat([nonce,cipher.getAuthTag(),body]).toString('base64')
  }

  function open(id,record){
    const data=Buffer.from(record.sealed,'base64')
    const cipher=createDecipheriv('aes-256-gcm',key,data.subarray(0,12))
    cipher.setAAD(Buffer.from(id))
    cipher.setAuthTag(data.subarray(12,28))
    return JSON.parse(Buffer.concat([cipher.update(data.subarray(28)),cipher.final()]))
  }

  function status(project){
    const record=records[project.id]
    return {enabled:!!record,branch:record?.branch??project.github?.ref,
      paused:!!record&&!active(project),pending:!!record?.pending,error:record?.error}
  }

  async function configure(project,session,enabled){
    const id=project.id
    check(!configuring.has(id)&&!project.removing,'Project settings are busy')
    configuring.add(id)
    try{
      if(!enabled){
        await remove(project)
        return status(project)
      }
      check(active(project),'Deploy the project before enabling automatic redeploys')
      check(session.workflowAccess,'Reconnect GitHub to grant workflow access')
      check(!session.appOnly,'Use Reconnect GitHub in Repositories to grant webhook access, then enable automatic redeploys.')
      const repo=await authorize(session,project.github.repository)
      check(repo.id===project.github.repositoryId&&repo.owner.id===session.account.id&&repo.permissions.admin,
        'Repository ownership changed')
      const prior=records[id]
      const url=hookUrl(id)
      const config={url,content_type:'json',secret:randomBytes(32).toString('hex'),insecure_ssl:'0'}
      const route='repos/'+repo.full_name+'/hooks'
      const found=prior?.hookId||(await request(route+'?per_page=100',session.access)).find(hook=>hook.config?.url===url)?.id
      const changes={active:true,events:['push'],config}
      let hook
      if(found){
        try{hook=await request(route+'/'+found,session.access,changes,'PATCH')}
        catch(error){if(!error.message.includes('(404)'))throw error}
      }
      hook??=await request(route,session.access,{name:'web',...changes})
      check(Number.isSafeInteger(hook.id),'GitHub webhook setup failed')
      const credentials={secret:config.secret,session:{
        access:session.access,account:session.account,privateAccess:session.privateAccess,workflowAccess:session.workflowAccess
      }}
      const record={hookId:hook.id,branch:repo.default_branch,sealed:seal(id,credentials),
        lastSha:prior?.lastSha??active(project)?.commitSha,pending:true,deliveries:[]}
      if(project.removing||!db.projects.includes(project)){
        await removeHook(project,record,session.access).catch(()=>{})
        throw Error('Project cleanup is in progress')
      }
      records[id]=record
      save()
      return status(project)
    }finally{configuring.delete(id)}
  }

  async function removeHook(project,record,access){
    await request('repos/'+project.github.repository+'/hooks/'+record.hookId,access,undefined,'DELETE')
  }

  async function remove(project){
    const record=records[project.id]
    if(!record)return
    delete records[project.id]
    save()
    try{await removeHook(project,record,open(project.id,record).session.access)}catch{/* Revoked access cannot restore the local webhook. */}
  }

  function receive(req,res){
    const project=db.projects.find(item=>item.id===req.params.id)
    const record=project&&records[project.id]
    if(!record||project.removing)return res.sendStatus(404)
    const signature=req.get('X-Hub-Signature-256')||''
    if(!Buffer.isBuffer(req.body)||!/^sha256=[0-9a-f]{64}$/.test(signature))return res.sendStatus(401)
    const expected=createHmac('sha256',open(project.id,record).secret).update(req.body).digest()
    if(!timingSafeEqual(expected,Buffer.from(signature.slice(7),'hex')))return res.sendStatus(401)
    if(req.get('X-GitHub-Event')!=='push')return res.sendStatus(204)
    let push
    try{push=JSON.parse(req.body)}catch{return res.sendStatus(400)}
    if(push?.repository?.id!==project.github.repositoryId||push.ref!=='refs/heads/'+record.branch||
      push.deleted||!shaPattern.test(push.after||'')||push.after==='0'.repeat(40))return res.sendStatus(204)
    const delivery=req.get('X-GitHub-Delivery')||''
    if(!/^[a-f0-9-]{36}$/i.test(delivery))return res.sendStatus(400)
    if(record.deliveries.includes(delivery))return res.sendStatus(204)
    record.deliveries=[...record.deliveries.slice(-31),delivery]
    record.pending=true
    save()
    return res.sendStatus(202)
  }

  async function tick(){
    if(polling)return
    polling=true
    try{
      for(const project of db.projects){
        const record=records[project.id]
        if(!record?.pending||configuring.has(project.id)||record.retryAt>now()||!ready(project))continue
        const delivery=record.deliveries.at(-1)
        try{
          const {session}=open(project.id,record)
          const {repo,session:source,installed}=resolve?await resolve(session,project.github.repository,project.github.repositoryId):
            {repo:await authorize(session,project.github.repository),session}
          check(repo.id===project.github.repositoryId&&repo.owner.id===session.account.id&&(installed||repo.permissions?.admin),
            'Repository ownership changed')
          check(repo.default_branch===record.branch,'Refresh the connection to deploy the new default branch')
          const {sha}=await read('repos/'+repo.full_name+'/commits/'+encodeURIComponent(record.branch),source.access)
          check(shaPattern.test(sha),'Invalid commit')
          if(records[project.id]!==record||configuring.has(project.id)||!ready(project))continue
          const current=active(project)
          const repeated=sha===record.lastSha&&current.commitSha===record.lastBaseSha
          const deploy=sha!==current.commitSha&&!repeated&&await require('./insights').changed(repo.full_name,current.commitSha,sha,project.github.root,read,source.access)
          if(records[project.id]!==record||!ready(project)||current!==active(project)&&current.id!==active(project)?.id)continue
          record.pending=record.deliveries.at(-1)!==delivery
          delete record.error
          delete record.retryAt
          if(deploy)start(project,session,current.options,sha)
          record.lastSha=sha
          record.lastBaseSha=current.commitSha
          save()
        }catch(error){
          record.pending=true
          record.retryAt=now()+(error.githubUnauthorized?3600000:60000)
          record.error=error.message
          save()
        }
      }
    }finally{polling=false}
  }

  function retry(project,sha){
    const record=project&&records[project.id]
    if(!record)return
    if(record.lastSha===sha)delete record.lastSha
    record.pending=true
    save()
  }
  return {status,configure,receive,tick,retry,remove}
}
module.exports={create,endpoint}
