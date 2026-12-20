# Compact wallet scanning

**Compact keeps both keys on the device and supports payments.** The RPC still decides which history the wallet sees. An incomplete or dishonest response can hide payments, show an incorrect balance or cause a spend to fail. There is no independent chain or proof verification of the downloaded history in Compact. Generating and checking your own payment proof still happens locally.

To try it, open **Settings → Balance scanning → Compact** and choose **Balance & send → Scan balance**. The choice applies to all wallets on that network. Thin remains the default. If a Thin server already received a key, switching cannot revoke it. Use a fresh wallet in a local scanning mode if that matters to you.

## What each mode does

**Thin** sends the approved address decryption key to the pinned scanner. It receives matching records, paths and public spend identifiers. The scanner learns wallet activity.

**Compact** requests public block ranges containing reward openings, note commitments, encrypted outputs, transaction IDs and nullifiers. Chromium finds matching outputs, checks ownership, tracks maturity and spends, and builds the Merkle paths required for a payment. The server can see IP addresses, request timing and requested block ranges. Standard JSON-RPC alone cannot supply these pages. Both default RPCs expose the [Compact service](../ops/public-rpc/README.md#compact-wallet-ranges).

**Standard** on mainnet verifies the header chain and full action bodies and processes them locally. It relies on validating nodes for other users’ private transaction proofs and is view only. **Enhanced** also verifies those proofs and supports payments. Enhanced was outside this comparison.

## Resuming and sending

The encrypted Compact cache is separate from the Standard cache and the Enhanced journal. It includes public commitments, immature rewards, matched outputs and spend records. The wallet checks the cached block hash before fetching newer records. If history changes or the cache is unreadable, it restarts at genesis. After a successful scan you can also choose **Rescan → Rescan from genesis**. The current cache has a 32 MiB plaintext limit and tree reconstruction still uses the cached commitments. Larger histories will need further storage work.

Thin and Compact use the same local reservation journal. Rebuilding the balance cache leaves pending payments intact. A separate synthetic loopback test matured a 4 HGN reward, sent 1 HGN with a 0.00005 HGN fee, checked the proof with the native verifier, and found 2.99995 HGN in change. After the simulated chain rolled back, the input remained reserved in both modes. No real funds moved. See [verification details](verification.md#compact-scanning-on-both-networks).

## Benchmarking

Run the [loopback comparison](../tests/README.md#compact-wallet-scans) to measure first and repeat scans in Thin, Compact and Standard against the same mainnet snapshot. The benchmark uses a disposable wallet.
