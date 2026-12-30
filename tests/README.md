# Test provenance

The extension ZIP contains one `wallet-engine.wasm` for both networks and the small offline `wallet.wasm` backup module. The package test checks the WASM imports and both genesis pins. [Direct engine tests](network-engine.test.mjs) open the same disposable backup in isolated instances. They exercise role and network binding, mixed identities, invalid spend parameters, testnet expiration, foreign Compact pages and encrypted cache isolation.

`fixtures/compact-v1-storage.json` covers upgrades from [5bbef73](https://github.com/HegemonProtocol/hegemon-light-client/commit/5bbef73017e311ab5ade6ffcf6b9ed222e325fb9). The two original engines scanned the corresponding `compact-*.bin` pages with `wallet-v20.bin`. A test harness used each original journal writer to seal one synthetic unacknowledged attempt with a 48-byte ID filled with `0x49`. Each unmodified engine reopened its own cache and journal before the same records were checked with the shared engine.

The encrypted `fixtures/pending-v0142.json` was generated from the original 0.14.2 journal writer at `2e46843` with the disposable v20 fixture on synthetic mainnet. A temporary test harness scanned `compact-reward.bin` followed by empty blocks through 121, then sealed one unacknowledged attempt with ID `0x49` repeated 48 times, the reward’s real nullifier and a zero dummy slot. The companion `fixtures/pending-reference.json` was made the same way with the updated journal writer and a saved reference at 121. No payment was submitted. The tests check that only the original format without a reference permits an immediate override. The Compact browser test separately exercises a new payment after the mock chain detaches it.

The browser tests assemble a [disposable dashboard](dashboard/) using the mainnet verifier from `dist/scanner` or the CPU verifier from `target/vectors`. Both verifiers stay outside the wallet ZIP. The build checks network pins and the tests require the release module to reject the rehearsal chain.

The offline local testnet test replays the public testnet genesis identity, header, action chunk at height 1, node configuration and PrivateSpend parameters in `fixtures/testnet-first.json`. The fixture omits the duplicate network manifest, which is taken from `wallet-browser/testnet.json`. Tip time and state-root metadata are synthetic. The test rejects a changed chain ID, checks Compact scans, switches RPC nodes and checks that sign-in with an old Thin grant sends no scanner request.

The [resume test](resume-browser.mjs) uses `fixtures/compact-reward.bin`, the single-block Compact projection of the synthetic 4 HGN reward in the native wallet's [browser fixture](../wallet-reference/src/tests.rs) for the disposable v20 wallet. Empty blocks bring the tip to 264. Chromium stalls before headers and mid-download at block 257, reloads the wallet and checks that the saved reward survives without requesting the first batch again. The test also covers a truncated page and a changed hash at the resume height.

## Live mainnet compatibility check

This optional check uses a synced v0.12.3 mainnet node with Safe RPC on loopback. Use the release manifest and pins, confirm `system_version` directly on the node, and compare its genesis and a recent block hash with a second synced source. The [Compact range service](../ops/public-rpc/README.md#compact-wallet-ranges) and wallet RPC must use the same node and appear at the same origin.

1. Build with `npm run build`. Load `dist/chromium` in a clean Chromium profile and create a disposable wallet. In a second clean profile, restore a fresh disposable v20 backup from [Hegemon Wallet v0.12.4](https://github.com/HegemonProtocol/Hegemon/releases/tag/v0.12.4) using `private-spend bootstrap-new`. Repeat with a fresh profile and `walletd --mode create`. Use a different disposable wallet for each command.
2. Compare each full address and encrypted backup with the original. Use a separate working copy for native checks. Never use a funded wallet.
3. In each profile choose the local Compact endpoint, scan from genesis, select **Rescan**, then reload and unlock. Check the displayed height against `chain_getBlockHash` on both nodes. Expect zero available, immature and reserved HGN, no pending payments and disabled sending.
4. Confirm the gateway saw no submission. Keep payment tests on the synthetic chains in `npm run bench:wallet`.

## Live testnet check

On December 19, 2026 a disposable Chromium wallet scanned a 1.00000000 test HGN transfer from the miner at height 126. Chromium proved and submitted a return of 0.25000000 with a 0.00010000 fee. At height 134 the miner saw the new note and the wallet showed one included payment, no reservations and 0.74990000 remaining. After restarting both services the same balance was available at height 135. The browser test routed HTTPS through an SSH forward to bypass the workspace proxy, preserving the public hostname and TLS verification. The public RPC and scanner were also checked over HTTPS without that forward.

This was a manual deployment test. Run `node ops/testnet/check.mjs` for the [read-only public check](../ops/testnet/README.md#operations). The automated suite makes no live payments.

## Captures

The native chain captures come from [Pauli-Group/Hegemon at v0.12.0](https://github.com/Pauli-Group/Hegemon/tree/539c6c30def0f287e53eba093bc313dddbd3da48).

- `fixtures/genesis.json` contains the actual `chain_getHeader` and `hegemon_latestBlock` responses from an isolated ordinary release node at H0, using the release SMZL manifest with no peers and safe loopback RPC.
- `fixtures/native.json` and `fixtures/fork.json` are independent local rehearsal chains with a common genesis. The upstream node prepared and imported three blocks using its existing in-process CPU test configuration and public test payout address. The export captures header, timestamp, reward and chunk RPC results. The standard action-body method does not serve the genesis sentinel, so its chunk is null. The files contain public data only.
- The tests replay the native captures through a loopback server that reverses JSON-RPC batch replies. The CPU profile is separate from the much harder release network.
- `fixtures/explorer.json` contains public SMZL data captured on December 18, 2026 from [status](https://hegemonprotocol.com/mainnet-api/v1/status) and the explorer's [block endpoint](https://hegemonprotocol.com/mainnet-api/v1/block/1?limit=1) for heights 1, 2 and 517. Its test-only parent for the fee example comes from replay through height 516. The scanner starts with its compiled genesis. The HTTP stub adjusts the observation time and presents height 2 as the tip so the server tools can check both complete headers. The standalone fee test uses the unmodified height 517 header.
- `fixtures/smzl/502.bin` is the [archived mainnet checkpoint](https://hegemon-proofs.effortlesshornbill4.chatgpt.site/v1/7d2026b108f7e05b513f5e6295c9f5b280222304748ddf96df9889ca16b15bb7/checkpoint.bin) assembled from the block 502 succinct receipt, restart state and final SCALE header. The relay manifest records the original journal, state and receipt checksums. Explorer records for heights 502 and 503 test continuation without replaying the first 502 requests. No fixture or uploader key ships in the extension.
- Server tests check the real SMZL proof and corruption recovery. Publisher tests use an ephemeral test key and a mock HTTPS receiver.

## Wallet interoperability

The two encrypted v20 fixtures use the same public, disposable root and passphrase. Never use them for funds. Neither file ships in the extension.

- `fixtures/wallet-v20-fresh.bin` was generated by [v0.12.2](https://github.com/Pauli-Group/Hegemon/tree/86b7e5e8dd8f126a7d437acbc8e3eb60d92f8f38/wallet) `wallet init` with the fixed test root. This reproduces the fresh `walletd --mode create` state. Reading the primary address leaves the next address index at 0.
- `fixtures/wallet-v20.bin` comes from v0.12.0 after explicit issuance of address 0, as in `private-spend bootstrap-new`. The next address index is 1. Both states already include address 0 for scanning.

To reproduce both states, run the following with the upstream `wallet` crate in an empty temporary directory.

```rust
use wallet::{keys::RootSecret, store::WalletStore};

fn main() {
    let path = "wallet-v20.bin";
    assert!(!std::path::Path::new(path).exists());
    assert!(!std::path::Path::new("wallet-v20-fresh.bin").exists());
    let store = WalletStore::create_from_root(
        path, "disposable test passphrase", RootSecret::from_bytes([42; 32]),
    ).unwrap();
    std::fs::copy(path, "wallet-v20-fresh.bin").unwrap();
    let primary = store.primary_address().unwrap().encode().unwrap();
    assert_eq!(primary, store.private_spend_address(0).unwrap().encode().unwrap());
    print!("{primary}");
}
```

The printed address has SHA-256 `00eac1b27a53374fc19dff1796537e17f31d28dec947c84fb453533b3178bab4` without a newline. Salt and nonce vary. Rust tests check both addresses and reproduce the original index-1 fixture byte for byte. Chromium restores each fixture in a separate profile, unlocks it again after reload and checks that the exported backup is unchanged.

For the reverse check, set `HGN_TEST_WALLET_DIR` to an empty private test directory and run `node tests/wallet-browser.mjs` after building. This saves the disposable Chromium downloads as `browser.db` and `browser.txt`. Use the native offline command in the project README on a copy of `browser.db` with the public test passphrase above. Compare the full address with `browser.txt`. Keep the encrypted test files out of production profiles.

## Regenerate the CPU vectors

Use a disposable copy of the upstream source at the exact tag above and its locked toolchain. Append the contents of `fixtures/export_native.rs` to the upstream test module `node/src/native/mainnet_launch_tests.rs`. From that upstream workspace run the following command with an absolute destination.

```sh
HGN_VECTOR_PATH="$PWD/native.json" cargo test --release --locked -p hegemon-node --lib export_light_client_vectors
```

Repeat with `fork.json` as the destination for the second capture. Run with no inherited node configuration. The test uses a temporary store and opens no public peer or RPC listener. It uses the upstream test-only CPU profile. Fresh timestamps and ciphertexts change the hashes. Keep the file together as a complete chain and run the verifier tests before accepting a recapture. No production node changes are needed.

## Checks

Run `npm run check` for verifier, RPC, scanner service, package and Chromium tests. Chromium uses disposable profiles to exercise v0.8.0 wallet data, encrypted backups, separate networks, named wallets, contacts, legacy preference isolation and Compact scans. The wallet test also verifies that retired scanner requests fail through the extension service worker.

Run `npm run bench:wallet` to exercise the native reference wallet and Chromium payments on synthetic mainnet and testnet histories.

### Proof benchmark

One input, one recipient and one change output on a disposable synthetic history. Timings cover `PreparedPrivateSpend::prove_authorized`, including its local proof check and encoding. They exclude sync, RPC time and a second verification by the independent receiver. The Rust baseline used the same wallet and test case. The browser used headless Linux Chromium 161.0.8219.4 on an Intel Xeon Platinum 8573C cloud machine with four CPUs of quota, five reported logical cores and 16 GiB of memory. The machine also ran builds and a read-only sync. These are observed samples, not throughput or hardware requirements.

| Implementation | Proof and self-check | WASM memory after proving |
| --- | ---: | ---: |
| Native Rust, one Rayon thread | 246.404 s | — |
| Chromium, initial single-thread WASI build | 481.619 s and 592.184 s | 1,659,961,344 bytes |
| Chromium, four-thread WASI reactor | 281.822 s | 1,697,972,224 bytes |

The first single-thread run measured the prover only. The second and the four-thread run also passed independent native verification and the full loopback test. WASM memory is the high-water size of linear memory in this worker, excluding other Chromium allocations. The public carrier was 177,065 bytes. No payment was broadcast to a live network.

## Compact wallet scans

Run `npm run test:compact` to exercise the packaged extension against both networks using disposable profiles and loopback RPCs. The test checks malformed pages, reward maturity, warm and forced rescans and refusal of an incorrect payment passphrase. Set `SCAN_ONLY=1` to stop here.

For each network Chromium proves a payment from a second wallet. The native wallet checks the browser’s proof, requires the correct authorization path to accept it and requires the other path to reject it. The test checks that only the paying wallet reserved funds and that another network cannot open its encrypted payment journal, even with the same wallet keys. It verifies reservations after a wallet switch, restart and chain rollback, and checks the change after inclusion. No live payment is broadcast.

To reproduce the Compact portion of the [scan benchmark](../docs/compact.md#mainnet-benchmark), build the extension and native Compact index, then capture a public chain range and replay it over loopback.

```sh
npm run build
cargo build --locked --release --manifest-path wallet-reference/Cargo.toml --bin thin-index
node --max-old-space-size=5100 tests/capture-modes.mjs 3520 0x00000000000000005dfecd09b1a98167a4bf4c19c738f9ad3b093123e73288e2
npm run bench:compact
```

Historical Thin and Standard tests and benchmark commands are available at [v0.13.1](https://github.com/willpiam/hegemon-light-client/tree/aa9a5dd36036800b56cfa8c30f7048df1c3c6a53/tests).
