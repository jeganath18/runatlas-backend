"""Package only reviewed sources, then deliver encrypted release chunks via AWS SSM."""
import argparse,base64,concurrent.futures,hashlib,json,os,re,secrets,subprocess,tarfile,tempfile,time
from pathlib import Path
here=Path(__file__).resolve().parent
root=here.parents[1]
def run(*args,**kw):
    return subprocess.check_output(args,**kw).decode().strip()
def aws(*args):
    return json.loads(run('aws','--no-cli-pager','--profile',options.profile,'--region','ap-south-1','--output','json',*args))
def remote(command):
    with tempfile.NamedTemporaryFile('w',dir=working) as f:
        json.dump({'commands':['set -eu\numask 077\n'+command],'executionTimeout':['900']},f)
        f.flush()
        cid=aws('ssm','send-command','--document-name','AWS-RunShellScript','--instance-ids',instance,'--parameters','file://'+f.name)['Command']['CommandId']
    for _ in range(300):
        time.sleep(3)
        try:
            r=aws('ssm','get-command-invocation','--command-id',cid,'--instance-id',instance)
        except subprocess.CalledProcessError:
            if _<3: continue
            raise
        if r['Status']=='Success': return r['StandardOutputContent']
        if r['Status'] not in ['Pending','InProgress','Delayed']:
            raise RuntimeError('SSM '+cid+' '+r['Status']+' '+r['StandardErrorContent'][-550:])
    raise TimeoutError(cid)
def bundle():
    if options.frontend_only:
        with tarfile.open(working/'release.tgz','w:gz') as tar:
            add_site(tar)
        return
    target='/opt/atlas/cedar/cloud/'
    common={'ATLAS_IMAGE_REPO':env['ATLAS_IMAGE_REPO'],'ATLAS_CA':target+'ca.pem'}
    ip=env['ATLAS_CONTROL_IP']
    if not re.fullmatch(r'[0-9.]+',ip):raise ValueError('control IP')
    for role in ['control','agent']:
        values=dict(common,ATLAS_CERT=target+role+'.pem',ATLAS_KEY=target+role+'.key')
        if role=='control':
            for k in ['ATLAS_MODE','AWS_REGION','AWS_ARM64_INSTANCE_ID','ATLAS_TRUSTED_USERS','ATLAS_BASE_DOMAIN','ATLAS_BUILDER','ATLAS_CONTROL_IP','GITHUB_CLIENT_ID','GITHUB_CLIENT_SECRET']:
                if not env.get(k) or not re.fullmatch(r'[a-zA-Z0-9_.,-]+',env[k]):raise ValueError('Check '+k)
                values[k]=env[k]
            for k in ('ATLAS_PUBLIC','ATLAS_PRICE_YEARLY_USD','ATLAS_SALES_EMAIL'):
                if env.get(k):
                    if not re.fullmatch(r'[a-zA-Z0-9 _.@+-]+',env[k]):raise ValueError(k)
                    values[k]=env[k]
            for k in ('RAZORPAY_KEY_ID','RAZORPAY_KEY_SECRET','RAZORPAY_WEBHOOK_SECRET','RAZORPAY_INTERNATIONAL','RAZORPAY_TEST_MODE'):
                if env.get(k):
                    if not re.fullmatch(r'[a-zA-Z0-9_-]+',env[k]):raise ValueError(k)
                    values[k]=env[k]
            values.update(ATLAS_CLOUD_ENABLED='true',ATLAS_ALLOW_SCALING='false',ATLAS_MANAGE_X86='false')
        else:
            values.update(ATLAS_NODE_IP=ip,ATLAS_CONTROL_URL='https://'+ip+':9443',ATLAS_DISK_PATH='/',ATLAS_HEALTH_MS='120000')
        (working/('controller.env' if role=='control' else 'agent.env')).write_text(''.join(k+'='+v+'\n' for k,v in values.items()))
    with tarfile.open(working/'release.tgz','w:gz') as tar:
        def add(path,dest):
            if path.is_symlink() or not path.is_file():raise ValueError(path)
            tar.add(path,arcname=dest,recursive=False)
        for name in ['controller.env','agent.env']:add(working/name,name)
        for name in ['Caddyfile','install.sh']:add(here/name,name)
        for role in ['control','agent']:
            name='atlas-'+role+'.service'
            add(here.parent/name,name)
        for name in ('atlas-build.yml','atlas-one-click.yml'):
            add(root/('local/templates/'+name),'cedar/local/templates/'+name)
        for folder in ['','cloud/']:
            for name in ['package.json','package-lock.json']:add(root/(folder+name),'cedar/'+folder+name)
        for folder,names in [('local','server insights feedback notifications github github-app discovery pr-previews repository-access login-policy manifest workflow domains oauth plan provider worker sessions runtime-env auto-build one-click action-identity push-deploy admin releases mcp'),('cloud','start efficiency agent analytics backups resource-metrics reliability recovery egress architecture build cli config control domains providers images plans published razorpay readiness scheduler standalone transport')]:
            for name in names.split():
                path=folder+'/'+name+'.js'
                add(root/path,'cedar/'+path)
        add(root/'local/unpack.py','cedar/local/unpack.py')
        add_site(tar)
    print('Release packaged:',(working/'release.tgz').stat().st_size,'bytes',flush=True)
