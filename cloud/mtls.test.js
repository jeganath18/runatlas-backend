'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const {execFileSync}=require('node:child_process')
const fs=require('node:fs')
const os=require('node:os')
const path=require('node:path')
const {once}=require('node:events')
const {listener,poll,peer}=require('./transport')
const {Scheduler}=require('./scheduler')
const {config}=require('./config')
const {providers}=require('./providers')

test('real loopback TLS handshake, client identity, assignment, health, and denial without certificate',async t=>{
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'atlas-mtls-'))
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}))
  const openssl=(...args)=>execFileSync('openssl',args,{cwd,stdio:'ignore'})
  const read=name=>fs.readFileSync(path.join(cwd,name))
  openssl('req','-x509','-newkey','rsa:2048','-nodes','-days','1','-keyout','ca.key','-out','ca.crt','-subj','/CN=TestCA')
  function identity(name){
    openssl('req','-new','-newkey','rsa:2048','-nodes','-keyout',name+'.key','-out',name+'.csr','-subj','/CN='+name)
    fs.writeFileSync(path.join(cwd,'ext'),'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=clientAuth,serverAuth\n')
    openssl('x509','-req','-in',name+'.csr','-CA','ca.crt','-CAkey','ca.key','-CAcreateserial','-days','1','-out',name+'.crt','-extfile','ext')
    return {key:read(name+'.key'),cert:read(name+'.crt'),ca:read('ca.crt'),minVersion:'TLSv1.3'}
  }
  const server=identity('atlas-control'),agent=identity('aws-arm64~i-1')
  const c=config({},true),s=new Scheduler(':memory:',providers(c),c)
  const service=listener(server,async(req,res)=>{
    try{
      let input=''
      for await(const part of req)input+=part
      const [pool,vm]=peer(req).split('~')
      const {metrics,reports}=JSON.parse(input)
      res.end(JSON.stringify(s.heartbeat(pool,vm,'10.0.0.4',metrics,reports)))
    }catch{res.writeHead(403);res.end()}
  })
  service.listen(0,'127.0.0.1')
  await once(service,'listening')
  t.after(()=>{service.close();s.db.close()})
  const url='https://127.0.0.1:'+service.address().port+'/heartbeat'
  const metrics={arch:'arm64',cpu:2000,freeCpu:1600,ram:4096,freeRam:3200,disk:8192}
  await assert.rejects(poll({ca:agent.ca},url,{metrics}))
  await poll(agent,url,{metrics})
  s.submit('one','alice',{cpu:750,ram:512,arch:'arm64'})
  s.place()
  const commands=await poll(agent,url,{metrics})
  assert.equal(commands[0].action,'run')
  await poll(agent,url,{metrics,reports:{one:'healthy'}})
  assert.equal(s.route('one').instance,'i-1')
  s.stop('one')
  assert.equal((await poll(agent,url,{metrics}))[0].action,'stop')
  await poll(agent,url,{metrics,reports:{one:'stopped'}})
  assert.equal(s.job('one').status,'stopped')
})
