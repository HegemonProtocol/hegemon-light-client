# Aggregate transaction validity in Chromium

Offline experiment for SMZL v0.12.0. See the [relay report](https://github.com/willpiam/hegemon-ethereum-bridge/blob/experiment/aggregated-transaction-validity/hegemon-to-ethereum-relay-implementation/rust/validity/REPORT.md) and [guest, public inputs and runner](https://github.com/willpiam/hegemon-ethereum-bridge/tree/experiment/aggregated-transaction-validity/hegemon-to-ethereum-relay-implementation/rust/validity).

The experimental WASM verifier pins a separate guest [image ID](image-id.txt) and only accepts a bounded RISC Zero succinct receipt matching the expected range journal. The control replays the archived explorer headers from the pinned genesis, independently of the relay. It covers **blocks 1–2, two rewards and zero PrivateSpends**. The relay separately executed the expensive PrivateSpend cases and proved one segment of a spend. There is no complete spend receipt.

The lab dispatch is available only with the `validity-lab` feature on the release network. No extension code calls it. The output cannot update sync, unlock payments or replace Enhanced checks. The guest checks a subset of historical actions. It lacks authenticated cross-range state, maturity, global spent history and compact wallet data commitments. A wallet must still create and verify its own proof for a new spend.

## Observed result

Chromium 161 verified the [223,330-byte receipt](evidence/1-2.receipt) in 53.7 ms on the first call and 55.7 ms at the median of five warm calls. Its WASM instance had 2.5 MiB of linear memory at the end of the test. The relay took 5 h 44 min 54 s to generate that control on a shared four-CPU host. Batching six spends in the separate execution benchmark saved only 9.15% of padded cycles. Direct proving is too expensive to keep up with the sampled history.

The ordinary `npm run check` suite passed. The default extension ZIP matched the existing v0.8.0 master build byte for byte, with SHA-256 `8ebf2a61b90a6050526b7c5d8578fee8f1e59c43e7b2cee04c1fd7210aa78bff`.

## Check the control offline

From the light client repository root, use Node 22+ and the pinned Rust toolchain. Install dependencies and Chromium once.

```bash
npm ci --ignore-scripts
npm exec -- playwright-core install --no-shell chromium
./experiments/validity/build.sh
node experiments/validity/test.mjs
node experiments/validity/browser.mjs
```

The first test derives the expected journal, rejects disconnected history, checks count binding and keeps header checkpoints separate. The browser test launches headless Chromium with network requests blocked. It replays a separate local [explorer capture](../../tests/fixtures/explorer.json) with the normal PoW verifier. It times six calls on one WASM instance. Module load and header replay are outside the receipt timer. It checks the range and spend count, then requires rejection of a different action root, a corrupted seal and a truncated receipt. [Recorded result](evidence/chromium.json) includes the first and five warm calls in milliseconds. The memory figure covers the WASM allocation at the end of the test. It excludes the rest of the browser.

To confirm the packaged extension excludes both experiment operations, run the following commands.

```bash
npm run build
node experiments/validity/release.mjs
```

## Rebuild the public inputs

Use the release build above to capture the first 934 mainnet blocks through the existing read-only public interface. Skip capture if `test-results/934.json` already exists. The script refuses to overwrite it.

```bash
node tests/capture-modes.mjs
./experiments/validity/build.sh
node experiments/validity/prepare.mjs test-results/934.json test-results/validity
node experiments/validity/test.mjs test-results/validity
```

[prepare.mjs](prepare.mjs) verifies header PoW and complete action body commitments from genesis. It pins the block 934 hash and emits selected public ranges, transaction counts, timestamps and independent expected journals. For each `FIRST-COUNT` prefix, `.in` is the public guest input, `.expected` is the 52-byte journal, and `.json` contains the locally derived tip sequence. The guest gets no authority to choose those tips. The scripts never load wallet keys.

Compare the generated `.in` and `.expected` files to the relay fixtures. To benchmark a freshly proved control, run `node experiments/validity/browser.mjs /path/to/1-2` with the relay receipt next to that prefix. The control always verifies blocks 1 and 2 against local explorer history. If a new build has a different image ID, investigate the compiler and inputs before reconsidering the pin.
