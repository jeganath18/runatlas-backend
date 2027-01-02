'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const {createHmac}=require('node:crypto')
const {gateway}=require('./razorpay')
const env={RAZORPAY_KEY_ID:'rzp_test_mock',RAZORPAY_KEY_SECRET:'fixture',RAZORPAY_WEBHOOK_SECRET:'webhook-fixture',RAZORPAY_INTERNATIONAL:'true'}

test('Razorpay checks price and identity, reserves checkout, and upgrades once after a signed paid event',async()=>{
  let granted=0,request,room=true
  const db={}
  const payment=gateway({db,env,save(){},pricing:{amountUsd:15},hasRoom:()=>room,grant(owner){
    assert.equal(owner,'github:1')
    granted++
  },fetcher:async(url,options)=>{
    assert.equal(url,'https://api.razorpay.com/v1/payment_links')
    request=JSON.parse(options.body)
    return new Response(JSON.stringify({id:'plink_example',reference_id:request.reference_id,amount:request.amount,currency:request.currency,status:'created',short_url:'https://rzp.io/i/example'}))
  }})
  const url=await payment.checkout('github:1','USD')
  assert.equal(url,'https://rzp.io/i/example')
  assert.equal(request.amount,1500)
  assert.equal(request.accept_partial,false)
  assert.equal(await payment.checkout('github:1','USD'),url)
  await assert.rejects(payment.checkout('github:2','INR'),/USD only/)
  room=false
  await assert.rejects(payment.checkout('github:2','USD'),/capacity/)
  room=true
  assert.equal(payment.status('github:2').last,null)
  function event(amount,signature=true){
    const body={event:'payment_link.paid',payload:{payment_link:{entity:{
      id:'plink_example',reference_id:request.reference_id,amount:1500,amount_paid:amount,currency:'USD',status:'paid'
    }}}}
    const rawPayment=Buffer.from(JSON.stringify(body))
    const signed=createHmac('sha256',env.RAZORPAY_WEBHOOK_SECRET).update(rawPayment).digest('hex')
    return payment.handleWebhook({body,rawPayment,get:()=>signature?signed:'0'.repeat(64)},{sendStatus:n=>n})
  }
  assert.equal(event(1500,false),401)
  assert.equal(event(1499),503)
  assert.equal(granted,0)
  assert.equal(event(1500),204)
  assert.equal(event(1500),204)
  assert.equal(granted,1)
  assert.equal(payment.status('github:1').last.state,'approved')
})

test('test keys cannot enable production checkout and international cards require opt-in',async()=>{
  const options={db:{},save(){},pricing:{amountUsd:15},hasRoom:()=>true,grant(){}}
  assert.equal(gateway({...options,env,production:true}).status('github:1').enabled,false)
  const domestic=gateway({...options,env:{...env,RAZORPAY_INTERNATIONAL:'false'}})
  assert.equal(domestic.status('github:1').international,false)
  await assert.rejects(domestic.checkout('github:1','USD'),/unavailable/)
})

test('production preview is admin-only and never grants paid access',async()=>{
  let created
  const db={}
  const payment=gateway({db,production:true,canTest:owner=>owner==='github:1',save(){},pricing:{amountUsd:15},
    env:{...env,RAZORPAY_TEST_MODE:'true',RAZORPAY_WEBHOOK_SECRET:''},hasRoom:()=>false,grant(){assert.fail('Test checkout granted access')},
    fetcher:async(_url,options)=>{
      if(options.method==='POST'){
        const body=JSON.parse(options.body)
        created={id:'plink_preview',reference_id:body.reference_id,amount:1500,currency:'USD',status:'created',short_url:'https://rzp.io/i/preview'}
        return new Response(JSON.stringify(created))
      }
      return new Response(JSON.stringify({...created,status:'paid',amount_paid:1500}))
    }})
  assert.equal(payment.live,false)
  assert.equal(payment.status('github:2').enabled,false)
  await assert.rejects(payment.checkout('github:2','USD'),/unavailable/)
  assert.equal(await payment.checkout('github:1','USD'),'https://rzp.io/i/preview')
  await payment.sync()
  assert.equal(payment.status('github:1').last.state,'approved')
  assert.equal(db.gatewayOrders,undefined)
})

