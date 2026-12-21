'use strict'
const {createCipheriv,createDecipheriv,hkdfSync,randomBytes}=require('node:crypto')
const path=require('node:path')
const fs=require('node:fs')

function sessionStore(dir,secret,persistent){
  if(!persistent){
    const entries=new Map()
    return {
      set:(id,value)=>entries.set(id,value),
      get:id=>entries.get(id),
      delete:id=>entries.delete(id),
      sweep:now=>{for(const [id,value] of entries)if(value.until<=now)entries.delete(id)}
    }
  }
  const {DatabaseSync}=require('node:sqlite')
  const filename=path.join(dir,'sessions.sqlite')
  const db=new DatabaseSync(filename)
  fs.chmodSync(filename,0o600)
  db.exec('PRAGMA secure_delete=ON; CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, expires INTEGER NOT NULL, payload BLOB NOT NULL); CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires)')
  const encryptionKey=hkdfSync('sha256',secret,'runatlas','github sessions v1',32)
  const put=db.prepare('INSERT OR REPLACE INTO sessions VALUES (?,?,?)')
  const read=db.prepare('SELECT expires,payload FROM sessions WHERE id=? AND expires>?')
  const remove=db.prepare('DELETE FROM sessions WHERE id=?')
  const prune=db.prepare('DELETE FROM sessions WHERE expires<=?')
  return {
    set(id,value){
      const iv=randomBytes(12)
      const cipher=createCipheriv('aes-256-gcm',encryptionKey,iv)
      cipher.setAAD(Buffer.from(id+':'+value.until))
      const data=Buffer.concat([cipher.update(JSON.stringify(value),'utf8'),cipher.final()])
      put.run(id,value.until,Buffer.concat([iv,cipher.getAuthTag(),data]))
    },
    get(id){
      const row=read.get(id,Date.now())
      if(!row)return
      try{
        const payload=Buffer.from(row.payload)
        const decipher=createDecipheriv('aes-256-gcm',encryptionKey,payload.subarray(0,12))
        decipher.setAAD(Buffer.from(id+':'+row.expires))
        decipher.setAuthTag(payload.subarray(12,28))
        return JSON.parse(Buffer.concat([decipher.update(payload.subarray(28)),decipher.final()]).toString('utf8'))
      }catch{
        remove.run(id)
      }
    },
    delete:id=>remove.run(id),
    sweep:now=>prune.run(now)
  }
}

module.exports={sessionStore}
