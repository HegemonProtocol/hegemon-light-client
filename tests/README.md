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

`npm run test:host` runs the native tests followed by Chromium on Linux after the release build. The Rust test supplies synthetic action bodies, hashes and a disposable encrypted reward to the pinned wallet. It checks tamper rejection, maturity, a real proof, exact acknowledgement, change, inclusion and rollback. It never broadcasts. The synthetic headers in this test do not exercise proof of work.

`fixtures/wallet-identity.json` contains public fields from an isolated v0.12.0 node's configuration and private-spend parameter replies. `host-browser.mjs` registers the real helper in an isolated home and pre-grants native messaging in a temporary extension copy to avoid the OS prompt. It uses a loopback fixture by default. For a real isolated genesis node set `HGN_LOCAL_WALLET_RPC` to its 127.0.0.1 URL. A separate payment UI rehearsal simulates funds and proof framing. It sends the test envelope through the actual service worker only to a loopback fixture. The dashboard test checks that its requests cannot access the wallet submission method. `payments.test.mjs` checks the HTTP allowlist and acknowledgement handling with an inert carrier and mock upstream.

After installing the prerequisites in the project README, run `npm run check`. The suite checks the release pins, replay and fork ordering, header mutation rejection, RPC errors and bounds, action inclusion and absence, cache restoration, host access and tab behavior. Browser captures are written under `test-results`. Browser tests run against a temporary profile only.
