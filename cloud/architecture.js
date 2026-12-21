'use strict'
const {check}=require('../local/plan')
const compatibleError=/no matching manifest.*(?:arm64|linux\/arm)|no match for platform in manifest|unsupported platform.*arm64|EBADPLATFORM[\s\S]{0,600}arm64/i
function advice(info){
  const tips=[]
  if(info.architecture==='amd64'){
    tips.push('For native ARM64, check the base image manifest and replace x86-only binaries with multi-platform releases. Test on an ARM runner before switching.')
  }
  if(info.framework)tips.push('Review '+info.framework+' security advisories, update to a supported patched release on a branch, regenerate its lockfile and compare tests and resource usage on both architectures.')
  return tips
}
async function buildPreferred({dockerfile,requested,available,retryArm=false},build){
  const fixed=[...dockerfile.matchAll(/^\s*FROM\s+--platform=linux\/(arm64|amd64)\b/gim)].map(m=>m[1].toLowerCase())
  check(new Set(fixed).size<=1,'Mixed fixed platforms require review')
  check(!requested||!fixed.length||requested===fixed[0],'Requested platform conflicts with Dockerfile')
  const forced=requested||fixed[0]
  const candidates=(forced?[forced]:['arm64','amd64']).filter(a=>available.includes(a))
  check(candidates.length,'No configured pool for the required architecture')
  let reason=forced?'explicit platform':candidates[0]==='amd64'?'no ARM64 pool configured':'ARM64 first'
  for(const arch of candidates){
    try{return {arch,reason,...await build(arch)}}catch(e){
      if(arch!=='arm64'||!candidates.includes('amd64')||(!retryArm&&!e.incompatible))throw e
      reason=e.incompatible?'ARM64 platform unavailable for image or package':'ARM64 build failed'
    }
  }
}
module.exports={buildPreferred,compatibleError,advice}
