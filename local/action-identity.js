'use strict'
const jwt=require('jsonwebtoken')
const {createPublicKey}=require('node:crypto')
const {check}=require('./plan')
const issuer='https://token.actions.githubusercontent.com'
const audience='runatlas-image-handoff'
let cache
async function verify(token){
  check(typeof token==='string'&&token.length<=8192,'Invalid Actions identity')
  const header=jwt.decode(token,{complete:true})?.header
  check(header?.alg==='RS256'&&typeof header.kid==='string','Invalid Actions identity')
  if(!cache||cache.until<Date.now()||(!cache.keys.has(header.kid)&&cache.fetched+60000<Date.now())){
    const r=await fetch(issuer+'/.well-known/jwks',{redirect:'error',signal:AbortSignal.timeout(5000)})
    check(r.ok,'GitHub Actions signing keys unavailable')
    const {keys}=await r.json()
    cache={keys:new Map(keys.filter(key=>key.kty==='RSA'&&typeof key.kid==='string').map(key=>[key.kid,key])),fetched:Date.now(),until:Date.now()+3600000}
  }
  const key=cache.keys.get(header.kid)
  check(key,'Unknown Actions signing key')
  return jwt.verify(token,createPublicKey({key,format:'jwk'}),{issuer,audience,algorithms:['RS256'],maxAge:'10m'})
}
function matches(claims,build){
  return claims.repository?.toLowerCase()===build.repository.toLowerCase()&&
    claims.repository_id===String(build.repositoryId)&&claims.repository_owner_id===String(build.ownerId)&&
    claims.ref==='refs/heads/'+build.branch&&claims.sha===build.workflowSha&&claims.event_name==='push'&&
    claims.workflow_ref?.toLowerCase()===(build.repository+'/.github/workflows/atlas-one-click.yml@'+claims.ref).toLowerCase()&&
    /^\d+$/.test(claims.run_id)&&Number.isInteger(claims.exp)
}
module.exports={verify,matches}
