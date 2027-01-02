'use strict'
const {check}=require('./plan')
const plans=require('../cloud/plans')
const validOwner=value=>typeof value==='string'&&/^github:[1-9]\d{0,15}$/.test(value)

function attach(app,{db,save,cloud,activeDeployment,payment}){
  const isAdmin=req=>cloud.config.users.includes(req.session.account?.id)
  function audit(req,action,target){
    if(!req.adminAccess)return
    db.adminAudit=[...(db.adminAudit||[]).slice(-499),{actor:req.session.account.id,action,target,at:Date.now()}]
    save()
  }

  const ledgers=[['UPI',db=>db.payments],['Razorpay',db=>db.gatewayOrders],['Razorpay test',db=>db.gatewaySandboxOrders]]
  function payments(owner){
    return ledgers.flatMap(([method,get])=>(get(db)||[]).filter(order=>(order.owner||order.key?.split(':').slice(0,2).join(':'))===owner)
      .map(order=>({id:order.id,method,state:order.state,plan:order.plan||'monthly',currency:order.currency||'INR',amount:method==='UPI'?order.amount:order.amount/100,
        reference:method==='UPI'?order.utr:order.linkId,createdAt:order.createdAt??order.submitted,
        reviewedAt:order.reviewed??order.confirmedAt})))
      .sort((a,b)=>b.createdAt-a.createdAt)
  }
  const account=owner=>db.adminAccounts?.[owner]
  function owners(){
    return [...new Set([...(Object.keys(db.adminAccounts||{})),...Object.keys(db.subscriptions||{}),
      ...Object.keys(db.adminGrants||{}),...db.projects.map(p=>p.owner),
      ...ledgers.flatMap(([,get])=>(get(db)||[]).map(o=>o.owner||o.key?.split(':').slice(0,2).join(':')))])].filter(validOwner)
  }
  app.use('/admin',(req,res,next)=>{
    if(!isAdmin(req))return res.sendStatus(403)
    req.adminAccess=true
    next()
  })
  app.get('/admin/onboarding',(_req,res)=>{
    const since=Date.now()-7*86400000
    const cohort=Object.values(db.adminAccounts||{}).filter(account=>account.firstSeen>=since)
    const times=cohort.filter(account=>account.firstHealthy).map(account=>account.firstHealthy-account.firstSeen).sort((a,b)=>a-b)
    const middle=Math.floor(times.length/2)
    const failures={}
    for(const account of cohort){
      if(account.firstFailure)failures[account.firstFailure]=(failures[account.firstFailure]||0)+1
    }
    res.json({signedIn:cohort.length,imported:cohort.filter(account=>account.firstImport).length,
      queued:cohort.filter(account=>account.firstQueue).length,healthy:times.length,
      medianMinutes:times.length?Math.round((times[middle]+times[Math.floor((times.length-1)/2)])/120000):null,
      failures})
  })
  app.get('/admin/users',(req,res)=>{
    const query=typeof req.query.q==='string'?req.query.q.trim().toLowerCase().slice(0,80):''
    const page=Math.max(0,Math.min(10000,Number.parseInt(req.query.page,10)||0))
    const list=owners().map(owner=>({owner,login:account(owner)?.login||
      db.projects.find(p=>p.owner===owner)?.github?.repository?.split('/')[0]}))
      .filter(user=>user.owner.includes(query)||user.login?.toLowerCase().includes(query))
      .sort((a,b)=>(a.login||a.owner).localeCompare(b.login||b.owner)||a.owner.localeCompare(b.owner))
    res.json({users:list.slice(page*50,(page+1)*50),more:list.length>(page+1)*50})
  })
  app.use('/admin/users/:owner',(req,res,next)=>{
    if(!validOwner(req.params.owner)||!owners().includes(req.params.owner))return res.sendStatus(404)
    next()
  })
  app.get('/admin/users/:owner',(req,res)=>{
    const {owner}=req.params
    const orders=payments(owner)
    const page=Math.max(0,Math.min(10000,Number.parseInt(req.query.page,10)||0))
    res.json({owner,account:account(owner),note:db.adminNotes?.[owner],plan:plans.accountPlan(db,owner),
      payments:orders.slice(page*50,(page+1)*50),morePayments:orders.length>(page+1)*50,
      projects:db.projects.filter(p=>p.owner===owner).map(p=>({
        slug:p.slug,displayName:p.displayName,repository:p.github?.repository,term:plans.status(db,p),deployment:activeDeployment(p),
        latest:db.jobs.findLast(j=>j.slug===p.slug)?.status,
        deployments:db.jobs.filter(j=>j.slug===p.slug).slice(-10).reverse()
          .map(j=>({id:j.id,status:j.status,createdAt:j.createdAt,architecture:j.plan?.architecture,commit:j.commitSha})),
        analytics:cloud.analytics?.read(p.id)||[],
        domains:db.domains.filter(d=>d.projectId===p.id).map(d=>({id:d.id,hostname:d.hostname,status:d.status,tlsStatus:d.tlsStatus,instructions:d.instructions}))
      }))
    })
  })
  app.post('/admin/users/:owner/note',(req,res)=>{
    const {owner}=req.params
    check(typeof req.body?.note==='string'&&req.body.note.length<=500,'Use a note of up to 500 characters')
    db.adminNotes??={}
    if(req.body.note.trim())db.adminNotes[owner]=req.body.note.trim()
    else delete db.adminNotes[owner]
    audit(req,'Update user note',owner)
    res.sendStatus(204)
  })
  app.post('/admin/users/:owner/plan',(req,res)=>{
    const {owner}=req.params
    const {days}=req.body||{}
    check(Number.isInteger(days)&&days>=0&&days<=90,'Choose 0 to 90 days')
    db.adminGrants??={}
    if(days){
      check(plans.hasRoom(db,owner,Date.now(),cloud),'No worker capacity for a new account. Try again later')
      db.adminGrants[owner]=Date.now()+days*86400000
    }else delete db.adminGrants[owner]
    audit(req,days?'Grant complimentary Monthly access':'End complimentary Monthly access',owner)
    res.sendStatus(204)
  })
  app.post('/admin/payments/:id/review',(req,res)=>{
    plans.review(db,req.params.id,req.body?.decision,req.session.account.id)
    audit(req,'Review manual payment ('+req.body.decision+')',req.params.id)
    res.sendStatus(204)
  })
  app.post('/admin/payments/reconcile',async(req,res)=>{
    await payment.sync()
    audit(req,'Check payment status with Razorpay','gateway')
    res.sendStatus(204)
  })
  app.get('/admin/audit',(_req,res)=>res.json((db.adminAudit||[]).slice(-50).reverse()))
  return {isAdmin,audit}
}

function remember(db,session,save){
  const {id,login}=session.account||{}
  if(!Number.isSafeInteger(id)||id<=0||typeof login!=='string')return
  db.adminAccounts??={}
  const owner='github:'+id
  const previous=db.adminAccounts[owner]
  db.adminAccounts[owner]={...previous,login,firstSeen:previous?.firstSeen||Date.now(),lastSeen:Date.now()}
  save()
}
module.exports={attach,remember}
