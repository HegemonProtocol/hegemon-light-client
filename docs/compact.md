# Compact wallet scanning

**Compact keeps your decryption and spending keys on this device and supports payments.** The RPC still decides which history the wallet sees. An incomplete or dishonest response can hide payments, show an incorrect balance or cause a spend to fail. There is no independent chain or proof verification of the downloaded history in Compact. Generating and checking your own payment proof still happens locally.

Choose **Home → Check balance**. After the first scan, select **Refresh** on Home to check again. Compact runs on both networks. If a Thin server previously received a key, it may still be able to read activity for that address.

## Mainnet benchmark

We replayed SMZL from genesis through block **3,520** with 6,013 actions. The pinned block hash was `0x00000000000000005dfecd09b1a98167a4bf4c19c738f9ad3b093123e73288e2`. All three profiles used the same disposable wallet and reported zero available notes at the same height.

| Mode | First scan | Bytes received | Requests | Repeat | Bytes received | Requests |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Thin | 2.37 s | 540,037 | 6 | 2.04 s | 540,037 | 6 |
| Compact | 6.60 s | 14,535,286 | 18 | 1.85 s | 7,386 | 4 |
| Standard | 13 min 42.19 s | 471,532,170 | 177 | 2 min 00.80 s | 7,488 | 5 |

Compact downloaded **96.9% less than Standard** on the first scan, saving 457 MB. Compared with Thin, Compact took another 4.24 seconds and downloaded 26.9 times as much data to keep note discovery on the device. The download size in Thin depends on the number of matches and the public nullifier history. Compact downloads the same records for each wallet requesting the same range. Transaction volume and ciphertext sizes affect it more than block height alone.

### How we measured

- Wallet v0.13.0, headless Chromium 161.0.8219.4 and Node.js 24.22.1 on a Linux cloud host with an Intel Xeon Platinum 8573C. The comparison ran one mode at a time with the same two logical CPUs available to the harness and Chromium. The host was shared. No transaction was being proved during the comparison.
- The read-only capture checked the public headers, body digests, action roots and terminal hash. We prepared the server indexes and Standard range cache before timing. The benchmark used loopback and no added latency. Each mode opened a new browser profile and restored the wallet before timing. Thin used an ephemeral loopback scanner key.
- The first scan went from clicking **Scan balance** to a visible result. It included the worker startup, wallet opening, RPC, scanning, verification for that mode and persistence. The repeat ran immediately with the same profile and no new blocks. Timing excludes first-time server indexing, wallet import, browser installation and human consent time.
- Bytes count the complete HTTP response bodies, including RPC metadata, headers or chunks downloaded by the wallet and the encrypted Thin reply. Request bodies, HTTP framing and TLS overhead are excluded. A real connection adds latency and transfer time.
- Each entry is a single observation. Earlier runs during development took 4.65 s for Thin, 17.04 s for Compact and 24 min 48.94 s for Standard. The earlier Standard scan overlapped a payment proof. Other work on the host continued during part of the sequential run. The request counts and bytes matched exactly across both sets of runs. Device load matters for timing.

