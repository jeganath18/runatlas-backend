'use strict'
const test=require('node:test'),assert=require('node:assert/strict')
const {resolveImage,registryFor}=require('./published')
const {validate}=require('./agent')
const allow='ghcr.io/alice/atlas'
const digest='sha256:'+'b'.repeat(64)
test('GHCR restricts owners and pins the exact commit, including AMD fallback',async t=>{
  const fs=require('node:fs')
  const dir=fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'atlas-resolve-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  fs.writeFileSync(dir+'/Dockerfile','FROM scratch\nEXPOSE 8080')
  assert.throws(()=>registryFor('bob/demo',allow))
  const job={repository:'alice/demo',commitSha:'a'.repeat(40),options:{healthPath:'/'}}
  const urls=[]
  const spec=await resolveImage(job,dir,allow,()=>{},async url=>{
    urls.push(url)
    if(url.includes('/token?'))return Response.json({token:'example'})
    if(url.endsWith('-arm64'))return new Response(null,{status:404})
    return new Response(null,{headers:{'docker-content-digest':digest}})
  })
  assert.equal(urls[1],'https://ghcr.io/v2/alice/atlas-demo/manifests/'+job.commitSha+'-arm64')
  assert.equal(spec.arch,'amd64')
  assert.equal(spec.image,'ghcr.io/alice/atlas-demo@'+digest)
  spec.arch=process.arch==='arm64'?'arm64':'amd64'
  validate('a'.repeat(36),spec,allow)
  assert.throws(()=>validate('a'.repeat(36),{...spec,image:'ghcr.io/bob/atlas-demo@'+digest},allow))
})
test('agent accepts only its own private runsc bridge address',()=>{
  const {bridgeAddress}=require('../local/provider')
  const job={id:'example',image:'test'}
  const networks={'atlas-example':{IPAddress:'172.19.0.2'}}
  const c={State:{Running:true},Image:'test',Config:{Labels:{'atlas.local':'example'}},HostConfig:{Runtime:'runsc'},NetworkSettings:{Networks:networks}}
  assert.equal(bridgeAddress(c,job),'172.19.0.2')
  assert.throws(()=>bridgeAddress(c,{...job,id:'other'}))
  networks['atlas-example'].IPAddress='169.254.169.254'
  assert.throws(()=>bridgeAddress(c,job))
})

test('one-click deploy accepts only the verified digest for its unique tag',async t=>{
  const fs=require('node:fs')
  const dir=fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'atlas-handoff-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  fs.writeFileSync(dir+'/Dockerfile','FROM scratch\nEXPOSE 8080')
  const job={id:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',repository:'alice/demo',commitSha:'a'.repeat(40),
    options:{healthPath:'/'},buildImage:{arch:'arm64',digest}}
  const auth={registryToken:'fixture-unsigned-grant'}
  const get=async(url,options)=>{
    assert.equal(url,'https://ghcr.io/v2/alice/atlas-demo/manifests/'+job.commitSha+'-arm64-'+job.id)
    assert.equal(options.headers.Authorization,'Bearer '+auth.registryToken)
    return new Response(null,{headers:{'docker-content-digest':digest}})
  }
  const spec=await resolveImage(job,dir,allow,()=>{},get,auth)
  assert.equal(spec.privateImage,true)
  assert.equal(spec.image,'ghcr.io/alice/atlas-demo@'+digest)
  job.buildImage.digest='sha256:'+'c'.repeat(64)
  await assert.rejects(resolveImage(job,dir,allow,()=>{},get,auth),/published digest/)
  let config
  await require('./images').pull(spec,auth,async(...args)=>{
    assert.ok(!args.includes(auth.registryToken))
    config=args[1]
    assert.deepEqual(JSON.parse(fs.readFileSync(config+'/config.json')).auths['ghcr.io'],{registrytoken:auth.registryToken})
  })
  assert.equal(fs.existsSync(config),false)
})
