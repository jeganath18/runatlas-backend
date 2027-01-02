const test=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const path=require('node:path')
const {backup,verify}=require('./backups')
const {monitor}=require('./recovery')
const {restore,report}=require('./reliability')
const {DatabaseSync}=require('node:sqlite')
test('verified snapshots retain seven days and restore data to a separate database',t=>{
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'ra-backup-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const db=new DatabaseSync(path.join(dir,'cloud.sqlite'))
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE control(id INTEGER PRIMARY KEY,body TEXT)')
  db.prepare('INSERT INTO control VALUES(1,?)').run(JSON.stringify({projects:[{}],jobs:[],domains:[]}))
  for(let i=1;i<=8;i++)backup(dir,new Date(Date.UTC(2027,0,i)))
  db.exec('DELETE FROM control');db.close()
  const files=fs.readdirSync(path.join(dir,'backups')).filter(n=>n.endsWith('.sqlite'))
  assert.equal(files.length,7)
  const file=path.join(dir,'backups',files[0])
  assert.equal(fs.statSync(file).mode&0o777,0o600)
  const {stageSnapshot}=require('./restore-drill')
  const staged=stageSnapshot(file,dir)
  assert.equal(verify(staged.database).projects,1)
  assert.equal(fs.statSync(staged.database).mode&0o777,0o600)
  const before=fs.readdirSync(dir)
  assert.throws(()=>stageSnapshot(path.join(dir,'cloud.sqlite'),dir))
  assert.deepEqual(fs.readdirSync(dir),before)
  assert.notEqual(stageSnapshot(file,dir).database,staged.database)
})
test('ignore transient errors, recover once and bound restart loops',async()=>{
  const job={id:'x',image:'img'}
  let count=0
  const docker=async cmd=>{
    if(cmd==='restart')return count++
    return JSON.stringify({Config:{Labels:{'atlas.local':'x'}},State:{Running:true},Image:'img',HostConfig:{Runtime:'runsc'},NetworkSettings:{Networks:{'atlas-x':{IPAddress:'172.17.1.2'}}}})
  }
  const miss=now=>monitor(job,null,docker,now,async()=>{throw Error()})
  assert.equal(await miss(10),'healthy')
  await monitor(job,null,docker,15,async()=>{})
  assert.equal(await miss(20),'healthy')
  assert.equal(await miss(30),'healthy')
  assert.equal(await miss(40),'starting')
  assert.equal(job.bridgeIP,'172.17.1.2')
  await miss(50);await miss(60)
  assert.equal(await miss(70),'starting')
  await assert.rejects(miss(130000),/exhausted/)
  assert.equal(count,1)
})
test('only restore a healthy unexpired same-tenant rollback with compatible egress',()=>{
  const p={active:'a',rollback:'b',owner:'1',slug:'shop'}
  const failed={id:'a',status:'FAILED'}
  const prior={id:'b',slug:'shop',expiresAt:100,status:'RUNNING',events:[]}
  const db={jobs:[prior,failed],projects:[p]}
  const cloud={scheduler:{job:()=>({owner:'2'}),get:()=>({n:1})},healthyDeployment:id=>id==='b',config:{}}
  assert.equal(report(db,cloud).runtime,false)
  assert.equal(restore(db,p,failed,cloud,90),false)
  cloud.scheduler.job=()=>({owner:'1'})
  assert.equal(restore(db,p,failed,cloud,100),false)
  prior.publicEgress=true
  assert.equal(restore(db,p,failed,cloud,90),false)
  prior.publicEgress=false
  assert.ok(restore(db,p,failed,cloud,90))
  assert.equal(report(db,cloud).runtime,true)
  assert.equal(p.active,'b')
  assert.ok(!p.rollback)
})
