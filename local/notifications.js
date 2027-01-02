'use strict'

// Derive the inbox from the authenticated owner's existing release history.
// Never send build logs, environment values, private links or raw errors.
function inbox(db,owner){
  const projects=new Set(db.projects.filter(p=>p.owner===owner).map(p=>p.slug))
  const items=[]
  for(const job of db.jobs){
    if(!projects.has(job.slug))continue
    for(const [i,event] of (job.events||[]).entries()){
      if(!['RUNNING','FAILED'].includes(event.status))continue
      const title=event.reason==='automatic rollback'?'Previous version restored':
        event.status==='FAILED'?(job.restored?'Release failed · restored previous version':'Deployment failed'):
        event.release||(job.environment==='preview'?'Preview ready':'Deployment live')
      items.push({id:job.id+':'+i,slug:job.slug,title,at:event.at,failed:event.status==='FAILED'})
    }
  }
  items.sort((a,b)=>b.at.localeCompare(a.at)||b.id.localeCompare(a.id))
  const recent=items.slice(0,30)
  const read=new Set(db.readNotifications?.[owner])
  return recent.map(item=>({...item,read:read.has(item.id)}))
}
function attach(app,db,save){
  const owner=req=>'github:'+req.session.account.id
  app.get('/notifications',(req,res)=>res.json(inbox(db,owner(req))))
  app.post('/notifications/read',(req,res)=>{
    const key=owner(req)
    const ids=req.body?.ids
    if(!Array.isArray(ids)||ids.length>30)return res.sendStatus(400)
    db.readNotifications??={}
    db.readNotifications[key]=inbox(db,key).filter(item=>item.read||ids.includes(item.id)).map(item=>item.id)
    save()
    return res.json(inbox(db,key))
  })
}
module.exports={inbox,attach}
