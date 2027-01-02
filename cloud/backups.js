'use strict'
const fs=require('node:fs')
const path=require('node:path')
const {DatabaseSync}=require('node:sqlite')
const {check}=require('../local/plan')
function verify(filename){
  const db=new DatabaseSync(filename,{readOnly:true})
  try{
    check(db.prepare('PRAGMA integrity_check').get().integrity_check==='ok','Integrity check failed')
    const data=JSON.parse(db.prepare('SELECT body FROM control WHERE id=1').get().body)
    check(['jobs','projects','domains'].every(k=>Array.isArray(data[k])),'Invalid platform backup')
    return {projects:data.projects.length,jobs:data.jobs.length}
  }finally{db.close()}
}
function backup(dir,at=new Date()){
  const target=path.join(dir,'backups')
  fs.mkdirSync(target,{recursive:true,mode:0o700})
  const file=path.join(target,at.toISOString().slice(0,10)+'.sqlite')
  if(fs.existsSync(file))return verify(file)
  const db=new DatabaseSync(path.join(dir,'cloud.sqlite'),{readOnly:true})
  const temp=fs.mkdtempSync(path.join(target,'pending-'))
  try{
    const pending=path.join(temp,'snapshot')
    db.prepare('VACUUM INTO ?').run(pending)
    fs.chmodSync(pending,0o600)
    const summary=verify(pending)
    fs.renameSync(pending,file)
    for(const name of fs.readdirSync(target).filter(n=>/^\d{4}-\d\d-\d\d\.sqlite$/.test(n)).sort().slice(0,-7)){
      fs.unlinkSync(path.join(target,name))
    }
    return summary
  }finally{db.close();fs.rmSync(temp,{recursive:true,force:true})}
}
if(require.main===module){
  process.umask(0o077)
  console.log(backup(path.join(__dirname,'private')))
}
module.exports={backup,verify}
