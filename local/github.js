const {spawn}=require('node:child_process')
const fs=require('node:fs/promises')
const path=require('node:path')
const {randomUUID}=require('node:crypto')
const {check}=require('./plan')
const isRepo=s=>typeof s==='string' && /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i.test(s) && !['.','..'].includes(s.split('/')[1])
async function api(endpoint,access,binary=false){
  check(access,'Sign in with GitHub again')
  const limit=binary?96*1024**2:4*1024**2
  const signal=AbortSignal.timeout(binary?180000:60000)
  try{
    let r=await fetch('https://api.github.com/'+endpoint,{
      headers:{Authorization:'Bearer '+access,Accept:'application/vnd.github+json'},redirect:'manual',signal})
    if(binary && r.status===302){
      const target=new URL(r.headers.get('location'))
      check(target.origin==='https://codeload.github.com','Invalid archive host')
      r=await fetch(target,{signal,redirect:'error'})
    }
    if(r.status===401)throw Object.assign(Error('GitHub authorization has expired. Reconnect GitHub in Repositories.'),{githubUnauthorized:true})
    if(!r.ok)throw Object.assign(Error(),{status:r.status})
    const chunks=[]
    let length=0
    for await(const part of r.body){
      length+=part.length
      if(length>limit)throw new RangeError('GitHub archive exceeds 96 MiB')
      chunks.push(part)
    }
    const bytes=Buffer.concat(chunks)
    return binary?bytes:JSON.parse(bytes.toString())
  }catch(e){
    if(e.githubUnauthorized)throw e
    if([502,503,504].includes(e.status)||e.message==='fetch failed')throw Object.assign(Error('GitHub temporarily unavailable'),{status:e.status||503})
    if(binary && e instanceof RangeError)throw Error('GitHub archive exceeds 96 MiB')
    if(signal.aborted)throw Error('GitHub download timed out')
    throw Error('GitHub request failed. Check sign-in, repository access, ref and archive size.')}
}
async function account(access){
  const {id,login}=await api('user',access)
  check(Number.isSafeInteger(id)&&login,'No active GitHub account')
  return {id,login}
}
function extract(bytes,dest){
  return new Promise((resolve,reject)=>{
    const proc=spawn('python3',['-I',path.join(__dirname,'unpack.py'),dest],{stdio:['pipe','ignore','ignore'],timeout:15000})
    const fail=()=>reject(Error('Archive rejected: check size, paths, links and Python 3 availability'))
    proc.on('error',fail)
    proc.on('close',code=>code===0?resolve():fail())
    proc.stdin.on('error',fail)
    proc.stdin.end(bytes)
  })
}
async function authorize({account:{id},access,privateAccess},repo){
  check(isRepo(repo),'Use owner/repository')
  check((await account(access)).id===id,'GitHub account changed. Sign in again.')
  const data=await api('repos/'+repo,access)
  check(!data.private || privateAccess,'Sign in with private repository access')
  check(data.permissions?.pull && data.full_name.toLowerCase()===repo.toLowerCase(),'GitHub read access required')
  return data
}
async function importRepo(dir,session,repo,ref){
  const {access,account:{id}}=session
  const meta=await authorize(session,repo)
  const branch=ref||meta.default_branch
  check(typeof branch==='string' && /^[a-z0-9_.\/-]{1,180}$/i.test(branch)&&!branch.includes('..')&&!branch.startsWith('/'),'Invalid ref')
  const {sha}=await api('repos/'+repo+'/commits/'+encodeURIComponent(branch),access)
  check(/^[a-f0-9]{40}$/.test(sha),'Invalid commit')
  const bytes=await api('repos/'+repo+'/zipball/'+sha,access,true)
  check((await account(access)).id===id,'GitHub account changed')
  const source=randomUUID()
  const dest=path.join(dir,'imports',source)
  await fs.mkdir(dest,{recursive:true,mode:0o700})
  try{
    await extract(bytes,dest)
    return {source,github:{userId:id,repositoryId:meta.id,repository:meta.full_name,ref:branch,sha}}
  }catch(e){await fs.rm(dest,{recursive:true,force:true});throw e}
}
async function list({account:{id},access,privateAccess},page){
  check(Number.isInteger(page)&&page>0&&page<=1000,'Invalid page')
  check((await account(access)).id===id,'GitHub account changed')
  const repos=await api('user/repos?sort=updated&per_page=30&page='+page,access)
  check((await account(access)).id===id,'GitHub account changed')
  return repos.filter(r=>!r.private||privateAccess).map(({id,full_name,private:visibility,default_branch})=>({id,repository:full_name,private:visibility,defaultBranch:default_branch}))
}
module.exports={api,account,authorize,list,importRepo,isRepo,extract}
