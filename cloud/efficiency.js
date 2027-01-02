'use strict'
const {check}=require('../local/plan')
const {setTimeout:wait}=require('node:timers/promises')
const mime={html:'text/html; charset=utf-8',css:'text/css',js:'text/javascript',mjs:'text/javascript',png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',webp:'image/webp',svg:'image/svg+xml',ico:'image/x-icon',woff2:'font/woff2',avif:'image/avif',gif:'image/gif',webmanifest:'application/manifest+json'}
const safe=name=>name.length<=240&&name.split('/').every(x=>/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(x))&&Object.hasOwn(mime,name.split('.').at(-1))
function efficiency(s,clock=Date.now){
  s.db.exec(`CREATE TABLE IF NOT EXISTS assets(release TEXT,name TEXT,body BLOB,PRIMARY KEY(release,name));
    CREATE TABLE IF NOT EXISTS history(project TEXT,minute INTEGER,requests INTEGER DEFAULT 0,client INTEGER DEFAULT 0,
    server INTEGER DEFAULT 0,ms REAL DEFAULT 0,cpu REAL,ram REAL,up INTEGER,PRIMARY KEY(project,minute))`)
  s.db.exec('CREATE TABLE IF NOT EXISTS runtime_incidents(minute INTEGER PRIMARY KEY)')
  const usage=new Map(),seen=new Map(),limits=new Map(),waking=new Map()
  const minute=()=>Math.floor(clock()/60000)
  function store(id,files){
    check(files.length<=100&&files.some(f=>f.name==='index.html'&&f.body.length),'Static export requires index.html and at most 100 files')
    const size=files.reduce((sum,f)=>sum+f.body.length,0)
    check(size<=5242880&&files.every(f=>safe(f.name)),'Invalid static assets or over 5 MiB')
    s.transaction(()=>{
      check(s.get('SELECT coalesce(sum(length(body)),0) AS bytes FROM assets').bytes+size<=33554432,'Static storage is full')
      for(const f of files)s.run('INSERT INTO assets VALUES(?,?,?)',id,f.name,f.body)
    })
  }
  function exists(id){return !!s.get("SELECT 1 FROM assets WHERE release=? AND name='index.html'",id)}
  function serve(id,path,req,res,headers){
    if(!['GET','HEAD'].includes(req.method)){res.writeHead(405);return res.end()}
    const name=decodeURIComponent(path.slice(1))||'index.html'
    let row=safe(name)&&s.get('SELECT body FROM assets WHERE release=? AND name=?',id,name)
    const fallback=!row&&!name.includes('.')&&req.headers.accept?.includes('text/html')
    if(fallback)row=s.get("SELECT body FROM assets WHERE release=? AND name='index.html'",id)
    if(!row){res.writeHead(404);return res.end()}
    res.writeHead(200,{'Content-Type':fallback?mime.html:mime[name.split('.').at(-1)],'X-Content-Type-Options':'nosniff',
      'Cache-Control':'no-cache','Content-Length':row.body.length,...headers})
    res.end(req.method==='HEAD'?undefined:row.body)
  }
  function observe(project,id,res,enforce){
    const now=clock()
    const bucket=limits.get(project)||{since:now,count:0}
    if(now-bucket.since>=10000){bucket.since=now;bucket.count=0}
    limits.set(project,bucket)
    res.once('finish',()=>{
      const m=minute(),key=project+':'+m
      const u=usage.get(key)||{project,m,n:0,client:0,server:0,ms:0}
      u.n++;u.ms+=Math.max(0,clock()-now)
      if(res.statusCode>=500)u.server++
      else if(res.statusCode>=400)u.client++
      usage.set(key,u)
    })
    if(enforce&&++bucket.count>300){res.writeHead(429,{'Retry-After':'10'});res.end();return false}
    seen.set(id,now)
    return true
  }
  function flush(){
    s.transaction(()=>{
      for(const v of usage.values())s.run(`INSERT INTO history(project,minute,requests,client,server,ms) VALUES(?,?,?,?,?,?)
        ON CONFLICT(project,minute) DO UPDATE SET requests=requests+excluded.requests,client=client+excluded.client,
        server=server+excluded.server,ms=ms+excluded.ms`,v.project,v.m,v.n,v.client,v.server,v.ms)
      s.run('DELETE FROM history WHERE minute<?',minute()-1439)
      s.run('DELETE FROM runtime_incidents WHERE minute<?',minute()-1439)
    })
    usage.clear()
    for(const [key,t] of seen)if(clock()-t>3600000)seen.delete(key)
    for(const [key,b] of limits)if(clock()-b.since>60000)limits.delete(key)
  }
  function incidents(){
    return s.all('SELECT minute*60000 AS at FROM runtime_incidents WHERE minute>? ORDER BY minute DESC LIMIT 12',minute()-1440)
  }
  function sample(project,up,data){
    if(!up)s.run('INSERT OR IGNORE INTO runtime_incidents VALUES(?)',minute())
    s.run(`INSERT INTO history(project,minute,cpu,ram,up) VALUES(?,?,?,?,?)
      ON CONFLICT(project,minute) DO UPDATE SET cpu=excluded.cpu,ram=excluded.ram,up=excluded.up`,
      project,minute(),data?.cpu??null,data?.memoryPercent??null,Number(up))
  }
  function history(id){
    return s.all(`SELECT (minute/15)*900000 AS at,sum(requests) AS requests,sum(client) AS client,sum(server) AS server,
      round(sum(ms)/nullif(sum(requests),0)) AS latency,round(avg(cpu),1) AS cpu,round(avg(ram),1) AS ram,
      round(avg(up)*100,1) AS uptime FROM history WHERE project=? AND minute>? GROUP BY minute/15 ORDER BY at`,id,minute()-1440)
  }
  function park(id){
    const row=s.job(id)
    check(row?.status==='running'&&JSON.parse(row.spec).privateImage,'Only active one-click containers can sleep')
    s.finish(row,'parking')
  }
  function wake(id){
    if(waking.has(id))return waking.get(id)
    const task=(async()=>{
      const deadline=clock()+42000
      while(clock()<deadline){
        const row=s.job(id)
        if(row?.status==='running')return true
        if(row?.status==='sleeping'){
          const n=s.inventory().find(n=>n.id===row.node&&n.status==='ready')
          if(!n||n.availableRam<row.ram||n.availableCpu<row.cpu||n.disk<2048)return false
          s.finish(row,'waking')
        }else if(!['parking','waking'].includes(row?.status))return false
        await wait(500)
      }
      return false
    })().finally(()=>waking.delete(id))
    waking.set(id,task)
    return task
  }
  function remove(project){
    s.run('DELETE FROM history WHERE project=?',project)
    for(const [k,v] of usage)if(v.project===project)usage.delete(k)
  }
  return {incidents,store,serve,exists,observe,flush,sample,history,park,wake,seen,remove}
}
module.exports={efficiency,safe}
