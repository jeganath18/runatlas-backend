'use strict'
const fs=require('node:fs')
const https=require('node:https')
const {check}=require('../local/plan')
function tls(e){
  return {ca:fs.readFileSync(e.ATLAS_CA),cert:fs.readFileSync(e.ATLAS_CERT),key:fs.readFileSync(e.ATLAS_KEY),minVersion:'TLSv1.3'}
}
function listener(credentials,handler){
  return https.createServer({...credentials,requestCert:true,rejectUnauthorized:true,requestTimeout:20000},handler)
}
function privateIP(ip){
  return require('node:net').isIPv4(ip)&&/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)
}
function peer(req){
  const cert=req.socket.getPeerCertificate()
  check(req.socket.authorized&&cert.subject.CN,'Unknown peer')
  return cert.subject.CN
}
function poll(credentials,url,data){
  return new Promise((resolve,reject)=>{
    const request=https.request(url,{...credentials,method:'POST',timeout:15000,headers:{'content-type':'application/json'}},r=>{
      let buf=''
      r.on('data',chunk=>{buf+=chunk;if(buf.length>65536)r.destroy(Error('Response too large'))})
      r.on('error',reject)
      r.on('end',()=>{try{
        check(r.statusCode===200,'Control rejected heartbeat')
        resolve(JSON.parse(buf))
      }catch(e){reject(e)}})
    })
    request.on('timeout',()=>request.destroy(Error('Timeout')))
    request.on('error',reject)
    request.end(JSON.stringify(data))
  })
}
function proxy(req,res,options,responseHeaders={}){
  const headers={...req.headers}
  for(const key of ['connection','upgrade','proxy-authorization','proxy-connection','transfer-encoding','forwarded','x-forwarded-for','x-forwarded-host','x-forwarded-proto','x-atlas-instance','x-atlas-runtime-operation'])delete headers[key]
  const dest=options.cert?https:require('node:http')
  const upstream=dest.request({...options,method:req.method,path:req.url,headers:{...headers,...options.headers},timeout:30000},r=>{
    res.writeHead(r.statusCode,{...r.headers,...responseHeaders});r.pipe(res)
  })
  upstream.on('timeout',()=>upstream.destroy())
  upstream.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end()})
  req.on('aborted',()=>upstream.destroy())
  req.pipe(upstream)
}
module.exports={tls,listener,privateIP,peer,poll,proxy}
