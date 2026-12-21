'use strict'
const {load,config}=require('./config')
const {Scheduler}=require('./scheduler')
const {providers}=require('./providers')
const {buildPreferred}=require('./architecture')
const {check}=require('../local/plan')
const metrics={cpu:2000,ram:4096,freeCpu:1800,freeRam:3500,disk:10240}
async function simulate(){
  const c=config({},true)
  const ps=providers(c)
  const s=new Scheduler(':memory:',ps,c)
  for(const p of ps){
    await p.provisionNode(0)
    s.heartbeat(p.pool.id,'test-1','10.0.0.1',{...metrics,arch:p.pool.arch})
  }
  const results=[]
  for(const [i,owner] of ['team-a','team-b','team-c','team-d'].entries()){
    const id='job-'+i
    const {arch,reason}=await buildPreferred({dockerfile:'FROM example',available:['arm64','amd64']},async a=>{
      if(i===3&&a==='arm64')throw Object.assign(Error('No matching manifest'),{incompatible:true})
    })
    s.submit(id,owner,{arch,ram:512,cpu:750})
    s.place()
    const pool=s.job(id).node.split('~')[0]
    s.heartbeat(pool,'test-1','10.0.0.1',{...metrics,arch},{[id]:'healthy'})
    check(s.route(id),'Simulation route failed')
    results.push({id,arch,reason,pool,status:s.job(id).status})
  }
  s.db.close()
  return results
}
async function main(){
  const cmd=process.argv[2]
  if(cmd==='simulate'){console.table(await simulate());return}
  check(['doctor','inventory'].includes(cmd),'Use doctor, simulate or inventory')
  const e=load()
  if(cmd==='doctor'){
    const issues=require('./readiness').readiness(e)
    for(const issue of issues)console.log('Check:',issue)
    if(issues.length)process.exitCode=2
    else console.log('Offline configuration checks passed. Live credentials, networking, and instance access still need inventory and staging checks.')
  }
  const c=config(e)
  console.log('Pool changes:',c.write?'enabled in cloud server':'disabled')

  if(!c.pools.length){console.log('No cloud pools configured. Local mode remains available.');process.exitCode=2;return}
  if(cmd==='doctor'){console.table(c.pools);return}
  for(const p of providers(c)){
    try{
      const {size,ids}=await p.describe()
      console.log(p.pool.id,'desired',size,'ready',ids.length)
    }catch{process.exitCode=1;console.error(p.pool.id,'read failed. Verify identity, scope, region and instance ID or group name.')}
  }
}
if(require.main===module)main().catch(e=>{console.error(e.message?.startsWith('Set ')?e.message:'Cloud check failed. Verify cloud/.env, file mode and pool configuration.');process.exitCode=1})
module.exports={simulate,metrics}
