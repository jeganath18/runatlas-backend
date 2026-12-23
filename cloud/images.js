'use strict'
const fs=require('node:fs')
const os=require('node:os')
const path=require('node:path')
const {docker}=require('../local/provider')
const {check}=require('../local/plan')
const digest=/^ghcr\.io\/[a-z0-9-]+\/atlas-[a-z0-9_.-]+@sha256:[a-f0-9]{64}$/
async function pull(spec,auth,run=docker){
  const platform='linux/'+(spec.emulate?'amd64':spec.arch)
  if(!auth)return run('pull','--platform',platform,spec.image)
  const entry=typeof auth==='string'&&/^[a-zA-Z0-9+/=]+$/.test(auth)?{auth}:
    /^[A-Za-z0-9._~+\/=\-]{16,4096}$/.test(auth?.registryToken||'')?{registrytoken:auth.registryToken}:null
  check(digest.test(spec.image)&&entry,'Invalid package authorization')
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'atlas-ghcr-'))
  try{
    fs.writeFileSync(path.join(dir,'config.json'),JSON.stringify({auths:{'ghcr.io':entry}}),{mode:0o600})
    await run('--config',dir,'pull','--platform',platform,spec.image)
  }finally{fs.rmSync(dir,{recursive:true,force:true})}
}
async function removeUnused(ref,run=docker){
  if(!digest.test(ref||''))return
  const ids=await run('image','ls','--no-trunc','--quiet',ref)
  if(!ids)return
  const id=ids.split('\n')[0]
  check(/^sha256:[a-f0-9]{64}$/.test(id),'Invalid image ID')
  if(await run('ps','-aq','--filter','ancestor='+id))return
  // No force or prune. Docker also protects images claimed by a concurrent start.
  await run('image','rm',ref)
}
module.exports={pull,removeUnused,digest}
