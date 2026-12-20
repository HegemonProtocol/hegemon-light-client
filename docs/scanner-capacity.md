# Thin scanner capacity on the dedicated RPC host

At SMZL height 2,013, the four-vCPU Hetzner RPC host handled **66 simultaneous scanner requests** with the configured two active workers and 64 waiting slots. Treat 32 simultaneous full-history scans as a planning target for roughly 2.5 seconds of server time on this history. Load, new blocks and growth in transfer volume can change these numbers.

## Measured bursts

Each row shows elapsed milliseconds until the last successful response, including queue time. Every request succeeded through 66. A burst of 80 produced 66 successes and 14 HTTP 429 responses for both scan windows.

| Concurrent requests | From genesis | From block 1,914 |
| ---: | ---: | ---: |
| 1 | 150 | 21 |
| 2 | 154 | 25 |
| 8 | 617 | 74 |
| 16 | 1,183 | 161 |
| 32 | 2,410 | 343 |
| 64, median of three runs | 4,541 | 603 |
| 66 | 4,866 | 648 |

At 64 requests the three full-history runs delivered 13.4–14.3 scans/s. The last 100 blocks delivered 105–107 scans/s, about 7.5 times the throughput. At 66, p95 response times were 4,677 ms and 617 ms. The old single worker took 139–147 ms per sequential full-history request at height 2,009. Parallelism mainly improved throughput. Starting later reduced the work per wallet.

The binary response was 144,111 bytes for both windows with these empty wallets. All public spend records remain necessary for the current client-side filtering design. The shorter scan skips old output decryption. It leaves proof generation and the shared index unchanged.

## Scope and limits

The test used distinct disposable address keys and the real mainnet index, with clients running on the same machine via loopback before switching public traffic to this service. Each client checked the tip before the timed POST. The harness validated the snapshot envelope and embedded block hash and height. During the full-history test, 154 interleaved local RPC head reads had a median of 1.8 ms, p95 of 21.1 ms and maximum of 67.5 ms. The pool peaked at about 98 MiB by cutover, with no service restarts. The existing public RPC and range cache stayed online.

These numbers measure scanner bursts. They exclude public TLS, network transit, wallet unlock, the other RPC calls, client processing and payment proving. Two concurrent Chromium profiles also completed scans via the public HTTPS hostname, in 3.33 s for genesis and 3.16 s for the last 100 blocks. The public proxy permits two concurrent scanner requests per IP and 20 requests per minute per IP with a burst allowance. A scan normally uses a GET and a POST. Multiple clients on a shared IP can hit those limits first. The node also has separate RPC quotas.

The test bursts completed at a stable tip. A tip change during a queued scan can require a fresh scan. The server queue expires after 15 seconds. The scanner does not retry key-bearing POSTs. Recheck capacity as the number of outputs grows.

These historical timings predate the 0.11.0 encrypted transport. The current benchmark includes encapsulation, server decryption and encrypted replies.

## Reproduction

Build the release index, verifier and test example from this branch. Run the [scanner service](../ops/public-rpc/hegemon-scan-pool.service) on an isolated loopback staging port on the RPC host. Wait for its status at port 8797 to match the upstream node at port 9944. The example uses publicly known deterministic secrets. Never fund these addresses or substitute personal keys.

```sh
cargo build --manifest-path wallet-reference/Cargo.toml --locked --release --example scan-fixtures
export BENCH_PIN="$(node ops/public-rpc/scan-keys.mjs public /etc/hegemon-scanner/mlkem1024.seed)"
wallet-reference/target/release/examples/scan-fixtures | node tests/bench-thin-pool.mjs pool
wallet-reference/target/release/examples/scan-fixtures | node tests/bench-thin-pool.mjs recent
```

The example can run on a build host with its stdout piped into the benchmark on the staging server over SSH. Set `BENCH_PIN` to the public pin for the scanner under test and keep its private credential on the scanner host. The optional baseline mode expects an encrypted scanner on port 8796. The normal browser client uses HTTPS alone.
