'use strict'
const {DatabaseSync}=require('node:sqlite')
const {check}=require('../local/plan')
const ttl=45000
const positive=n=>Number.isSafeInteger(n)&&n>0
const validId=s=>typeof s==='string'&&/^[a-zA-Z0-9-]{1,63}$/.test(s)
class Scheduler {
  constructor(file,providers,config,clock=Date.now){
    this.providers=providers
    this.config=config
    this.clock=clock
    this.db=new DatabaseSync(file)
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS nodes(id TEXT PRIMARY KEY,pool TEXT,instance TEXT,address TEXT,
        cpu INTEGER,ram INTEGER,freeCpu INTEGER,freeRam INTEGER,disk INTEGER,seen INTEGER,idle INTEGER,draining INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,owner TEXT,arch TEXT,cpu INTEGER,ram INTEGER,
        spec TEXT,node TEXT,status TEXT,created INTEGER,changed INTEGER);
      CREATE TABLE IF NOT EXISTS scales(pool TEXT PRIMARY KEY,action TEXT,at INTEGER);
      CREATE TABLE IF NOT EXISTS control(id INTEGER PRIMARY KEY,body TEXT);
      CREATE INDEX IF NOT EXISTS jobs_node ON jobs(node,status);`)
  }
  all(sql,...args){return this.db.prepare(sql).all(...args)}
  get(sql,...args){return this.db.prepare(sql).get(...args)}
  run(sql,...args){return this.db.prepare(sql).run(...args)}
  transaction(fn){
    this.db.exec('BEGIN IMMEDIATE')
    try{const value=fn();this.db.exec('COMMIT');return value}
    catch(e){this.db.exec('ROLLBACK');throw e}
  }
  pool(id){return this.providers.find(p=>p.pool.id===id)?.pool}
  job(id){return this.get('SELECT * FROM jobs WHERE id=?',id)}
  submit(id,owner,spec){
    check(validId(id)&&owner&&positive(spec.cpu)&&positive(spec.ram)&&['arm64','amd64'].includes(spec.arch),'Invalid reservation')
    check(this.providers.some(p=>p.pool.arch===spec.arch),'No configured native pool for '+spec.arch)
    const now=this.clock()
    this.run("INSERT INTO jobs VALUES (?,?,?,?,?,?,NULL,'waiting',?,?)",id,String(owner),spec.arch,spec.cpu,spec.ram,JSON.stringify(spec),now,now)
  }
  stop(id){
    this.run("UPDATE jobs SET status=CASE WHEN node IS NULL THEN 'stopped' ELSE 'stopping' END,changed=? WHERE id=? AND status NOT IN ('stopped','failed','stopping')",this.clock(),id)
  }
  heartbeat(pool,instance,address,metrics,reports={}){
    const p=this.pool(pool),id=pool+'~'+instance
    check(p&&p.arch===metrics.arch&&validId(instance),'Invalid pool or architecture')
    const {cpu,ram,freeCpu,freeRam,disk}=metrics
    check([cpu,ram].every(positive)&&[freeCpu,freeRam,disk].every(n=>Number.isSafeInteger(n)&&n>=0)&&freeCpu<=cpu&&freeRam<=ram,'Invalid heartbeat')
    const now=this.clock()
    return this.transaction(()=>{
      this.run(`INSERT INTO nodes VALUES (?,?,?,?,?,?,?,?,?,?,?,0)
        ON CONFLICT(id) DO UPDATE SET address=excluded.address,cpu=excluded.cpu,ram=excluded.ram,
        freeCpu=excluded.freeCpu,freeRam=excluded.freeRam,disk=excluded.disk,
        idle=CASE WHEN nodes.seen<? THEN excluded.seen ELSE nodes.idle END,seen=excluded.seen`,
        id,pool,instance,address,cpu,ram,freeCpu,freeRam,disk,now,now,now-ttl)
      const desired=[]
      for(const j of this.active(id)){
        const report=reports[JSON.parse(j.spec).emulate?j.id+'-qemu':j.id]
        if(j.status==='parking'){
          // Stop the sandbox but retain the digest on this worker for credential-free wake.
          if(report==='stopped')this.finish(j,'sleeping')
          else desired.push({id:j.id,action:'stop',emulate:!!JSON.parse(j.spec).emulate})
          continue
        }
        if(j.status==='stopping'){
          if(report==='stopped')this.finish(j,'stopped')
          else desired.push({id:j.id,action:'stop',image:JSON.parse(j.spec).image,emulate:!!JSON.parse(j.spec).emulate})
          continue
        }
        if(report==='failed'){this.finish(j,'failed');continue}
        if(report==='healthy'&&j.status!=='running')this.finish(j,'running')
        if(j.status==='running'&&report!=='healthy')this.finish(j,'assigned')
        desired.push({id:j.id,action:'run',spec:JSON.parse(j.spec)})
      }
      if(desired.length)this.run('UPDATE nodes SET idle=? WHERE id=?',now,id)
      return desired
    })
  }
  finish(job,status){this.run('UPDATE jobs SET status=?,changed=? WHERE id=?',status,this.clock(),job.id)}
  active(id){return this.all("SELECT * FROM jobs WHERE node=? AND status IN ('assigned','running','stopping','parking','waking')",id)}
  route(id){
    return this.get(`SELECT nodes.* FROM jobs JOIN nodes ON nodes.id=jobs.node
      WHERE jobs.id=? AND jobs.status='running' AND nodes.seen>=? AND nodes.draining=0`,id,this.clock()-ttl)
  }
  inventory(){
    return this.all('SELECT * FROM nodes').map(n=>{
      const p=this.pool(n.pool),jobs=this.active(n.id)
      return {...n,provider:p?.provider,region:p?.region,arch:p?.arch,price:p?.price,
        status:!p||n.seen<this.clock()-ttl?'offline':n.draining?'draining':'ready',
        availableCpu:Math.min(n.freeCpu,n.cpu-250-jobs.reduce((a,j)=>a+j.cpu,0)),
        availableRam:Math.min(n.freeRam,n.ram-512-jobs.reduce((a,j)=>a+j.ram,0)),
        owners:jobs.map(j=>j.owner)}
    })
  }
  place(){
    return this.transaction(()=>{
      for(const j of this.all("SELECT * FROM jobs WHERE status='waiting' ORDER BY created,rowid")){
        const {requiredNode}=JSON.parse(j.spec)
        const choices=this.inventory().filter(n=>n.status==='ready'&&n.arch===j.arch&&n.disk>=2048&&(!requiredNode||n.id===requiredNode)&&
          n.availableCpu>=j.cpu&&n.availableRam>=j.ram&&(this.config.publicLaunch||n.owners.every(owner=>owner===j.owner)))
        choices.sort((a,b)=>a.price-b.price||a.availableRam-b.availableRam||a.id.localeCompare(b.id))
        if(!choices.length)continue
        this.run("UPDATE jobs SET node=?,status='assigned',changed=? WHERE id=?",choices[0].id,this.clock(),j.id)
        this.run('UPDATE nodes SET idle=? WHERE id=?',this.clock(),choices[0].id)
      }
    })
  }
  drain(id){
    check(!this.active(id).length,'Cannot drain an occupied node')
    check(this.run('UPDATE nodes SET draining=1 WHERE id=?',id).changes===1,'Node missing')
  }
  canExpand(spec){
    return !spec.requiredNode&&this.config.write&&this.providers.some(({pool:p})=>
      p.arch===spec.arch&&p.managed&&p.price<=this.config.budget)
  }
  async scale(){
    if(this.scaling||!(this.config.write||this.config.simulated))return
    this.scaling=true
    try{
      const inventory=await Promise.all(this.providers.map(async provider=>({provider,...await provider.describe()})))
      check(inventory.every(g=>Number.isSafeInteger(g.size)&&g.size>=0),'Incomplete pool inventory')
      const cost=inventory.reduce((s,g)=>s+g.size*g.provider.pool.price,0)
      this.place()
      const now=this.clock()
      if(this.get('SELECT 1 FROM scales WHERE at>?',now-300000))return
      const pending=this.all("SELECT * FROM jobs WHERE status='waiting' ORDER BY created")
      const nodes=this.inventory()
      const stable=inventory.filter(g=>g.ids.length===g.size&&g.ids.every(id=>nodes.some(n=>n.pool===g.provider.pool.id&&n.instance===id&&n.status==='ready')))
      for(const j of pending){
        if(JSON.parse(j.spec).requiredNode)continue
        if(inventory.some(g=>g.provider.pool.arch===j.arch&&g.size>0&&!stable.includes(g)))continue
        const chosen=stable.filter(({provider:{pool:p},size})=>p.arch===j.arch&&(!this.config.standalone||p.managed)&&size<p.max&&cost+p.price<=this.config.budget)
          .sort((a,b)=>a.provider.pool.price-b.provider.pool.price)[0]
        if(!chosen)continue
        const {provider,size}=chosen
        this.run("INSERT OR REPLACE INTO scales VALUES (?,'up',?)",provider.pool.id,now)
        await provider.provisionNode(size)
        if(this.config.standalone)this.run('UPDATE nodes SET draining=0,seen=0 WHERE pool=?',provider.pool.id)
        return {action:'up',pool:provider.pool.id}
      }
      for(const n of nodes.sort((a,b)=>b.price-a.price)){
        const group=stable.find(g=>g.provider.pool.id===n.pool&&g.ids.includes(n.instance))
        if(this.get("SELECT 1 FROM jobs WHERE node=? AND status='sleeping'",n.id))continue
        if(!group||this.config.standalone&&!group.provider.pool.managed||group.size<=group.provider.pool.min||n.owners.length||now-n.idle<this.config.idleMs||pending.some(j=>j.arch===n.arch))continue
        this.drain(n.id)
        this.run("INSERT OR REPLACE INTO scales VALUES (?,'down',?)",n.pool,now)
        try{await group.provider.terminateNode(n.instance,group.size)}
        catch(error){
          if(this.config.standalone)this.run('UPDATE nodes SET draining=0 WHERE id=?',n.id)
          throw error
        }
        return {action:'down',node:n.id}
      }
    }finally{this.scaling=false}
  }
}
module.exports={Scheduler,ttl}
