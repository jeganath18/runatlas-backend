"""Build real, isolated smoke fixtures with local/smoke.js. Never edit client projects."""
import json, os, pathlib, shutil, subprocess, sys, tempfile
Path=pathlib.Path
base=Path(__file__).resolve().parents[1]
cases={}
def py(name,req,code):
    cases[name]={'requirements.txt':req,'app.py':code}
py('FastAPI','fastapi==0.115.12\nuvicorn==0.34.2','''from fastapi import FastAPI
app=FastAPI()
@app.get("/")
def home(): return "atlas-ok"''')
py('Starlette','starlette==0.46.2\nuvicorn==0.34.2','''from starlette.applications import Starlette
from starlette.responses import PlainTextResponse
from starlette.routing import Route
async def home(request): return PlainTextResponse("atlas-ok")
app=Starlette(routes=[Route("/",home)])''')
py('Bottle','bottle==0.13.3','''from bottle import route, run
@route("/")
def home():return "atlas-ok"
run(host="0.0.0.0",port=8000)''')
py('Tornado','tornado==6.4.2','''import tornado.web,asyncio
class Home(tornado.web.RequestHandler):
    def get(self): self.write("atlas-ok")
async def main():
    tornado.web.Application([(r"/", Home)]).listen(8000)
    await asyncio.Event().wait()
asyncio.run(main())''')
py('Sanic','sanic==24.12.0','''from sanic import Sanic,text
app=Sanic("atlas")
@app.get("/")
async def home(req):return text("atlas-ok")
if __name__=="__main__":app.run(host="0.0.0.0",port=8000,single_process=True)''')
py('Falcon','falcon==4.0.2','''import falcon
from wsgiref.simple_server import make_server
class Home:
    def on_get(self,req,resp):resp.text="atlas-ok"
app=falcon.App()
app.add_route("/",Home())
make_server("0.0.0.0",8000,app).serve_forever()''')
cases['Django']={'requirements.txt':'Django==5.2.1\ngunicorn==23.0.0','demo/wsgi.py':'''from django.conf import settings
settings.configure(SECRET_KEY="fixture",ROOT_URLCONF=__name__,ALLOWED_HOSTS=["*"])
from django.core.wsgi import get_wsgi_application
from django.http import HttpResponse
from django.urls import path
urlpatterns=[path("",lambda request:HttpResponse("atlas-ok"))]
application=get_wsgi_application()'''}
cases['Flask']='flask'
cases['Spring Boot']='spring'
def run(selected):
    failed=[]
    for name,files in cases.items():
        if selected and name not in selected:continue
        if shutil.disk_usage(base).free<7*1024**3:sys.exit("Stopping below 7 GiB free")
        print('Testing',name,flush=True)
        with tempfile.TemporaryDirectory() as root:
            dest=Path(root)/'fixture'
            try:
                if isinstance(files,str):shutil.copytree(base/'samples'/files,dest)
                else:
                    for key,value in files.items():
                        file=dest/key
                        file.parent.mkdir(parents=True,exist_ok=True)
                        file.write_text(value)
                    if 'package.json' in files:
                        lock=subprocess.run(['docker','run','--rm','--memory=512m','--cpus=1','--pids-limit=128','--cap-drop=ALL','--user','node','-i','node:22-alpine','sh','-ec','cd /tmp; cat > package.json; npm i --package-lock-only --ignore-scripts --no-audit --no-fund >/dev/null; cat package-lock.json'],input=files['package.json'],capture_output=True,text=True,timeout=180,check=True)
                        (dest/'package-lock.json').write_text(lock.stdout)
                env=dict(os.environ,ATLAS_TEST_ROOT=root,EXPECT_NAME=name,EXPECT_BODY='Hello from' if isinstance(files,str) else 'atlas-ok')
                subprocess.run(['node','local/smoke.js','fixture'],env=env,cwd=base,check=True,timeout=480)
                print('PASS',name,flush=True)
            except subprocess.SubprocessError:
                failed.append(name)
                print('FAIL',name,flush=True)
    if failed:sys.exit(str(failed))
