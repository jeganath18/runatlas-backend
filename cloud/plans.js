'use strict'
const {randomUUID}=require('node:crypto')
const {check}=require('../local/plan')
const fs=require('node:fs')
const path=require('node:path')
const DAY=86400000
const key=p=>p.owner+':'+p.github.repositoryId
function month(start){
  const d=new Date(start),day=d.getUTCDate()
  d.setUTCDate(1)
  d.setUTCMonth(d.getUTCMonth()+1)
  const end=new Date(d)
  end.setUTCMonth(end.getUTCMonth()+1,0)
  d.setUTCDate(Math.min(day,end.getUTCDate()))
  return d.getTime()
}
function status(db,p,now=Date.now()){
  const term=db.terms?.[key(p)]
  const paid=db.subscriptions?.[p.owner]
  if(paid>now&&!p.grandfathered)return {plan:'monthly',expiresAt:paid,expired:false}
  if(p.grandfathered)return {plan:'existing',expiresAt:null}
  const until=Math.max(paid&&term?.onPlan?paid:0,term?.until||0)
  return {plan:'free',expiresAt:until||null,expired:!!until&&until<=now}
}
function activate(db,p,now=Date.now()){
  db.terms??={}
  if(!p.grandfathered){
    if(db.subscriptions?.[p.owner]>now)db.terms[key(p)]={until:db.subscriptions[p.owner],onPlan:true}
    else db.terms[key(p)]??={until:now+7*DAY}
  }
  check(!status(db,p,now).expired,'Plan expired. Purchase a month to deploy.')
}
function hasRoom(db,owner,now=Date.now()){
  if(Object.entries(db.subscriptions||{}).some(([who,until])=>who!==owner&&until>now))return false
  if(db.payments?.some(o=>o.owner!==owner&&o.state==='pending'))return false
  return !db.projects.some(p=>!p.grandfathered&&p.owner!==owner&&db.jobs.some(j=>j.slug===p.slug&&!['STOPPED','FAILED'].includes(j.status)))
}
function accountPlan(db,owner,now=Date.now()){
  const until=db.subscriptions?.[owner]
  return until>now
    ? {plan:'monthly',paidUntil:until,activeLimit:3}
    : {plan:'free',paidUntil:null,activeLimit:1}
}
function assertSlot(db,p){
  check(!status(db,p).expired&&!p.removing,'Plan expired. Purchase a month to deploy.')
  if(!p.grandfathered)check(!Object.entries(db.subscriptions||{}).some(([who,until])=>who!==p.owner&&until>Date.now()),'No capacity available. Try again later.')
  const slugs=new Set(db.projects.filter(v=>!v.grandfathered&&v.owner===p.owner&&v.id!==p.id).map(v=>v.slug))
  const count=new Set(db.jobs.filter(j=>slugs.has(j.slug)&&!['STOPPED','FAILED'].includes(j.status)).map(j=>j.slug)).size
  const limit=accountPlan(db,p.owner).activeLimit
  check(count<limit,'Your plan allows '+limit+' active app(s). Stop an app first.')
}
function checkout(db,p,utr,amount,now=Date.now()){
  check(!p.removing&&Number.isSafeInteger(amount)&&amount>0,'Checkout unavailable')
  check(typeof utr==='string'&&/^\d{12}$/.test(utr),'Enter the 12 digit UPI reference')
  db.payments??=[]
  check(!db.payments.some(o=>o.state!=='rejected'&&(o.utr===utr||o.owner===p.owner&&o.state==='pending')),'Payment already submitted or under review')
  const order={id:randomUUID(),key:key(p),owner:p.owner,slug:p.slug,amount,utr,state:'pending',submitted:now}
  db.payments.push(order)
  return order
}
function review(db,id,decision,admin,now=Date.now()){
  const o=db.payments?.find(o=>o.id===id)
  check(o?.state==='pending'&&['approve','reject'].includes(decision),'Unknown or closed payment')
  if(decision==='approve'){
    check(hasRoom(db,o.owner,now),'Insufficient capacity. Resolve existing deployments before approval.')
    db.terms??={}
    db.subscriptions??={}
    const start=Math.max(now,db.subscriptions[o.owner]||0)
    db.subscriptions[o.owner]=month(start)
    for(const p of db.projects||[])if(p.owner===o.owner&&p.active&&!p.grandfathered)activate(db,p,now)
  }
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
  const amount=Number(process.env.ATLAS_PRICE_INR)
  return {amount:Number.isSafeInteger(amount)&&amount>0?amount:1399,amountUsd:15,contact:process.env.ATLAS_SALES_EMAIL}
}
function attach(app,db,cloud,dir,save){
  const cfg=cloud.config
  const admin=req=>cfg.users.includes(req.session.account.id)
  const pricing=prices(),{amount}=pricing
  const upi=process.env.ATLAS_UPI_ID,payee=process.env.ATLAS_PAYEE
  const enabled=!!(upi&&payee&&Number.isSafeInteger(amount)&&amount>0)
  db.payments??=[]
  if(!db.terms){
    db.terms={}
    for(const p of db.projects)if(p.active&&p.github.userId===87298700&&p.github.repositoryId===950671128)p.grandfathered=true
    save()
  }
  app.get('/billing',(req,res)=>{
    const available=enabled&&hasRoom(db,'github:'+req.session.account.id)
    res.json({
    ...pricing,paidUntil:db.subscriptions?.['github:'+req.session.account.id]||null,enabled:available,upi:available?upi:null,payee:available?payee:null,
    admin:admin(req),orders:db.payments.filter(o=>admin(req)||o.key.startsWith('github:'+req.session.account.id+':')).slice(-100)
  })})
  app.post('/billing/:id/review',(req,res)=>{
    if(!admin(req))return res.sendStatus(403)
    review(db,req.params.id,req.body?.decision,req.session.account.id)
    save();res.json({ok:true})
  })
  app.post('/billing/:id/submit',(req,res)=>{
    const p=db.projects.find(v=>v.id===req.params.id&&v.github.userId===req.session.account.id)
    if(!p)return res.sendStatus(404)
    check(enabled,'UPI checkout is not configured')
    const o=checkout(db,p,req.body?.utr,amount)
    save();res.status(202).json(o)
  })
  let busy=false
  const sweep=async()=>{
    if(busy)return
    busy=true
    try{await expire(db,cloud,dir,save)}finally{busy=false}
  }
  setInterval(sweep,30000).unref()
  setImmediate(sweep)
}
module.exports={attach,activate,status,assertSlot,expire,removeProject,checkout,review,month,prices,accountPlan}
