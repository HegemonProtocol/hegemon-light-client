#!/bin/bash
# Existing public RPC host only. This does not install or change the node,
# the submission gateway, firewall, TLS, or any proof service.
set -euo pipefail
cd "$(dirname "$0")"
[[ $EUID == 0 ]] || { echo 'Run on the public RPC host as root.' >&2; exit 2; }
/usr/bin/node --input-type=module -e 'import {statfs} from "node:fs/promises"; if (!statfs || !globalThis.fetch || !AbortSignal.any) throw Error("Use Node.js 18.17+");'
root=/opt/hegemon-wallet-cache
install -d -m755 "$root" "$root/extension" "$root/ops" "$root/ops/public-rpc"
install -m644 ../../extension/rpc.js "$root/extension/"
install -d -m755 "$root/ops/lib"
install -m644 ../lib/{rpc,chain,wallet-ranges}.js "$root/ops/lib/"
install -m644 ranges.mjs "$root/ops/public-rpc/"
printf '%s\n' '{"type":"module"}' > "$root/package.json"
chmod 644 "$root/package.json"
install -m644 hegemon-wallet-cache.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable hegemon-wallet-cache.service
systemctl restart hegemon-wallet-cache.service
systemctl is-active hegemon-wallet-cache.service
