const test=require('node:test')
const assert=require('node:assert/strict')
const dns=require('node:dns/promises')
const {verify,inspect}=require('./domains')
const d={hostname:'customer.org',verificationMethod:'dns-txt',verificationToken:'current',status:'pending'}
test('stale host TXT falls back, while routing and IPv6 restrictions remain enforced',async t=>{
  let fallbacks=0,ip='8.8.8.8',v6=[]
  t.mock.method(dns,'resolveTxt',async()=>[['old']])
  t.mock.method(dns,'resolve4',async()=>[ip])
  t.mock.method(dns,'resolve6',async()=>v6)
  t.mock.method(dns.Resolver.prototype,'resolveTxt',async()=>{fallbacks++;return [['current']]})
  assert.equal(await verify('apps.platform.org',d),true)
  const result=await inspect('apps.platform.org',d,undefined,()=>assert.fail('Pending domain TLS probe'))
  assert.equal(result.ownership,true)
  assert.equal(result.routed,true)
  assert.equal(d.status,'pending')
  assert.equal(fallbacks,2)
  ip='169.254.169.254'
  assert.equal(await verify('apps.platform.org',d),false)
  ip='8.8.8.8';v6=['2001:db8::1']
  assert.equal(await verify('apps.platform.org',d),false)
})
test('resolver failure never bypasses ownership, and healthy local answers avoid fallback',async t=>{
  let fallback=0
  t.mock.method(dns,'resolveTxt',async()=>[['wrong']])
  t.mock.method(dns,'resolve4',async()=>['8.8.8.8'])
  t.mock.method(dns,'resolve6',async()=>[])
  t.mock.method(dns.Resolver.prototype,'resolveTxt',async()=>{fallback++;throw Error('timeout')})
  assert.equal(await verify('apps.platform.org',d),false)
  assert.equal(fallback,2)
  t.mock.method(dns,'resolveTxt',async()=>[['current']])
  assert.equal(await verify('apps.platform.org',d),true)
  assert.equal(fallback,2)
})
test('automatic verification publishes ownership before TLS and selects a healthy main domain',async()=>{
  const {refresh,primary}=require('./domains')
  const domain={...d,id:'domain',projectId:'project'},db={projects:[{id:'project'}],domains:[domain]}
  let writes=0
  const now=Date.now(),expires=new Date(now+86400000).toISOString()
  await refresh('apps.platform.org',db,()=>writes++,async()=>false,()=>assert.fail('unverified TLS probe'),now)
  assert.equal(domain.status,'pending')
  assert.equal(primary(db,'project',now),undefined)
  await refresh('apps.platform.org',db,()=>writes++,async()=>true,async host=>{
    assert.equal(domain.status,'active')
    assert.equal(host,'customer.org')
    assert.equal(writes,2)
    return null
  },now)
  assert.equal(domain.tlsStatus,'pending')
  assert.equal(primary(db,'project',now),undefined)
  await refresh('apps.platform.org',db,()=>writes++,async()=>true,async()=>expires,now)
  assert.equal(domain.tlsStatus,'active')
  assert.equal(primary(db,'project',now),domain)
  await refresh('apps.platform.org',db,()=>writes++,()=>assert.fail('fresh DNS repeated'),()=>expires,now)
  await refresh('apps.platform.org',db,()=>writes++,async()=>false,()=>assert.fail('revoked TLS'),now+240001)
  assert.equal(primary(db,'project',now+240001),undefined)
  assert.equal(domain.tlsStatus,'disabled')
})
test('automatic verification discards removed domains and edited challenges',async()=>{
  const {refresh}=require('./domains')
  for(const change of ['remove','edit','project']){
    const domain={...d,id:'domain',projectId:'project'}
    const db={projects:[{id:'project'}],domains:[domain]}
    await refresh('apps.platform.org',db,()=>assert.fail('stale DNS result persisted'),async()=>{
      if(change==='remove')db.domains=[]
      if(change==='edit')domain.verificationToken='new'
      if(change==='project')db.projects[0].removing=true
      return true
    },()=>assert.fail('stale TLS probe'))
    assert.equal(domain.status,'pending')
  }
})
test('DNS outages preserve a recent verified claim and isolate TLS failures',async()=>{
  const {refresh,primary}=require('./domains')
  const now=Date.now()
  const one={...d,id:'one',projectId:'p',status:'active',verifiedAt:new Date(now).toISOString()}
  const two={...d,id:'two',projectId:'p'}
  const db={projects:[{id:'p'}],domains:[one,two]}
  await refresh('apps.platform.org',db,()=>{},async(_base,domain)=>{
    if(domain.id==='one')throw Error('DNS unavailable')
    return true
  },async()=>{throw Error('ACME still provisioning')},now)
  assert.equal(one.status,'active')
  assert.equal(two.status,'active')
  assert.equal(two.tlsStatus,'pending')
  assert.equal(primary(db,'p',now),undefined)
})
