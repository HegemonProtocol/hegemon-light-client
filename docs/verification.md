# What the wallet verifies

The extension uses Compact for all scans on mainnet and testnet. It keeps existing encrypted payment journals and ignores old scan preferences and scanner approvals. The [standalone dashboard](../tests/dashboard/) runs only in development tests.

Compact trusts the selected RPC for chain history, the latest state and complete reporting. A full node independently checks consensus. The payment proof establishes the validity of a particular spend. It cannot establish that the server found every note.

| Operation | Chromium checks | Trust still required |
| --- | --- | --- |
| Wallet setup | Encrypts keys locally, checks the backup byte for byte and derives primary address zero. | Keep the original encrypted backup and its passphrase secure. |
| Compact discovery | Checks the network identity, page boundaries, block range and final tip. Decrypts locally, checks owned commitments and maturity, computes nullifiers and builds witness paths. | The server chooses the history. It can omit spends or notes, invent a branch or misstate the balance. It sees IP, timing and ranges. |
| Payment | Rechecks available funds and reservations, prepares the spend and verifies its own proof in the pinned WASM wallet. Rechecks the reference before allowing submission. | The RPC can withhold a payment or report misleading network state. |
| Submission | Commits the encrypted reservation before releasing the action, submits once, checks the returned action ID and records acknowledgement. | Acceptance does not establish inclusion or finality. A later scan can restore a reservation if the action disappears. |

## Manual recovery of pending inputs

**Settings → Release pending** uses the same trusted Compact RPC as the balance scan. A wrong or incomplete chain view can result in duplicate payment. The selected RPC gets ordinary scan requests only. The transaction ID and input checks stay on the device.

The encrypted journal records the reference height and hash before submission. The extra fields are authenticated with the journal. Older readers reject the extended format, so keep the updated extension in the original profile.

For a known reference R, ordinary release requires scanning through R + 13. The last eligible parent is R + 12. The wallet engine rejects the dangerous override for every known reference. Older entries without a reference allow only the explicitly confirmed dangerous override, immediately. Their original transactions may still be included.

Confirmation triggers a second check against the same node and full transaction ID. A matching transaction and nullifiers take precedence. Missing or spent inputs, inconsistent records, unresolved Enhanced payments and stale scans block release. The worker saves a release marker using a revision-checked transaction. A rollback below the last eligible block restores the hold. For a dangerous override, the rollback threshold is the height observed at confirmation. Compact recovery never creates, signs, or resubmits a payment.

## Execution boundaries

