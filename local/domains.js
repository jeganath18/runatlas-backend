const {domainToASCII}=require('node:url')
const {isIP}=require('node:net')
const {check}=require('./plan')
function normalize(input){
  check(typeof input==='string' && /^[\p{L}\p{N}.-]+$/u.test(input),'Invalid hostname')
  const host=domainToASCII(input.toLowerCase()).replace(/\.$/,'')
  const labels=host.split('.')
  check(!isIP(host)&&host.length<=253&&labels.length>=2&&labels.every(l=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l))&&
    /^[a-z]{2,63}$/.test(labels.at(-1))&&!/(^|\.)(localhost|internal|local|arpa|lan|home|corp|invalid|onion|test|example)$/.test(host),'Use a public DNS name')
  return host
}
module.exports={normalize}
