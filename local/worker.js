const {LocalComputeProvider}=require('./provider')
const {fork}=require('node:child_process')
const {join}=require('node:path')

if(require.main===module){
  process.once('message',async({job,source,dir})=>{
    const send=status=>process.send({job,status})
    try{
      await new LocalComputeProvider().deploy(job,send,source,dir)
      process.send({job,done:true})
    }catch(error){
      process.send({job,error:error.code?'Source or Docker workspace unavailable':error.message})
    }finally{process.disconnect()}
  })
}

function deployInWorker(job,change,source,dir){
  return new Promise((resolve,reject)=>{
    const env={}
    for(const key of ['PATH','HOME','TMPDIR','ATLAS_EMULATION','ATLAS_HEALTH_MS']){
      if(process.env[key])env[key]=process.env[key]
    }
    const worker=fork(join(__dirname,'worker.js'),[],{env,timeout:480000})
    worker.on('message',message=>{
      const {events,status,updatedAt,...fields}=message.job
      Object.assign(job,fields)
      if(message.error)reject(Error(message.error))
      else if(message.done)resolve()
      else change(message.status)
    })
    worker.on('error',reject)
    worker.on('exit',()=>reject(Error('Worker exited or timed out')))
    worker.send({job,source,dir})
  })
}
module.exports={deployInWorker}
