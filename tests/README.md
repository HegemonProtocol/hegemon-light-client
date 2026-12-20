# Test provenance

The extension ZIP includes separate mainnet and testnet payment engines. Tests check their distinct genesis pins, the WASM import boundary, rejection of swapped network identities, and wallet isolation across switches. The disposable loopback test uses the mainnet payment engine in a second wallet. It switches away and back after submission, checks that only that wallet reserved inputs and verifies them again after reload. The extension ships the same mainnet verifier as `dist/scanner`. The test-only CPU verifier in `target/vectors` stays out of the release. The build checks network pins and the tests require the release module to reject the rehearsal chain.

The offline local testnet test replays the public testnet genesis identity, header, action chunk at height 1, node configuration and PrivateSpend parameters in `fixtures/testnet-first.json`. The fixture omits the duplicate network manifest, which is taken from `wallet-browser/testnet.json`. Tip time and state-root metadata are synthetic. The test rejects a changed chain ID, scans in Standard and Enhanced and checks that sign-in with an old Thin grant sends no scanner request.

## Live testnet check

On December 19, 2026 a disposable Chromium wallet scanned a 1.00000000 test HGN transfer from the miner at height 126. Chromium proved and submitted a return of 0.25000000 with a 0.00010000 fee. At height 134 the miner saw the new note and the wallet showed one included payment, no reservations and 0.74990000 remaining. After restarting both services the same balance was available at height 135. The browser test routed HTTPS through an SSH forward to bypass the workspace proxy, preserving the public hostname and TLS verification. The public RPC and scanner were also checked over HTTPS without that forward.

