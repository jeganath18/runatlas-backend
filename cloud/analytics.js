'use strict'
const prefix='/.well-known/runatlas/analytics'
const script=`(() => {
  if (window.runatlasClickAnalytics) return;
  window.runatlasClickAnalytics = true;
  document.addEventListener('click', event => {
    if (!event.isTrusted || !(event.target instanceof Element)) return;
    if (!event.target.closest('a[href],button,[role="button"],[role="link"],input')) return;
    navigator.sendBeacon('${prefix}', location.pathname);
  }, { capture: true, passive: true });
})();`

function create(scheduler){
  scheduler.db.exec(`CREATE TABLE IF NOT EXISTS page_clicks (
    project TEXT, day TEXT, path TEXT, clicks INTEGER NOT NULL,
    PRIMARY KEY(project,day,path)
  )`)
  const cutoff=()=>new Date(Date.now()-6*86400000).toISOString().slice(0,10)
  let lastCleanup=''
  const windowCounts=new Map()
  let minute=-1
  function serve(project,host,req,res,pathname){
    if(req.method==='GET'&&pathname===prefix+'.js'){
      res.writeHead(200,{'Content-Type':'text/javascript; charset=utf-8','Cache-Control':'public, max-age=3600','X-Content-Type-Options':'nosniff'})
      res.end(script)
      return true
    }
    if(pathname!==prefix)return false
    if(req.method!=='POST'||req.headers.origin!=='https://'+host||(req.headers['sec-fetch-site']&&req.headers['sec-fetch-site']!=='same-origin')){
      res.writeHead(403);res.end();return true
    }
    const current=Math.floor(Date.now()/60000)
    if(current!==minute){minute=current;windowCounts.clear()}
    const count=(windowCounts.get(project)||0)+1
    windowCounts.set(project,count)
    if(count>600){res.writeHead(429);res.end();return true}
    const chunks=[]
    let length=0
    req.on('data',chunk=>{
      length+=chunk.length
      if(length>512){req.destroy();return}
      chunks.push(chunk)
    })
    req.on('end',()=>{
      const page=Buffer.concat(chunks).toString('utf8')
      if(!/^\/(?!\/)[^?#\s\x00-\x1f]*$/.test(page)){
        res.writeHead(400);res.end();return
      }
      const day=new Date().toISOString().slice(0,10)
      try{
        if(lastCleanup!==day){
          scheduler.run('DELETE FROM page_clicks WHERE day<?',cutoff())
          lastCleanup=day
        }
        scheduler.run(`INSERT INTO page_clicks (project,day,path,clicks)
          SELECT ?,?,?,1 WHERE EXISTS (SELECT 1 FROM page_clicks WHERE project=? AND day=? AND path=?)
          OR (SELECT COUNT(*) FROM page_clicks WHERE project=? AND day=?)<250
          ON CONFLICT(project,day,path) DO UPDATE SET clicks=clicks+1`,project,day,page,project,day,page,project,day)
        res.writeHead(204);res.end()
      }catch{res.writeHead(503);res.end()}
    })
    req.on('error',()=>res.destroy())
    return true
  }
  return {
    serve,
    read:project=>scheduler.all(`SELECT path,SUM(clicks) AS clicks FROM page_clicks
      WHERE project=? AND day>=? GROUP BY path ORDER BY clicks DESC,path LIMIT 100`,project,cutoff()),
    remove:project=>scheduler.run('DELETE FROM page_clicks WHERE project=?',project)
  }
}
module.exports={create}
