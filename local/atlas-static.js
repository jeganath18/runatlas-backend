'use strict'
const {plan,check}=require('./plan')
const fs=require('node:fs')
const path=require('node:path')
function files(root){
  const {info,dockerfile}=plan(root,{},true)
  check(!info.existing&&info.start==='nginx','Static site required')
  return {
    '.github/workflows/atlas-build.yml':fs.readFileSync(path.join(__dirname,'templates/atlas-build.yml'),'utf8'),
    '.github/atlas/Dockerfile':dockerfile.replace('FROM node:', 'FROM --platform=$BUILDPLATFORM node:')+'\n',
    '.github/atlas/Dockerfile.dockerignore':(fs.existsSync(path.join(root,'.dockerignore'))?fs.readFileSync(path.join(root,'.dockerignore'),'utf8'):'')+
      '\n**/.git\n**/.github\n**/.env*\n**/.npmrc\n**/.ssh\n**/.aws\n**/*.pem\n**/*.key\n**/node_modules\n'
  }
}
module.exports={files}
