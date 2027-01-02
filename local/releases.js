'use strict'
const {randomBytes}=require('node:crypto')
const {check}=require('./plan')
const previewMs=30*60000
const rollbackMs=60*60000
const accessPath='/.well-known/runatlas/preview-access'
const previewCookie='__Host-atlas_preview'
const previewHost=(id,base)=>'preview-'+id+'.'+base

function create({db,cloud,sessions,save,change,clock=Date.now}){
  const grants=new Map()
  const cleaning=new Set()
  const find=id=>db.jobs.find(j=>j.id===id)
  const healthy=j=>j?.status==='RUNNING'&&!!cloud.healthyDeployment(j.id)
  const available=(p,field)=>{
    const j=find(p[field])
    return j&&j.expiresAt>clock()&&healthy(j)?j:null
  }
  function status(p){
    const expose=j=>j&&({id:j.id,commit:j.commitSha,image:j.image,expiresAt:j.expiresAt})
    const preview=available(p,'preview')
    return {preview:expose(preview),rollback:expose(available(p,'rollback'))}
  }
  function issue(p,key){
    const j=available(p,'preview')
    check(j&&!p.removing&&!p.stopping,'Preview is no longer available')
    purgeGrants()
    check(grants.size<1000,'Too many preview access requests')
    const ticket=randomBytes(32).toString('hex')
    grants.set(ticket,{key,id:j.id,until:clock()+60000,ticket:true})
    return {url:'https://'+previewHost(j.id,cloud.config.base)+accessPath+'?ticket='+ticket}
  }
  function getGrant(value,id,ticket){
    const grant=grants.get(value)
    const session=grant&&sessions.get(grant.key)
    return !!grant&&grant.id===id&&grant.ticket===ticket&&grant.until>clock()&&session?.until>clock()&&
      db.projects.some(p=>p.preview===id&&p.github?.userId===session.account?.id)
  }
  function authorizePreview(id,req,res,url){
    const value=url.searchParams.get('ticket')
    if(url.pathname===accessPath&&req.method==='GET'){
      if(!getGrant(value,id,true))return false
      const grant=grants.get(value)
      grants.delete(value)
      const token=randomBytes(32).toString('hex')
      grants.set(token,{...grant,ticket:false,until:clock()+previewMs})
      res.writeHead(303,{Location:'/', 'Referrer-Policy':'no-referrer','Cache-Control':'no-store',
        'Set-Cookie':previewCookie+'='+token+'; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age='+previewMs/1000})
      res.end()
      return null
    }
    const token=req.headers.cookie?.match(/(?:^|; *)__Host-atlas_preview=([a-f0-9]{64})(?:;|$)/)?.[1]
    return getGrant(token,id,false)
  }
  function purgeGrants(){
    for(const [key,value] of grants)if(value.until<=clock())grants.delete(key)
  }
  async function discard(j){
    if(!j||cleaning.has(j.id))return
    if(['STOPPED','FAILED'].includes(j.status)){
      if(j.releaseCleanup){delete j.releaseCleanup;save()}
      return
    }
    cleaning.add(j.id)
    j.releaseCleanup=true
    save()
    try{
      await cloud.drainRequests?.(j.id)
      await cloud.remove(j.id);delete j.releaseCleanup;change(j,'STOPPED')}
    catch{save()}
    finally{cleaning.delete(j.id)}
  }
  function publish(p,j,{retainPrevious=true}={}){
    const previous=find(p.active),oldRollback=find(p.rollback)
    // Revert in-memory routing if the synchronous state write fails.
    const before=[p,j,previous].filter(Boolean).map(value=>[value,{...value},value.events?.length])
    delete p.rollback
    if(retainPrevious&&previous&&previous.id!==j.id){
      previous.expiresAt=clock()+rollbackMs
      p.rollback=previous.id
    }
    p.active=j.id
    if(p.preview===j.id)delete p.preview
    delete j.expiresAt
    j.environment='production'
    j.url='https://'+p.slug+'.'+cloud.config.base
    j.publishedAt=new Date(clock()).toISOString()
    try{change(j,'RUNNING',retainPrevious?'Deployment live':'Previous version restored')}
    catch(error){
      for(const [target,snapshot,length] of before){
        for(const key of Object.keys(target))if(!Object.hasOwn(snapshot,key))delete target[key]
        Object.assign(target,snapshot)
        if(length!==undefined)target.events.length=length
      }
      throw error
    }
    if(oldRollback&&oldRollback.id!==j.id&&oldRollback.id!==previous?.id)void discard(oldRollback)
    if(!retainPrevious&&previous&&previous.id!==j.id)void discard(previous)
  }
  function addPreview(p,j){
    const old=find(p.preview)
    p.preview=j.id
    j.expiresAt=clock()+previewMs
    change(j,'RUNNING','Preview ready')
    if(old)void discard(old)
  }
  let sweeping=false
  async function sweep(){
    if(sweeping)return
    sweeping=true
    try{
      purgeGrants()
      for(const p of db.projects){
        for(const field of ['preview','rollback']){
          const j=find(p[field])
          if(!p[field]||j&&j.status==='RUNNING'&&j.expiresAt>clock())continue
          delete p[field]
          save()
          await discard(j)
        }
      }
      for(const j of db.jobs.filter(x=>x.releaseCleanup))await discard(j)
    }finally{sweeping=false}
  }
  return {status,available,issue,authorizePreview,addPreview,publish,discard,sweep}
}

module.exports={create,previewHost}
