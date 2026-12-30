#!/bin/bash
# Install the read-only projection alongside a local RPC. TLS routing is
# separate so the server can finish its initial indexing before going live.
set -euo pipefail
cd "$(dirname "$0")/../.."
[[ $EUID == 0 && ( $1 == mainnet || $1 == testnet ) ]]
root=/opt/hegemon-compact
for file in package.json extension/rpc.js ops/lib/{rpc,chain,wallet-ranges,verifier}.js \
  ops/public-rpc/{index,index-cache,compact}.mjs ops/testnet/source.mjs dist/scanner/verifier.wasm; do
  install -D -m644 "$file" "$root/$file"
done
install -D -m755 wallet-reference/target/release/thin-index "$root/wallet-reference/target/release/thin-index"
install -m644 ops/public-rpc/hegemon-compact.service /etc/systemd/system/
printf 'COMPACT_NETWORK=%s\n' "$1" >/etc/default/hegemon-compact
systemctl daemon-reload
systemctl enable hegemon-compact.service
systemctl restart hegemon-compact.service
systemctl is-active hegemon-compact.service
