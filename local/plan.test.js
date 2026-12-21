const test=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const path=require('node:path')
const os=require('node:os')
const {normalize}=require('./domains')
const {plan,frameworks,python}=require('./plan')
const {snapshot}=require('./provider')
function fixture(t,files){
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'atlas-plan-'))
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true}))
  for(const [name,value] of Object.entries(files)){
    const dest=path.join(temp,name)
    fs.mkdirSync(path.dirname(dest),{recursive:true})
    fs.writeFileSync(dest,value)
  }
  return temp
}
for(const [key,name] of Object.entries(frameworks)){
  test('detect '+name,t=>{
    const scripts=['Angular','Vue','Svelte','React','Vite','Gatsby','Astro'].includes(name)?{build:'vite build'}:{start:'node app.js'}
    const pkg={dependencies:{[key]:'1'},scripts}
    const result=plan(fixture(t,{'package.json':JSON.stringify(pkg),'package-lock.json':'{}'}))
    assert.equal(result.info.framework,name)
    assert.match(result.dockerfile,/USER /)
  })
}
for(const name of python){
  test('detect '+name,t=>{
    const result=plan(fixture(t,{'app.py':'app=1','backend/wsgi.py':'application=1','requirements.txt':name+'==1\nuvicorn==1\ngunicorn==1'}))
    assert.equal(result.info.framework,name)
    assert.match(result.dockerfile,/USER /)
  })
}
test('Spring Boot',()=>assert.equal(plan(path.join(__dirname,'../samples/spring')).info.framework,'Spring Boot'))
test('hosted Node.js plans can install without a lockfile and run a declared JavaScript entry',async t=>{
  const pkg={main:'./src/service.cjs',dependencies:{express:'^5.0.0'}}
  const dir=fixture(t,{})
  const tree=[
    {path:'src/service.cjs',type:'blob',mode:'100644'},
    {path:'package.json',type:'blob',mode:'100644',size:JSON.stringify(pkg).length,sha:'b'.repeat(40)}
  ]
  const imported=await require('./manifest').snapshot(dir,{full_name:'user/example',default_branch:'main'}, {account:{id:1}},async route=>{
    if(route.endsWith('/commits/main'))return {sha:'a'.repeat(40)}
    if(route.includes('/git/trees/'))return {tree}
    assert.match(route,/git\/blobs\/b{40}$/)
    return {content:Buffer.from(JSON.stringify(pkg)).toString('base64')}
  })
  const source=path.join(dir,'imports',imported.source)
  const result=plan(source,{},true)
  assert.equal(result.info.framework,'Express')
  assert.equal(result.info.port,3000)
  assert.match(result.dockerfile,/RUN npm install --no-audit --no-fund/)
  assert.match(result.dockerfile,/CMD \["node","\.\/src\/service\.cjs"\]/)
  assert.throws(()=>plan(source),/package-lock/)
  fs.writeFileSync(path.join(source,'package-lock.json'),'{}')
  assert.match(plan(source,{},true).dockerfile,/RUN npm ci --no-audit --no-fund/)
})
test('hosted Laravel plans can install without a Composer lockfile',t=>{
  const app=fixture(t,{'artisan':'artisan','composer.json':'{"require":{"laravel/framework":"^13.0"}}'})
  assert.match(plan(app,{},true).dockerfile,/composer install --no-dev/)
  assert.throws(()=>plan(app),/composer.lock/)
})
test('Python web recipes add servers and reject remote requirement sources',t=>{
  const flask=plan(fixture(t,{'app.py':'app=1','requirements.txt':'Flask>=3.1,<4'}))
  assert.equal(flask.info.framework,'Flask')
  assert.match(flask.dockerfile,/gunicorn==/)
  const fastapi=plan(fixture(t,{'main.py':'app=1','requirements.txt':'fastapi[standard]>=0.115'}))
  assert.equal(fastapi.info.framework,'FastAPI')
  assert.match(fastapi.dockerfile,/uvicorn==/)
  const remote=fixture(t,{'app.py':'app=1','requirements.txt':'flask @ https://example.invalid/archive.zip'})
  assert.throws(()=>plan(remote),/PyPI/)
})
test('Laravel detection uses Composer even when a Vite manifest is present',t=>{
  const app=fixture(t,{'package.json':'{}','artisan':'artisan','composer.json':'{"require":{"laravel/framework":"^12.0"}}','composer.lock':'{}'})
  const result=plan(app)
  assert.equal(result.info.framework,'Laravel')
  assert.equal(result.info.port,8080)
  assert.match(result.dockerfile,/php_server/)
})
test('ASP.NET Core respects the project target and assembly name',t=>{
  const app=fixture(t,{'Example.csproj':'<Project Sdk="Microsoft.NET.Sdk.Web"><TargetFramework>net8.0</TargetFramework><AssemblyName>Example.App</AssemblyName></Project>'})
  const result=plan(app)
  assert.equal(result.info.framework,'ASP.NET Core')
  assert.match(result.dockerfile,/dotnet\/sdk:8.0/)
  assert.match(result.dockerfile,/exec dotnet Example\.App\.dll/)
})
test('hostname validation',()=>{
  assert.equal(normalize('WEB.Customer.com.'),'web.customer.com')
  for(const bad of ['localhost','x.localhost','127.1','127.0.0.1','*.customer.com','user@a.com','x.com/path','foo.internal','x.com:80','a..com','a.com\n'])assert.throws(()=>normalize(bad))
})
test('exclude local secrets and reject links',t=>{
  const src=fixture(t,{'.env':'fixture','file.pem':'fixture','index.js':'test'})
  const dest=fixture(t,{})
  snapshot(src,dest)
  assert.deepEqual(fs.readdirSync(dest),['index.js'])
  fs.symlinkSync('index.js',path.join(src,'link'))
  assert.throws(()=>snapshot(src,dest))
})
test('reject unsafe ports and unsupported architectures',t=>{
  const dir=fixture(t,{Dockerfile:'FROM alpine\nEXPOSE 80'})
  assert.throws(()=>plan(dir,{port:'80'}))
  assert.throws(()=>plan(dir,{architecture:'windows'}))
})
test('only existing Nginx final stages get bounded non-root scratch directories',()=>{
  const {runtimeArgs}=require('./provider')
  const info={existing:true}
  const args=runtimeArgs(info,'FROM node:22 AS build\nFROM nginx:alpine\nEXPOSE 80')
  assert.equal(args.length,4)
  assert.match(args[1],/^\/var\/cache\/nginx:.*uid=10001.*size=32m$/)
  assert.match(args[3],/^\/run:.*size=2m$/)
  assert.deepEqual(runtimeArgs(info,'FROM nginx:alpine\nFROM node:22'),[])
  assert.deepEqual(runtimeArgs(info,'FROM nginx-example'),[])
})
test('private snapshot permissions stay private and non-root image users can read copied files',t=>{
  const src=fixture(t,{'index.html':'ok','start.sh':'run'})
  fs.chmodSync(path.join(src,'index.html'),0o600)
  fs.chmodSync(path.join(src,'start.sh'),0o700)
  const dst=path.join(fixture(t,{}),'context')
  snapshot(src,dst)
  const mode=file=>fs.statSync(file).mode&0o777
  assert.equal(mode(path.join(src,'index.html')),0o600)
  assert.equal(mode(path.join(dst,'index.html')),0o644)
  assert.equal(mode(path.join(dst,'start.sh')),0o755)
})
test('retry peer resolution once only for generated npm ci builds',()=>{
  const {peerRetry}=require('./provider')
  const info={runtime:'node',existing:false}
  const recipe='RUN npm ci --no-audit --no-fund'
  const conflict=Object.assign(Error('peer'),{peerConflict:true})
  assert.throws(()=>peerRetry(info,recipe,Error('other')))
  assert.throws(()=>peerRetry({...info,existing:true},recipe,conflict))
  const retried=peerRetry(info,recipe,conflict)
  assert.match(retried,/npm ci --legacy-peer-deps/)
  assert.throws(()=>peerRetry(info,retried,conflict))
  assert.ok(info.warnings.length)
})
test('Vite React build with Express dependency and no start script produces a static site',t=>{
 const pkg={scripts:{build:'vite build'},dependencies:{vite:'5',react:'18',express:'5','react-router-dom':'6'}}
 const result=plan(fixture(t,{'package.json':JSON.stringify(pkg),'package-lock.json':'{}'}))
 assert.equal(result.info.framework,'React')
 assert.equal(result.info.start,'nginx')
 assert.match(result.dockerfile,/try_files \$uri \$uri\/ \/index.html/)
 assert.match(result.dockerfile,/COPY --from=build \/tmp\/atlas.conf/)
})
