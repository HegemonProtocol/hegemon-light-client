# Hegemon Wallet and the hosted scanner

The extension uses Compact scanning. This document describes the legacy server and wallet integration as of [v0.13.1](https://github.com/HegemonProtocol/hegemon-light-client/tree/aa9a5dd36036800b56cfa8c30f7048df1c3c6a53).

Thin delegates note discovery and chain history to a trusted server. You keep custody and generate each payment proof in Chromium. **Anyone who receives your primary address decryption key can read past and future incoming notes and change for that address.** Changing your scanner, changing your passphrase or deleting the server cannot revoke a copy. Try this mode with a separate disposable wallet and browser profile.

The trust model resembles a self-custodial wallet using a remote RPC for balances and broadcast. There is an extra privacy cost here. Hegemon normally hides incoming transfers from an RPC operator. A Thin scanner can associate your IP, recipient, incoming values, timing and change. It may infer outgoing activity by correlating that information with submissions. The TLS proxy can see the IP, timing, endpoint and response length. It sees ciphertext for the scan body and reply. Treat anyone with access to the scanner process or its private credential as a recipient of the key.

## Pinned scanner encryption

Starting with 0.11.0, each network and exact destination has its own [built-in public key](../ops/lib/scanner-pins.js). The extension accepts no key from the HTTP server, browser settings or wallet backup. A status response exposes only the SHA-256 fingerprint of the raw 1,568-byte public key. The wallet checks the fingerprint and schema before asking the local worker for a scan key. The fingerprint is a compatibility check. The installed key determines who can open the encrypted request.

[The transport](../ops/lib/scan-crypto.js) uses HPKE base mode from `@hpke/core` with the `@hpke/ml-kem` ML-KEM-1024 extension, HKDF-SHA-512 and AES-256-GCM. ML-KEM-1024 is the highest strength parameter set in FIPS 203. The HPKE mapping for ML-KEM is a draft. Both ends use the same locked implementation. This is application encryption over HTTPS. Keep TLS certificate verification enabled.

- The wire schema is `hegemon.smzl.thin.v2`. The URL is unchanged to preserve existing approvals. Pre-0.11 clients reject the new schema on GET. The server rejects plaintext POSTs. The wallet has no fallback to an older protocol.
- Every request has a fresh HPKE encapsulation. The HPKE info string includes the protocol version, direction and genesis hash. The binary POST is exactly 6,192 bytes, comprising a 1,568-byte encapsulation, 4,608 bytes of encrypted space-padded JSON and a 16-byte tag.
- The scanner seals the JSON reply using a separate AES-256-GCM key from the HPKE exporter, a fresh 12-byte random IV and the same context as associated data. The IV precedes the ciphertext and tag. A reply for a different scan fails authentication. The encrypted reply is capped at 12 MiB. Scanning is read-only. An observer able to replay a valid encrypted request at the same tip might cause repeated work.
- This does not make the operator blind. The scanner must decrypt the wallet key to find notes. There is no application-level forward secrecy for a recorded scan envelope if the scanner's static private key is later exposed. Keep request and response bodies out of logs. A compromised scanner can retain wallet keys it has already received. Changing pins cannot revoke those copies.

See [scanner provisioning and rotation](../ops/public-rpc/README.md#scanner-credentials) for the deployment procedure.

## Why the server returns candidates

An unspent note already has a deterministically computable nullifier. Spending publishes that nullifier. A node can check whether a specific nullifier has appeared. To connect an ordinary note to a nullifier, the v0.12 wallet uses secret spending-key material, the note's position and its `rho`.

- [SpendKey](https://github.com/Pauli-Group/Hegemon/blob/539c6c30def0f287e53eba093bc313dddbd3da48/wallet/src/keys.rs#L126-L155) derives the secret field elements and a separate public authorization digest.
- [The wallet](https://github.com/Pauli-Group/Hegemon/blob/539c6c30def0f287e53eba093bc313dddbd3da48/wallet/src/private_spend.rs#L200-L230) selects the secret input for ordinary notes. Other note types have different rules.
- [The circuit helper](https://github.com/Pauli-Group/Hegemon/blob/539c6c30def0f287e53eba093bc313dddbd3da48/circuits/transaction/src/private_spend/helpers.rs#L94-L103) computes the real nullifier.

The public authorization key and the address decryption key are insufficient for that calculation. Exporting the secret field elements would disclose spending authority. Instead the scanner returns matching outputs (including already spent ones), witness paths and the public spend history. Chromium derives the nullifiers privately and removes spent notes. No lookup reveals the wallet's future nullifiers. The normal public payment envelope discloses nullifiers when the user spends.

## Network selection

Choose the network from the wallet header before creating or unlocking a wallet. The [testnet](../ops/testnet/README.md) has its own native development manifest, RPC and scanner. It uses the same delegated scan protocol. Testnet trusts one local node for header validation and checks the canonical body commitments in the index. The loopback instructions and release verifier below describe mainnet.

## Try it on loopback

For these historical instructions, use a separate checkout of [v0.13.1](https://github.com/HegemonProtocol/hegemon-light-client/tree/aa9a5dd36036800b56cfa8c30f7048df1c3c6a53) with Thin selected. The current extension only uses Compact. The end-to-end test runs without a node or funded account.

```sh
npm ci --ignore-scripts
npm exec -- playwright-core install --no-shell chromium
npm run test:thin
```

This builds both components and runs a disposable wallet against a synthetic chain on loopback. The real WASM prover can take several minutes and substantial memory. The harness uses a native reference wallet to check the completed payment and change. It never submits to mainnet.

To run your own scanner, start a synced Hegemon v0.12 SMZL node with historical action chunks available. Run these commands from the repository root with Node.js 24 and the pinned Rust toolchain.

Generate a separate identity outside the checkout. The command refuses to overwrite an existing credential. For later builds use `public` in place of `init`.

```sh
export CREDENTIALS_DIRECTORY="$HOME/.config/hegemon-local-scanner"
install -d -m 700 "$CREDENTIALS_DIRECTORY"
node ops/public-rpc/scan-keys.mjs init "$CREDENTIALS_DIRECTORY/scan-kem"
```

In your local copy of `extension/scanner-pins.js`, add an entry to `mainnet` with the exact URL `http://127.0.0.1:8796/wallet-sync/v1/thin` and the printed base64 public key. Verify its fingerprint directly on the host. Keep local pins out of release builds. Use the same terminal for the following commands.

```sh
npm run build
cargo build --release --locked --manifest-path wallet-reference/Cargo.toml --bin thin-index
THIN_NODE=http://127.0.0.1:9944/ THIN_PORT=8796 node ops/public-rpc/thin.mjs
```

The service listens on IPv4 loopback. Check readiness from a second terminal with `curl --fail http://127.0.0.1:8796/wallet-sync/v1/thin`. A 503 during rebuild means the scanner is unavailable. A successful response shows the schema, genesis, height and hash. The root serves the restricted wallet RPC. Only a node supporting public submission can relay a payment.

1. Load `dist/chromium` in a disposable Chromium profile. Choose **Settings → Balance scanning → Thin**. Create or restore a test wallet, verify its backup, then open **Balance & send**.
2. Enter `http://127.0.0.1:8796/` as the root URL. For a scanner on a machine you administer, you can forward that loopback port through SSH. A remote service requires a trusted HTTPS origin serving both routes. Keep request bodies out of logs, traces, caches, retries, temporary files and crash dumps. Restrict access and bound request rates. This prototype is intended for a private test environment.
3. Check the exact destination in the warning, approve sharing the key and select **Scan balance**. The approval applies to this wallet, network and scanner URL, including its port. Editing the server clears an unsubmitted checkbox. Changing just the starting block keeps the same approval. The first scan defaults to the dedicated public RPC. A successful scan sets the preferred URL.
4. Review the estimated ordinary HGN balance. To pay, check the complete recipient, amount, fee and server. Enter your passphrase to start the payment. The wallet refreshes the balance with the approved server before proving. Keep the tab open while the extension builds and checks your proof. Treat acceptance and inclusion as claims by this server. Independently verify receipt before relying on it.

The profile saves the approval just before the first key disclosure, after the wallet and server checks. It survives a failed scanner response, a lock and a restart. Select the server on the scan screen and use **Forget approval** to require a new confirmation. Previously shared keys cannot be recalled. See [wallet sessions and storage](verification.md).

### Automatic balance checks

In Thin mode, opening a verified wallet, including switching back to an unlocked one, checks its saved server preference and per-network approval. The wallet reads the approval record before starting, uses only existing Chromium host permissions, and checks the record again before sharing the key. Unapproved servers require manual setup. Automatic checks use the wallet’s original creation block hint or full history. A manual starting block affects that scan and its payment refresh.

The receive screen stays available while the check runs. On success the header shows the estimated spendable amount in HGN or Test HGN. Selecting it shows the same snapshot, including its block height and reservations. Locking or switching cancels the check and clears the in-memory balance. Failed checks leave the amount unavailable and let the user retry manually.

A standard node needs a scanner service to handle the discovery route. Installing the regular gateway or binary cache alone does not start a scanner. See [deployment details](../ops/public-rpc/README.md#hosted-scanner). The existing public scanner runs separately from the prover.

## First block to scan

See [scanner capacity](scanner-capacity.md) for full-history and recent-wallet benchmark results.

Before showing a newly created address the wallet can record the latest block height and hash from the default public RPC. This optional request uses only public metadata. Uncheck the option to set up offline. Missing metadata, an old profile or a restored backup defaults to full history. If the automatic hint is above the server tip or its hash differs, Chromium uses full history. The original backup format is unchanged.

The scan screen shows **First block to scan** for every server. Use the creation block or an earlier block. The selected block is included. A manual value is a hint from you and can hide older funds if set too high. Enter 0 to check from genesis. The balance screen shows the effective start. A payment rescan uses the same start. A server without the advertised capability receives a full scan request. The operator learns the requested starting height along with the key.

The scanner uses binary search on creation heights, then attempts decryption only for outputs in the selected suffix. Rewards are indexed by creation height even when they mature later. The shared block index, membership witnesses and public nullifier history still cover the whole chain. This reduces CPU work for recent wallets. Download size still depends on all spends and on matching notes.

## Data flow and limits

1. The [follower](../ops/public-rpc/index.mjs) checks release identity, replays headers, checks action bodies and builds an in-memory [index](../wallet-reference/src/bin/thin-index.rs) of public ciphertexts, reward openings, spend IDs, nullifiers and the note tree. It obtains history from the configured loopback full node, relies on that node for execution and rebuilds on restart or fork by default. The current server can also reuse [locally authenticated public index pages](../ops/public-rpc/README.md#optional-persistent-public-indexes) after checking the saved tip against that node. No wallet registration is needed.
2. The extension checks the RPC's release and advertised tip and makes a key-free GET to `/wallet-sync/v1/thin`. An incompatible response stops the scan. A successful preflight only establishes protocol compatibility. A dishonest service can pass it.
3. With consent, the extension service worker makes a single encrypted binary POST to that same URL. The required fields are `height`, `hash`, the primary address ML-KEM secret `key` (3,168 bytes, base64 encoded) and the public reward `recipient` tag. A nonzero start adds `fromHeight`. The normal JSON-RPC channel never carries these requests. The wallet root, passphrase, backup, spending key and derived spending secrets stay on the device. The scanner does no intentional key storage or logging. JavaScript, OS buffers and intermediaries cannot guarantee erasure.
4. The scanner trial-decrypts transfer outputs and filters public rewards. It returns an encrypted response containing a base64 [SCALE snapshot](../src/thin_wire.rs) bound to the requested height and hash. Each spend contributes 160 bytes before encoding. Each mature matching note has a 32-level path. The 8 MiB binary limit fails closed. CPU cost scales with the selected transfer outputs and response size grows with every spend. Two native workers receive identical public updates from one follower. Each private request goes to one worker. Up to 64 more requests wait in memory in arrival order for at most 15 seconds. Disconnected clients leave the queue. A full queue returns HTTP 429. When the tip advances, queued requests for the previous tip return HTTP 409. Select **Scan balance** to try again.
5. The [private worker](https://github.com/HegemonProtocol/hegemon-light-client/blob/aa9a5dd36036800b56cfa8c30f7048df1c3c6a53/wallet-browser/src/thin.rs) independently decrypts and checks ownership, note commitments, path consistency, maturity and spent status. A malicious scanner can omit notes or spends, supply a false root or report a stale fork. Agreement with a server-supplied root does not authenticate history. Thin skips local header replay and verification of other people's proofs. The header STARK system is unchanged.
6. Thin supports ordinary HGN at address zero, including ordinary change and direct rewards. Solo mining child addresses, other address indices and specialized notes are outside this balance. A payment uses at most two notes. The wallet rechecks the reference before releasing a proof and records encrypted reservations in IndexedDB first. The service receives the completed public transaction through `hegemon_submitAction`. It cannot authorize another payment with the scan key.

**Pending payments are profile-local.** A separate authenticated, encrypted record retains Thin attempts across reloads. A scan reconciles each action ID and its nullifiers, reserving the inputs again if inclusion disappears. Unresolved attempts prevent further payments, even after a reload. A failed or withheld submission can leave a reservation indefinitely. The original backup omits payment reservations. Keep the original profile and independently check uncertain transactions before moving wallets, using another build or attempting to pay again.
