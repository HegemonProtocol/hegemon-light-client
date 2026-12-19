# Test provenance

The extension ZIP is built for the v0.12.0 release identity only. The test suite builds a separate unpacked extension under `target/vectors` with the upstream CPU rehearsal identity selected at compile time. No RPC or settings field can select the other identity. The build checks the resulting Wasm genesis before writing either directory. The tests require the release module to reject the rehearsal chain.

## Captures

All native results come from [Pauli-Group/Hegemon at v0.12.0](https://github.com/Pauli-Group/Hegemon/tree/539c6c30def0f287e53eba093bc313dddbd3da48).

- `fixtures/genesis.json` contains the actual `chain_getHeader` and `hegemon_latestBlock` responses from an isolated ordinary release node at H0, using the release SMZL manifest with no peers and safe loopback RPC. To repeat the browser check against your own isolated H0 node, set `HGN_LOCAL_GENESIS_RPC` to its loopback URL before running the browser tests.
- `fixtures/native.json` and `fixtures/fork.json` are independent local rehearsal chains with a common genesis. The upstream node prepared and imported three blocks using its existing in-process CPU test configuration and public test payout address. The export captures header, timestamp, reward and chunk RPC results. The standard action-body method does not serve the genesis sentinel, so its chunk is null. The files contain public data only.
- The tests replay the native captures through a loopback server that reverses JSON-RPC batch replies. The CPU profile is separate from the much harder release network.
- `fixtures/explorer.json` contains public SMZL data captured on December 18, 2026 from [status](https://hegemonprotocol.com/mainnet-api/v1/status) and the explorer's [block endpoint](https://hegemonprotocol.com/mainnet-api/v1/block/1?limit=1) for heights 1, 2 and 517. Its test-only parent for the fee example comes from replay through height 516. The packaged extension always starts with its compiled genesis. The HTTP stub adjusts the observation time and presents height 2 as the tip so the browser can check both complete headers. The standalone fee test uses the unmodified height 517 header.
- `fixtures/smzl/502.bin` is the [archived mainnet checkpoint](https://hegemon-proofs.effortlesshornbill4.chatgpt.site/v1/7d2026b108f7e05b513f5e6295c9f5b280222304748ddf96df9889ca16b15bb7/checkpoint.bin) assembled from the block 502 succinct receipt, restart state and final SCALE header. The relay manifest records the original journal, state and receipt checksums. Explorer records for heights 502 and 503 test continuation without replaying the first 502 requests. No fixture or uploader key ships in the extension.
- The browser tests simulate accepting and declining optional host permissions in a temporary profile. They check the real release proof, local reload and corruption recovery. Publisher tests use an ephemeral test key and a mock HTTPS receiver.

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

The browser scan tests use `fixtures/wallet-identity.json` from an isolated v0.12.0 node and `fixtures/wallet-blocks.json` captured with the Hegemon v0.12 public RPC. For heights 1 and 2 in the explorer fixture, the capture includes the header, the single-height timestamp range, block reward and the first (only) action chunk. The test advertises that historical tip with the shared raw state root. It verifies the actual PoW headers in Chromium, rejects a changed ciphertext body and resumes at the missing height. It checks encrypted storage, a stale write, export, import and a mock payment sent to loopback only.

`npm run bench:wallet` builds the extension and runs the native reference test and a separate real Chromium proof with a temporary profile. Set `RAYON_NUM_THREADS=1` to measure single-threaded native performance. The test-only Rust crate generates a disposable encrypted 4 HGN reward and synthetic blocks through maturity. The benchmark substitutes those blocks for the network worker's output. This part exercises no proof of work. A transfer of 1 HGN with a 0.00005 HGN fee runs the release prover and local self-check. Only loopback receives the resulting carrier. The native wallet independently verifies the browser action and checks the 2.99995 HGN change. The browser checks acknowledgement, persistence across workers, inclusion, rollback and no replay. The test keys are public. Never fund them.

### Proof benchmark

One input, one recipient and one change output on a disposable synthetic history. Timings cover `PreparedPrivateSpend::prove_authorized`, including its local proof check and encoding. They exclude sync, RPC time and a second verification by the independent receiver. The Rust baseline used the same wallet and test case. The browser used headless Linux Chromium 161.0.8219.4 on an Intel Xeon Platinum 8573C cloud machine with four CPUs of quota, five reported logical cores and 16 GiB of memory. The machine also ran builds and a read-only sync. These are observed samples, not throughput or hardware requirements.

| Implementation | Proof and self-check | WASM memory after proving |
| --- | ---: | ---: |
| Native Rust, one Rayon thread | 246.404 s | — |
| Chromium, initial single-thread WASI build | 481.619 s and 592.184 s | 1,659,961,344 bytes |
| Chromium, four-thread WASI reactor | 281.822 s | 1,697,972,224 bytes |

The first single-thread run measured the prover only. The second and the four-thread run also passed independent native verification and the full loopback test. WASM memory is the high-water size of linear memory in this worker, excluding other Chromium allocations. The public carrier was 177,065 bytes. No payment was broadcast to a live network.

After installing the prerequisites in the project README, run `npm run check`. The suite checks the release pins, replay and fork ordering, header mutation rejection, RPC errors and bounds, action inclusion and absence, cache restoration, host access and tab behavior. Browser captures are written under `test-results`. Browser tests run against a temporary profile only.

## Balance scan benchmark

The comparison pins the public SMZL chain at [height 517](https://hegemonprotocol.com/mainnet-api/v1/block/517?limit=1). It includes 517 rewards and four private spends at heights 472, 490 and 517. The wallet is the disposable v20 fixture. All payment activity in these tests is historical. Both scans end at the same verified hash with zero available HGN.

### Public endpoint

The public endpoint was tested in fresh Linux Chromium profiles through the extension service worker. The harness capped the advertised tip at the captured height, hash and timestamp. Headers, action bytes and proofs came from the live service. Timing runs from starting a scan to the balance view, including browser verification, decryption and encrypted local storage. Values are single observations with one-second polling. The previous run also saved public RPC responses for replay. Browser automation, concurrent workloads and network variation affect the absolute times.

| Build | Cold scan | HTTP requests | Response payload bytes |
| --- | ---: | ---: | ---: |
| v0.6.0 per-block RPC | 409.1 s | 1,620 | 5,829,288 |
| v0.7.0 binary ranges | 60.7 s | 13 | 2,363,277 |

The new run used three header pages, three action pages and seven ordinary RPC POSTs. That is a 6.7× speedup, 99.2% fewer requests and 59.5% fewer payload bytes. Payload counts exclude request and TLS overhead. Both builds used a first-time wallet. The binary server cache already covered the requested history. The one-time server backfill through 1,000 took roughly 115 seconds, independent of user requests. This workload has relatively few spends. Proof-heavy histories require more local computation and can hit the range byte cap sooner.

### Controlled replay

Run `npm run build` and install the Playwright browser as in the project README. To regenerate the input, run `node tests/capture-scan.mjs` once. This optional command makes read-only public RPC requests and refuses to overwrite `test-results/517.json`. Alternatively, use an existing capture at that path. Then run `npm run bench:scan`. The replay itself is restricted to loopback. It starts a cache over the same captured records and compares two fresh Chromium profiles with 100 ms of added delay per HTTP request. Both profiles use v0.7.0. The JSON-only server returns an error to each initial range probe, exercising automatic fallback. A second scan in each profile verifies reuse of the encrypted cursor. Cache population is excluded from the scan timings.

On the same host the loopback replay took **46.784 s** over binary ranges and **289.733 s** over the JSON fallback, a 6.19× speedup. The fallback made 1,622 requests including the two unavailable-range probes. Both repeat scans used five RPC requests and fetched zero bodies. Repeat scans took 8.624 s and 13.414 s respectively. They run the same local replay work, so variation on repeats should not be attributed to the transport.

## Verification modes

The v0.8.0 comparison covers mainnet blocks 1 through 934, ending at `0x000000000000000024e38f8877795d9ff5082bc2b615a01971b7e7d9104aa2db`. These blocks contained 934 allocated rewards and 179 PrivateSpend actions. Both fresh Chromium 161 profiles restored the same unfunded test wallet. The live harness capped the advertised head at that block and fetched the original headers and complete actions through the public RPC. It timed each scan from the scan button to the inventory screen, including header replay, wallet unlock and encrypted storage.

| Mode | First scan | Same-tip rescan | First scan requests | First scan payload |
| --- | ---: | ---: | ---: | ---: |
| Enhanced | 231.423 s | 22.767 s | 28 | 38,451,949 bytes |
| Standard | 90.708 s | 19.796 s | 28 | 38,451,949 bytes |

Standard took 61% less time on the first scan (2.55× speedup). Both modes reached the same balance at block 934. Each made 14 range GETs and 14 JSON-RPC POSTs, including six chunk requests for three large blocks. Both repeated scans made five POSTs and fetched no bodies. Each result is a single observation on a shared cloud host. The two live runs overlapped, and CPU load varied during the runs. The savings depend on the number of spends. The same-tip results mostly measure common work such as header replay.

For a reproducible comparison without live network timing, use Node 24 and Playwright as described in the project README.

```sh
npm run build
node tests/capture-modes.mjs
npm run bench:modes
```

The capture command reads only public data, checks headers and body commitments against the pinned history, and creates `test-results/934.json` without overwriting an existing capture. It reconstructs the fields needed by the loopback cache from the binary pages and preserves the original large-block chunks. Keep the capture to repeat the benchmark offline. The replay times both modes in separate profiles with the same prefilled binary cache and no artificial delay. It checks the block, balance, request count, response bytes and cursor reuse. No mainnet submission is involved.

The short browser tests reject altered bodies in both modes and exercise resuming a Standard scan, rejecting an observer cache as a payment journal, and switching to Enhanced from genesis. The separate `npm run bench:wallet` test uses a funded synthetic history to check both modes before and after a loopback payment, including input reservations, nullifiers and recovered change.

## Thin mode

Run `npm run test:thin` after installing the build tools and Chromium as in the project README. This builds the native index and the extension. A new browser profile restores the disposable fixture, rejects an unapproved disclosure, verifies reward maturity, rejects a damaged path and proves an ordinary payment in the actual wallet worker. The loopback RPC passes the public carrier to the pinned native wallet for an independent proof and balance check. The test also checks a restart, the spent input, received change, rollback, and isolation from Enhanced. No mainnet transaction or personal key is involved.

To measure a first scan, build both components, obtain the public capture described under [Verification modes](#verification-modes) and run the following from the repository root.

```sh
node tests/thin-browser.mjs test-results/934.json
```

In a loopback replay of the same 934 blocks, the scanner populated its public index in 4.37 s. A fresh Chrome wallet displayed the estimated zero balance in 2.30 s after the index was ready. The timer includes filling the disposable passphrase, checking consent, unlocking, the server search and local processing. The six HTTP requests carried 5,218 bytes upstream and 46,408 bytes downstream in total, excluding headers. Of those response bytes, the snapshot used 28,751 binary bytes, or 38,551 bytes in its JSON envelope. The wallet matched no outputs and received the 179 public spend records. Matching notes add ciphertexts or reward openings and membership paths.

The earlier local-scanning modes each downloaded 38,451,949 bytes for the same history. The Thin replay used about 99.88% fewer response bytes. The earlier wall times include live network latency, so they cannot establish a timing speedup against this loopback run. The smaller download depends on trusting the scanner for completeness and sharing a long-lived decryption key. Proof generation when spending remains local.
