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
async function verify(base,d,resolver=dns){
  const host=normalize(d.hostname)
  check(host!==base&&!host.endsWith('.'+base)&&d.verificationMethod==='dns-txt','Reserved or simulated domain')
  const {txt,target}=instructions(base,d)
  const [tokens,edge,ips,v6]=await Promise.all([resolver.resolveTxt(txt.name),resolver.resolve4(target),resolver.resolve4(host),
    resolver.resolve6(host).catch(e=>{if(e.code==='ENODATA')return [];throw e})])
  return tokens.some(t=>t.join('')===txt.value)&&ips.length>0&&!v6.length&&edge.every(publicV4)&&ips.every(ip=>edge.includes(ip))
}
function valid(d,now=Date.now()){
  return d.verificationMethod==='dns-txt'&&d.status==='active'&&Date.parse(d.verifiedAt)>now-600000
}
module.exports={instructions,verify,valid,publicV4}