def add_site(tar):
    site=root.parent/'launchpad-console/dist'
    paths=[site/name for name in ('index.html','console.html','runatlas-white.png','runatlas-black.png','favicon-white.png','favicon-black.png','runatlas-social.png','robots.txt','sitemap.xml','docs/index.html','compare/index.html','deploy-app/index.html','vercel-alternative/index.html')]
    for name in re.findall(r'<loc>https://runatlas[.]tech/([a-z0-9-]+[.]html)</loc>',(site/'sitemap.xml').read_text()):
        paths.append(site/name)
        starter=re.search(r'href="/(atlas-[a-z0-9-]+[.]zip)"',(site/name).read_text())
        if not starter:raise ValueError('Missing starter for '+name)
        paths.append(site/starter[1])
    paths.extend(path for path in (site/'assets').iterdir() if path.suffix in ('.css','.js'))
    for path in paths:
        if path.is_symlink() or not path.is_file():raise ValueError(path)
        tar.add(path,arcname='site/'+path.relative_to(site).as_posix(),recursive=False)
def deploy():
    vm=aws('ec2','describe-instances','--instance-ids',instance)['Reservations'][0]['Instances'][0]
    if (vm['PublicIpAddress'],vm['PrivateIpAddress'],vm['InstanceType'],vm['State']['Name'])!=('13.233.231.123',env['ATLAS_CONTROL_IP'],'t4g.small','running') or {'Key':'AtlasRole','Value':'aws-arm64'} not in vm['Tags']:raise ValueError('Check EC2 address, type and tags')
    stage='/opt/atlas/releases/'+secrets.token_hex(8)
    print('Staging in',stage,flush=True)
    cert=remote(f"""install -d -m 700 {stage}
cd {stage}
test -f /opt/atlas/caddy/Caddyfile
openssl req -x509 -nodes -newkey rsa:3072 -keyout transfer.key -out transfer.pem -subj /CN=runatlas-transfer -days 1 2>/dev/null
cat transfer.pem""")
    (working/'transfer.pem').write_text(cert)
    run('openssl','cms','-encrypt','-binary','-aes256','-in','release.tgz','-out','payload','-outform','DER','transfer.pem',cwd=working)
    payload=(working/'payload').read_bytes()
    digest=hashlib.sha256(payload).hexdigest()
    def send(i):
        data=base64.b64encode(payload[i:i+30000]).decode()
        remote(f"cd {stage}; echo '{data}' | base64 -d > part-{i:08}")
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        list(pool.map(send,range(0,len(payload),30000)))
    print('Transfer complete, verifying and installing',flush=True)
    install = """bash -e <<'PUBLISH'
root=/opt/atlas/caddy/site
test -f "$root/index.html"
mkdir previous
pages=(site/*.zip site/*/index.html site/*.html site/*.png site/robots.txt site/sitemap.xml)
for file in "${pages[@]}"; do
  path=${file#site/}
  if [[ -f "$root/$path" ]]; then install -D -m 644 "$root/$path" "previous/$path"; fi
done
rollback() {
  for file in "${pages[@]}"; do
    path=${file#site/}
    if [[ -f "previous/$path" ]]; then
      install -m 644 "previous/$path" "$root/$path"
    elif cmp -s "$file" "$root/$path"; then
      rm -f "$root/$path"
    fi
  done
}
trap rollback ERR
install -m 644 site/assets/* "$root/assets/"
for file in "${pages[@]}"; do
  path=${file#site/}
  install -d -m 755 "$root/$(dirname "$path")"
  install -m 644 "$file" "$root/$path.next"
  mv "$root/$path.next" "$root/$path"
done
for file in "${pages[@]}" site/assets/*; do
  path=${file#site/}
  host=runatlas.tech
  case "$path" in
    console.html) host=app.runatlas.tech; path=repositories ;;
    *index.html) path=${path%index.html} ;;
  esac
  curl -fsS --max-time 15 --resolve "$host:443:127.0.0.1" "https://$host/$path" -o live
  cmp "$file" live
done
curl -fsS --max-time 15 --resolve api.runatlas.tech:443:127.0.0.1 https://api.runatlas.tech/healthz -o health.json
PUBLISH
echo 'Frontend published'""" if options.frontend_only else """trap 'rm -f controller.env agent.env ca.key control.key agent.key' EXIT
bash install.sh full"""
    print(remote(f"""cd {stage}
cat part-* > payload
echo '{digest}  payload' | sha256sum -c -
openssl cms -decrypt -binary -inform DER -in payload -recip transfer.pem -inkey transfer.key -out release.tgz
tar xzf release.tgz
rm -f transfer.key payload part-* release.tgz
{install}""")[-400:])
if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--profile',default='runatlas')
    parser.add_argument('--deploy',action='store_true')
    parser.add_argument('--frontend-only',action='store_true')
    options=parser.parse_args()
    os.umask(0o077)
    env=json.loads(run('node','-e',"console.log(JSON.stringify(require('dotenv').parse(require('fs').readFileSync('cloud/.env'))))",cwd=root))
    instance=env['AWS_ARM64_INSTANCE_ID']
    if not re.fullmatch('i-[a-f0-9]{17}',instance):raise ValueError('instance')
    with tempfile.TemporaryDirectory() as folder:
        working=Path(folder)
        bundle()
        if options.deploy:deploy()
