#!/bin/bash
# First boot of a fresh, dedicated Hetzner Ubuntu 24.04 x86-64 server.
set -euo pipefail
cd "$(dirname "$0")"
root=/opt/hegemon-public-rpc

fetch_release() {
    local dest=$1
    local base=https://github.com/HegemonProtocol/Hegemon/releases/download/v0.12.3
    for file in hegemon-node-linux-x86_64 smzl.json smzl.pins.json; do
        curl -fsSL --retry 3 --proto '=https' --proto-redir '=https' "$base/$file" -o "$dest/$file"
    done
    (
        cd "$dest"
        sha256sum --check <<'HASHES'
bc09256891fcdd0f1bdb3f3b091e333b20ec674b92b50fb8e83123fa994aa985  hegemon-node-linux-x86_64
e5981d97b0e1cbde0bdf399e68f36b0fc6ea7bcf94ba069ea95d13f5a445e788  smzl.json
2f317e1b9a0c0b0b67654868ca395ef9688ce09ab067f94ee96b222f7589c8b5  smzl.pins.json
HASHES
        mv hegemon-node-linux-x86_64 hegemon-node
        chmod 755 hegemon-node
        ./hegemon-node launch-smzl --mode release --check --network-manifest smzl.json --pins smzl.pins.json
    )
}

if [[ $# == 1 && $1 == --verify-release ]]; then
    dest=$(mktemp -d)
    echo "Verifying published release in $dest"
    fetch_release "$dest"
    exit 0
fi
if [[ $# != 1 || $1 != --install-new-server || $EUID != 0 || $(uname -m) != x86_64 ]]; then
    echo 'Use --verify-release, or --install-new-server as root on a fresh Ubuntu 24.04 x86-64 server.' >&2
    exit 2
fi
source /etc/os-release
[[ $ID == ubuntu && $VERSION_ID == 24.04 && ! -e $root && ! -e /etc/nginx ]] || {
    echo 'Refusing existing install, web server or unsupported OS.' >&2
    exit 1
}
# Avoid accidental installation on an existing Hegemon host. Do not touch
# local wallets, copy credentials or open a raw JSON-RPC listener.
if pgrep -f '[h]egemon-node' >/dev/null || [[ -d /var/lib/hegemon-rpc-node ]]; then
    echo 'Use a dedicated empty server.' >&2
    exit 1
fi
ip=$(ip -4 -o addr show scope global | awk '{split($4,a,"/");print a[1]}' | python3 -c '
import ipaddress,sys
public=[a for line in sys.stdin if (a:=ipaddress.IPv4Address(line.strip())).is_global]
if len(public)!=1: raise SystemExit("Expected one public IPv4")
print(public[0])')
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get -y install curl ca-certificates nodejs nginx snapd ufw
# This installer is for the stock SSH port only.
ss -H -lnt 'sport = :22' | grep -q .
ufw default deny incoming
ufw allow 22/tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw --force enable
timedatectl set-ntp true
install -d -m 755 "$root/extension" "$root/ops/public-rpc"
fetch_release "$root"
install -d -m755 "$root/ops/lib"
install -m 644 ../lib/rpc.js "$root/ops/lib/"
install -m 644 ../../extension/rpc.js "$root/extension/"
printf '%s\n' '{"type":"module"}' > "$root/package.json"
install -m 644 check.mjs gateway.mjs "$root/ops/public-rpc/"
install -m 644 hegemon-rpc-*.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now hegemon-rpc-node.service
bash install-cache.sh
install -m644 wallet-limits.nginx /etc/nginx/snippets/hegemon-wallet-limits.conf
install -m644 wallet-sync.nginx /etc/nginx/snippets/hegemon-wallet-sync.conf
systemctl enable hegemon-rpc-gateway.service
systemctl start --no-block hegemon-rpc-gateway.service

# Leave HTTP for ACME webroot validation only. No DNS account or domain
# delegation is required for a renewable short-lived IPv4 certificate.
cat > /etc/nginx/sites-available/default <<'HTTP'
server {
    listen 80 default_server;
    server_name _;
    access_log off;
    location ^~ /.well-known/acme-challenge/ { root /var/www/html; }
    location / { return 404; }
}
HTTP
nginx -t
systemctl enable --now nginx
systemctl reload nginx
snap wait system seed.loaded
snap install --classic certbot
install -d -m 755 /etc/letsencrypt/renewal-hooks/deploy
printf '%s\n' '#!/bin/sh' 'systemctl reload nginx' > /etc/letsencrypt/renewal-hooks/deploy/hegemon
chmod 755 /etc/letsencrypt/renewal-hooks/deploy/hegemon
/snap/bin/certbot certonly --non-interactive --agree-tos --register-unsafely-without-email \
    --webroot -w /var/www/html --preferred-profile shortlived --ip-address "$ip" --cert-name hegemon-rpc
sed "s/RPC_HOST/$ip/g" site.nginx > /etc/nginx/conf.d/hegemon.conf
nginx -t
systemctl reload nginx
echo "Check sync and TLS with node $root/ops/public-rpc/check.mjs https://$ip/"
