const assert=require('node:assert/strict')
const fs=require('node:fs')
const path=require('node:path')
const os=require('node:os')
const {create}=require('./server')
const {LocalComputeProvider}=require('./provider')
const {once}=require('node:events')
process.env.ATLAS_HEALTH_MS='5500'
async function main(){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'atlas-smoke-'))
 const provider=new LocalComputeProvider()
 const {app,edge,idle}=create({dir,root:process.env.ATLAS_TEST_ROOT||path.resolve(__dirname,'../samples'),edgePort:18087,provider})
 const api=app.listen(0,'127.0.0.1')
 await once(api,'listening')
 const base='http://127.0.0.1:'+api.address().port
 const ids=[]
 let token
 async function call(endpoint,body,status=200){
  const r=await fetch(base+endpoint,{method:body?'POST':'GET',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify(body)})
  assert.equal(r.status,status,endpoint)
  return r.ok?r.json():null
 }
 try{
  edge.listen(0,'127.0.0.1');await once(edge,'listening')
  await call('/projects',undefined,401)
  token=(await call('/login',{password:fs.readFileSync(path.join(dir,'login'),'utf8')})).token
  for(const source of process.argv.length>2?process.argv.slice(2):['container','unhealthy','hello','python']){
    const slug=source
    await call('/projects',{slug,source},201)
    const {id}=await call('/projects/'+slug+'/deployments',{},202)
    ids.push(id)
    await idle()
    const j=await call('/deployments/'+id)
    console.log(source,j.status,j.failureStage,j.error)
    if(source==='unhealthy'){assert.equal(j.failureStage,'HEALTH_CHECKING');continue}
    assert.equal(j.status,'RUNNING')
    assert.equal(j.events.length,9)
    if(process.env.EXPECT_NAME)assert.equal(j.plan.framework,process.env.EXPECT_NAME)
    const r=await fetch(j.url)
    assert.equal(r.status,200)
    let body=await r.text()
    if(['Angular','React','Svelte','Vue'].includes(j.plan.framework)){
      const {stdout}=await require('node:util').promisify(require('node:child_process').execFile)(
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        ['--headless','--disable-background-networking','--no-first-run','--disable-sync',
          '--user-data-dir='+path.join(dir,'browser'),'--virtual-time-budget=3000','--dump-dom',j.url],
        {timeout:30000})
      assert.match(stdout,/<p>atlas-ok<\/p>/)
      body=stdout
    }
    if(process.env.EXPECT_BODY)assert.ok(body.includes(process.env.EXPECT_BODY))
    console.log('HTTP OK')
    if(source!=="hello" && source!=="python")await call("/projects/"+slug+"/stop",{})
  }
  if(process.argv.length>2)return
  const d=await call('/projects/hello/domains',{hostname:'Web.Customer.com'},201)
  await call('/projects/python/domains',{hostname:'web.customer.com'},409)
  const endpoint='/projects/hello/domains/'+d.id+'/verify'
  const activate='/projects/hello/domains/'+d.id+'/simulate-activation'
  await call(activate,{},409)
  await call(endpoint,{token:'bad'},403)
  assert.equal((await call(endpoint,{token:d.verificationToken})).status,'verified')
  assert.equal((await call(activate,{})).status,'active')
  await call('/projects/hello/stop',{})
  assert.equal((await fetch('http://hello.localhost:'+edge.address().port)).status,404)
  assert.equal((await fetch('http://python.localhost:'+edge.address().port)).status,200)
  console.log('routing, stop and domains passed')
 }finally{
  api.close();edge.close();await idle()
  for(const id of ids)await provider.remove(id)
  fs.rmSync(dir,{recursive:true,force:true})
 }
}
main().catch(e=>{console.error(e);process.exitCode=1})
