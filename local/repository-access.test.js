const test=require('node:test')
const assert=require('node:assert/strict')
const {create}=require('./repository-access')
const {renew,reconnect}=require('./login-policy')
const session={account:{id:5,login:'alice'},workflowAccess:true,privateAccess:true,access:'expired'}
const info={id:7,app_id:1,app_slug:'test',account:{id:5,type:'User'}}
const env={RUNATLAS_APP_ENABLED:'true',GITHUB_APP_ID:'1',GITHUB_APP_SLUG:'test'}
const repo={id:6,owner:{id:5},full_name:'alice/app',private:true}
test('fresh scoped tokens for installed private repositories never replace user credentials',async()=>{
  const requests=[]
  const client=create(env,async(route,token,body)=>{
    if(route==='users/alice/installation')return info
    if(route==='app/installations/7/access_tokens'){
      requests.push(body)
      return {token:'scoped',expires_at:new Date(Date.now()+3600000).toISOString()}
    }
    assert.equal(token,'scoped')
    if(route.startsWith('installation/repositories'))return {repositories:[repo,{owner:{id:8}}]}
    assert.equal(route,'repos/alice/app')
    return repo
  },()=> 'signed')
  assert.equal((await client.list(session,1)).length,1)
  assert.ok((await client.resolve(session,'alice/app')).installed)
  assert.equal((await client.resolve(session,'alice/app',6,true)).session.access,'scoped')
  assert.deepEqual(requests,[{permissions:{metadata:'read'}},{repositories:['app'],permissions:{contents:'read'}},
    {repository_ids:[6],permissions:{contents:'write',workflows:'write',actions:'read'}}])
  assert.equal(session.access,'expired')
  await assert.rejects(client.resolve(session,'alice/app',10,true),/ownership/)
  await assert.rejects(client.resolve(session,'eve/app'),/own GitHub/)
})
test('reject suspended, transferred and foreign installations without OAuth downgrade',async()=>{
  for(const change of [{suspended_at:'today'},{account:{type:'User',id:4}},{app_id:88}]){
    const client=create(env,async()=>({...info,...change}),()=> 'signed')
    await assert.rejects(client.list(session,1),/installation/)
  }
})
test('reconnect preserves only active same-account MCP grants without extending expiry',()=>{
  const db={projects:[{id:1,github:{userId:5}}],agentAccess:{1:{key:'old',until:20}}}
  const previous={...session,until:40}
  assert.equal(reconnect(db,previous,{...session,account:{id:7}},'old','new',10),false)
  assert.equal(reconnect(db,previous,session,'old','new',25),false)
  assert.ok(reconnect(db,previous,session,'old','new',10))
  assert.deepEqual(db.agentAccess[1],{key:'new',until:20})
})
test('session refresh is bounded and cannot revive an expired cookie',()=>{
  const day=86400000
  const active={startedAt:0,until:29*day}
  assert.ok(renew(active,28*day,7*day))
  assert.equal(active.until,30*day)
  assert.equal(renew(active,30*day,7*day),false)
})
