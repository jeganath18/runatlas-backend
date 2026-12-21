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
const pythonRequirement = /^[\w.-]+(?:\[[\w.,-]+\])?(?:\s*(?:===|==|~=|!=|<=|>=|<|>)\s*[\w.*+!-]+(?:\s*,\s*(?:===|==|~=|!=|<=|>=|<|>)\s*[\w.*+!-]+)*)?$/
function check(ok,message){ if(!ok) throw Error(message) }
function nodeEntries(pkg){
  const {main}=pkg
  const entry=typeof main==='string'?main.replace(/^\.\//,''):''
  const safeEntry=/^(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.(?:js|mjs|cjs)$/.test(entry)
  return [...new Set([...(safeEntry?[entry]:[]),'server.js','app.js','index.js','server.mjs','index.mjs','server.cjs','index.cjs'])]
}
function plan(root,opts={},remoteBuild=false){
  const read = name => {
    const file=path.join(root,name)
    return fs.existsSync(file) ? fs.readFileSync(file,'utf8') : ''
  }
  let runtime='docker', framework=null, port=opts.port, dockerfile=read('Dockerfile')
  const existing=!!dockerfile
  const webProjects=fs.readdirSync(root,{withFileTypes:true}).filter(file=>file.isFile()&&/^[\w.-]+\.csproj$/.test(file.name)&&/Microsoft\.NET\.Sdk\.Web/.test(read(file.name))).map(file=>file.name)
  let platforms=[opts.architecture||native], start, build, memory=512
  if(existing){
    check(/^FROM\s+/im.test(dockerfile) && !/^\s*(?:#\s*syntax=|ADD\s|VOLUME\s|ONBUILD\s)|--(?:privileged|security|network|mount)=/im.test(dockerfile),'Dockerfile requires manual review')
    const fixed=[...dockerfile.matchAll(/--platform=linux\/(amd64|arm64)/gi)].map(m=>m[1])
    if(fixed.length) platforms=[...new Set(fixed)]
    port ??= Number(dockerfile.match(/^\s*EXPOSE\s+(\d+)/im)?.[1])
  } else if(read('package.json')&&!read('artisan')&&!webProjects.length){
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
    const locked=!!read('package-lock.json')
    const hasDependencies=Object.keys({...deps,...pkg.optionalDependencies,...pkg.peerDependencies}).length>0
    check(!hasDependencies || locked || remoteBuild,'Provide package-lock.json for npm ci')
    build=pkg.scripts?.build?'npm run build':null
    const install=locked?'RUN npm ci --no-audit --no-fund':hasDependencies?'RUN npm install --no-audit --no-fund':''
    const stage=['FROM node:24-bookworm-slim AS build','WORKDIR /app','ENV NEXT_TELEMETRY_DISABLED=1','COPY . .',install,build?'RUN npm run build':''].join('\n')
    if((!pkg.scripts?.start || /^(react-scripts start|ng serve|vite)/.test(pkg.scripts.start)) && build && ['React','Vue','Angular','Svelte','Vite','Astro','Gatsby'].includes(framework)){
      const out=framework==='Gatsby'?'public':deps['react-scripts']?'build':'dist'
      dockerfile=stage+'\nRUN set -eu; dir=$(find '+out+' -name index.html | head -1); test -n "$dir"; cp -r "$(dirname "$dir")" /site\nFROM nginxinc/nginx-unprivileged:1.27-alpine\nCOPY --from=build /site /usr/share/nginx/html\nUSER 101'
      if(['React','Vue','Angular','Svelte','Vite'].includes(framework)){
        const conf="RUN printf '%s\\n' 'server { listen 8080; root /usr/share/nginx/html; location / { try_files $uri $uri/ /index.html; } }' > /tmp/atlas.conf"
        dockerfile=dockerfile.replace('FROM nginxinc/',()=>conf+'\nFROM nginxinc/').replace('USER 101','COPY --from=build /tmp/atlas.conf /etc/nginx/conf.d/default.conf\nUSER 101')
      }
      check(!opts.port || opts.port===8080,'Static sites use port 8080')
      port=8080
      start='nginx'
    }else{
      const script=pkg.scripts?.start
      const entry=!script&&['Node.js','Express','Fastify','Hapi','Koa','Hono'].includes(framework)
        ?nodeEntries(pkg).find(file=>fs.statSync(path.join(root,file),{throwIfNoEntry:false})?.isFile())
        :null
      check(entry || (script&&!/^(vite|react-scripts start|ng serve|next dev|nodemon)\b/.test(script)),
        'Provide a production npm start script or a JavaScript server entry file')
      const command=entry?['node','./'+entry]:['npm','start']
      start=command.join(' ')
      const cache=framework==='Next.js'?'RUN rm -rf .next/cache && ln -s /tmp/atlas-next-cache .next/cache':''
      dockerfile=[stage,install?'RUN npm prune --omit=dev --no-audit':'',cache,'FROM node:24-bookworm-slim','WORKDIR /app','COPY --from=build /app .','ENV NODE_ENV=production HOME=/tmp HOST=0.0.0.0 HOSTNAME=0.0.0.0 NEXT_TELEMETRY_DISABLED=1 PORT='+port,'USER 10001','CMD '+JSON.stringify(command)].join('\n')
    }
  }else if(read('requirements.txt')||read('pyproject.toml')||read('server.py')){
    runtime='python'
    port ??=8000
    const req=read('requirements.txt')
    framework=python.find(f=>new RegExp('\\b'+f+'\\b','i').test(req+read('pyproject.toml'))) || 'Python'
    check(req || !read('pyproject.toml'),'Provide pinned requirements.txt')
    check(req.split('\n').every(l=>!l.trim()||l.trim().startsWith('#')||pythonRequirement.test(l.trim())),'Use PyPI package names or version constraints in requirements.txt')
    const mod=['main','app','server'].find(n=>read(n+'.py'))
    let serverPackage=''
    if(framework==='Django'){
      const wsgi=fs.readdirSync(root).find(n=>/^[\w]+$/.test(n)&&read(n+'/wsgi.py'))
      check(wsgi && /gunicorn==/i.test(req),'Provide Django wsgi.py and gunicorn')
      start=['gunicorn',wsgi+'.wsgi:application','--bind','0.0.0.0:'+port]
    }else if(['FastAPI','Starlette'].includes(framework)){
      check(mod,'Provide main.py or app.py with an ASGI app')
      if(!/^uvicorn(?:\b|\[)/im.test(req))serverPackage='uvicorn==0.34.3'
      start=['uvicorn',mod+':app','--host','0.0.0.0','--port',String(port)]
    }else if(framework==='Flask'){
      check(mod,'Provide app.py or main.py with a Flask app')
      if(!/^gunicorn\b/im.test(req))serverPackage='gunicorn==23.0.0'
      start=['gunicorn',mod+':app','--bind','0.0.0.0:'+port]
    }else {
      check(mod,'Provide Python entry point')
      start=['python',mod+'.py']
    }
    const command=start[0]==='uvicorn' ? ['sh','-c','exec uvicorn '+start[1]+' --host 0.0.0.0 --port "$PORT"'] :
      start[0]==='gunicorn' ? ['sh','-c','exec gunicorn '+start[1]+' --bind "0.0.0.0:$PORT"'] : start
    dockerfile=['FROM python:3.12-slim','WORKDIR /app','ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PORT='+port,'COPY . .',req||serverPackage?'RUN pip install --no-cache-dir '+[req?'-r requirements.txt':'',serverPackage].filter(Boolean).join(' '):'','USER 10001','CMD '+JSON.stringify(command)].join('\n')
  }else if(read('pom.xml')||read('build.gradle')||read('build.gradle.kts')){
    runtime='java'
    port ??=8080
    memory=1024
    const maven=!!read('pom.xml')
    const config=read('pom.xml')+read('build.gradle')+read('build.gradle.kts')
    framework=/spring-boot|org.springframework.boot/.test(config)?'Spring Boot':/quarkus/.test(config)?'Quarkus':'Java'
    check(framework!=='Quarkus','Provide a Dockerfile for Quarkus fast-jar')
    build=maven?'mvn -B package -DskipTests':'gradle --no-daemon bootJar'
    const jars=maven?'target':'build/libs'
    dockerfile=['FROM '+(maven?'maven:3.9-eclipse-temurin-21':'gradle:8-jdk21')+' AS build','WORKDIR /app','COPY . .','RUN '+build+' && set -- $(find '+jars+' -maxdepth 1 -name "*.jar" ! -name "*-plain.jar" ! -name "*-sources.jar" ! -name "*-javadoc.jar") && test "$#" = 1 && cp "$1" /app.jar','FROM eclipse-temurin:21-jre','COPY --from=build /app.jar /app.jar','ENV SERVER_PORT='+port+' JAVA_TOOL_OPTIONS="-XX:MaxRAMPercentage=65.0 -XX:+UseSerialGC"','USER 10001','CMD ["java","-jar","/app.jar"]'].join('\n')
    start='java -jar /app.jar'
  }else if(webProjects.length){
    check(webProjects.length===1,'Provide a Dockerfile for multiple ASP.NET Core projects')
    const project=webProjects[0]
    const version=read(project).match(/<TargetFramework>net(8|10)\.0<\/TargetFramework>/)?.[1]
    check(version,'ASP.NET Core automatic builds support .NET 8 and 10')
    const assembly=read(project).match(/<AssemblyName>([\w.-]+)<\/AssemblyName>/)?.[1]||path.basename(project,'.csproj')
    runtime='dotnet'
    framework='ASP.NET Core'
    port ??=8080
    build='dotnet publish'
    start='dotnet '+assembly+'.dll'
    dockerfile=['FROM mcr.microsoft.com/dotnet/sdk:'+version+'.0 AS build','WORKDIR /src','COPY . .','RUN dotnet publish '+JSON.stringify(project)+' --configuration Release -o /out','FROM mcr.microsoft.com/dotnet/aspnet:'+version+'.0','WORKDIR /app','COPY --from=build /out .','ENV HOME=/tmp PORT='+port+' DOTNET_EnableDiagnostics=0','USER 10001','CMD '+JSON.stringify(['sh','-c','export ASPNETCORE_URLS="http://0.0.0.0:$PORT"; exec dotnet '+assembly+'.dll'])].join('\n')
  }else if(read('artisan')&&read('composer.json')){
    const composer=JSON.parse(read('composer.json'))
    check(composer.require?.['laravel/framework'],'Provide a composer.json that requires laravel/framework')
    check(read('composer.lock')||remoteBuild,'Provide composer.lock')
    runtime='php'
    framework='Laravel'
    port ??=8080
    check(port>=1024,'Laravel uses an unprivileged container port (1024 or higher)')
    build='composer install'
    start='frankenphp run'
    dockerfile=[
      'FROM dunglas/frankenphp:1-php8.4-bookworm',
      'RUN apt-get update && apt-get install -y --no-install-recommends unzip && rm -rf /var/lib/apt/lists/*',
      'RUN setcap -r /usr/local/bin/frankenphp',
      'COPY --from=composer:2 /usr/bin/composer /usr/local/bin/composer',
      'WORKDIR /app',
      'COPY . .',
      'RUN composer install --no-dev --prefer-dist --no-interaction --no-progress && rm -rf storage bootstrap/cache && ln -s /tmp/atlas-laravel/storage storage && ln -s /tmp/atlas-laravel/cache bootstrap/cache',
      'RUN printf "%s\\n" \'{\' \' admin off\' \' auto_https off\' \' frankenphp\' \'}\' \':{\$PORT} {\' \' root * /app/public\' \' php_server\' \'}\' > /etc/frankenphp/atlas.Caddyfile',
      'ENV PORT='+port+' APP_ENV=production APP_DEBUG=false LOG_CHANNEL=stderr SESSION_DRIVER=array CACHE_STORE=array QUEUE_CONNECTION=sync XDG_CONFIG_HOME=/tmp XDG_DATA_HOME=/tmp',
      'USER 10001',
      'HEALTHCHECK NONE',
      'CMD ["sh","-c","mkdir -p /tmp/atlas-laravel/storage/framework/views /tmp/atlas-laravel/storage/framework/sessions /tmp/atlas-laravel/storage/framework/cache /tmp/atlas-laravel/cache && export APP_KEY=\${APP_KEY:-base64:$(php -r \'echo base64_encode(random_bytes(32));\')} && exec frankenphp run --config /etc/frankenphp/atlas.Caddyfile --adapter caddyfile"]'
    ].join('\n')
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
module.exports={plan,check,frameworks,python,nodeEntries}