test('a previously confirmed sandbox order enables Monthly test access without a paid subscription',t=>{
  const {attachWebhook,accountPlan,assertSlot,activate,status}=require('./plans')
  const before={...process.env}
  t.after(()=>{process.env=before})
  Object.assign(process.env,env,{RAZORPAY_TEST_MODE:'true'})
  const owner='github:1'
  const app={post(){}}
  const now=Date.now()
  const db={projects:[],jobs:[],gatewaySandboxOrders:[
    {owner,state:'approved',createdAt:now-30000},
    {owner,state:'pending',createdAt:now-1000},
    {owner:'github:2',state:'approved',createdAt:now-30000}
  ]}
  attachWebhook(app,db,()=>{},true,[1])
  const account=accountPlan(db,owner,now)
  assert.equal(account.plan,'monthly')
  assert.equal(account.activeLimit,null)
  assert.ok(account.testUntil>now)
  assert.equal(account.paidUntil,null)
  assert.equal(db.subscriptions,undefined)
  assert.equal(accountPlan(db,'github:2',now).plan,'free')
  assert.equal(accountPlan(db,owner,account.testUntil).plan,'free')
  for(let i=1;i<=3;i++){
    const project={id:'p'+i,slug:'p'+i,owner,github:{repositoryId:i}}
    db.projects.push(project)
    assert.doesNotThrow(()=>assertSlot(db,project))
    activate(db,project,now)
    assert.equal(status(db,project,now).plan,'monthly test')
    db.jobs.push({slug:project.slug,status:'RUNNING'})
  }
  assert.doesNotThrow(()=>assertSlot(db,{id:'p4',slug:'p4',owner,github:{repositoryId:4}}))
  process.env.RAZORPAY_TEST_MODE='false'
  attachWebhook(app,db,()=>{},true,[1])
  assert.equal(accountPlan(db,owner,now).plan,'free')
  assert.equal(status(db,db.projects[0],now).expired,true)
  process.env.RAZORPAY_KEY_ID='rzp_live_fixture'
  attachWebhook(app,db,()=>{},true,[1])
  assert.equal(accountPlan(db,owner,now).testUntil,account.testUntil)
  assert.equal(status(db,db.projects[0],now).expired,false)
  assert.equal(accountPlan(db,'github:2',now).plan,'free')
  assert.equal(accountPlan(db,owner,account.testUntil).plan,'free')
})

test('USD Yearly checkout extends existing paid access for 12 months once',async t=>{
  const {attachWebhook,accountPlan,status}=require('./plans')
  const previous={...process.env}
  t.after(()=>{process.env=previous})
  Object.assign(process.env,{...env,RAZORPAY_KEY_ID:'rzp_live_fixture',ATLAS_PRICE_YEARLY_USD:'150'})
  const owner='github:1'
  const project={owner,slug:'app',github:{repositoryId:1},active:'job'}
  const db={projects:[project],jobs:[{slug:'app',status:'RUNNING'}],
    subscriptions:{[owner]:Date.UTC(2028,1,29)},terms:{}}
  let link
  t.mock.method(globalThis,'fetch',async(_url,options)=>{
    const request=JSON.parse(options.body)
    assert.equal(request.currency,'USD')
    assert.equal(request.amount,15000)
    assert.equal(request.description,'RunAtlas Yearly access')
    link={id:'plink_yearly',reference_id:request.reference_id,amount:request.amount,currency:request.currency,
      status:'created',short_url:'https://rzp.io/i/yearly'}
    return new Response(JSON.stringify(link))
  })
  const routes=new Map()
  const app={post:(path,handler)=>routes.set(path,handler),get(){}}
  const payment=attachWebhook(app,db,()=>{},true,[1])
  await assert.rejects(payment.checkout(owner,'INR','yearly'),/USD only/)
  assert.equal(await payment.checkout(owner,'USD','yearly'),'https://rzp.io/i/yearly')
  await assert.rejects(payment.checkout(owner,'USD','monthly'),/open checkout/)
  assert.equal(db.gatewayOrders[0].plan,'yearly')
  assert.equal(payment.status(owner).last.plan,'yearly')
  function paid(currency,amountPaid){
    const body={event:'payment_link.paid',payload:{payment_link:{entity:{...link,currency,status:'paid',amount_paid:amountPaid}}}}
    const rawPayment=Buffer.from(JSON.stringify(body))
    const signature=createHmac('sha256',env.RAZORPAY_WEBHOOK_SECRET).update(rawPayment).digest('hex')
    return routes.get('/billing/razorpay/webhook')({body,rawPayment,get:()=>signature},{sendStatus:status=>status})
  }
  assert.equal(paid('INR',15000),503)
  assert.equal(paid('USD',17999),503)
  assert.equal(paid('USD',15000),204)
  assert.equal(paid('USD',15000),204)
  const until=Date.UTC(2029,1,28)
  assert.deepEqual(accountPlan(db,owner),{plan:'yearly',paidUntil:until,activeLimit:null})
  assert.equal(status(db,project).expiresAt,until)
  assert.equal(status(db,project).plan,'yearly')
  assert.equal(status(db,project,until).expired,true)
  assert.equal(accountPlan(db,owner,until).plan,'free')
})

