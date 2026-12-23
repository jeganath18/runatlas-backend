'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const {store,validate}=require('./runtime-env')
const {assertCleanTree}=require('./workflow')

test('runtime variables are encrypted, isolated by project and fixed at deployment time',()=>{
  const db={}
  const env=store(db,Buffer.from('fixture-key'))
  env.set('first',[{name:'SERVICE_CONFIG',value:'{"example":true}'}])
  env.capture('deployment','first')
  env.set('first',[{name:'SERVICE_CONFIG',value:'replacement'}])
  assert.deepEqual(env.get('first'),[{name:'SERVICE_CONFIG',value:'replacement'}])
  assert.deepEqual(env.forDeployment('deployment'),[{name:'SERVICE_CONFIG',value:'{"example":true}'}])
  assert.ok(!JSON.stringify(db).includes('replacement'))
  db.runtimeVariables.second=db.runtimeVariables.first
  assert.throws(()=>env.get('second'))
  env.set('first',[])
  assert.deepEqual(env.get('first'),[])
})

test('runtime variables reject env-file injection and managed ports, and Git accepts template files',()=>{
  assert.throws(()=>validate([{name:'SAFE',value:'test\nINJECTED=other'}]),/single-line/)
  assert.throws(()=>validate([{name:'SERVER_PORT',value:'3000'}]),/reserves/)
  assert.doesNotThrow(()=>assertCleanTree({tree:[{path:'.env.example'},{path:'src/.env.production.sample'}]}))
  assert.throws(()=>assertCleanTree({tree:[{path:'src/.env.production'}]}),{reason:'TRACKED_CREDENTIALS'})
  assert.throws(()=>assertCleanTree({tree:[{path:'credentials.json'}]}),{reason:'TRACKED_CREDENTIALS'})
})
