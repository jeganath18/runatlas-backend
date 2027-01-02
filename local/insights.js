'use strict'
const {check}=require('./plan')
const {safe}=require('../cloud/efficiency')
const {setTimeout:wait}=require('node:timers/promises')

function redact(output,variables=[]){
  let text=String(output).slice(-49152)
  for(const {value} of variables.filter(v=>v.value).sort((a,b)=>b.value.length-a.value.length)){
    if(value.length>=4)text=text.split(value).join('[hidden]')
    else text=text.replace(new RegExp('(?<![A-Za-z0-9])'+value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'(?![A-Za-z0-9])','g'),'[hidden]')
  }
  return text.replace(/(?:https?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?):\/\/[^/\s@]+@/gi,'[hidden]@')
    .replace(/\b(?:bearer|basic)\s+\S+|(?:gh[pousr]_|github_pat_|sk_live_)[\w-]+/gi,'[hidden]')
    .replace(/(["']?[\w-]{0,80}(?:token|password|passwd|secret|api[_-]?key|cookie|authorization)["']?\s*[:=]\s*).*/gi,'$1[hidden]')
}
function diagnose(error,stage){
  const msg=String(error)
  if(/capacity|reservation|spare/i.test(msg))return 'Your current release is safe. Free a preview slot or retry once capacity is available.'
  if(/credential files|tracked|secret/i.test(msg))return 'Rotate committed credentials, remove the files from the branch and use App Secrets.'
  if(/health|release check|readiness|port|runtime unavailable/i.test(msg))return 'Listen on 0.0.0.0 and the assigned PORT. Check that your health URL returns 200–399 and required variables are set.'
  if(/github|access|installation|permission/i.test(msg)&&stage!=='BUILDING')return 'Check that the GitHub App is installed on this repository and has permission to run workflows.'
  if(/lockfile|npm|package.json/i.test(msg))return 'Check package.json, the production start script and lockfile in the selected service folder.'
  if(stage==='BUILDING')return 'Open the Actions run and find the first failing build step. Check dependency versions and the selected service folder.'
  return 'Check the selected folder, build command and App Secrets before retrying.'
}
function relevant(root,files){
  if(!Array.isArray(files)||!files.length||files.length>=300)return true
  return files.some(file=>[file.filename,file.previous_filename].some(name=>{
    if(!name)return false
    if(root&&!name.startsWith(root+'/'))return false
    const path=root?name.slice(root.length+1):name
    return !/^(docs\/|(?:README|CHANGELOG|CONTRIBUTING)(?:\.[a-z]+)?$)/i.test(path)
  }))
}
async function changed(repo,base,head,root,read,token){
  if(![base,head].every(sha=>/^[a-f0-9]{40}$/.test(sha)))return true
  try{
    const diff=await read('repos/'+repo+'/compare/'+base+'...'+head,token)
    return !['ahead','diverged'].includes(diff.status)||diff.status==='diverged'||relevant(root,diff.files)
  }catch{return true}
}
async function retry(read){
  try{return await read()}catch(e){
    if(![502,503,504].includes(e.status)&&!/fetch failed|timed out|timeout/i.test(e.message))throw e
    await wait(600)
    return read()
  }
}
function portHint(text){
  const match=/\.listen\(\s*(?:process\.env\.PORT\s*(?:\|\||\?\?)\s*)?(\d{2,5})\s*[,)]/.exec(text)
  const n=Number(match?.[1])
  return n>=1024&&n<65536?n:undefined
}
async function publishStatic(repo,session,job,root,read,storage){
  const prefix=root?root+'/':''
  check(root.split('/').at(-1)==='runatlas-static','Select a runatlas-static folder')
  const get=path=>retry(()=>read('repos/'+repo.full_name+'/'+path,session.access))
  const tree=await get('git/trees/'+job.commitSha+'?recursive=1')
  require('./workflow').assertCleanTree(tree)
  const list=tree.tree.filter(v=>v.path.startsWith(prefix)&&v.type==='blob')
  check(list.length<=100&&list.every(v=>/^100(644|755)$/.test(v.mode)&&safe(v.path.slice(prefix.length))&&
    /^[a-f0-9]{40}$/.test(v.sha)&&Number.isSafeInteger(v.size)&&v.size>=0)&&
    list.reduce((n,f)=>n+f.size,0)<=5242880,'Publish only static web assets under 5 MiB, at most 100 files. Remove source maps, credentials and links.')
  const files=[]
  for(const file of list){
    const data=await get('git/blobs/'+file.sha)
    const body=Buffer.from(data.content,'base64')
    check(data.encoding==='base64'&&file.size===body.length,'Incomplete static export')
    files.push({name:file.path.slice(prefix.length),body})
  }
  storage.store(job.id,files)
  job.staticSite=true
  job.plan={framework:'Static site',runtime:'static',architecture:'static',memory:0}
}
module.exports={publishStatic,redact,diagnose,changed,relevant,retry,portHint}
