#!/bin/bash
set -euo pipefail

# Apply a separate nftables table atomically. Existing Docker rules still apply.
# Keep this table installed until all RunAtlas egress networks are removed.
state=/run/atlas-egress
install -d -o root -g root -m 755 "$state"
rm -f "$state/ready"

uplink=$(ip -4 route show default | awk '{for (i=1;i<NF;i++) if ($i=="dev") print $(i+1)}' | sort -u)
[[ "$uplink" =~ ^[a-zA-Z0-9_.-]{1,15}$ && "$uplink" != raeg* ]]
rules=$(mktemp)
trap 'rm -f "$rules"' EXIT

if nft list table inet atlas_egress >/dev/null 2>&1; then
  echo 'delete table inet atlas_egress' > "$rules"
fi

cat >> "$rules" <<RULES
table inet atlas_egress {
  set nonpublic_ipv4 {
    type ipv4_addr
    flags interval
    elements = { 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8,
      169.254.0.0/16, 172.16.0.0/12, 192.0.0.0/24, 192.0.2.0/24, 192.88.99.0/24,
      192.168.0.0/16, 198.18.0.0/15, 198.51.100.0/24, 203.0.113.0/24, 224.0.0.0/3 }
  }

  chain protect_host {
    type filter hook input priority -10; policy accept;
    iifname "raeg*" ct direction reply ct state established accept
    iifname "raeg*" counter drop
  }

  chain forward_egress {
    type filter hook forward priority -10; policy accept;
    iifname "raeg*" oifname != "$uplink" counter drop
    iifname "raeg*" ip daddr @nonpublic_ipv4 counter drop
    iifname "raeg*" meta nfproto != ipv4 counter drop
    iifname "raeg*" ct state established accept
    iifname "raeg*" ip daddr { 1.1.1.1, 8.8.8.8 } udp dport 53 limit rate 100/second accept
    iifname "raeg*" ip daddr { 1.1.1.1, 8.8.8.8 } tcp dport 53 limit rate 25/second accept
    iifname "raeg*" tcp dport { 443, 1433, 3306, 5432, 6379, 6380, 6432, 6543, 25060, 27017 } ct state new limit rate 25/second burst 50 packets accept
    iifname "raeg*" counter drop
    oifname "raeg*" ct direction reply ct state { established, related } accept
    oifname "raeg*" counter drop
  }
}
RULES

nft -c -f "$rules"
nft -f "$rules"
# gVisor's loopback is separate from Docker's embedded DNS listener.
printf 'nameserver 1.1.1.1\nnameserver 8.8.8.8\noptions timeout:2 attempts:2\n' > "$state/resolv.conf.next"
chmod 644 "$state/resolv.conf.next"
mv "$state/resolv.conf.next" "$state/resolv.conf"
printf 'v1\n' > "$state/ready.next"
chmod 644 "$state/ready.next"
mv "$state/ready.next" "$state/ready"
