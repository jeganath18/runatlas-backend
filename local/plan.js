const fs = require('node:fs')
const path = require('node:path')
const {arch} = require('node:process')
const native = arch === 'arm64' ? 'arm64' : 'amd64'
const frameworks = {
  next:'Next.js', nuxt:'Nuxt', '@angular/core':'Angular', '@sveltejs/kit':'SvelteKit',
  gatsby:'Gatsby', astro:'Astro', '@nestjs/core':'NestJS', '@hapi/hapi':'Hapi',
  fastify:'Fastify', koa:'Koa', express:'Express', hono:'Hono',
  vue:'Vue', react:'React', svelte:'Svelte', vite:'Vite'
}
const python = ['FastAPI','Django','Flask','Starlette','Sanic','Tornado','Bottle','Falcon']
function check(ok,message){ if(!ok) throw Error(message) }
function plan(root,opts={},remoteBuild=false){
  const read = name => {
    const file=path.join(root,name)
    return fs.existsSync(file) ? fs.readFileSync(file,'utf8') : ''
  }
  let runtime='docker', framework=null, port=opts.port, dockerfile=read('Dockerfile')
  const existing=!!dockerfile
  let platforms=[opts.architecture||native], start, build, memory=512
  if(existing){
    check(/^FROM\s+/im.test(dockerfile) && !/^\s*(?:#\s*syntax=|ADD\s|VOLUME\s|ONBUILD\s)|--(?:privileged|security|network|mount)=/im.test(dockerfile),'Dockerfile requires manual review')
    const fixed=[...dockerfile.matchAll(/--platform=linux\/(amd64|arm64)/gi)].map(m=>m[1])
    if(fixed.length) platforms=[...new Set(fixed)]
    port ??= Number(dockerfile.match(/^\s*EXPOSE\s+(\d+)/im)?.[1])
  } else if(read('package.json')){
    runtime='node'
    let pkg
    try {pkg=JSON.parse(read('package.json'))} catch {throw Error('Invalid package.json')}
    const deps={...pkg.dependencies,...pkg.devDependencies}
    framework=Object.entries(frameworks).find(([k])=>deps[k])?.[1] || 'Node.js'
    // A static Vite build may include server libraries without a server entry point.
    if(!pkg.scripts?.start && /^vite\s+build(?:\s|$)/.test(pkg.scripts?.build||'') && deps.vite){
      framework=deps.react?'React':deps.vue?'Vue':deps.svelte?'Svelte':deps['@angular/core']?'Angular':'Vite'
    }
    port ??= 3000
    check(!Object.keys(deps).length || read('package-lock.json'),'Provide package-lock.json for npm ci')
    build=pkg.scripts?.build?'npm run build':null
    const install=read('package-lock.json')?'RUN npm ci --no-audit --no-fund':''
    const stage=['FROM node:22-alpine AS build','WORKDIR /app','COPY . .',install,build?'RUN npm run build':''].join('\n')
    if((!pkg.scripts?.start || /^(react-scripts start|ng serve|vite)/.test(pkg.scripts.start)) && build && ['React','Vue','Angular','Svelte','Vite','Astro','Gatsby'].includes(framework)){
      const out=framework==='Gatsby'?'public':deps['react-scripts']?'build':'dist'
      dockerfile=stage+'\nRUN set -eu; dir=$(find '+out+' -name index.html | head -1); test -n "$dir"; cp -r "$(dirname "$dir")" /site\nFROM nginxinc/nginx-unprivileged:1.27-alpine\nCOPY --from=build /site /usr/share/nginx/html\nUSER 101'
      if(deps['react-router-dom'] || deps['vue-router']){
        const conf="RUN printf '%s\\n' 'server { listen 8080; root /usr/share/nginx/html; location / { try_files $uri $uri/ /index.html; } }' > /tmp/atlas.conf"
        dockerfile=dockerfile.replace('FROM nginxinc/',()=>conf+'\nFROM nginxinc/').replace('USER 101','COPY --from=build /tmp/atlas.conf /etc/nginx/conf.d/default.conf\nUSER 101')
      }
      check(!opts.port || opts.port===8080,'Static sites use port 8080')
      port=8080
      start='nginx'
    }else{
      check(pkg.scripts?.start && !/^(vite|react-scripts start|ng serve|next dev|nodemon)\b/.test(pkg.scripts.start),'Provide a production npm start script')
      start='npm start'
      dockerfile=stage+'\n'+(install?'RUN npm prune --omit=dev --no-audit':'')+'\nFROM node:22-alpine\nWORKDIR /app\nCOPY --from=build --chown=node:node /app .\nENV NODE_ENV=production HOST=0.0.0.0\nUSER node\nCMD ["npm","start"]'
    }
  }else if(read('requirements.txt')||read('pyproject.toml')||read('server.py')){
    runtime='python'
    port ??=8000
    const req=read('requirements.txt')
    framework=python.find(f=>new RegExp('\\b'+f+'\\b','i').test(req+read('pyproject.toml'))) || 'Python'
    check(req || !read('pyproject.toml'),'Provide pinned requirements.txt')
    check(req.split('\n').every(l=>!l.trim()||l.trim().startsWith('#')||/^[\w.\[\],-]+==[\w.+-]+$/.test(l.trim())),'Pin Python packages with ==')
    const mod=['main','app','server'].find(n=>read(n+'.py'))
    if(framework==='Django'){
      const wsgi=fs.readdirSync(root).find(n=>/^[\w]+$/.test(n)&&read(n+'/wsgi.py'))
      check(wsgi && /gunicorn==/i.test(req),'Provide Django wsgi.py and gunicorn')
      start=['gunicorn',wsgi+'.wsgi:application','--bind','0.0.0.0:'+port]
    }else if(['FastAPI','Starlette'].includes(framework)){
      check(mod && /uvicorn.*==/i.test(req),'Provide uvicorn and main.py or app.py')
      start=['uvicorn',mod+':app','--host','0.0.0.0','--port',String(port)]
    }else if(framework==='Flask'){
      check(mod && /gunicorn==/i.test(req),'Provide gunicorn and app.py or main.py')
      start=['gunicorn',mod+':app','--bind','0.0.0.0:'+port]
    }else {
      check(mod,'Provide Python entry point')
      start=['python',mod+'.py']
    }
    dockerfile=['FROM python:3.12-slim','WORKDIR /app','COPY . .',req?'RUN pip install --no-cache-dir -r requirements.txt':'','USER 10001','CMD '+JSON.stringify(start)].join('\n')
  }else if(read('pom.xml')||read('build.gradle')||read('build.gradle.kts')){
    runtime='java'
    port ??=8080
    memory=1024
    const maven=!!read('pom.xml')
    const config=read('pom.xml')+read('build.gradle')+read('build.gradle.kts')
    framework=/spring-boot|org.springframework.boot/.test(config)?'Spring Boot':/quarkus/.test(config)?'Quarkus':'Java'
    check(framework!=='Quarkus','Provide a Dockerfile for Quarkus fast-jar')
    build=maven?'mvn -B package -DskipTests':'gradle --no-daemon bootJar'
    dockerfile=['FROM '+(maven?'maven:3.9-eclipse-temurin-21':'gradle:8-jdk21')+' AS build','WORKDIR /app','COPY . .','RUN '+build+' && cp '+(maven?'target':'build/libs')+'/*.jar /app.jar','FROM eclipse-temurin:21-jre','COPY --from=build /app.jar /app.jar','USER 10001','CMD ["java","-jar","/app.jar"]'].join('\n')
    start='java -jar /app.jar'
  }else throw Error('Unsupported layout. Provide a Dockerfile')
  check(Number.isInteger(port)&&port>0&&port<=65535,'Supply a valid internal port')
  const architecture=opts.architecture || platforms[0]
  check(['arm64','amd64'].includes(architecture)&&platforms.includes(architecture),'Architecture requires review or explicit emulation')
  check(platforms.length===1,'Mixed platform Dockerfile requires manual review')
  check(remoteBuild || architecture===native || process.env.ATLAS_EMULATION==='1','Emulation disabled')
  const requiredEnvironmentVariables=[...read('.env.example').matchAll(/^([A-Z_][A-Z0-9_]*)=/gm)].map(m=>m[1])
  const info={runtime,framework,port,architecture,architectureVerified:false,existing,build,start,memory,requiredEnvironmentVariables}
  return {info,dockerfile:existing?dockerfile:dockerfile+'\nEXPOSE '+port+'\n'}
}
module.exports={plan,check,frameworks,python}
