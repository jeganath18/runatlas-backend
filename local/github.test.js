const test=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const path=require('node:path')
const os=require('node:os')
const {execFileSync}=require('node:child_process')
const github=require('./github')
const {create}=require('./server')
function temp(t){
 const p=fs.mkdtempSync(path.join(os.tmpdir(),'atlas-gh-'))
 t.after(()=>fs.rmSync(p,{recursive:true,force:true}))
 return p
}
test('repository names cannot inject paths, flags or query strings',()=>{
 assert.ok(github.isRepo('docker/welcome-to-docker'))
 for(const bad of ['foo/..','/api/user','owner/repo?ref=x','--flag/x','a/b/c','a/b#','a/%2e','foo/bar\n'])assert.ok(!github.isRepo(bad))
})
test('zipball rejects traversal, symlinks and duplicate files',async t=>{
 for(const item of ['../escape','link','duplicate','app.js']){
  const dest=temp(t)
  const zip=execFileSync('python3',['-I','-c',`import io,sys,zipfile
b=io.BytesIO()
with zipfile.ZipFile(b,"w") as z:
 i=zipfile.ZipInfo('repo/'+sys.argv[1])
 if sys.argv[1]=='link': i.external_attr=0o120777<<16
 z.writestr(i,'data')
 if sys.argv[1]=='duplicate': z.writestr(i,'data')
sys.stdout.buffer.write(b.getvalue())`,item],{stdio:['ignore','pipe','ignore']})
  if(item!=='app.js')await assert.rejects(github.extract(zip,dest))
  else {await github.extract(zip,dest);assert.equal(fs.readFileSync(path.join(dest,item),'utf8'),'data')}
 }
})
test('GitHub login, local isolation, account switching and duplicate slugs',async t=>{
 const dir=temp(t)
 let id=1
 t.mock.method(github,'account',async()=>({id,login:'demo'}))
 t.mock.method(github,'importRepo',async()=>({source:'fixture',github:{userId:id}}))
 const oauth={config:()=>({client_id:'fixture'}),exchange:async()=>({access_token:'test-only',scope:'read:user,repo'})}
 const {app}=create({dir,root:dir,oauth})
 const api=app.listen(0,'127.0.0.1')
 await require('node:events').once(api,'listening')
 t.after(()=>api.close())
 const password=fs.readFileSync(path.join(dir,'login'),'utf8')
 const call=(endpoint,body,token)=>fetch('http://127.0.0.1:'+api.address().port+endpoint,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined})
 assert.equal((await call('/login',{password:'wrong'})).status,401)
 const base='http://127.0.0.1:'+api.address().port
 const local=(await (await call('/login',{password})).json()).token
 assert.equal((await call('/github/repos',null,local)).status,401)
 const login=async (web=false)=>{
   const verifier='browser-only-secret'
   const challenge=require('node:crypto').createHash('sha256').update(verifier).digest('base64url')
   const url=base+'/auth/github/start?'+(web?'challenge='+challenge:'client=postman&access=private')
   const start=await fetch(url,{redirect:'manual'})
   const params=new URL(start.headers.get('location')).searchParams
   assert.equal(params.get('scope'),web?'read:user':'read:user repo')
   assert.equal(params.get('code_challenge_method'),'S256')
   const cookie=start.headers.get('set-cookie').split(';')[0]
   const cb=base+'/auth/github/callback?code=dummy&state='+params.get('state')
   assert.equal((await fetch(cb)).status,403)
   const r=await fetch(cb,{headers:{cookie},redirect:'manual'})
   assert.equal((await fetch(cb,{headers:{cookie}})).status,403)
   const code=web?new URL(r.headers.get('location')).hash.slice(1):(await r.text()).split('\n').pop()
   if(web)assert.equal((await call('/auth/github/exchange',{code,verifier:'wrong'})).status,401)
   const session=await (await call('/auth/github/exchange',{code,verifier})).json()
   assert.equal(session.privateAccess,!web)
   assert.equal(session.account.id,id)
   assert.ok(!JSON.stringify(session).includes('test-only'))
   assert.equal((await call('/auth/github/exchange',{code,verifier})).status,401)
   return session.token
 }
 const token=await login()
 const p={slug:'sample',repository:'org/project'}
 assert.equal((await call('/github/import',p,token)).status,201)
 assert.equal((await call('/github/import',p,token)).status,409)
 id=2
 for(const other of [local,await login(true)]){
   assert.deepEqual(await (await call('/projects',null,other)).json(),[])
   assert.equal((await call('/projects/sample/deployments',{},other)).status,404)
 }
 assert.equal((await (await call('/projects',null,token)).json()).length,1)
 assert.equal((await call('/logout',{},token)).status,204)
 assert.equal((await call('/me',null,token)).status,401)
 assert.ok(!fs.readFileSync(path.join(dir,'state.json'),'utf8').includes(token))
})
test('private imports require consent and never forward OAuth tokens to codeload',async t=>{
 const dir=temp(t)
 const archive=execFileSync('python3',['-I','-c',`import io,sys,zipfile
b=io.BytesIO()
with zipfile.ZipFile(b,"w") as z:z.writestr("repo-sha/app.js","ok")
sys.stdout.buffer.write(b.getvalue())`])
 const sha='a'.repeat(40)
 const session={account:{id:7},access:'mock',privateAccess:false}
 t.mock.method(global,'fetch',async(url,options)=>{
   const {hostname,pathname}=new URL(url)
   if(hostname==='codeload.github.com'){
     assert.equal(options.headers,undefined)
     return new Response(archive)
   }
   assert.equal(hostname,'api.github.com')
   assert.equal(options.headers.Authorization,'Bearer mock')
   if(pathname==='/user')return Response.json({id:7,login:'atlas-test'})
   if(pathname==='/repos/test/app')return Response.json({id:10,full_name:'test/app',permissions:{pull:true},private:true,default_branch:'main'})
   if(pathname.endsWith('/commits/main'))return Response.json({sha})
   assert.equal(pathname,'/repos/test/app/zipball/'+sha)
   return Response.redirect('https://codeload.github.com/example')
 })
 await assert.rejects(github.importRepo(dir,session,'test/app'),/private repository/)
 session.privateAccess=true
 const result=await github.importRepo(dir,session,'test/app')
 assert.equal(result.github.sha,sha)
 assert.equal(fs.readFileSync(path.join(dir,'imports',result.source,'app.js'),'utf8'),'ok')
 assert.ok(!JSON.stringify(result).includes('mock'))
})