test('an INR link created before the USD cutover can still settle',async()=>{
  const order={id:'legacy',linkId:'plink_legacy',owner:'github:1',state:'pending',currency:'INR',amount:139900}
  const payment=gateway({db:{gatewayOrders:[order]},env,save(){},pricing:{amountUsd:15},hasRoom:()=>true,
    grant(owner,plan){assert.equal(owner,'github:1');assert.equal(plan,'monthly')},
    fetcher:async()=>new Response(JSON.stringify({id:order.linkId,reference_id:order.id,
      amount:order.amount,amount_paid:order.amount,currency:order.currency,status:'paid'}))})
  await assert.rejects(payment.checkout(order.owner,'INR'),/USD only/)
  await payment.sync()
  assert.equal(order.state,'approved')
})

test('introductory price is used once, with pending and historical payments respected',async()=>{
  const owner='github:1'
  const now=Date.now()
  const db={gatewayOrders:[{owner:'github:2',state:'approved',plan:'yearly',createdAt:now}],subscriptions:{'github:3':now-1000}}
  const prices={amountIntroUsd:1,amountUsd:15,amountYearlyUsd:150}
  let request,granted=0
  const payment=gateway({db,env,pricing:prices,save(){},hasRoom:()=>true,grant(){granted++},fetcher:async(_url,opts)=>{
    if(opts.method==='POST')request=JSON.parse(opts.body)
    return new Response(JSON.stringify({
      id:'plink_intro',reference_id:request.reference_id,currency:'USD',amount:request.amount,
      status:opts.method==='GET'?'paid':'created',amount_paid:opts.method==='GET'?request.amount:0,short_url:'https://rzp.io/i/first'
    }))
  }})
  assert.equal(payment.status(owner).monthlyCheckoutUsd,1)
  assert.equal(payment.status('github:2').monthlyCheckoutUsd,15)
  assert.equal(payment.status('github:3').monthlyCheckoutUsd,15)
  assert.equal(await payment.checkout(owner),'https://rzp.io/i/first')
  assert.equal(request.amount,100)
  assert.equal(await payment.checkout(owner),'https://rzp.io/i/first')
  assert.equal(payment.status(owner).monthlyCheckoutUsd,1)
  await payment.sync()
  assert.equal(granted,1)
  assert.equal(payment.status(owner).monthlyCheckoutUsd,15)
  assert.equal(payment.status(owner).yearlyCheckoutUsd,150)
  assert.equal(db.gatewayOrders.find(o=>o.owner===owner).amount,100)
  await payment.checkout(owner)
  assert.equal(request.amount,1500)
})

test('different accounts check out concurrently with isolated prices and reconciliation',async()=>{
  const {hasRoom}=require('./plans')
  const db={projects:[],jobs:[]},links=new Map(),grants=[]
  const cloud={scheduler:{inventory:()=>[{status:'ready',arch:'arm64',disk:4096,availableCpu:660,availableRam:512}]}}
  const payment=gateway({db,env,save(){},pricing:{amountIntroUsd:1,amountUsd:15,amountYearlyUsd:150},
    hasRoom:owner=>hasRoom(db,owner,Date.now(),cloud),grant:(owner,plan)=>grants.push([owner,plan]),
    fetcher:async(url,options)=>{
      if(options.method==='POST'){
        const body=JSON.parse(options.body),id='plink_'+(links.size+1)
        const link={id,reference_id:body.reference_id,currency:body.currency,amount:body.amount,
          status:'created',short_url:'https://rzp.io/i/'+id}
        links.set(id,link)
        return new Response(JSON.stringify(link))
      }
      return new Response(JSON.stringify({...links.get(url.split('/').pop()),status:'paid',
        amount_paid:links.get(url.split('/').pop()).amount}))
    }})
  const urls=await Promise.all([payment.checkout('github:1'),payment.checkout('github:2','USD','yearly')])
  assert.notEqual(urls[0],urls[1])
  assert.equal(await payment.checkout('github:1'),urls[0])
  assert.equal(payment.status('github:1').monthlyCheckoutUsd,1)
  assert.equal(payment.status('github:2').yearlyCheckoutUsd,150)
  await assert.rejects(payment.checkout('github:3'),/capacity/)
  await payment.sync()
  assert.deepEqual(grants,[['github:1','monthly'],['github:2','yearly']])
  await payment.sync()
  assert.equal(grants.length,2)
})
test('a failed checkout lookup does not starve another account payment',async()=>{
  const orders=['a','b'].map((id,i)=>({id,owner:'github:'+i,linkId:'plink_'+id,
    state:'pending',currency:'USD',amount:1500}))
  let granted=0
  const payment=gateway({db:{gatewayOrders:orders},env,save(){},pricing:{amountUsd:15},
    hasRoom:()=>true,grant(){granted++},fetcher:async url=>{
      if(url.endsWith('plink_a'))throw Error('provider unavailable')
      return new Response(JSON.stringify({id:'plink_b',reference_id:'b',amount:1500,
        amount_paid:1500,currency:'USD',status:'paid'}))
    }})
  await assert.rejects(payment.sync(),/provider unavailable/)
  assert.equal(granted,1)
  assert.equal(orders[1].state,'approved')
})
