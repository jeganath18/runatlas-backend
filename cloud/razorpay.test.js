'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const {createHmac}=require('node:crypto')
const {gateway}=require('./razorpay')
const env={RAZORPAY_KEY_ID:'rzp_test_mock',RAZORPAY_KEY_SECRET:'fixture',RAZORPAY_WEBHOOK_SECRET:'webhook-fixture',RAZORPAY_INTERNATIONAL:'true'}

test('Razorpay checks price and identity, reserves checkout, and upgrades once after a signed paid event',async()=>{
  let granted=0,request
  const db={}
  const payment=gateway({db,env,save(){},pricing:{amount:1399,amountUsd:15},hasRoom:()=>true,grant(owner){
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
  await assert.rejects(payment.checkout('github:2','INR'),/capacity/)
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
  const options={db:{},save(){},pricing:{amount:1399,amountUsd:15},hasRoom:()=>true,grant(){}}
  assert.equal(gateway({...options,env,production:true}).status('github:1').enabled,false)
  const domestic=gateway({...options,env:{...env,RAZORPAY_INTERNATIONAL:'false'}})
  assert.equal(domestic.status('github:1').international,false)
  await assert.rejects(domestic.checkout('github:1','USD'),/unavailable/)
})

test('production preview is admin-only and never grants paid access',async()=>{
  let created
  const db={}
  const payment=gateway({db,production:true,canTest:owner=>owner==='github:1',save(){},pricing:{amount:1399,amountUsd:15},
    env:{...env,RAZORPAY_TEST_MODE:'true',RAZORPAY_WEBHOOK_SECRET:''},hasRoom:()=>false,grant(){assert.fail('Test checkout granted access')},
    fetcher:async(_url,options)=>{
      if(options.method==='POST'){
        const body=JSON.parse(options.body)
        created={id:'plink_preview',reference_id:body.reference_id,amount:139900,currency:'INR',status:'created',short_url:'https://rzp.io/i/preview'}
        return new Response(JSON.stringify(created))
      }
      return new Response(JSON.stringify({...created,status:'paid',amount_paid:139900}))
    }})
  assert.equal(payment.live,false)
  assert.equal(payment.status('github:2').enabled,false)
  await assert.rejects(payment.checkout('github:2','INR'),/unavailable/)
  assert.equal(await payment.checkout('github:1','INR'),'https://rzp.io/i/preview')
  await payment.sync()
  assert.equal(payment.status('github:1').last.state,'approved')
  assert.equal(db.gatewayOrders,undefined)
})
