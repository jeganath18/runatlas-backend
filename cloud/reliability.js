'use strict'
function restore(db,p,failed,cloud,now=Date.now()){
  const prior=db.jobs.find(j=>j.id===p.rollback)
  if(!prior||p.active!==failed.id||p.stopping||p.removing||failed.status!=='FAILED'||
    prior.slug!==p.slug||prior.environment==='preview'||prior.status!=='RUNNING'||!(prior.expiresAt>now)||
    prior.publicEgress&&!(cloud.config.publicEgress&&p.publicEgress)||
    cloud.scheduler.job(prior.id)?.owner!==p.owner||!cloud.healthyDeployment(prior.id))return false
  p.active=prior.id
  delete p.rollback
  delete prior.expiresAt
  prior.serving=true
  prior.events.push({status:'RUNNING',at:new Date(now).toISOString(),reason:'automatic rollback'})
  failed.restored=true
  failed.error='The release failed. RunAtlas restored the previous healthy version.'
  return true
}
function report(db,cloud){
  const now=Date.now()
  const recent=cloud.scheduler.get('SELECT count(*) AS n FROM nodes WHERE draining=0 AND seen>=?',now-45000)
  const apps=db.projects.filter(p=>p.active&&!p.stopping&&!p.removing)
  const runtime=!!recent.n&&apps.every(p=>!!cloud.healthyDeployment(p.active)||!!cloud.parked?.(p.active))
  return {api:true,runtime,checkedAt:new Date(now).toISOString()}
}
module.exports={restore,report}
