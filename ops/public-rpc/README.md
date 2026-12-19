# Dedicated Hegemon wallet RPC

The extension ships with an existing [public node](https://static.176.218.29.2.clients.your-server.de/). No additional server is needed to use it. This optional recipe is for a separate deployment. It does not describe the current operator’s proxy or rate limits.

Use a **new, empty, dedicated Ubuntu 24.04 x86-64 server** with a public IPv4 address, normal SSH on port 22 and outbound HTTPS and P2P access. Keep the prover, archive publisher and all wallet material off this host. This directory contains a deployment recipe. A successful local test does not establish a live endpoint.

The node uses the [v0.12.0 release](https://github.com/Pauli-Group/Hegemon/releases/tag/v0.12.0) with its pinned Linux binary, manifest and pins. The installer checks SHA-256 and the release selection before starting. The release reports incomplete production qualification. Mining and bootstrap authoring are disabled. The two bootstrap peers are the defaults named by [the pinned node](https://github.com/Pauli-Group/Hegemon/blob/539c6c30def0f287e53eba093bc313dddbd3da48/node/src/native/mod.rs). Check current operator guidance if they refuse connections.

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
- Only JSON POST to the root, with no browser origin or a Chromium extension origin, is accepted. Origin filtering prevents ambient website access. It provides no authentication. Requests are capped at 256 KiB, read batches at three calls, timestamps at one height and action data at one chunk per call. The only allowed write is one standalone ordinary-format private-spend envelope. Native validation decides whether it is admissible.
- Read methods are the six [header and action methods](../../docs/verification.md) plus `rpc_methods`, `hegemon_nodeConfig` and `hegemon_privateSpendParameters`. Limits are 2,400 method calls and three submissions per IP per minute. The node adds global backstops of 6,000 calls and 12 submissions per minute with one submission verification at a time. Check resource use and transfer charges before scaling up.
