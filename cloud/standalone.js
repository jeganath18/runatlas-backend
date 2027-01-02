'use strict'
const {check}=require('../local/plan')
const {EC2Client,DescribeInstancesCommand,StartInstancesCommand,StopInstancesCommand}=require('@aws-sdk/client-ec2')

function instances(e){
  const pools=[]
  for(const [arch,type,rate] of [['arm64','t4g.small',0.0112],['amd64','t3a.small',0.0123]]){
    const key='AWS_'+arch.toUpperCase()+'_INSTANCE_ID'
    const name=e[key]
    if(!name)continue
    check(/^i-[a-f0-9]{17}$/.test(name),'Set '+key)
    check(e.AWS_REGION==='ap-south-1','Set AWS_REGION to ap-south-1')
    pools.push({id:'aws-'+arch,provider:'aws',arch,name,type,region:e.AWS_REGION,
      managed:arch==='amd64'&&e.ATLAS_MANAGE_X86==='true',price:rate+0.005,min:arch==='arm64'?1:0,max:1})
  }
  check(!pools.length||pools[0].arch==='arm64','Set AWS_ARM64_INSTANCE_ID')
  const workers=(e.AWS_ARM64_WORKER_IDS||'').split(',').map(x=>x.trim()).filter(Boolean)
  check(!workers.length||pools.length&&workers.length<=8,'Configure a primary and up to eight workers')
  for(const name of workers){
    check(/^i-[a-f0-9]{17}$/.test(name),'Invalid ARM worker ID')
    pools.push({...pools[0],name,id:'aws-arm64-'+name,min:0,managed:e.ATLAS_MANAGE_ARM_WORKERS==='true'})
  }
  return pools
}
class Standalone {
  constructor(pool,config){
    this.pool=pool
    this.write=config.write&&pool.managed===true&&pool.min===0
    this.client=config.client||new EC2Client({region:pool.region,maxAttempts:2})
  }
  async describe(){
    const p=this.pool
    const result=await this.client.send(new DescribeInstancesCommand({InstanceIds:[p.name]}))
    const instances=result.Reservations.flatMap(r=>r.Instances)
    const i=instances[0]
    check(instances.length===1&&i.InstanceId===p.name&&i.InstanceType===p.type&&
      i.Architecture===(p.arch==='amd64'?'x86_64':'arm64')&&
      i.Tags?.some(t=>t.Key==='AtlasRole'&&t.Value===p.id)&&
      !i.Tags.some(t=>t.Key==='aws:autoscaling:groupName'),'Unexpected EC2 instance')
    const state=i.State.Name
    check(['pending','running','stopping','stopped'].includes(state),'Invalid instance state')
    return {size:state==='stopped'?0:1,ids:state==='running'?[p.name]:[]}
  }
  async provisionNode(expected){
    check(this.write&&expected===0&&(await this.describe()).size===0,'Cannot start instance')
    await this.client.send(new StartInstancesCommand({InstanceIds:[this.pool.name]}))
  }
  async terminateNode(id,expected){
    check(this.write&&expected===1&&id===this.pool.name&&(await this.describe()).ids.includes(id),'Cannot stop instance')
    await this.client.send(new StopInstancesCommand({InstanceIds:[id]}))
  }
}
module.exports={instances,Standalone}
