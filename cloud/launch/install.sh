#!/bin/bash
set -euo pipefail
umask 077
cd "$(dirname "$0")"
root=/opt/atlas
dir=$root/cedar/cloud
conf=$root/caddy
release=$(pwd)
test "$(uname -m)" = aarch64
test "$(id -u)" = 0
test -f "$conf/Caddyfile"
test -f site/index.html
test -f Caddyfile
docker inspect atlas-caddy --format '{{range .Mounts}}{{println .Source .Destination}}{{end}}' | grep -Fx "$conf /etc/caddy"
curl -fsS --max-time 5 http://127.0.0.1:8081/ >/dev/null
docker exec atlas-caddy caddy version
mkdir -p "$release/backup"
cp -a "$conf/Caddyfile" backup/
if [[ -d "$conf/site" ]]; then cp -a "$conf/site" backup/site; fi
if [[ ${1:-} == full ]]; then
  test -s controller.env
  test -s agent.env
  node -e "require('node:sqlite')"
  docker info --format '{{json .Runtimes}}' | grep -q runsc
  for role in control agent; do
    id "atlas-$role" >/dev/null 2>&1 || useradd -r -m -d "/var/lib/atlas-$role" -s /sbin/nologin "atlas-$role"
  done
  install -d -m 755 "$root/cedar" "$dir" "$root/cedar/local"
  if [[ -f "$dir/start.js" ]]; then
    node -e 'const d=new(require("node:sqlite").DatabaseSync)(process.argv[1]);d.exec("VACUUM INTO "+String.fromCharCode(39)+"backup/cloud.sqlite"+String.fromCharCode(39))' "$dir/private/cloud.sqlite"
    tar --exclude=node_modules --exclude=private -czf backup/previous.tgz -C "$root" cedar
  fi
  cp -R cedar/. "$root/cedar/"
  chmod 755 "$root" "$root/cedar" "$dir" "$root/cedar/local"
  chmod 755 "$root/cedar/local/templates"
  chmod 644 "$root/cedar"/package*.json "$root/cedar"/local/*.js "$root/cedar"/local/*.py "$root/cedar"/local/templates/*.yml "$dir"/*.js "$dir"/package*.json
  (
    umask 022
    cd "$root/cedar"
    npm ci --ignore-scripts --omit=dev --no-audit --no-fund
    cd cloud
    npm ci --ignore-scripts --omit=dev --no-audit --no-fund
  )
  install -d -o atlas-control -g atlas-control -m 700 "$dir/private" /var/lib/atlas-control/.docker
  install -o atlas-control -g atlas-control -m 600 controller.env "$dir/.env"
  install -o atlas-agent -g atlas-agent -m 600 agent.env "$dir/.env.agent"
  ip=$(sed -n 's/^ATLAS_CONTROL_IP=//p' controller.env)
  instance=$(sed -n 's/^AWS_ARM64_INSTANCE_ID=//p' controller.env)
  [[ "$ip" =~ ^[0-9.]+$ && "$instance" =~ ^i-[0-9a-f]{17}$ ]]
  ip -o addr show | grep -F "inet $ip/"
  openssl req -new -x509 -nodes -newkey rsa:3072 -keyout ca.key -out ca.pem -days 365 -subj /CN=AtlasHostCA -addext 'basicConstraints=critical,CA:TRUE' 2>/dev/null
  install -m 644 ca.pem "$dir/ca.pem"
  for role in control agent; do
    cn=atlas-control
    if [[ $role == agent ]]; then cn="aws-arm64~$instance"; fi
    openssl req -new -nodes -newkey rsa:2048 -keyout "$role.key" -out "$role.csr" -subj "/CN=$cn" 2>/dev/null
    printf 'subjectAltName=IP:%s\nextendedKeyUsage=serverAuth,clientAuth\n' "$ip" > tls.ext
    openssl x509 -req -in "$role.csr" -CA ca.pem -CAkey ca.key -CAcreateserial -out "$role.pem" -days 180 -extfile tls.ext
    for suffix in pem key; do
      install -o "atlas-$role" -g "atlas-$role" -m 600 "$role.$suffix" "$dir/$role.$suffix"
    done
    install -m 644 "atlas-$role.service" /etc/systemd/system/
  done
  runuser -u atlas-control -- node "$dir/cli.js" doctor
  runuser -u atlas-control -- node "$dir/cli.js" inventory
  systemctl daemon-reload
  systemctl enable atlas-control atlas-agent
  systemctl restart atlas-control atlas-agent
  curl --retry 10 --retry-all-errors --retry-delay 2 -fsS http://127.0.0.1:5001/healthz
  for i in {1..20}; do
    if node -e 'const db=new(require("node:sqlite").DatabaseSync)(process.argv[1],{readOnly:true}); process.exit(db.prepare("SELECT 1 FROM nodes WHERE seen>?").get(Date.now()-30000)?0:1)' "$dir/private/cloud.sqlite"; then break; fi
    if [[ $i == 20 ]]; then echo 'Agent not connected'; exit 1; fi
    sleep 3
  done
fi
mkdir -p "$conf/site.new"
cp -R site/. "$conf/site.new/"
chmod -R a+rX "$conf/site.new"
install -m 644 Caddyfile "$conf/Caddyfile.next"
docker exec atlas-caddy caddy validate --adapter caddyfile --config /etc/caddy/Caddyfile.next
rollback(){
  cp -a backup/Caddyfile "$conf/Caddyfile"
  if [[ -d backup/site ]]; then cp -R backup/site/. "$conf/site/"; fi
  docker restart atlas-caddy
}
trap rollback ERR
mkdir -p "$conf/site"
chmod 755 "$conf/site"
cp -R "$conf/site.new/." "$conf/site/"
chmod -R a+rX "$conf/site"
mv "$conf/Caddyfile.next" "$conf/Caddyfile"
docker restart atlas-caddy
curl --retry 12 --retry-all-errors --retry-delay 2 -fsS --resolve jeganath.runatlas.tech:443:127.0.0.1 https://jeganath.runatlas.tech/ >/dev/null
curl --retry 15 --retry-all-errors --retry-delay 3 -fsS --resolve runatlas.tech:443:127.0.0.1 https://runatlas.tech/ | grep -q RunAtlas
trap - ERR
echo "RunAtlas ready. Backup in $release/backup"
