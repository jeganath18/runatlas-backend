'use strict'
const dns=require('node:dns/promises')
const {isIPv4}=require('node:net')
const {normalize}=require('../local/domains')
const {check}=require('../local/plan')
function publicV4(value){
  if(!isIPv4(value))return false
  const [a,b,c]=value.split('.').map(Number)
  return !(a===0||a===10||a===127||a>=224||(a===100&&b>=64&&b<=127)||
    (a===169&&b===254)||(a===172&&b>=16&&b<=31)||(a===192&&(b===168||b===0||b===88&&c===99))||
    (a===198&&(b===18||b===19||b===51&&c===100))||(a===203&&b===0&&c===113))
}
function instructions(base,d){
  return {txt:{name:'_atlas-verification.'+d.hostname,value:d.verificationToken},
    target:'edge.'+base,method:'CNAME, or apex ALIAS/ANAME resolving to the edge IPv4 addresses'}
}
async function ownership(txt,resolver){
  const read=async source=>{
    try{return (await source.resolveTxt(txt.name)).some(t=>t.join('')===txt.value)}
    catch(error){return ['ENODATA','ENOTFOUND'].includes(error.code)?false:null}
  }
  const primary=await read(resolver)
  if(primary===true||resolver!==dns)return primary
  // Independent caches prevent a stale local TXT answer from blocking a new claim.
  for(const address of ['8.8.8.8','1.1.1.1']){
    const fallback=new dns.Resolver({timeout:2000,tries:1})
    fallback.setServers([address])
    if(await read(fallback)===true)return true
  }
  return primary
}
async function verify(base,d,resolver=dns){
  const host=normalize(d.hostname)
  check(host!==base&&!host.endsWith('.'+base)&&d.verificationMethod==='dns-txt','Reserved or simulated domain')
  const {txt,target}=instructions(base,d)
  const [tokens,edge,ips,v6]=await Promise.all([ownership(txt,resolver),resolver.resolve4(target),resolver.resolve4(host),
    resolver.resolve6(host).catch(e=>{if(e.code==='ENODATA')return [];throw e})])
  return tokens===true&&ips.length>0&&!v6.length&&edge.every(publicV4)&&ips.every(ip=>edge.includes(ip))
}
function valid(d,now=Date.now()){
  return d.verificationMethod==='dns-txt'&&d.status==='active'&&Date.parse(d.verifiedAt)>now-600000
}
module.exports={instructions,verify,valid,publicV4}

// Only probe our local TLS listener after ownership and routing have been verified.
function certificate(host){
  return new Promise(resolve=>{
    const socket=require('node:tls').connect({host:'127.0.0.1',port:443,servername:host,rejectUnauthorized:true})
    const finish=value=>{socket.destroy();resolve(value)}
    socket.setTimeout(5000,()=>finish(null))
    socket.once('error',()=>finish(null))
    socket.once('secureConnect',()=>finish(socket.authorized?socket.getPeerCertificate().valid_to:null))
    socket.once('close',()=>resolve(null))
  })
}
async function inspect(base,d,resolver=dns,probe=certificate){
  const host=normalize(d.hostname)
  check(host!==base&&!host.endsWith('.'+base)&&d.verificationMethod==='dns-txt','Invalid domain')
  const {txt,target}=instructions(base,d)
  const read=promise=>promise.catch(e=>['ENODATA','ENOTFOUND'].includes(e.code)?[]:null)
  const [tokens,edge,ips,v6]=await Promise.all([ownership(txt,resolver),read(resolver.resolve4(target)),
    read(resolver.resolve4(host)),read(resolver.resolve6(host))])
  const owned=tokens
  const routed=ips&&edge?.length&&v6?!!ips.length&&!v6.length&&edge.every(publicV4)&&ips.every(ip=>edge.includes(ip)):null
  const expires=owned&&routed&&valid(d)?await probe(host):null
  return {ownership:owned,routed,ipv6:!!v6?.length,expires,checkedAt:Date.now()}
}
function monitor(resolver=dns){
  const cache=new Map()
  return (base,d)=>{
    const key=[base,d.id,d.hostname,d.verificationToken,d.status].join(':')
    if(cache.get(key)?.until>Date.now())return cache.get(key).request
    if(cache.size>=500)cache.delete(cache.keys().next().value)
    const request=inspect(base,d,resolver)
    cache.set(key,{until:Date.now()+20000,request})
    return request
  }
}
module.exports.inspect=inspect
module.exports.monitor=monitor

// Retry new claims without requiring a browser or a manual verification request.
async function refresh(base,db,save,verifyDns=verify,probe=certificate,now=Date.now()){
  const candidates=db.domains.filter(d=>d.verificationMethod==='dns-txt'&&
    (d.status!=='active'||d.tlsStatus!=='active'||!d.dnsCheckedAt||now-d.dnsCheckedAt>=240000))
  async function update(d){
    const hostname=d.hostname,token=d.verificationToken
    const current=()=>db.domains.includes(d)&&d.hostname===hostname&&d.verificationToken===token&&
      db.projects.some(p=>p.id===d.projectId&&!p.removing)
    let verified
    try{verified=await verifyDns(base,d)}catch{return}
    if(!current())return
    d.dnsCheckedAt=now
    if(!verified){
      if(d.status==='active'){d.status='failed';d.tlsStatus='disabled';delete d.tlsExpiresAt}
      save()
      return
    }
    d.status='active'
    d.verifiedAt=new Date(now).toISOString()
    if(d.tlsStatus!=='active')d.tlsStatus='pending'
    save() // The edge must approve ownership before the TLS handshake can issue a cert.
    let expires
    try{expires=await probe(hostname)}catch{expires=null}
    if(!current())return
    d.tlsStatus=Date.parse(expires)>now?'active':'pending'
    d.tlsExpiresAt=d.tlsStatus==='active'?new Date(expires).toISOString():null
    save()
  }
  for(let i=0;i<candidates.length;i+=5)await Promise.all(candidates.slice(i,i+5).map(update))
}
function primary(db,projectId,now=Date.now()){
  return db.domains.find(d=>d.projectId===projectId&&valid(d,now)&&
    d.tlsStatus==='active'&&Date.parse(d.tlsExpiresAt)>now)
}
module.exports.refresh=refresh
module.exports.primary=primary
