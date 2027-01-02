'use strict'
const day=86400000
function renew(session,now,lifetime){
  // Extend only an authenticated active browser, never an expired session or API token.
  if(session.until<=now||session.until-now>lifetime-day)return false
  session.startedAt??=session.until-lifetime
  const until=Math.min(now+lifetime,session.startedAt+30*day)
  if(until<=session.until)return false
  session.until=until
  return true
}
function reconnect(db,previous,current,oldKey,newKey,now){
  if(!previous||previous.until<=now||!current.workflowAccess||!current.account?.id||
    current.account.id!==previous.account?.id)return false
  let changed=false
  for(const project of db.projects){
    const record=db.agentAccess?.[project.id]
    if(project.github?.userId!==current.account.id||record?.key!==oldKey||record.until<=now)continue
    record.key=newKey
    changed=true
  }
  return changed
}
module.exports={renew,reconnect}
