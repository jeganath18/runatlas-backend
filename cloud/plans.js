'use strict'
const {check}=require('../local/plan')
const fs=require('node:fs')
const path=require('node:path')
const {gateway,checkoutPath,webhookPath}=require('./razorpay')
const DAY=86400000
const key=p=>p.owner+':'+p.github.repositoryId
const previewAccess=new WeakMap()
const entitlement=(db,owner)=>Math.max(db.subscriptions?.[owner]||0,db.adminGrants?.[owner]||0)
function month(start,months=1){
  const d=new Date(start),day=d.getUTCDate()
  d.setUTCDate(1)
  d.setUTCMonth(d.getUTCMonth()+months)
  const end=new Date(d)
  end.setUTCMonth(end.getUTCMonth()+1,0)
  d.setUTCDate(Math.min(day,end.getUTCDate()))
  return d.getTime()
}
const paidPlan=(db,owner,now)=>db.yearlyUntil?.[owner]>now?'yearly':'monthly'
function status(db,p,now=Date.now()){
  const term=db.terms?.[key(p)]
  const paid=entitlement(db,p.owner)
  if(paid>now&&!p.grandfathered)return {plan:paidPlan(db,p.owner,now),expiresAt:paid,expired:false}
  if(p.grandfathered)return {plan:'existing',expiresAt:null}
  const preview=testUntil(db,p.owner,now)
  if(preview)return {plan:preview.plan+' test',expiresAt:preview.until,expired:false}
  if(term?.onPreview)return {plan:'free',expiresAt:now,expired:true}
  const until=Math.max(paid&&term?.onPlan?paid:0,term?.until||0)
  return {plan:'free',expiresAt:until||null,expired:!!until&&until<=now}
}
function activate(db,p,now=Date.now()){
  db.terms??={}
  if(!p.grandfathered){
    if(db.subscriptions?.[p.owner]>now)db.terms[key(p)]={until:db.subscriptions[p.owner],onPlan:true}
    else if(db.adminGrants?.[p.owner]>now)db.terms[key(p)]??={until:now}
    else {
      const preview=testUntil(db,p.owner,now)
      db.terms[key(p)]??=preview?{until:preview.until,onPreview:true}:{until:now+7*DAY}
    }
  }
  check(!status(db,p,now).expired,'Plan expired. Renew your hosting to deploy.')
}
function hasRoom(db,owner,now=Date.now(),cloud){
  // Renewals and upgrades of an existing workload do not allocate another container.
  const runningOwner=who=>db.projects.some(p=>p.owner===who&&p.active&&
    db.jobs.some(j=>j.id===p.active&&j.status==='RUNNING'))
  if(entitlement(db,owner)>now||runningOwner(owner))return true
  const nodes=cloud?.scheduler?.inventory?.()||[]
  const slots=nodes.filter(n=>n.status==='ready'&&n.arch==='arm64'&&n.disk>=2048)
    .reduce((sum,n)=>sum+Math.max(0,Math.min(Math.floor(n.availableCpu/330),Math.floor(n.availableRam/256))),0)
  // Inventory already subtracts placed jobs. Count builds awaiting placement once.
  const queued=db.jobs.filter(j=>!['RUNNING','STOPPED','FAILED'].includes(j.status)&&!cloud?.scheduler?.job?.(j.id)?.node).length
  const held=new Set((db.gatewayOrders||[]).filter(o=>o.owner!==owner&&o.state==='pending'&&
    o.expiresAt>now&&entitlement(db,o.owner)<=now&&!runningOwner(o.owner)).map(o=>o.owner)).size
  return slots>queued+held
}
function testUntil(db,owner,now){
  if(!previewAccess.get(db)?.(owner))return null
  const approved=db.gatewaySandboxOrders?.findLast(o=>o.owner===owner&&o.state==='approved')
  const confirmed=approved?.confirmedAt??approved?.createdAt
  const plan=approved?.plan==='yearly'?'yearly':'monthly'
  const until=confirmed&&month(confirmed,plan==='yearly'?12:1)
  return until>now?{until,plan}:null
}
function accountPlan(db,owner,now=Date.now()){
  const until=db.subscriptions?.[owner]
  const grantedUntil=db.adminGrants?.[owner]
  if(grantedUntil>now)return {plan:paidPlan(db,owner,now),paidUntil:until>now?until:null,grantedUntil,activeLimit:null}
  if(until>now)return {plan:paidPlan(db,owner,now),paidUntil:until,activeLimit:null}
  const preview=testUntil(db,owner,now)
  return preview?{plan:preview.plan,paidUntil:null,testUntil:preview.until,activeLimit:null}
    : {plan:'free',paidUntil:null,activeLimit:3}
}
function assertSlot(db,p){
  check(!status(db,p).expired&&!p.removing,'Plan expired. Renew your hosting to deploy.')
  const limit=accountPlan(db,p.owner).activeLimit
  if(limit===null)return
  const slugs=new Set(db.projects.filter(v=>!v.grandfathered&&v.owner===p.owner&&v.id!==p.id).map(v=>v.slug))
  const count=new Set(db.jobs.filter(j=>slugs.has(j.slug)&&!['STOPPED','FAILED'].includes(j.status)).map(j=>j.slug)).size
  check(count<limit,'Your plan allows '+limit+' active app(s). Stop an app first.')
}
function grant(db,owner,now=Date.now(),plan='monthly'){
  db.terms??={}
  db.subscriptions??={}
  db.subscriptions[owner]=month(Math.max(now,db.subscriptions[owner]||0),plan==='yearly'?12:1)
  if(plan==='yearly'){
    db.yearlyUntil??={}
    db.yearlyUntil[owner]=db.subscriptions[owner]
  }
  for(const p of db.projects||[])if(p.owner===owner&&p.active&&!p.grandfathered)activate(db,p,now)
}
function review(db,id,decision,admin,now=Date.now()){
  const o=db.payments?.find(o=>o.id===id)
  check(o?.state==='pending'&&['approve','reject'].includes(decision),'Unknown or closed payment')
  if(decision==='approve')grant(db,o.owner,now)
  Object.assign(o,{state:decision==='approve'?'approved':'rejected',reviewed:now,admin})
}
const removing=new WeakSet()
async function removeProject(db,cloud,dir,save,p){
  check(db.projects.includes(p),'Project no longer exists')
  const jobs=db.jobs.filter(j=>j.slug===p.slug)
  check(!removing.has(p)&&!p.stopping&&jobs.every(j=>['RUNNING','FAILED','STOPPED'].includes(j.status)),'Wait for the current deployment or cleanup to finish')
  removing.add(p)
  try{
    p.removing=true
    save()
    for(const j of jobs)await cloud.remove(j.id)
    if(/^[a-f0-9-]{36}$/.test(p.source))fs.rmSync(path.join(dir,'imports',p.source),{recursive:true,force:true})
    for(const j of jobs)cloud.scheduler.run("DELETE FROM jobs WHERE id=? AND status IN ('failed','stopped')",j.id)
    db.domains=db.domains.filter(d=>d.projectId!==p.id)
    db.jobs=db.jobs.filter(j=>j.slug!==p.slug)
    db.projects=db.projects.filter(v=>v.id!==p.id)
    if(db.buildWatches)delete db.buildWatches[p.id]
    if(db.runtimeVariables){delete db.runtimeVariables[p.id];delete db.runtimeVariables[p.id+':preview']}
    if(db.agentAccess)delete db.agentAccess[p.id]
    await cloud.removePushDeployment?.(p)
    cloud.analytics?.remove(p.id)
    cloud.efficiency?.remove(p.id)
    if(db.runtimeSnapshots)for(const j of jobs)delete db.runtimeSnapshots[j.id]
    save()
  }finally{removing.delete(p)}
}
async function expire(db,cloud,dir,save,now=Date.now()){
  for(const p of [...db.projects]){
    const term=status(db,p,now)
    if(!p.removing&&!term.expired&&(term.expiresAt||p.grandfathered||Date.parse(p.createdAt)+7*DAY>now))continue
    if(!p.removing&&term.expired&&!p.active&&Date.parse(p.createdAt)>term.expiresAt&&Date.parse(p.createdAt)+DAY>now)continue
    if(removing.has(p)||p.stopping||db.jobs.some(j=>j.slug===p.slug&&!['RUNNING','FAILED','STOPPED'].includes(j.status)))continue
    try{
      await removeProject(db,cloud,dir,save,p)
    }catch{console.error('Expiration pending agent cleanup',p.id)}
  }
}
function prices(){
  const yearly=Number(process.env.ATLAS_PRICE_YEARLY_USD)
  return {amountUsd:15,amountIntroUsd:1,
    amountYearlyUsd:Number.isSafeInteger(yearly)&&yearly>0&&yearly<=10000?yearly:150,contact:process.env.ATLAS_SALES_EMAIL}
}
function attachWebhook(app,db,save,production,users,cloud){
  const adminOwner=owner=>users.some(id=>owner==='github:'+id)
  const payment=gateway({db,save,pricing:prices(),production,hasRoom:owner=>hasRoom(db,owner,Date.now(),cloud),grant:(owner,plan)=>grant(db,owner,Date.now(),plan),
    canTest:adminOwner})
  previewAccess.set(db,owner=>payment.testEligible(owner)||payment.live&&adminOwner(owner))
  app.post(webhookPath,payment.handleWebhook)
  return payment
}
function attach(app,db,cloud,dir,save,payment){
  const cfg=cloud.config
  const admin=req=>cfg.users.includes(req.session.account.id)
  const pricing=prices()
  db.payments??=[]
  if(!db.terms){
    db.terms={}
    for(const p of db.projects)if(p.active&&p.github.userId===87298700&&p.github.repositoryId===950671128)p.grandfathered=true
    save()
  }
  app.post(checkoutPath,async(req,res)=>{
    const url=await payment.checkout('github:'+req.session.account.id,req.body?.currency,req.body?.plan)
    res.status(201).json({url})
  })
  app.get('/billing',(req,res)=>{
    const owner='github:'+req.session.account.id
    res.json({
    ...pricing,...accountPlan(db,owner),gateway:payment.status(owner),
    admin:admin(req),orders:db.payments.filter(o=>admin(req)||o.key.startsWith('github:'+req.session.account.id+':')).slice(-100)
  })})
  app.post('/billing/:id/review',(req,res)=>{
    if(!admin(req))return res.sendStatus(403)
    review(db,req.params.id,req.body?.decision,req.session.account.id)
    save();res.json({ok:true})
  })
  app.post('/billing/:id/submit',(_req,res)=>res.status(410).json({error:'New payments use USD card checkout.'}))
  let busy=false
  const sweep=async()=>{
    if(busy)return
    busy=true
    try{
      await expire(db,cloud,dir,save)
      await payment.sync().catch(()=>console.error('Razorpay reconciliation failed'))
    }finally{busy=false}
  }
  setInterval(sweep,30000).unref()
  setImmediate(sweep)
}
module.exports={attach,attachWebhook,activate,status,assertSlot,expire,removeProject,review,month,prices,accountPlan,hasRoom}
