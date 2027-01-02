const {randomBytes,createHash}=require('node:crypto')
const fs=require('node:fs')
const path=require('node:path')
const github=require('./github')
const production=process.env.NODE_ENV==='production'
const frontend=production?'https://app.runatlas.tech':'http://127.0.0.1:8080'
const callback=production?'https://api.runatlas.tech/auth/github/callback':'http://127.0.0.1:5001/auth/github/callback'
const random=()=>randomBytes(32).toString('base64url')
const digest=x=>createHash('sha256').update(x).digest('base64url')
function credentials(){
  const file=path.resolve(__dirname,'../.env.local')
  const env=!production&&fs.existsSync(file)?require('dotenv').parse(fs.readFileSync(file)):{}
  const client_id=process.env.GITHUB_CLIENT_ID||env.GITHUB_CLIENT_ID
  const client_secret=process.env.GITHUB_CLIENT_SECRET||env.GITHUB_CLIENT_SECRET
  if(client_id && client_secret)return {client_id,client_secret}
}
async function redeem(config,code,verifier){
  const result=await fetch('https://github.com/login/oauth/access_token',{
    method:'POST',headers:{Accept:'application/json'},
    body:new URLSearchParams({...config,code,redirect_uri:callback,code_verifier:verifier}),
    signal:AbortSignal.timeout(15000),redirect:'error'
  })
  if(!result.ok)throw Error()
  const data=await result.json()
  if(!data.access_token || data.token_type!=='bearer')throw Error()
  return data
}
function attach(app,issue,{config=credentials,exchange=redeem}={}){
  const flows=new Map(),tickets=new Map()
  function sweep(){
    for(const map of [flows,tickets])for(const [key,item] of map)if(item.until<=Date.now())map.delete(key)
  }
  const timer=setInterval(sweep,60000)
  timer.unref()
  const appSlug=production&&process.env.RUNATLAS_APP_ENABLED==='true'?process.env.GITHUB_APP_SLUG:null
  app.get('/auth/github/status',(req,res)=>res.json({configured:!!config(),githubApp:appSlug}))
  app.get('/auth/github/start',(req,res)=>{
    const cfg=config()
    if(!cfg)return res.status(503).send('GitHub login is not configured.')
    sweep()
    if(flows.size>=100)return res.sendStatus(429)
    const state=random(),verifier=random(),binding=random()
    const postman=req.query.client==='postman'
    const challenge=req.query.challenge
    if(!postman && !/^[\w-]{43}$/.test(challenge||''))return res.sendStatus(400)
    const appOnly=!!appSlug&&!postman&&req.query.access==='app'
    const workflowAccess=req.query.access==='workflow'||(production&&!postman)
    const privateAccess=workflowAccess||req.query.access==='private'
    flows.set(state,{verifier,binding:digest(binding),challenge,postman,appOnly,privateAccess,workflowAccess,until:Date.now()+600000})
    res.cookie('atlas_flow_'+state,binding,{path:'/auth/github/callback',httpOnly:true,secure:production,sameSite:'lax',maxAge:600000})
    const params=new URLSearchParams({client_id:cfg.client_id,redirect_uri:callback,state,scope:appOnly?'read:user':workflowAccess?'read:user repo workflow':privateAccess?'read:user repo':'read:user',code_challenge:digest(verifier),code_challenge_method:'S256'})
    res.redirect('https://github.com/login/oauth/authorize?'+params)
  })
  app.get('/auth/github/callback',async(req,res)=>{
    const {code,state}=req.query
    const flow=flows.get(state)
    const cookieName=typeof state==='string'&&/^[\w-]{43}$/.test(state)?'atlas_flow_'+state:null
    const binding=cookieName&&req.headers.cookie?.match(new RegExp('(?:^|; *)'+cookieName+'=([\\w-]+)'))?.[1]
    if(!flow || flow.until<=Date.now() || !binding || digest(binding)!==flow.binding)return res.status(403).send('Invalid or expired sign-in. Start again.')
    flows.delete(state)
    res.clearCookie(cookieName,{path:'/auth/github/callback'})
    if(!code||typeof code!=='string')return res.status(400).send('GitHub authorization cancelled. Return to Atlas to retry.')
    try{
      const data=await exchange(config(),code,flow.verifier)
      const account=await github.account(data.access_token)
      if(production&&process.env.ATLAS_PUBLIC!=='true'&&!process.env.ATLAS_TRUSTED_USERS?.split(',').includes(String(account.id)))return res.redirect(frontend+'/login?access=invite')
      const ticket=random()
      const scopes=data.scope?.split(/[, ]+/)||[]
      const privateAccess=flow.appOnly||flow.privateAccess&&scopes.includes('repo')
      const workflowAccess=flow.appOnly||flow.workflowAccess&&privateAccess&&scopes.includes('workflow')
      if(production&&!flow.postman&&!workflowAccess)return res.redirect(frontend+'/login?access=permissions')
      tickets.set(digest(ticket),{until:Date.now()+90000,challenge:flow.postman?null:flow.challenge,
        session:{account,access:flow.appOnly?undefined:data.access_token,appOnly:flow.appOnly,privateAccess,workflowAccess}})
      if(flow.postman)return res.type('text/plain').send('GitHub authorization complete. Paste this single-use code into your private Postman loginCode variable within 90 seconds. Do not share it.\n\n'+ticket)
      res.redirect(frontend+'/auth/callback#'+ticket)
    }catch{return res.status(502).send('GitHub sign-in failed. Check the OAuth App credentials and callback URL, then retry.')}
  })
  app.post('/auth/github/exchange',(req,res)=>{
    const {code,verifier}=req.body||{}
    if(typeof code!=='string')return res.sendStatus(400)
    const item=tickets.get(digest(code))
    if(!item||item.until<=Date.now()||(item.challenge&& (typeof verifier!=='string'||digest(verifier)!==item.challenge)))return res.sendStatus(401)
    tickets.delete(digest(code))
    res.json(issue(item.session,req,res))
  })
}
module.exports={attach,frontend}
