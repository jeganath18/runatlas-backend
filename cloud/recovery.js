'use strict'
const {bridgeAddress}=require('../local/provider')
const {check}=require('../local/plan')

async function probe(job,runtime){
  check(await runtime.running(job),'Runtime lost')
  const res=await fetch('http://'+job.bridgeIP+':'+job.hostPort+job.options.healthPath,
    {signal:AbortSignal.timeout(3000),redirect:'manual'})
  await res.body?.cancel()
  check(res.status>=200&&res.status<400,'Health lost')
}
async function monitor(job,runtime,docker,now=Date.now(),test=probe){
  try{
    await test(job,runtime)
    job.misses=0
    job.recovering=false
    return 'healthy'
  }catch{
    job.misses=(job.misses||0)+1
    if(job.misses<3)return job.recovering?'starting':'healthy'
    if(job.recovering&&now<job.grace)return 'starting'
    if(job.lastRestart&&now-job.lastRestart<600000)throw Error('Runtime recovery exhausted')
    const name='atlas-'+job.id
    const inspect=async()=>JSON.parse(await docker('inspect','--type','container','--format','{{json .}}',name))
    const before=await inspect()
    check(before.Config.Labels['atlas.local']===job.id&&before.Image===job.image&&
      before.HostConfig.Runtime==='runsc','Sandbox identity changed')
    await docker('restart','--time','5',name)
    job.bridgeIP=bridgeAddress(await inspect(),job)
    job.lastRestart=now
    job.recovering=true
    job.grace=now+120000
    job.misses=0
    return 'starting'
  }
}
module.exports={probe,monitor}
