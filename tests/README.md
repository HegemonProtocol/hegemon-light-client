# Test provenance

The extension ZIP is built for the v0.12.0 release identity only. The test suite builds a separate unpacked extension under `target/vectors` with the upstream CPU rehearsal identity selected at compile time. No RPC or settings field can select the other identity. The build checks the resulting Wasm genesis before writing either directory. The tests require the release module to reject the rehearsal chain.

## Captures

All native results come from [Pauli-Group/Hegemon at v0.12.0](https://github.com/Pauli-Group/Hegemon/tree/539c6c30def0f287e53eba093bc313dddbd3da48).

- `fixtures/genesis.json` contains the actual `chain_getHeader` and `hegemon_latestBlock` responses from an isolated ordinary release node at H0, using the release SMZL manifest with no peers and safe loopback RPC. To repeat the browser check against your own isolated H0 node, set `HGN_LOCAL_GENESIS_RPC` to its loopback URL before running the browser tests.
- `fixtures/native.json` and `fixtures/fork.json` are independent local rehearsal chains with a common genesis. The upstream node prepared and imported three blocks using its existing in-process CPU test configuration and public test payout address. The export captures header, timestamp, reward and chunk RPC results. The standard action-body method does not serve the genesis sentinel, so its chunk is null. The files contain public data only.
- The tests replay those bytes through a loopback server. It reverses JSON-RPC batch replies. No test requires a public node or a private key. The release network has a much harder initial target. The exercised post-genesis headers do not constitute a live mainnet sync.

## Regenerate the CPU vectors

Use a disposable copy of the upstream source at the exact tag above and its locked toolchain. Append the contents of `fixtures/export_native.rs` to the upstream test module `node/src/native/mainnet_launch_tests.rs`. From that upstream workspace run the following command with an absolute destination.

```sh
HGN_VECTOR_PATH="$PWD/native.json" cargo test --release --locked -p hegemon-node --lib export_light_client_vectors
```

Repeat with `fork.json` as the destination for the second capture. Run with no inherited node configuration. The test uses a temporary store and opens no public peer or RPC listener. It uses the upstream test-only CPU profile. Fresh timestamps and ciphertexts change the hashes. Keep the file together as a complete chain and run the verifier tests before accepting a recapture. No production node changes are needed.

## Checks

After installing the prerequisites in the project README, run `npm run check`. The suite checks the release pins, replay and fork ordering, header mutation rejection, RPC errors and bounds, action inclusion and absence, cache restoration, host access and tab behavior. Browser captures are written under `test-results`. Browser tests run against a temporary profile only.
