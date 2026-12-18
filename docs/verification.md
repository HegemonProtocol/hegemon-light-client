# Verification and trust model

## Scope

The extension consumes HTTP JSON-RPC or the public explorer's read-only HTTPS API and verifies in a full extension tab. The Manifest V3 worker only opens or focuses that tab. This avoids depending on popup lifetime or keeping a background worker awake. The tab has no content script, external message listener, private key input or transaction submission API. The extension ships its fonts and WebAssembly locally.

The node side is unchanged. The Rust verifier uses [consensus-light-client](https://github.com/Pauli-Group/Hegemon/tree/539c6c30def0f287e53eba093bc313dddbd3da48/consensus-light-client), the shared action-root helper in protocol-kernel and hegemon-hash384. All three resolve to the v0.12.0 revision `539c6c30def0f287e53eba093bc313dddbd3da48`. The build lockfiles commit the dependency resolution. The extension has not undergone a security audit.

## Network anchor

| Field | Pinned release value |
| --- | --- |
| Chain ID | `0x6ff3d5d269d67175f7572bda1ee0e12bd3c3e2859f6a57a8f6688e52f9a8f11c` |
| Genesis hash | `0x25650fe1ceeb2ce946fbab2d3a3b5d7f0c624f4d9832879fdae2e60d8f6202b3` |
| Genesis time | 1797606000000 ms |
| Initial target bits | `0x1903130f` |

The source schedule preserves the historical rules hash for the genesis header. The mainnet ASERT and time-rolling rules begin at height one. Genesis has zero work and a special hash. It is pinned, never mined or reinterpreted as an ordinary block in this client.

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

Starting at the compiled genesis, each step performs the following checks.

1. Require the next height, exact parent, chain and height-specific native rules. Enforce a strictly increasing whole-second timestamp and a local future limit of 90 seconds. Keep the device clock accurate.
2. Reconstruct the Merkle mountain range over all previous block hashes from local peaks. Check its length and root, then append the new hash only after verification.
3. Derive the expected target with upstream `asert_next_bits_from_genesis` using the validated parent. Pass that result to `verify_pow_header_v2_with_expected_bits`. The upstream code checks version rolling, compact target, displayed Bitcoin80 double-SHA256 work and fixed-width cumulative work. Require equality to the hash requested from the node.

## Selection and recovery

The client searches for a common ancestor of each offered branch. It accepts a replacement only when fully verified up through the replacement point and preferred by the native ordering. Compare 48-byte work first, then greater height, then lexicographically lower hash. A first source cannot demote a previously stronger cached branch merely by reporting a lower height.

One sync checks up to 2,048 new headers per source. Extensions are saved in eight-header pages and a final partial page. A differing suffix is staged until it wins. Its installation is one IndexedDB transaction after checking the branch hash again. A deeper fork that cannot win within the comparison window is reported and the existing chain stays intact. An aborted request may leave earlier verified pages saved. A Web Lock serializes writers. Opening the page or starting another sync replays saved inputs from the compiled checkpoint. A corrupt cache can be discarded and fetched again.

This design prioritizes explicit checks for an initial release. Local replay and disk usage grow with history. Catch-up may require multiple syncs and RPC rate limits can slow progress. Two sources reduce dependence on any one endpoint only if they actually see independent peers. Work comparison cannot reveal a chain nobody served. There is no peer discovery, finality oracle or data-availability guarantee.

## Inclusion

The action root hashes the ordered list of action IDs. It is not a binary Merkle tree. For a selected header the extension obtains all canonical SCALE body chunks addressed by that hash. It enforces chunk metadata, sizes, parent, count and the complete body digest. It hashes each action's suffix after the 48-byte embedded ID using the upstream V3 identity domain and rejects mismatches and duplicates. It then recomputes the kernel's ordered root against the verified header before reporting presence or absence. The inner action is opaque. This does not check its consensus grammar, execution or proof. Block zero uses a different empty commitment and has no inclusion route.

The full body can approach 64 MiB. RPC replies are streamed with size limits. Chunk payloads are bounded to 1 MiB, with a small retry budget only for the node's explicit busy/deferred responses. The requested ID is never passed into the transport.

## Next steps

A native endpoint serving exact serialized PoW headers in bounded ranges would remove most round trips and the state-root preimage limitation. A second endpoint could return the ordered 48-byte IDs for a known block. Clients could authenticate those IDs against the existing header commitment without fetching the large proof carriers.

For independent wallet validity, a new statement would have to bind an authenticated parent state, ordered actions, proof verification, spent-nullifier checks, issuance, reward maturity and resulting note and state roots to the selected header history. Wallets would also need complete authenticated encrypted output data and local scanning. Those are separate protocol and proof-system projects. The current per-spend proof cannot establish those properties on its own.