def server(name,deps,code):
    pkg={'name':'fixture','version':'1.0.0','dependencies':deps,'scripts':{'start':'node app.js'}}
    cases[name]={'package.json':json.dumps(pkg),'app.js':code}
server('Express',{'express':'5.1.0'},"require('express')().get('/',(q,s)=>s.send('atlas-ok')).listen(3000)")
server('Fastify',{'fastify':'5.3.3'},"require('fastify')().get('/',async()=>'atlas-ok').listen({port:3000,host:'0.0.0.0'})")
server('Koa',{'koa':'2.16.1'},"new (require('koa'))().use(ctx=>ctx.body='atlas-ok').listen(3000)")
server('Hapi',{'@hapi/hapi':'21.4.0'},"const s=require('@hapi/hapi').server({port:3000,host:'0.0.0.0'});s.route({method:'GET',path:'/',handler:()=>'atlas-ok'});s.start()")
server('Hono',{'hono':'4.7.10','@hono/node-server':'1.14.2'},"const app=new (require('hono').Hono)();app.get('/',c=>c.text('atlas-ok'));require('@hono/node-server').serve({fetch:app.fetch,port:3000})")
server('NestJS',{'@nestjs/core':'11.1.0','@nestjs/common':'11.1.0','@nestjs/platform-express':'11.1.0','rxjs':'7.8.2','reflect-metadata':'0.2.2'},"""require('reflect-metadata')
const {Module,Controller,Get}=require('@nestjs/common')
class Hello{home(){return 'atlas-ok'}}
Controller()(Hello)
Get()(Hello.prototype,'home',Object.getOwnPropertyDescriptor(Hello.prototype,'home'))
class App{}
Module({controllers:[Hello]})(App)
require('@nestjs/core').NestFactory.create(App).then(a=>a.listen(3000))""")
def client(name,deps,source,extra=None):
    pkg={'name':'fixture','version':'1.0.0','type':'module','dependencies':{'vite':'6.3.5',**deps},'scripts':{'build':'vite build'}}
    cases[name]={'package.json':json.dumps(pkg),'index.html':'<div id="app"></div><script type="module" src="/main.js"></script>','main.js':source,**(extra or {})}
client('React',{'react':'19.1.0','react-dom':'19.1.0'},"import React from 'react';import {createRoot} from 'react-dom/client';createRoot(document.querySelector('#app')).render(React.createElement('p',null,'atlas-ok'))")
client('Vue',{'vue':'3.5.14'},"import {createApp,h} from 'vue';createApp({render:()=>h('p','atlas-ok')}).mount('#app')")
client('Angular',{'@angular/core':'19.2.11','@angular/common':'19.2.11','@angular/compiler':'19.2.11','@angular/platform-browser':'19.2.11','rxjs':'7.8.2','zone.js':'0.15.0'},"""import 'zone.js'
import '@angular/compiler'
import {Component} from '@angular/core'
import {bootstrapApplication} from '@angular/platform-browser'
class Root {}
Component({selector:'#app',standalone:true,template:'<p>atlas-ok</p>'})(Root)
bootstrapApplication(Root)""")
client('Svelte',{'svelte':'5.33.1','@sveltejs/vite-plugin-svelte':'5.0.3'},"import {mount} from 'svelte';import App from './App.svelte';mount(App,{target:document.getElementById('app')})",{'App.svelte':'<p>atlas-ok</p>','vite.config.js':"import {svelte} from '@sveltejs/vite-plugin-svelte'; export default {plugins:[svelte()]}"})
cases['Astro']={'package.json':json.dumps({'name':'fixture','type':'module','version':'1.0.0','dependencies':{'astro':'5.8.0'},'scripts':{'build':'astro build'}}),'src/pages/index.astro':'<html><body><p>atlas-ok</p></body></html>'}
if __name__=='__main__':run(sys.argv[1:])