The [raw measurements](compact-benchmark.json) include the source commit and build checksum. See the [capture instructions](../tests/README.md#compact-wallet-scans) and [benchmark code](../tests/bench-compact.mjs). The timed command was `taskset -c 3,4 npm run bench:compact -- standard thin compact` on Linux. Select available CPUs on your machine or omit the affinity setting.

## Live Compact checks

The final build also scanned through a temporary read-only loopback proxy that forwarded requests to the default public HTTPS RPC for each network and counted the replies. These runs include internet latency and proxy overhead. They used later tips and are separate from the fixed-height comparison.

| Network | Through block | Time | Bytes received | Requests |
| --- | ---: | ---: | ---: | ---: |
| Mainnet | 3,573 | 21.86 s | 14,686,871 | 18 |
| Testnet | 1,377 | 8.54 s | 634,438 | 10 |

The proxy allowed only public node and network metadata, block hash and header lookups, and Compact GETs. Neither run sent an address or a decryption key. The mainnet node advanced by one block while the scan was in progress. The wallet checked the original reference and reported that one more block was available.

### Comparing local Chrome builds

Build each revision with `npm run build`. Supply absolute paths to the unpacked extensions and a read-only loopback Compact service fixed to one mainnet tip. The benchmark refuses an endpoint that advertises submission or changes its reference block. It uses fresh temporary profiles and the same newly generated disposable backup for every run.

```sh
node tests/bench-chrome-local.mjs --before /path/to/base/dist/chromium \
  --after /path/to/change/dist/chromium --rpc http://127.0.0.1:19944/ --runs 4
```

Set `--chrome` to the absolute Google Chrome executable path outside the standard macOS installation. To separate a dependency change from scanner changes, add `--candidate` and `--combined` with the other two build directories. Four rounds balance run order across all four builds. Keep both the profiles and test node separate from any funded wallet.

First and repeat times start with the scan button click. Unlock timing starts with the unlock click after a page reload. Each stops when the refreshed balance is ready. The script checks the wallet identity, tip, empty inventory and page traffic, then prints timings in milliseconds and build hashes.

## What the benchmarked modes did

**Thin** sends the approved address decryption key to the pinned scanner. It receives matching records, paths and public spend identifiers. The scanner learns wallet activity.

**Compact** requests public block ranges containing reward openings, note commitments, encrypted outputs, transaction IDs and nullifiers. Chromium finds matching outputs, checks ownership, tracks maturity and spends, and builds the Merkle paths required for a payment. The server can see IP addresses, request timing and requested block ranges. Standard JSON-RPC alone cannot supply these pages. Both default RPCs expose the [Compact service](../ops/public-rpc/README.md#compact-wallet-ranges).

**Standard** on mainnet verifies the header chain and full action bodies and processes them locally. It relies on validating nodes for other users’ private transaction proofs and is view only. **Enhanced** also verifies those proofs and supports payments. Enhanced was outside this comparison.

## Resuming and sending

The wallet requests up to 256 blocks at a time. Before asking for another batch it saves the last processed height and block hash, public commitments, immature rewards, matched outputs and spends in an encrypted local cache. The cache is separate from the payment journal. The RPC sees the requested block ranges. It receives no list of your notes.

If a download stalls, the wallet retries from the same block with smaller requests. If retries run out, choose **Try again** on Home. If you closed the tab, reopen the same wallet in the same browser profile, keep the same network and node, and select **Home → Check balance** if the scan does not start automatically. The wallet checks the saved block hash and resumes at the next block. A partially downloaded batch is discarded. If the saved history no longer matches the chain, the cache is unreadable or you select **Settings → Rescan from genesis**, the scan starts over.

Only a complete scan through the selected tip can produce a balance or supply inputs for a payment. The wallet never automatically retries a payment submission.

The wallet uses up to four threads for independent note decryption attempts and large tree levels. It applies results in chain order, including rewards that have just matured. Devices without an isolated worker context use a single thread.

The encrypted cache can also hold the tree root and the paths for matched notes. An unchanged tip allows the wallet to reuse those paths without rewriting the cache. It still checks ownership, witnesses, spends and payment reservations. Authentication protects the local data. It cannot establish that the RPC supplied complete history.

New pages invalidate the saved tree. Older caches rebuild paths once from their saved commitments. If the paths would exceed the 32 MiB encrypted cache limit, the wallet saves only the original records and rebuilds paths on the next scan. Downgrading to a client that cannot read the additional fields triggers a fresh Compact scan.

Thin and Compact use the same local reservation journal. Rebuilding the balance cache leaves pending payments intact. A separate synthetic loopback test matured a 4 HGN reward, sent 1 HGN with a 0.00005 HGN fee, checked the proof with the native verifier, and found 2.99995 HGN in change. After the simulated chain rolled back, the input remained reserved in both modes. No real funds moved. See [verification details](verification.md#compact-scanning-on-both-networks).
