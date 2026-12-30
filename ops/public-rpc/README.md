# Dedicated Hegemon wallet RPC

The extension ships with an existing [public node](https://static.176.218.29.2.clients.your-server.de/). No additional server is needed to use it. This optional recipe is for a separate deployment. It does not describe the current operator’s proxy or rate limits.

Use a **new, empty, dedicated Ubuntu 24.04 x86-64 server** with a public IPv4 address, normal SSH on port 22 and outbound HTTPS and P2P access. Keep the prover, archive publisher and all wallet material off this host. This directory contains a deployment recipe. A successful local test does not establish a live endpoint.

This deployment recipe uses the [v0.12.3 release](https://github.com/HegemonProtocol/Hegemon/releases/tag/v0.12.3) with its pinned Linux binary, manifest and pins. The installer checks SHA-256 and the release selection before starting. The gateway checks the explorer’s reported release separately. Verify the local node version with `system_version` on its loopback RPC. Production qualification remains incomplete. Mining and bootstrap authoring are disabled. The two bootstrap peers are the defaults named by [the pinned node](https://github.com/HegemonProtocol/Hegemon/blob/da3923ead3a1496654495909ddb0b590c12aa4e3/node/src/native/mod.rs). Check current operator guidance if they refuse connections.

## Optional Thin scanner

The [Thin experiment](../../docs/thin-client.md) runs as a separate loopback service. It accepts sensitive address decryption keys. The public gateway, installer and range cache do not enable the scanner. Keep it isolated from any prover and use disposable test wallets.

## Deployment

From the light-client repository, use Node.js 24 and tar. These local checks make no Hetzner changes.

```sh
bash ops/public-rpc/install.sh --verify-release
node ops/public-rpc/provision.mjs --cloud-init > /tmp/hegemon-rpc-init.sh
bash -n /tmp/hegemon-rpc-init.sh
```

To provision through the Hetzner Cloud API, supply `HCLOUD_TOKEN` via a secret manager and choose the numeric ID of an existing project SSH key you control. The plan checks the server type, project, key and monthly gross compute and IPv4 prices. The explicit create command **starts billing** for a CX33 in Falkenstein. Review the plan and applicable transfer charges. No project token is copied to the server. Do not repeat a timed-out create request without checking the project.

```sh
node ops/public-rpc/provision.mjs --plan SSH_KEY_ID
node ops/public-rpc/provision.mjs --create SSH_KEY_ID
```

For an existing **empty** server, run the generated cloud-init script as root on that host once. It installs packages, enables UFW, sets up nginx and systemd, enables time sync and requests a renewable short-lived Let's Encrypt IP certificate via Certbot. This accepts the CA subscriber agreement. Monitor the snap renewal timer and certificate expiry. The only inbound ports needed are 22 for SSH, 80 for ACME validation and 443 for HTTPS. Restrict SSH to administrator networks using a cloud firewall when available. Leave native RPC and the internal proxy private.

## Commissioning

Wait for cloud-init and chain sync. On the server check `cloud-init status --long`, `journalctl -u hegemon-rpc-node -u hegemon-rpc-gateway`, `ss -lnt` and `snap services certbot`. The gateway service checks the release identity, RPC policy, freshness, block body availability and agreement with the live explorer before binding. It retries startup every 30 seconds during catch-up. An unavailable explorer prevents startup. This is a startup check, so repeat the following read-only test from an independent machine before advertising the endpoint and periodically afterwards.

```sh
node ops/public-rpc/check.mjs https://PUBLIC_IPV4/
```

Use that exact URL in **Wallet → Balance & send** only after the check returns the matching height and hash. A gateway failure, genesis, stale head or missing body is a failed deployment check. Never redirect this endpoint to the prover. To withdraw public service, stop and disable `hegemon-rpc-gateway.service` and remove ingress to 443. Stopping the service leaves the server billable.

## Public limits

- Native `public-submit` binds to IPv4 loopback on 9944. The allowlist gateway binds to loopback on 19944. nginx terminates TLS, overwrites the client IP header, disables access logging and never retries upstream submissions. The operator can still observe IP, timing and any submitted public action.
- The JSON-RPC gateway accepts POST to the root, with no browser origin or a Chromium extension origin. Origin filtering prevents ambient website access. It provides no authentication. Requests are capped at 256 KiB, read batches at three calls, timestamps at one height and action data at one chunk per call. The only allowed write is one standalone ordinary-format private-spend envelope. Native validation decides whether it is admissible.
- Read methods are the six [header and action methods](../lib/rpc.js) plus `rpc_methods`, `hegemon_nodeConfig` and `hegemon_privateSpendParameters`. Limits are 2,400 method calls and three submissions per IP per minute. The node adds global backstops of 6,000 calls and 12 submissions per minute with one submission verification at a time. Check resource use and transfer charges before scaling up.

## Binary wallet cache

The public hostname serves a separate read-only range service for bulk clients. The thin wallet uses the hosted scanner and never requests these ranges. The service binds to `127.0.0.1:19945` and reads the local public-submit listener on port 9944. No wallet state or addresses are needed. A single background loop follows the chain regardless of demand. It checks the network and the saved block hash, rewinds in 32-block steps on a fork, checks parent links and rechecks the last hash before advancing the on-disk cursor. Each block and cursor update uses an atomic rename. Restarting rechecks the saved tip before serving. An HTTP request only reads the published prefix from disk.

The initial fill reads up to 32 blocks per pass with 100 ms pacing per block and a short break between passes. After catching up, the service polls every ten seconds. The files live under `/var/lib/hegemon-wallet-cache`. Allow for one file per block and monitor free space and inodes as history grows. New writes pause below 2 GiB free. Public API traffic, cache fill and other local reads share the native RPC budget.

### Add to an existing dedicated public RPC host

The fresh-server recipe already installs the cache. For an existing Linux host with systemd and Node.js 18.17 or newer at `/usr/bin/node`, run only the following command from the checkout as root.

```sh
bash ops/public-rpc/install-cache.sh
```

For another local RPC port set `RPC_PORT` in `/etc/default/hegemon-wallet-cache`. Keep the upstream on IPv4 loopback. The service unit denies remote network access. Install `wallet-limits.nginx` once in the nginx HTTP context and `wallet-sync.nginx` inside the public hostname's TLS server. The example in `site.nginx` uses includes. Preserve existing TLS, root JSON-RPC and submission policy. Check `nginx -t` before a graceful reload. Disable access logs for this location to avoid retaining scan histories.

Check `journalctl -u hegemon-wallet-cache` and compare its published height with the node. Request the first header page with `curl -fSs https://HOST/wallet-sync/v1/headers/1/1 -o header.bin`. It should contain 548 bytes beginning with HGH1. Confirm the root still answers JSON-RPC and the two local listeners are closed to external access. To roll back, remove the location and limits includes, validate and reload nginx, then stop and disable only `hegemon-wallet-cache`. Clients automatically fall back to ordinary reads.

### Range protocol v1

- Use GET `/wallet-sync/v1/headers/{start}/{count}` or `/wallet-sync/v1/actions/{start}/{count}`. Start is a positive height. Count is 1 to 256. There are no parameters for an address, transaction, URL or arbitrary method. The nginx route limits request rate, concurrency and request size.
- A successful response has type `application/octet-stream`. The 12-byte prefix carries four ASCII magic bytes (HGH1 or HGA1), a u32 first height and a u32 actual count. All integers are unsigned little endian. Heights are consecutive. A response can be shorter than requested when reaching the published cursor or 4 MiB. Continue from the next height. A missing range returns 404.
- Each 536-byte header record contains the block hash, timestamp in milliseconds and two gross issued amounts as u64 values, then action count, message count, target bits and mining version as u32 values. The remaining fixed-width fields follow [headerFields](../lib/wallet-ranges.js). The height and header history length are implicit. Range consumers must check the full state-root preimage against the RPC view and verify every reconstructed header.
- Each action record carries a 32-byte block hash, 48-byte body digest, u32 length and canonical SCALE body. A length of zero directs the consumer to the existing hash-addressed 1 MiB chunk API for oversized blocks. Hashes must match verified headers. Consumers must enforce body, ID, count and ordered root checks before scanning.
- Cache entries are untrusted. Clients read the current tip directly from RPC, reject invalid frames, and stop on a branch mismatch. After a fork, allow the writer to catch up before rescanning. An unavailable cache or unsupported node leaves the original RPC path available. A server can still withhold data or hide a stronger chain.

### Hosted scanner

The [pool service](hegemon-scan-pool.service) uses `/opt/hegemon-scan-pool` as its working directory. Keep the repository layout for `package.json`, `ops/public-rpc/{scanner,thin,index,index-cache,scan-pool,scan-keys,gateway}.mjs`, `extension/rpc.js`, `ops/lib/{rpc,chain,verifier,thin,scanner-pins,scan-crypto}.js`, `dist/scanner/verifier.wasm` and the executable `wallet-reference/target/release/thin-index`. Build the WASM and native binary from the same branch. The native executable must support the optional starting height. The scanner needs Node.js 22 or later. Install the JavaScript dependencies with `npm ci --ignore-scripts` in the deployment directory. The Compact-only browser ZIP omits the scanner modules.

The service exposes only the scan route on IPv4 loopback port 8797. Its follower paces block downloads from port 9944. The root JSON-RPC route remains on the node. Use a dedicated exact HTTPS location for `/wallet-sync/v1/thin`, with body logging, caching, disk buffering, proxy retries and credentials disabled. Limit body size to 6,192 bytes and use per-IP request and connection limits. Keep the cache route unchanged. Wait for the height and hash to match the upstream node before switching traffic. The [capacity report](../../docs/scanner-capacity.md) describes the test setup and limits.

### Optional persistent public indexes

Compact and Thin keep their public indexes in memory by default. To reuse the last verified prefix after a restart, deploy the matching JavaScript, verifier and native worker. Stop the service before replacing these files. For each service, use a dedicated, empty private directory and a distinct local key. Keep them outside the web root. Never reuse a scanner seed or wallet key.

For a systemd deployment, choose one of `hegemon-compact`, `hegemon-scan-pool` or `hegemon-testnet-scan`. As root in the checkout, provision the key once. The command refuses to overwrite an existing key.

```sh
unit=hegemon-compact
install -d -m 0700 /etc/hegemon-index
node -e 'require("node:fs").writeFileSync(process.argv[1], require("node:crypto").randomBytes(48), { flag: "wx", mode: 0o600 })' "/etc/hegemon-index/$unit.key"
install -D -m 0644 ops/public-rpc/persistent-index.conf "/etc/systemd/system/$unit.service.d/persistent-index.conf"
systemctl daemon-reload
systemctl restart "$unit.service"
```

The [drop-in](persistent-index.conf) grants that service a writable cache under `/var/cache` and a read-only credential. For direct starts set both `HGN_INDEX_DIR` (absolute directory owned by the service, mode 0700) and `HGN_INDEX_KEY` (absolute path outside the cache to a private 48-byte random file, mode 0400 or 0600). Incorrect configuration fails at startup. Run one writer per directory. To roll back, remove just this drop-in, reload systemd and restart the service, or unset both variables. For an intentional full rebuild start with a fresh directory.

The follower persists Compact wire records or Thin public outputs, spends, pending rewards and changed tree nodes. Every 64 blocks and at catch-up it syncs and atomically replaces the current page. A crash can leave an ignored temporary file. Scan requests, replies, recipient filters and wallet secrets never enter the pages. HMAC-SHA384 binds the page to its predecessor, service, format, network, rules, worker and verifier. Protect the local key and executable files. Someone who controls both the cache and key could replace the saved history. This local mechanism adds no proof for remote wallets.

After restart the service authenticates consecutive pages, checks their final tip against the co-located node, processes the missing suffix through the normal verifier and checks the tip again before serving. A missing or damaged page ends the reusable prefix. A fork at the saved tip triggers a rebuild. Check the reported height and hash before directing traffic to the service. Monitor disk space and warnings. Each service stores its own copy of the public index. A write failure or a page exceeding 16 MiB leaves the index available in memory and may require replay from the last saved prefix on the next restart.

### Scanner credentials

The dedicated mainnet RPC and testnet scanner each need a different ML-KEM-1024 identity. Run these commands as root in the deployment directory on **each scanner host**. The command uses the OS random generator to create a root-only 64-byte seed. It refuses to overwrite an existing file. Keep the directory outside the web root, source checkout, release directories and deployment archives.

```sh
install -d -m 0700 /etc/hegemon-scanner
node ops/public-rpc/scan-keys.mjs init /etc/hegemon-scanner/mlkem1024.seed
```

To redisplay the public pin and SHA-256 fingerprint, substitute `public` for `init`. The command writes only the base64 public key to stdout and its fingerprint to stderr. Verify the fingerprint out of band over an authenticated administrative connection. Update [scanner-pins.js](../lib/scanner-pins.js) for the operator checks. Clients that still use Thin need a matching pin for the exact network and destination. Compact does not use scanner keys. Never trust a key fetched from the scanner API.

The systemd units use `LoadCredential=scan-kem:/etc/hegemon-scanner/mlkem1024.seed`. The service reads the per-unit credential at startup. It fails to start without the expected 64 bytes. Never put the seed in an environment variable, command argument, browser, log or repository. Preserve it across redeployments. Protect any backup as carefully as the original. A copy could expose previously captured scan requests.

During rollout, start a second process with the new code on an unused loopback port. Check that its GET returns the expected `keyId`, schema `hegemon.smzl.thin.v2` and the same height and hash as the local RPC. Test an encrypted request with a disposable wallet and check that a plain JSON POST is rejected. Make the matching wallet build available, then switch the exact proxy route after `nginx -t` passes. Keep TLS, disable proxy retries and run the checks again through the public hostname. Check that the upstream RPC still answers. No changes to the prover, node consensus or mining settings are needed.

For planned rotation, generate a fresh seed at a new protected path. Verify the public key and release the new pin in a coordinated wallet update. Each build trusts one key per network and URL. Old clients will stop scanning at the public status check. If the old identity may be compromised, stop serving it immediately and investigate previously disclosed wallet keys. A pin change does not erase earlier disclosures.

## Compact wallet ranges

The [Compact service](compact.mjs) reads the local public node on port 9944 and listens on IPv4 loopback port 19946. It has no scanner credentials and accepts no private wallet requests. It keeps a public projection in memory, verifies action bodies against the co-located chain, and withdraws pages during rebuilds and reorgs. On mainnet it also checks the release headers. The wallet still trusts the server's history. The extension never sends its key to recover from a missing range.

Build the wallet and the network-specific index in a clean staging directory. For mainnet, run the following from the repository root.

```sh
npm ci --ignore-scripts
npm run build
cargo build --locked --release --manifest-path wallet-reference/Cargo.toml --bin thin-index
```

For testnet, append `--features testnet` to the Cargo command. Use separate staging directories for the two builds. Package the files listed in [install-compact.sh](install-compact.sh) including the installer, preserving their paths. On the matching host with Node.js 22 and systemd, run the following with the correct network argument.

```sh
sudo bash ops/public-rpc/install-compact.sh mainnet
sudo journalctl -u hegemon-compact -n 10
curl -fsS http://127.0.0.1:19946/wallet-sync/v1/compact/1/1 -o /dev/null
```

Wait for the journal to show the current node height. The local request returns HTTP 503 until the index is ready. Include [compact.nginx](compact.nginx) on the mainnet wallet TLS virtual host alongside the existing range location and rate limit zones. On testnet use the [testnet location](../testnet/compact.nginx), which inherits its host's limits. Check `nginx -t` before reloading. The more specific Compact location leaves the existing Thin, header, action and submission routes in place. To roll back, remove the new include, validate and reload nginx, then stop the Compact unit.

### Wire format

`GET /wallet-sync/v1/compact/{start}/{count}` returns at most 256 consecutive records or 4 MiB per response, whichever comes first. Start at height 1 after the pinned genesis. The response uses `application/octet-stream`. There is no address, key, filter, query string or request body.

| Byte offset | Field |
| --- | --- |
| 0 | Four ASCII bytes `HGC1` |
| 4 | Genesis hash, 32 bytes |
| 36 | Hash at start minus one, 32 bytes |
| 68 | First height as little-endian u32 |
| 72 | Returned block count as little-endian u32 |
| 76 | Consecutive SCALE [block records](../../src/compact_wire.rs) |

Blocks contain a hash, public reward openings and commitments, and ordered transfers with action IDs, nullifiers, commitments and ciphertexts. They omit transaction proofs and full headers. The wallet computes paths locally and downloads the next page at the first unconsumed height. A server can omit or fabricate records without contradicting a supplied tip. No checkpoint authenticates this projection.
