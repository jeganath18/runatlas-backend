'use strict'
const fs=require('node:fs')
const {X509Certificate,createPrivateKey}=require('node:crypto')
const {config,live}=require('./config')
const {privateIP}=require('./transport')

function readiness(e){
  const findings=[]
  const missing=['ATLAS_BASE_DOMAIN','ATLAS_IMAGE_REPO','ATLAS_CONTROL_IP','ATLAS_BUILDER','ATLAS_TRUSTED_USERS','ATLAS_CA','ATLAS_CERT','ATLAS_KEY','GITHUB_CLIENT_ID','GITHUB_CLIENT_SECRET'].filter(k=>!e[k])
  const c=config(e)
  if(!c.pools.length)findings.push(c.standalone?'Missing AWS_ARM64_INSTANCE_ID':'No configured pools')
  if(missing.length)findings.push('Missing '+missing.join(', '))
  if(e.ATLAS_CONTROL_IP&&!privateIP(e.ATLAS_CONTROL_IP))findings.push('Control address must be private IPv4')
  if(e.ATLAS_BUILDER==='default')findings.push('Use an isolated builder')
  if(c.pools.length&&!missing.length){
    try{live({...e,ATLAS_CLOUD_ENABLED:'true'})}catch{findings.push('Check application domain, registry name and trusted user IDs')}
  }
  if(e.ATLAS_CA&&e.ATLAS_CERT&&e.ATLAS_KEY){
    try{
      const ca=new X509Certificate(fs.readFileSync(e.ATLAS_CA))
      const cert=new X509Certificate(fs.readFileSync(e.ATLAS_CERT))
      const key=createPrivateKey(fs.readFileSync(e.ATLAS_KEY))
      if(!ca.ca||!cert.checkPrivateKey(key)||!cert.checkIP(e.ATLAS_CONTROL_IP)||!cert.subject.split('\n').includes('CN=atlas-control'))findings.push('Controller identity, IP or certificate/key mismatch')
      if(Date.parse(cert.validFrom)>Date.now()||Date.parse(cert.validTo)<Date.now()+86400000)findings.push('Controller certificate not valid for next 24 hours')
      if(fs.statSync(e.ATLAS_KEY).mode&0o077)findings.push('Restrict controller private key to owner only')
    }catch{findings.push('Check paths and PEM format for controller key, certificate and CA')}
  }
  if(e.AWS_ACCESS_KEY_ID&&!e.AWS_SECRET_ACCESS_KEY||e.AWS_SECRET_ACCESS_KEY&&!e.AWS_ACCESS_KEY_ID)findings.push('Incomplete AWS key pair')
  if(!c.standalone&&e.AZURE_CLIENT_SECRET&&(!e.AZURE_TENANT_ID||!e.AZURE_CLIENT_ID))findings.push('Incomplete Azure service principal')
  if(!c.standalone&&e.GOOGLE_APPLICATION_CREDENTIALS&&!fs.existsSync(e.GOOGLE_APPLICATION_CREDENTIALS))findings.push('Google credential configuration path not found')
  return findings
}
module.exports={readiness}
