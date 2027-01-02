'use strict'
const {createHmac,randomUUID,timingSafeEqual}=require('node:crypto')
const {check}=require('../local/plan')
const checkoutPath='/billing/razorpay/checkout'
const webhookPath='/billing/razorpay/webhook'
const lifetime=30*60*1000
const pending=o=>o.state==='pending'
const planOf=order=>order.plan||'monthly'
const terminal=new Set(['paid','expired','cancelled'])

function validSignature(raw,signature,secret){
  return Buffer.isBuffer(raw)&&typeof signature==='string'&&/^[0-9a-f]{64}$/i.test(signature)&&
    timingSafeEqual(Buffer.from(signature,'hex'),createHmac('sha256',secret).update(raw).digest())
}

function gateway({db,save,pricing,hasRoom,grant,production,canTest=()=>false,env=process.env,fetcher=fetch}){
  const {RAZORPAY_KEY_ID:key,RAZORPAY_KEY_SECRET:secret,RAZORPAY_WEBHOOK_SECRET:webhook}=env
  const testMode=production&&env.RAZORPAY_TEST_MODE==='true'&&!!key?.startsWith('rzp_test_')
  const enabled=!!(key?.startsWith(production&&!testMode?'rzp_live_':'rzp_test_')&&secret&&(webhook||testMode))
  const international=enabled&&env.RAZORPAY_INTERNATIONAL==='true'
  const ledger=testMode?'gatewaySandboxOrders':'gatewayOrders'
  const orders=()=>db[ledger]||[]
  const open=owner=>orders().find(o=>o.owner===owner&&pending(o))
  const hasManualPayment=owner=>!testMode&&db.payments?.some(o=>o.owner===owner&&o.state==='pending')
  const eligible=owner=>enabled&&(!testMode||canTest(owner))
  const capacity=owner=>testMode||hasRoom(owner)
  const publicOrder=o=>({currency:o.currency,amount:o.amount,state:o.state,...(o.plan&&{plan:o.plan})})
  const previouslyPaid=owner=>orders().some(o=>o.owner===owner&&o.state==='approved')||
    (!testMode&&((db.subscriptions?.[owner]||0)>0||db.payments?.some(o=>o.owner===owner&&o.state==='approved')))
  function priceFor(owner,plan,existing=open(owner)){
    if(existing?.owner===owner&&planOf(existing)===plan)return existing.amount/100
    if(plan==='yearly')return pricing.amountYearlyUsd
    return !previouslyPaid(owner)&&(pricing.amountIntroUsd??0)>0?pricing.amountIntroUsd:pricing.amountUsd
  }
  async function request(resource,body){
    const result=await fetcher('https://api.razorpay.com/v1/payment_links'+resource,{
      method:body?'POST':'GET',redirect:'error',signal:AbortSignal.timeout(10000),
      headers:{Authorization:'Basic '+Buffer.from(key+':'+secret).toString('base64'),'Content-Type':'application/json'},
      body:body?JSON.stringify(body):undefined
    })
    if(!result.ok)throw Object.assign(Error('Razorpay checkout is temporarily unavailable.'),{providerStatus:result.status})
    return result.json()
  }
  function accept(order,link){
    check(/^plink_[a-zA-Z0-9]+$/.test(link?.id)&&link.reference_id===order.id&&
      (!order.linkId||order.linkId===link.id)&&link.currency===order.currency&&link.amount===order.amount,'Payment does not match checkout')
    if(!pending(order)){ save();return }
    order.linkId=link.id
    if(link.short_url){
      const url=new URL(link.short_url)
      check(url.protocol==='https:'&&['rzp.io','razorpay.com'].includes(url.hostname)&&!url.username&&!url.password,'Invalid checkout URL')
      order.url=url.href
    }
    if(link.status==='paid'){
      check(link.amount_paid===order.amount,'Payment total does not match checkout')
      if(!testMode)grant(order.owner,planOf(order))
      order.state='approved'
      order.confirmedAt=Date.now()
    } else if(terminal.has(link.status)){
      check(!link.amount_paid,'Payment total needs review')
      order.state=link.status
    }
    save()
  }
  let updating=false
  async function sync(){
    if(!enabled||updating)return
    updating=true
    let failure
    try{
      for(const order of orders().filter(pending)){
        try{
          const link=order.linkId?await request('/'+order.linkId):
            (await request('?reference_id='+encodeURIComponent(order.id))).payment_links.find(item=>item.reference_id===order.id)
          if(link)accept(order,link)
          else if(pending(order)&&Date.now()>order.expiresAt+60000){order.state='expired';save()}
        }catch(error){failure??=error}
      }
      if(failure)throw failure
    }finally{updating=false}
  }
  async function checkout(owner,currency='USD',plan='monthly'){
    check(['monthly','yearly'].includes(plan),'Choose Monthly or Yearly')
    const yearly=plan==='yearly'
    const existing=open(owner)
    const price=priceFor(owner,plan,existing)
    check(currency==='USD','Checkout is available in USD only')
    check(Number.isSafeInteger(price)&&price>0,'This plan is unavailable')
    check(eligible(owner)&&international,'This payment method is unavailable')
    if(existing?.owner===owner){
      check(planOf(existing)===plan&&existing.currency===currency,'Complete the open checkout or wait for it to expire before switching plans or currency.')
      if(existing.url&&existing.expiresAt>Date.now())return existing.url
    }
    check(!existing&&capacity(owner)&&!hasManualPayment(owner),'No checkout capacity available. Try again later.')
    check(orders().filter(o=>o.owner===owner&&o.createdAt>Date.now()-3600000).length<5,'Checkout limit reached. Try again later.')
    const order={id:randomUUID(),owner,currency,amount:100*price,...(yearly&&{plan}),
      state:'pending',createdAt:Date.now(),expiresAt:Date.now()+lifetime}
    db[ledger]??=[]
    db[ledger].push(order)
    save()
    try{
      const link=await request('',{
        amount:order.amount,currency,reference_id:order.id,expire_by:Math.floor(order.expiresAt/1000),
        accept_partial:false,description:yearly?'RunAtlas Yearly access':price<pricing.amountUsd?'RunAtlas first month':'RunAtlas Monthly access',notify:{sms:false,email:false},
        ...(production?{callback_url:'https://app.runatlas.tech/pricing',callback_method:'get'}:{})
      })
      accept(order,link)
      check(order.url,'Checkout URL missing')
      return order.url
    }catch(error){
      if([400,401,403].includes(error.providerStatus)&&pending(order)){order.state='cancelled';save()}
      throw Error('Could not start Razorpay checkout. Try again shortly.')
    }
  }
  function handleWebhook(req,res){
    if(!enabled||!webhook)return res.sendStatus(404)
    if(!validSignature(req.rawPayment,req.get('X-Razorpay-Signature'),webhook))return res.sendStatus(401)
    const {event,payload}=req.body||{}
    const status={'payment_link.paid':'paid','payment_link.expired':'expired','payment_link.cancelled':'cancelled'}[event]
    if(!status)return res.sendStatus(204)
    const link=payload?.payment_link?.entity
    const order=orders().find(o=>o.id===link?.reference_id)
    if(!order)return res.sendStatus(204)
    if(link.status!==status)return res.sendStatus(400)
    try{accept(order,link);return res.sendStatus(204)}
    catch{return res.sendStatus(503)}
  }
  return {checkout,handleWebhook,sync,live:enabled&&!testMode,testEligible:owner=>testMode&&eligible(owner),status:owner=>({
    enabled:eligible(owner),international:eligible(owner)&&international,test:eligible(owner)&&testMode,
    monthlyCheckoutUsd:priceFor(owner,'monthly'),yearlyCheckoutUsd:priceFor(owner,'yearly'),
    available:eligible(owner)&&(!!open(owner)||capacity(owner)&&!hasManualPayment(owner)),
    last:orders().filter(o=>o.owner===owner).slice(-1).map(publicOrder)[0]||null
  })}
}
module.exports={gateway,checkoutPath,webhookPath}