This was a manual deployment test. Run `node ops/testnet/check.mjs` for the [read-only public check](../ops/testnet/README.md#operations). The automated suite makes no live payments.

## Captures

All native results come from [Pauli-Group/Hegemon at v0.12.0](https://github.com/Pauli-Group/Hegemon/tree/539c6c30def0f287e53eba093bc313dddbd3da48).

- `fixtures/genesis.json` contains the actual `chain_getHeader` and `hegemon_latestBlock` responses from an isolated ordinary release node at H0, using the release SMZL manifest with no peers and safe loopback RPC.
- `fixtures/native.json` and `fixtures/fork.json` are independent local rehearsal chains with a common genesis. The upstream node prepared and imported three blocks using its existing in-process CPU test configuration and public test payout address. The export captures header, timestamp, reward and chunk RPC results. The standard action-body method does not serve the genesis sentinel, so its chunk is null. The files contain public data only.
- The tests replay the native captures through a loopback server that reverses JSON-RPC batch replies. The CPU profile is separate from the much harder release network.
- `fixtures/explorer.json` contains public SMZL data captured on December 18, 2026 from [status](https://hegemonprotocol.com/mainnet-api/v1/status) and the explorer's [block endpoint](https://hegemonprotocol.com/mainnet-api/v1/block/1?limit=1) for heights 1, 2 and 517. Its test-only parent for the fee example comes from replay through height 516. The scanner starts with its compiled genesis. The HTTP stub adjusts the observation time and presents height 2 as the tip so the server tools can check both complete headers. The standalone fee test uses the unmodified height 517 header.
- `fixtures/smzl/502.bin` is the [archived mainnet checkpoint](https://hegemon-proofs.effortlesshornbill4.chatgpt.site/v1/7d2026b108f7e05b513f5e6295c9f5b280222304748ddf96df9889ca16b15bb7/checkpoint.bin) assembled from the block 502 succinct receipt, restart state and final SCALE header. The relay manifest records the original journal, state and receipt checksums. Explorer records for heights 502 and 503 test continuation without replaying the first 502 requests. No fixture or uploader key ships in the extension.
- Server tests check the real SMZL proof and corruption recovery. Publisher tests use an ephemeral test key and a mock HTTPS receiver.

## Wallet interoperability

`fixtures/wallet-v20.bin` is an encrypted test vector from the upstream v0.12.0 Rust wallet. The test root and passphrase are public and disposable. Never use this wallet for funds. The vector is excluded from the extension. To regenerate, run the following with the upstream `wallet` crate in a temporary directory.

```rust
use wallet::{keys::RootSecret, store::WalletStore};

fn main() {
    let path = "wallet-v20.bin";
    assert!(!std::path::Path::new(path).exists());
    let store = WalletStore::create_from_root(
        path, "disposable test passphrase", RootSecret::from_bytes([42; 32]),
    ).unwrap();
    print!("{}", store.private_spend_address(0).unwrap().encode().unwrap());
}
```

The printed address has SHA-256 `00eac1b27a53374fc19dff1796537e17f31d28dec947c84fb453533b3178bab4` without a newline. Salt and nonce vary. The Rust tests reuse those two values from the fixture to compare the entire encrypted file byte for byte. Chromium tests open this fixture, create an independent random wallet and restore the downloaded file in a fresh profile.

For the reverse check, set `HGN_TEST_WALLET_DIR` to an empty private test directory and run `node tests/wallet-browser.mjs` after building. This saves the disposable Chromium downloads as `browser.db` and `browser.txt`. Use the native offline command in the project README on a copy of `browser.db` with the public test passphrase above. Compare the full address with `browser.txt`. Keep the encrypted test files out of production profiles.

## Regenerate the CPU vectors

Use a disposable copy of the upstream source at the exact tag above and its locked toolchain. Append the contents of `fixtures/export_native.rs` to the upstream test module `node/src/native/mainnet_launch_tests.rs`. From that upstream workspace run the following command with an absolute destination.

```sh
HGN_VECTOR_PATH="$PWD/native.json" cargo test --release --locked -p hegemon-node --lib export_light_client_vectors
```

Repeat with `fork.json` as the destination for the second capture. Run with no inherited node configuration. The test uses a temporary store and opens no public peer or RPC listener. It uses the upstream test-only CPU profile. Fresh timestamps and ciphertexts change the hashes. Keep the file together as a complete chain and run the verifier tests before accepting a recapture. No production node changes are needed.

## Checks

Run `npm run check` after installing the prerequisites. The suite covers release pins, the scanner, RPC access, archive contents, toolbar behavior, consent and backup handling. Encryption tests cover the two pinned public keys, unknown hosts, the wrong port or network, downgrade attempts, ciphertext tampering, plaintext requests and replies, and responses from another scan. The wallet tests check that mode changes propagate between tabs, that the two local modes refuse even previously approved scanner requests and that offline creation skips the optional network lookup. The full browser test copies the production extension into a disposable directory and installs an ephemeral loopback pin in that copy only. Chromium exercises the packaged HPKE code against the Node.js scanner.

The offline demo test checks chalk movement, reduced motion, switching illustrations, narrow screens, long proofs and stage transitions. Browser tests use temporary profiles. They open a v0.8.0 storage fixture, rename and switch wallets, check separate backups, passphrases, scanner approvals and journals, and reject repeated names, replayed backups and stale writes. A simulated clock verifies that each inactive wallet locks independently. Tests also cover switching back immediately, cancelling wallet creation, locking all wallets, clearing sessions on reload and network changes, and avoiding Chromium permission prompts during sign-in. Screenshots are written under `test-results`.

Run `npm run bench:wallet` to exercise the independent native reference wallet and the Chromium payment on a synthetic history. See the [end-to-end test](#hosted-scan-and-payment). Set `RAYON_NUM_THREADS=1` for the single-thread native case.

### Proof benchmark

One input, one recipient and one change output on a disposable synthetic history. Timings cover `PreparedPrivateSpend::prove_authorized`, including its local proof check and encoding. They exclude sync, RPC time and a second verification by the independent receiver. The Rust baseline used the same wallet and test case. The browser used headless Linux Chromium 161.0.8219.4 on an Intel Xeon Platinum 8573C cloud machine with four CPUs of quota, five reported logical cores and 16 GiB of memory. The machine also ran builds and a read-only sync. These are observed samples, not throughput or hardware requirements.

| Implementation | Proof and self-check | WASM memory after proving |
| --- | ---: | ---: |
| Native Rust, one Rayon thread | 246.404 s | — |
| Chromium, initial single-thread WASI build | 481.619 s and 592.184 s | 1,659,961,344 bytes |
| Chromium, four-thread WASI reactor | 281.822 s | 1,697,972,224 bytes |

The first single-thread run measured the prover only. The second and the four-thread run also passed independent native verification and the full loopback test. WASM memory is the high-water size of linear memory in this worker, excluding other Chromium allocations. The public carrier was 177,065 bytes. No payment was broadcast to a live network.

## Hosted scan and payment

Run `npm run test:thin` after installing the build tools and Chromium as in the project README. This builds the native index and the extension. A new browser profile restores the disposable fixture, rejects an unapproved disclosure, remembers the exact approved server for that wallet across scans and reloads, checks automatic balance loading on unlock and wallet selection, cancels an in-flight check before disclosure, verifies the header during failure and recovery, checks revocation from another tab during payment review, verifies reward maturity, rejects a damaged path and proves an ordinary payment in the actual wallet worker. The loopback RPC passes the public carrier to the pinned native wallet for an independent proof and balance check. The test checks that balances survive a restart and reflect spent notes, change and chain rollbacks. It also checks that the chalkboard appears only during local proving and stays hidden after a wrong passphrase. No mainnet transaction or personal key is involved.

A four-thread run of this wallet on a shared four-vCPU environment took **367.505 seconds** from confirming the payment to seeing the loopback receipt. This includes a balance refresh, local proof generation and checking, a fresh reference check, independent native verification and acknowledgement. The machine ran builds and other tests at the same time. This is an end-to-end sample. The earlier proof-only timings above have different boundaries.

To measure a first scan, build both components, capture the first 934 public blocks and run the browser test from the repository root. The capture is read-only. It needs the binary cache and refuses to overwrite an existing file.

```sh
node tests/capture-thin.mjs
node tests/thin-browser.mjs test-results/934.json
```

In a loopback replay of the same 934 blocks, the scanner populated its public index in 4.37 s. A fresh Chrome wallet displayed the estimated zero balance in 2.30 s after the index was ready. This historical measurement included filling the disposable passphrase, checking consent, unlocking, the server search and local processing. Starting with v0.10.0 the scan uses the current unlock session. The six HTTP requests carried 5,218 bytes upstream and 46,408 bytes downstream in total, excluding headers. Of those response bytes, the snapshot used 28,751 binary bytes, or 38,551 bytes in its JSON envelope. The wallet matched no outputs and received the 179 public spend records. Matching notes add ciphertexts or reward openings and membership paths.

The earlier local-scanning modes each downloaded 38,451,949 bytes for the same history. The Thin replay used about 99.88% fewer response bytes. The earlier wall times include live network latency, so they cannot establish a timing speedup against this loopback run. The smaller download depends on trusting the scanner for completeness and sharing a long-lived decryption key. Proof generation when spending remains local.

## Compact wallet scans

Run `npm run check` to test malformed pages, untrusted history, WASM key isolation, the testnet scanner, saved approvals and warm local refresh. The two small binary fixtures are HGC1 projections of the first two blocks in `wallet-blocks.json` and the first testnet block in `testnet-first.json`. Regenerate them with `compactIndex(path, genesis)`, append each network's recorded action body with the matching native binary, and save `index.page(1, count)`.

Run `npm run test:compact` for the longer Chromium payment test. A disposable wallet and synthetic loopback chain exercise an immature reward, maturity, a corrupt page boundary, incremental scans, a forced rescan, proof generation, independent native verification, change, restart, reorg and the shared payment hold. The test enforces a fixed Thin scan count during the Compact payment.

To reproduce the [scan benchmark](../docs/compact.md#mainnet-benchmark), start from a built extension and an empty capture destination. The capture tool checks the headers, authenticates the action bodies and requires the specified terminal hash. The file is large, so the benchmark reads one JSON line per block.

```sh
npm run build
cargo build --locked --release --manifest-path wallet-reference/Cargo.toml --bin thin-index
node --max-old-space-size=5100 tests/capture-modes.mjs 3520 0x00000000000000005dfecd09b1a98167a4bf4c19c738f9ad3b093123e73288e2
npm run bench:compact
```

The timing run uses loopback only and restores the disposable wallet in a fresh Chromium profile for each mode. It warms the server caches first. Thin uses a temporary loopback encryption key. The Compact and Standard runs have no Thin endpoint. Each run times the click through to the balance, measures HTTP response bodies, checks the final block and available amount, and repeats without adding blocks. It excludes HTTP framing, request bodies and TLS. Pass a subset such as `npm run bench:compact -- compact thin` to repeat individual modes. To replay a different capture, run `node --max-old-space-size=5100 tests/bench-compact.mjs PATH` with a JSON array or a .jsonl file.
