'use strict'
const {check}=require('../local/plan')

function sampler(run,clock=Date.now){
  const cache=new Map()
  return id=>{
    check(/^[a-f0-9-]{36}$/.test(id),'Invalid deployment')
    const now=clock()
    for(const [key,entry] of cache)if(entry.until<=now)cache.delete(key)
    if(cache.has(id))return cache.get(id).value
    const value=run('stats','--no-stream','--format','{{json .}}','atlas-'+id).then(text=>{
      const s=JSON.parse(text)
      const cpu=Number.parseFloat(s.CPUPerc),memoryPercent=Number.parseFloat(s.MemPerc)
      check([cpu,memoryPercent].every(n=>Number.isFinite(n)&&n>=0)&&s.Name==='atlas-'+id,'Invalid stats')
      return {cpu,memoryPercent,memory:s.MemUsage,network:s.NetIO,pids:s.PIDs,sampledAt:clock()}
    })
    cache.set(id,{value,until:now+5000})
    return value
  }
}
module.exports={sampler}
