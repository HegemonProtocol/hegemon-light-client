# Compact wallet scanning

**Compact keeps your decryption and spending keys on this device and supports payments.** The RPC still decides which history the wallet sees. An incomplete or dishonest response can hide payments, show an incorrect balance or cause a spend to fail. There is no independent chain or proof verification of the downloaded history in Compact. Generating and checking your own payment proof still happens locally.

Compact is the default in v0.13.1 for each network without a saved preference. Choose **Balance & send → Scan balance** to get started. To switch, open **Settings → Balance scanning**. The choice applies to all wallets on that network. If a Thin server already received a key, switching cannot revoke it. Use a fresh wallet in a local scanning mode if that matters to you.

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

## What each mode does

**Thin** sends the approved address decryption key to the pinned scanner. It receives matching records, paths and public spend identifiers. The scanner learns wallet activity.

**Compact** requests public block ranges containing reward openings, note commitments, encrypted outputs, transaction IDs and nullifiers. Chromium finds matching outputs, checks ownership, tracks maturity and spends, and builds the Merkle paths required for a payment. The server can see IP addresses, request timing and requested block ranges. Standard JSON-RPC alone cannot supply these pages. Both default RPCs expose the [Compact service](../ops/public-rpc/README.md#compact-wallet-ranges).

**Standard** on mainnet verifies the header chain and full action bodies and processes them locally. It relies on validating nodes for other users’ private transaction proofs and is view only. **Enhanced** also verifies those proofs and supports payments. Enhanced was outside this comparison.

## Resuming and sending

The encrypted Compact cache is separate from the Standard cache and the Enhanced journal. It includes public commitments, immature rewards, matched outputs and spend records. The wallet checks the cached block hash before fetching newer records. If history changes or the cache is unreadable, it restarts at genesis. After a successful scan you can also choose **Rescan → Rescan from genesis**. The current cache has a 32 MiB plaintext limit and tree reconstruction still uses the cached commitments. Larger histories will need further storage work.

Thin and Compact use the same local reservation journal. Rebuilding the balance cache leaves pending payments intact. A separate synthetic loopback test matured a 4 HGN reward, sent 1 HGN with a 0.00005 HGN fee, checked the proof with the native verifier, and found 2.99995 HGN in change. After the simulated chain rolled back, the input remained reserved in both modes. No real funds moved. See [verification details](verification.md#compact-scanning-on-both-networks).