- The top-level wallet tab owns the operation lock. The Manifest V3 service worker accepts scan and payment requests only from the top-level wallet tab. There are no content scripts. The wallet and worker scripts, fonts and illustration ship in the extension.
- The background worker requests public Compact pages and network data from the selected RPC. It can retry interrupted reads. It submits a completed payment at most once. The decryption and spending keys stay on the device.
- Each successful unlock starts a private worker for that wallet in this tab. It holds an encrypted copy of the passphrase in memory under a fresh, non-exportable Web Crypto AES-GCM key. Neither the key nor the copy is written to browser storage. This is a live session. Anyone controlling the unlocked tab can view the address and request scans. Keep your device secure and use **Lock all** before stepping away.
- A scan uses that worker only for its original network and encrypted file. Each scan opens a fresh WASM instance and reads the latest payment journal. The scan interface can update a recovery marker on explicit request, but rejects proving, submission and acknowledgement commands. Each send runs in a separate worker with a fresh passphrase and one to four local threads for proving.
- Inactive wallets expire individually after five minutes. A manual scan or payment keeps its own wallet open. Automatic checks leave the idle timer unchanged. Locking all wallets, changing networks, closing the tab or reloading terminates these workers. JavaScript and browser memory cannot guarantee erasure of every temporary copy.
- A previous Thin approval cannot trigger a scan key upload. A scanner that received a key in the past may still have a copy.
- Compact reads the existing Thin and Compact reservation journal and checks earlier Enhanced working copies for unresolved payments. A missing or inconsistent journal blocks the operation. The worker opens Enhanced data read-only and never exports a replacement. Reconcile pending Enhanced payments in the [original version and profile](../README.md#upgrade-from-a-wallet-with-multiple-modes).

## Network and wallet isolation

The selected RPC and encrypted scan cache belong to one wallet and one network. A scan starts at genesis unless there is a usable cache for that RPC. An unavailable Compact service stops the scan.

The extension ships one `wallet-engine.wasm` for Compact scans and payments. Every operation gets fresh WASM memory. The worker selects mainnet or testnet and a scan or payment role before reading from the RPC. Rust accepts this selection once. The tab checks the returned genesis and role. A scan instance cannot prove or acknowledge a payment. The small `wallet.wasm` module handles offline wallet creation and backup access.

The engine embeds both manifests and genesis hashes. It checks the selected identity, manifest, spend parameters and next block height before opening the encrypted wallet. On mainnet the upstream release authority must authorize the spend. On testnet the development authority must match the pinned testnet manifest and its validity window. Both paths use the same upstream PrivateSpend prover. A failed check stops the operation. The tab and the background worker also check the public chain ID in the completed payment before submission.

Mainnet and testnet use different IndexedDB databases and retain their original encryption key derivation domains for scan caches and payment reservations. An unreadable cache triggers a fresh scan. An unreadable payment journal blocks the operation to keep reserved funds safe.

Within a network the original wallet keeps the v0.8.0 storage keys. Additional wallets get permanent numeric IDs. The selected ID is a startup preference. The private worker uses the tab’s wallet ID, checks the encrypted backup and verifies the journal revision before writing reservations. Renaming changes only the display label. Names and the selected ID are local, unencrypted metadata. The scan and submit requests omit them.

The extension refuses to import an identical encrypted backup twice, including on another network. It cannot recognize independently re-encrypted copies or wallets in other profiles. Use one copy of a wallet at a time. Each wallet must have its own offline backup. A backup contains neither the display name nor local payment reservations.

The mainnet header verifier ships separately in the server build. The testnet service follows its local validating node. A single operator controls testnet mining and can reset the testnet. See the [Compact service](../ops/public-rpc/README.md#compact-wallet-ranges) and [test provenance](../tests/README.md).

## Compact scanning on both networks

A Compact session cannot export the decryption key or accept a Thin snapshot. The private worker decrypts public outputs from the [Compact service](../ops/public-rpc/README.md#compact-wallet-ranges). It builds a note tree from commitments, inserts rewards at maturity and computes spending paths and nullifiers itself. The wallet checks the supplied genesis, parent at each page boundary, start height, page length and final block hash. None of these checks authenticates the records against a header or a STARK. The RPC can still misreport an unspent balance or cause a transaction to be rejected.

The encrypted cursor stores public commitments, pending rewards, matches and spend identifiers. It has a separate key for each wallet and network, derived with a Compact-specific context, and a fresh ChaCha20-Poly1305 nonce on each save. Switching RPCs, a corrupt cursor or a changed block hash triggers a fresh scan. A manual rescan replaces the cursor without clearing payment reservations.

## Historical verification paths

The remaining sections describe [v0.13.1](https://github.com/HegemonProtocol/hegemon-light-client/tree/aa9a5dd36036800b56cfa8c30f7048df1c3c6a53) and the standalone verifier. The current Chrome extension omits these modes and the dashboard. See the [hosted scanner documentation](thin-client.md) for the former Thin protocol.

## Mainnet Standard and Enhanced scanning

A dedicated Chromium worker runs `wallet-engine.wasm` once per operation. The module is built from the pinned upstream wallet and transaction circuit. The build stages the wallet source from the specified git commit, replaces filesystem I/O with encrypted input and output buffers and widens four tree capacity comparisons to u64 to represent 2³² leaves on a 32-bit target. The cryptographic algorithms, release authority, note logic, prover and verifier come from the pinned source. The WASI adapter supplies Web Crypto randomness and clocks, discards stderr and stdout and provides no filesystem or network. The network worker receives no credentials, keys, address, note, recipient or plaintext payment instructions.

Cross-origin isolation lets the WASI reactor share WebAssembly memory with a small, dedicated Rayon pool. Scans run on the wallet worker. Confirmed payments use up to four threads including that worker, leaving one reported logical core free when possible. The pool starts before any passphrase is sent. Its shared memory never goes to the page, network worker, service worker or storage. A thread can report failure to the tab through a separate message port. The linked memory ceiling is 3 GiB. A cold start does not allocate that maximum.

The original v20 backup stays unchanged. The worker authenticates each working copy and checks its backup salt and primary address. IndexedDB holds only the encrypted file bytes and bookkeeping for this wallet. A new byte array copies just the sealed slice before structured cloning. A cross-tab Web Lock serializes operations. A strict transaction rechecks the backup and working revision before advancing both the journal and revision. Missing, corrupt or mismatched state fails closed. These checks cannot detect a rollback of the entire profile or protect against a compromised browser. Locking or closing the tab terminates the worker. Automatic idle lock pauses during a manual scan or payment.

1. The dedicated wallet worker checks the v0.12 genesis using read-only calls relayed via the wallet tab. It replays the saved dashboard inputs, including any STARK. The background service worker fetches `rpc_methods`, `hegemon_nodeConfig` and `hegemon_privateSpendParameters`. The wallet checks the source identity against the embedded mainnet manifest through the upstream `SourcePrivateSpendAuthority`. Identity checks bind the configured release. A remote provider can still lie or withhold data.
2. The worker verifies the full header prefix from genesis and checks agreement with both the dashboard anchor and tip. The full prefix is cached separately under the same writer lock. A checkpoint accelerates dashboard sync. It cannot recover missing encrypted outputs. The wallet cursor is rewound to a matching ancestor on branch changes.
3. The wallet requests [binary ranges](../ops/public-rpc/README.md#range-protocol-v1) through the service worker on root RPC URLs. Headers and bodies are fetched separately so an encrypted cursor can skip historical bodies. The service worker accepts only fixed headers or actions paths, start height and count, caps each response at 4 MiB, and encodes the bytes for Chromium's JSON message port. The header worker verifies every header and rechecks the branch with standard RPC after up to 256 headers and at the end. A missing cache falls back to ordinary RPC. Blocks larger than 1 MiB use the existing hash-addressed chunk path. A malformed binary page or mismatched block hash stops the scan. The private worker checks each complete body digest, length and count and recomputes every action ID and ordered root against the verified header. Only then does the wallet scan ciphertexts, nullifiers and maturity changes. It returns ordinary HGN inventory only at the requested tip. An incomplete scan yields no balance.
4. Confirmation reruns Enhanced sync, rechecks the available total and rejects stale references, outstanding payments or unavailable submission. The wallet decodes and re-encodes the recipient, selects at most two notes, obtains witnesses at the local anchor and uses the pinned private-spend builder, prover, verifier and journal. Change is recoverable by scanning with the original address. Amounts use integer atoms.
5. The private worker holds the completed proof and pending state in memory while the network worker rechecks the reference. If the chain changed or advanced more than 12 blocks, the worker discards both. Otherwise the private worker commits `SubmissionUncertain` before releasing the proof. The wallet tab passes only the completed public envelope and expected ID to the background service worker, which validates the framing, rebuilds the envelope and calls `hegemon_submitAction` once. The wallet requires the exact locally computed action ID before recording an acknowledgement. Acceptance proves neither inclusion nor finality. An interrupted or rejected attempt can leave inputs reserved indefinitely. Scanning reconciles included payments and reverses orphaned ones. Do not discard the working store or spend concurrently from multiple copies.

### Verification modes

**Enhanced** supports local scanning and sending. The wallet applies each authenticated block through the release `apply_private_spend_source_block` API, including independent verification of each PrivateSpend proof. A working copy imported from another profile is an existing trusted journal. Use only your own latest file. Authentication and the cursor check cannot establish how another program built that history.

**Standard** uses the release `apply_poseidon2_v8_launch_canonical_block` API for a view-only estimate. After the same body checks, it restricts the launch projection to the shielded pool's allocated reward and PrivateSpend routes (12 and 15). It uses the pinned authority and checks references, committed outputs, ciphertexts and nullifiers. It relies on validating full nodes for PrivateSpend proof validity. A fabricated balance on a proof-of-work branch containing an invalid spend is a risk even if the branch matches a header checkpoint. Both modes rely on the network for correct reward issuance and other consensus rules.

Standard starts from the encrypted Enhanced journal when available, preserving reservations, or the original backup. A separate IndexedDB record holds its resumable cache. The browser store authenticates that cache with the additional data `hegemon/observer/v1` followed by the salt. Regular v20 files retain the original salt-only additional data. Renaming a cache as a working copy fails authentication. Every Enhanced journal write discards the cache atomically. Enhanced always resumes from its own cursor and processes any intervening blocks. Only Enhanced can import or download the local working copy. Thin and Compact share a separate reservation journal. A fresh Enhanced scan also replaces a damaged Standard cache. View-only describes the permitted operations. Standard still unlocks a full wallet inside the private worker.

These are light-client checks. They do not prove execution of all state transitions or completeness of the network view. The [tests](../tests/README.md) exercise interoperability and synthetic transfers. They do not provide independent production qualification.

## Network anchor

| Field | Pinned release value |
| --- | --- |
| Chain ID | `0x6ff3d5d269d67175f7572bda1ee0e12bd3c3e2859f6a57a8f6688e52f9a8f11c` |
| Genesis hash | `0x25650fe1ceeb2ce946fbab2d3a3b5d7f0c624f4d9832879fdae2e60d8f6202b3` |
| Genesis time | 1797606000000 ms |
| Initial target bits | `0x1903130f` |

The source schedule preserves the historical rules hash for the genesis header. The mainnet ASERT and time-rolling rules begin at height one. Genesis has zero work and a special hash. It is pinned, never mined or reinterpreted as an ordinary block in this client.

## Optional recursive STARK

The explorer preset can also request the [latest checkpoint](https://hegemon-proofs.effortlesshornbill4.chatgpt.site/v1/latest.bin). A separate [manifest](https://hegemon-proofs.effortlesshornbill4.chatgpt.site/v1/latest.json) gives file hashes for downloads. The extension ignores manifest claims. The HTTPS request omits cookies, referrers and credentials, rejects redirects and limits the streamed response to 526,560 bytes. No public prover or node RPC is needed.

| Ordered field | Wire encoding |
| --- | --- |
| Version | Eight ASCII bytes `HGCP0001` |
| Receipt size | Little-endian u32, at most 524,288 |
| Receipt | That many bytes of bincode 1 fixed-width RISC Zero `Receipt` |
| Restart state | All remaining bytes before the header, at most 1,536 bytes, SCALE |
| Endpoint header | 724-byte SCALE `PowHeaderV2` |

The verifier uses RISC Zero 3.1.0 with developer mode disabled. It accepts only succinct STARK receipts for fold image `3c78af00902aa8799315a8c0ffa481aa22bc2071b2ada9ba0af2ed6730f5d9e2`. It checks the authenticated 308-byte journal against `HGFOLD01 || image || start || end || SCALE(TrustedCheckpointV2)`. Both image positions are independently pinned, including the program passed to receipt verification. The start digest derived from the release genesis is `0168ccfcc0838c6ffb90495d36dab2b4e06e4e8d435b363f67d7cdebbf4b1acb`.

State digests use BLAKE3 over the ASCII domain `hegemon.asert-nipopows.restart-state.v1` followed by the SCALE state. This binds the head, history peaks through that block, absent legacy anchor and ten time slots. The client checks the decoded state against the journal and recomputes the endpoint header's native hash and checkpoint. This authenticates the action root, action count and gross supply field needed for later verification. The browser runs proof verification in an isolated worker with a 15-second deadline. Wasm linear memory is capped at 256 MiB per instance.

These checks depend on the pinned guest implementing the correct rules and the soundness of the RISC Zero verifier. They cover the guest's PoW header transitions. The extension checks local clock skew at the checkpoint and for each subsequent header. The proof does not establish wall-clock arrival times, freshness, fork uniqueness, transaction validity, balances or data availability. A second provider of proof bytes is not an independent view of the live chain.

An incoming checkpoint must agree with the explorer at its height. A jump requires greater height and strictly more cumulative work, plus an explorer match at the old tip if present. The latter is a consistency check, not an inclusion proof for that old tip. A jump replaces cached history atomically. A proof matching a header already on disk only corroborates it and leaves the stored history intact. A failed proof download or verification falls back to normal header checks. A disagreement below an installed checkpoint stops that branch. Use an independent source or explicitly rebuild from genesis. Earlier headers cannot be queried individually from a recursive proof alone.

## Optional public explorer

**Use public explorer** selects `https://hegemonprotocol.com/mainnet-api/v1/`. Saving requests access to that hostname. Sync sends credential-free GET requests for [status](https://hegemonprotocol.com/mainnet-api/v1/status) and [individual headers](https://hegemonprotocol.com/mainnet-api/v1/block/1?limit=1) at most four times per second per sync. The client checks the published genesis hash, manifest digest, network, version, chain ID and observation age before using that tip. It checks the selected tip hash again before saving. A fresh observation can still omit a competing chain.

The explorer projection omits several fields. The client uses the release genesis state preimage, the height as the history length and zero as the message count when absent. It reconstructs the scheduled miner share and treasury payout using integer arithmetic and the 60-block payout rule. It tries aggregate fees from 0 through 32,000 atoms in steps of 1,000 and a zero-issuance candidate, with action counts 0 through 32. These are bounded candidate values observed or anticipated from public data. They impose no consensus rule on fees or action counts.

Only an exact header hash match followed by the same native verification used for RPC can advance the chain. If a valid block falls outside those possibilities, the client stops at the last saved page and a full RPC source can supply the missing fields. The explorer adapter never calls the site's transaction or commitment search. Action inclusion needs a full RPC source.

## Reconstructing the native proof-of-work header from RPC

The [standard RPC header view](https://github.com/Pauli-Group/Hegemon/blob/539c6c30def0f287e53eba093bc313dddbd3da48/node/src/native/rpc.rs#L1848) is lossy. The client assembles a candidate from the following safe read operations. Nodes must support JSON-RPC batches of three.

| Method | Use |
| --- | --- |
| `chain_getBlockHash` | Probe genesis, locate ancestors, fetch and recheck candidate hashes. |
| `chain_getHeader` | Read the parent, height, chain, rules, roots, nonce, mining version, compact target and work. |
| `hegemon_latestBlock` | Bound the request and obtain a candidate preimage for the 32-byte legacy state-root view. |
| `hegemon_blockTimestamps` | Recover each block's millisecond timestamp. |
| `hegemon_blockReward` | Recover gross issued miner and treasury note values for the running supply field. |
| `chain_getBlockActionsChunk` | Obtain a count hint when needed or retrieve the entire action body for a specific inclusion query. |

The v0.12.0 shielded lane maintains its seven-word note state separately. The historical header's 48-byte state field is available at the tip. For each height the client checks the domain-separated BLAKE3 view against that field. If it differs the client stops. This assumption limits support to histories for which the full preimage is available. It establishes nothing about the shielded note tree.

Supply accumulates the two gross note amounts in checked integer arithmetic. No second fee is added. The header view also omits action count. The verifier tries counts zero through 32 against the claimed block hash. If none match, it requests the bounded first body chunk for a count hint. All reconstructed fields must survive full PoW verification. Reward data and the count hint cannot override that check.

Starting at the compiled genesis or verified checkpoint, each header step performs the following checks.

1. Require the next height, exact parent, chain and height-specific native rules. Enforce a strictly increasing whole-second timestamp and a local future limit of 90 seconds. Keep the device clock accurate.
2. Reconstruct the Merkle mountain range over all previous block hashes from local peaks. Check its length and root, then append the new hash only after verification.
3. Derive the expected target with upstream `asert_next_bits_from_genesis` using the validated parent. Pass that result to `verify_pow_header_v2_with_expected_bits`. The upstream code checks version rolling, compact target, displayed Bitcoin80 double-SHA256 work and fixed-width cumulative work. Require equality to the hash requested from the node.

## Selection and recovery

The client searches for a common ancestor of each offered branch. It accepts a replacement only when fully verified up through the replacement point and preferred by the native ordering. Compare 48-byte work first, then greater height, then lexicographically lower hash. A first source cannot demote a previously stronger cached branch merely by reporting a lower height.

Each header sync checks up to 2,048 new headers per source after any proof jump. A Standard or Enhanced wallet scan can run up to eight consecutive passes while the verified tip advances. Extensions are saved in eight-header pages and a final partial page. A differing suffix is staged until it wins. Its installation is one IndexedDB transaction after checking the branch hash again. A deeper fork that cannot win within the comparison window is reported and the existing chain stays intact. An aborted request may leave earlier verified pages saved. A Web Lock serializes writers. Opening the page or starting another sync rechecks the original checkpoint bytes at key zero if present, then replays all saved header inputs. A corrupt cache can be discarded and fetched again.

This design prioritizes explicit checks for an initial release. Local replay and disk usage grow with history. Catch-up may require multiple syncs and RPC rate limits can slow progress. Two sources reduce dependence on any one endpoint only if they actually see independent peers. Work comparison cannot reveal a chain nobody served. There is no peer discovery, finality oracle or data-availability guarantee.

## Inclusion

The action root hashes the ordered list of action IDs. It is not a binary Merkle tree. For a selected header the extension obtains all canonical SCALE body chunks addressed by that hash. It enforces chunk metadata, sizes, parent, count and the complete body digest. It hashes each action's suffix after the 48-byte embedded ID using the upstream V3 identity domain and rejects mismatches and duplicates. It then recomputes the kernel's ordered root against the verified header before reporting presence or absence. The inner action is opaque. This does not check its consensus grammar, execution or proof. Block zero uses a different empty commitment and has no inclusion route.

The full body can approach 64 MiB. RPC replies are streamed with size limits. Chunk payloads are bounded to 1 MiB, with bounded retries for explicit busy or deferred responses. Read requests can also resume after throttling or a temporary HTTP 502, 503 or 504. The requested ID is never passed into the transport.

## Next steps

A native endpoint serving exact serialized PoW headers in bounded ranges would remove most round trips and the state-root preimage limitation. A second endpoint could return the ordered 48-byte IDs for a known block. Clients could authenticate those IDs against the existing header commitment without fetching the large proof carriers.

For independent wallet validity, a new statement would have to bind an authenticated parent state, ordered actions, proof verification, spent-nullifier checks, issuance, reward maturity and resulting note and state roots to the selected header history. Wallets would also need complete authenticated encrypted output data and local scanning. Those are separate protocol and proof-system projects. The current per-spend proof cannot establish those properties on its own.
