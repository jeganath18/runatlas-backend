'use strict'
const {createCipheriv,createDecipheriv,hkdfSync,randomBytes}=require('node:crypto')
const {check}=require('./plan')
const reserved=/^(?:PORT|SERVER_PORT|ATLAS_.*)$/i
const validName=name=>typeof name==='string'&&/^[A-Za-z_][A-Za-z0-9_]{0,79}$/.test(name)&&!reserved.test(name)
function validate(entries){
  check(Array.isArray(entries)&&entries.length<=24,'Use up to 24 runtime variables')
  const names=new Set()
  for(const entry of entries){
    check(validName(entry?.name),'Use an environment variable name. RunAtlas reserves PORT, SERVER_PORT and ATLAS_ names.')
    check(!names.has(entry.name),'Duplicate environment variable')
    names.add(entry.name)
    check(typeof entry.value==='string'&&!/[\r\n\0]/.test(entry.value)&&Buffer.byteLength(entry.value)<=4096,
      'Use a single-line value of at most 4 KiB. For JSON, use compact JSON.')
  }
  check(Buffer.byteLength(JSON.stringify(entries))<=6144,'Runtime variables exceed the 6 KiB project limit')
  return entries
}
function store(db,master){
  const key=hkdfSync('sha256',master,'runatlas','project runtime variables v1',32)
  function open(projectId,sealed){
    if(!sealed)return []
    const data=Buffer.from(sealed,'base64')
    const cipher=createDecipheriv('aes-256-gcm',key,data.subarray(0,12))
    cipher.setAAD(Buffer.from(projectId))
    cipher.setAuthTag(data.subarray(12,28))
    return validate(JSON.parse(Buffer.concat([cipher.update(data.subarray(28)),cipher.final()]).toString('utf8')))
  }
  return {
    get:id=>open(id,db.runtimeVariables?.[id]),
    set(id,entries){
      validate(entries)
      if(!entries.length){if(db.runtimeVariables)delete db.runtimeVariables[id];return}
      const nonce=randomBytes(12)
      const cipher=createCipheriv('aes-256-gcm',key,nonce)
      cipher.setAAD(Buffer.from(id))
      const data=Buffer.concat([cipher.update(JSON.stringify(entries),'utf8'),cipher.final()])
      db.runtimeVariables??={}
      db.runtimeVariables[id]=Buffer.concat([nonce,cipher.getAuthTag(),data]).toString('base64')
    },
    capture(id,projectId){
      const sealed=db.runtimeVariables?.[projectId]
      if(!sealed)return
      db.runtimeSnapshots??={}
      db.runtimeSnapshots[id]={projectId,sealed}
    },
    forDeployment(id){
      const entry=db.runtimeSnapshots?.[id]
      return entry?open(entry.projectId,entry.sealed):[]
    }
  }
}
module.exports={store,validate,validName}
