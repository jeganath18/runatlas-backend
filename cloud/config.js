'use strict'
const path=require('node:path')
const fs=require('node:fs')
const {check}=require('../local/plan')
const {normalize}=require('../local/domains')
const platforms=['arm64','amd64']
const vendors=['aws','azure','gcp']
const imagePattern=/^[a-z0-9.-]+\.[a-z]{2,}(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)+$/
function load(file='.env'){
  const target=path.join(__dirname,file)
  if(fs.existsSync(target)){
    check(!(fs.statSync(target).mode&0o077),'Restrict the cloud environment file to mode 600')
    const parsed=require('dotenv').parse(fs.readFileSync(target))
    for(const [key,value] of Object.entries(parsed))if(value && !process.env[key])process.env[key]=value
  }
  return process.env
}
function config(e,simulated=false){
  const standalone=!simulated&&e.ATLAS_MODE==='aws-standalone'
  check(!e.ATLAS_MODE||standalone||simulated,'Unknown cloud mode')
  const pools=standalone?require('./standalone').instances(e):[]
  for(const provider of standalone?[]:vendors){
    const prefix=provider.toUpperCase()
    for(const arch of platforms){
      const key=prefix+'_'+arch.toUpperCase()
      const name=e[key+'_POOL']
      if(!name&&!simulated)continue
      const region=e[prefix+(provider==='gcp'?'_ZONE':'_REGION')]
      const price=Number(e[key+'_USD_HOUR'])
      const min=Number(e[key+'_MIN']||0),max=Number(e[key+'_MAX']||2)
      if(!simulated){
        check(/^[a-zA-Z0-9][\w.-]{0,99}$/.test(name)&&region&&/^[a-z0-9-]+$/.test(region),'Invalid pool name or location: '+key)
        check(Number.isFinite(price)&&price>0,'Set '+key+'_USD_HOUR')
        check(Number.isSafeInteger(min)&&Number.isSafeInteger(max)&&min>=0&&max>0&&min<=max&&max<=100,'Check pool limits: '+key)
      }
      pools.push({id:provider+'-'+arch,provider,arch,name:simulated?key:name,region:simulated?'test':region,
        price:simulated?(vendors.indexOf(provider)+1)*0.02+(arch==='amd64'?0.01:0):price,
        min:simulated?0:min,max:simulated?2:max})
    }
  }
  const budget=simulated?1:Number(e.ATLAS_BUDGET_USD_HOUR)
  const idle=Number(e.ATLAS_IDLE_MINUTES||30)
  const result={pools,budget,simulated,standalone,write:standalone?(e.ATLAS_MANAGE_X86==='true'||e.ATLAS_MANAGE_ARM_WORKERS==='true'):!simulated&&e.ATLAS_ALLOW_SCALING==='true',idleMs:idle*60000,
    project:e.GCP_PROJECT,subscription:e.AZURE_SUBSCRIPTION_ID,resourceGroup:e.AZURE_RESOURCE_GROUP,
    publicEgress:standalone&&e.ATLAS_PUBLIC_EGRESS==='true',
    publicLaunch:standalone&&e.ATLAS_PUBLIC==='true'&&e.ATLAS_BUILDER==='github-actions',published:e.ATLAS_BUILDER==='github-actions'&&standalone,registry:e.ATLAS_IMAGE_REPO,base:e.ATLAS_BASE_DOMAIN&&normalize(e.ATLAS_BASE_DOMAIN)}
  check(Number.isFinite(idle)&&idle>=10,'Idle time must be at least ten minutes')
  check(new Set(pools.map(p=>p.provider+'/'+p.name)).size===pools.length,'Use separate native architecture pools')
  if(!simulated){
    if(pools.some(p=>p.provider==='azure'))check(result.subscription&&result.resourceGroup,'Missing Azure subscription or resource group')
    if(pools.some(p=>p.provider==='gcp'))check(result.project,'Missing GCP project')
    check(!result.write || (budget>0&&Number.isFinite(budget)),'Scaling requires a positive hourly pool budget')
  }
  return result
}
function live(e){
  const c=config(e)
  check(e.ATLAS_CLOUD_ENABLED==='true'&&c.pools.length&&c.base&&imagePattern.test(c.registry||''),'Cloud mode requires explicit opt-in, pools, routing domain and registry')
  check(e.ATLAS_TRUSTED_USERS?.match(/^\d+(,\d+)*$/),'Set a comma-separated GitHub ID allowlist')
  return {...c,users:e.ATLAS_TRUSTED_USERS.split(',').map(Number)}
}
module.exports={config,live,load,imagePattern}
