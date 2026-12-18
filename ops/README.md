# Publishing SMZL mainnet checkpoints

The [public archive](https://hegemon-proofs.effortlesshornbill4.chatgpt.site/) serves the verified block 502 checkpoint even with no updater. It exposes no node methods. It accepts no uploads until its operator registers an Ed25519 public key in the Sites environment. A browser never relies on that key to verify a proof.

## Source and access

Run on a read-only replica when possible. The relay's ordinary backup includes the fold files but can omit the native header. The publisher also needs the 724-byte SCALE header for the checkpoint. Either replicate the observer's SQLite `headers.db` with a consistent SQLite backup, or place a single `tip.scale` inside each mirrored checkpoint directory and omit the database argument. An alternative is a separate, low-privilege publisher on the proving host with read access only to the outbox and observer cache. Keep the observer RPC bound to loopback in either case.

The service runs as `hegemon-publisher` and needs only read access to the store, matching public headers and its own systemd credential. It needs outbound HTTPS to the archive and `hegemonprotocol.com`. No inbound service, node authentication, wallet key, prover job directory or SSH listener is involved. Keep the upload signing key off the public host and out of Git.

## Install

1. Install Node.js 24 and unpack the separate publisher archive in `/opt/hegemon-light-client`. A checkout with `npm run build` also works. No production npm dependencies are required at runtime. Use an unprivileged system account named `hegemon-publisher` and keep the installed code root-owned.
2. Adjust the two input paths in the unit for the replica. Confirm that this account can read `CURRENT`, its referenced immutable directory and the observer snapshot. Test without any network request or signing key.

```sh
cd /opt/hegemon-light-client
sudo -u hegemon-publisher node scripts/publish.mjs check /srv/hegemon-mirror/store /srv/hegemon-mirror/headers.db
```

3. Create a dedicated key once on the publisher machine. As root, run the commands below. The last command prints only the public SPKI value. Configure it as `PUBLISH_PUBLIC_KEY` in the Sites runtime for the proof archive. To revoke publishing, remove that variable. Never transfer the PEM file to Sites.

```sh
install -d -m 0700 /etc/hegemon-proof-publisher
key=/etc/hegemon-proof-publisher/publisher.pem
umask 077
test -e "$key" || openssl genpkey -algorithm Ed25519 -out "$key"
openssl pkey -in "$key" -pubout -outform DER | openssl base64 -A
```

4. Install the units, check the first run and enable the five-minute timer. Compare [the public manifest](https://hegemon-proofs.effortlesshornbill4.chatgpt.site/v1/latest.json) with the verified height and digest in the log. For a new upload, download the digest-named bundle as a separate check. An identical checkpoint is skipped.

```sh
install -m 0644 ops/hegemon-proof-publisher.service ops/hegemon-proof-publisher.timer /etc/systemd/system/
systemctl daemon-reload
systemctl start hegemon-proof-publisher.service
journalctl -u hegemon-proof-publisher.service -n 20
systemctl enable --now hegemon-proof-publisher.timer
```

## Protocol and recovery

The updater reads the relay's `CURRENT` pointer once, validates the directory and manifest and checks the original fold receipt, state and journal hashes. It constructs the same bounded checkpoint the Chromium client verifies and runs the release Wasm verifier before signing. Before uploading a changed checkpoint it checks the pinned public explorer and verifies the proved hash at that height. The only outgoing body is the binary checkpoint. It contains no credentials, logs, file paths, RPC responses or wallet material.

The uploader signs the exact bytes and sends a base64 Ed25519 signature in `X-Hegemon-Signature` with a single HTTPS PUT to `/v1/publish`. The storage service authenticates the publisher, checks the frame and requires greater cumulative work. It stores immutable content by SHA-256, then conditionally advances the current pointer. The archive only retains checkpoints it actually receives. The timer samples the newest one, so the private replica remains responsible for complete archival history. The public site can take 30 seconds to reflect a change.

An invalid receipt, stale explorer, missing header, wrong branch, failed upload or racing publisher leaves the previous public pointer intact. Inspect the journal and rerun the service after the source recovers. Disable the timer with `systemctl disable --now hegemon-proof-publisher.timer`. Removing the publisher or its key leaves previously published downloads available.
