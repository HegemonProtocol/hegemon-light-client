# Hegemon wallet testnet

The thin wallet uses one independently operated v0.12 development chain. Test HGN has no monetary value. This chain has one miner, no external peers, and no finality guarantee. Its operator can reset it. The testnet does not consume mainnet checkpoints or use the mainnet prover.

| Property | Value |
| --- | --- |
| HTTPS JSON-RPC | `https://testnet.hegemonprotocol.com/` |
| Scanner | [GET status and POST scans](https://static.77.36.222.5.clients.your-server.de/wallet-sync/v1/thin) |
| [Manifest](../../wallet-browser/testnet.json) | `development` with PrivateSpend only |
| Genesis | `0x4a815cc3651a6c042e6b088b7aaeba73eb9328792cd8bb242a909e1eab99c279` |
| Chain ID | `0xc76f13d908fd004f83314f759ac46ac5cb8ecb66a558fdc8d4d2f013e87bfe86` |
| Genesis timestamp | 2026-12-19 22:48:15 UTC |
| Initial target | `0x207fffff` |
| Manifest file SHA-256 | `e1a81fd783b6da703e61d22cd4030de94579c0d4ce4f0b7121fc6d9909b1d382` |

The manifest commits to the development profile, new timestamp, target, funding address and private payment parameters. Upstream permits a genesis message only on mainnet. The node name and wallet UI identify Testnet. Both wallet builds use the existing proof format and verification routines. The testnet engine accepts only this development manifest and genesis. It checks the upstream limit of 13 reference offsets. Its finite profile allows payments through height 5,000,000 with a separate total proof cap of 5,000,000. Count on a new network identity and an extension update for a reset.

## Operations

The HTTP root accepts a restricted set of JSON-RPC POSTs. The miner and raw RPC listen only on loopback. The wallet uses HTTPS directly. Nginx forwards only the root and the exact scanner path to the loopback gateway. The scanner and the browser both require the testnet genesis. As on mainnet, only a user-approved encrypted scan POST carries an address decryption key. Follow the [scanner credential instructions](../public-rpc/README.md#scanner-credentials) on this host with its own independent key and the testnet pin. Install the bundled crypto module, pin map and key loader with the testnet gateway. The [service unit](hegemon-testnet-scan.service) loads the seed through systemd. The server can observe incoming notes and change. Never send a mainnet wallet key to this test service. No public API can spend miner rewards.

The node's native public-submit RPC verifies transactions. The testnet scanner checks the local node's chain ID, genesis, parent links, canonical block hashes and action commitments. It relies on that node for consensus validation. A single native scan worker and a bounded waiting queue serve multiple clients. The index is unavailable during recovery. To avoid a full replay after each restart install `ops/public-rpc/index-cache.mjs` alongside the follower and enable [persistent public indexes](../public-rpc/README.md#optional-persistent-public-indexes) with a dedicated testnet cache and key.

From this checkout, run `node ops/testnet/check.mjs` to check the public RPC and scanner without a wallet. It checks the pinned genesis, manifest, submission capability and scanner tip, then prints the block time. The check makes read requests only. Compare the block time with UTC to detect a stalled chain.

Use the following commands on the testnet host to check operations. A healthy miner reports `threads` equal to 1. A zero instantaneous hash rate is normal between blocks. Compare the scanner's height and hash to the latest block.

```sh
systemctl is-active hegemon-testnet hegemon-testnet-scan nginx certbot.timer
timedatectl status
curl -fsS -H 'Content-Type: application/json' --data '{"jsonrpc":"2.0","id":1,"method":"hegemon_miningStatus","params":[]}' http://127.0.0.1:9944/
curl -fsS -H 'Content-Type: application/json' --data '{"jsonrpc":"2.0","id":1,"method":"hegemon_latestBlock","params":[]}' http://127.0.0.1:9944/
curl -fsS https://static.77.36.222.5.clients.your-server.de/wallet-sync/v1/thin
journalctl -u hegemon-testnet -u hegemon-testnet-scan -n 20 --no-pager
```

The [mining service](hegemon-testnet.service) uses one background mining thread and a CPU quota of half a core for the node. The [pacing patch](miner.patch) sleeps after a successful block. It allows an initial second between blocks until the first rewards mature, then waits 61 or 73 seconds before preparing fresh work, depending on current difficulty. Actual times include solving the block. Difficulty still retargets under native rules. No changes apply to proof acceptance, PoW validation or reward maturity. NTP must stay synchronized. The approved `HEGEMON_SEEDS` list for this isolated network is empty. Bootstrap authoring is intentional. Never join it to mainnet or public devnet seeds. Any future peers must share this genesis and the same approved testnet seed list to avoid forks.

## Sending requested test funds

Only provision an explicitly requested testnet address and amount. Ask for a complete 2,672-character `shca1` receiving address, never a backup, passphrase, spending key or scan key. All commands run privately on the testnet host. The root-only directory holds the encrypted wallet and a separate local unlock file. A host administrator can spend the test rewards. Never store real funds here.

1. In `/root/testnet-faucet`, run `./faucet.py status`. Inspect the synced height, available ordinary note positions and outstanding attempts. The tool pins the testnet genesis and contacts only the local node. Its unlock input comes from a protected file through the native CLI's terminal prompt.
2. Verify the recipient and fee. Amounts are integer atoms, with 100,000,000 atoms per test HGN. Choose one or two unreserved ordinary notes covering the amount plus fee. Split larger grants into separate payments. The native wallet returns change to the miner's wallet. Do not use an immature reward.
3. Prepare one candidate with the actual values substituted. This computes a real proof locally and can take several minutes.

```sh
./faucet.py ordinary --inputs POSITION --recipient "$ADDRESS" --amount ATOMS --fee FEE_ATOMS
```

4. Use the printed candidate ID once with `./faucet.py submit CANDIDATE_ID`. Retain the returned transaction ID. After the next block, run `./faucet.py attempts` and confirm the candidate has a mined height. Ask the recipient to rescan. If submission is uncertain, reconcile that attempt before considering any further payment. Never retry blindly.

## Rebuilding the existing deployment

Use a separate checkout of [Hegemon v0.12.0](https://github.com/Pauli-Group/Hegemon/tree/539c6c30def0f287e53eba093bc313dddbd3da48) at commit `539c6c30def0f287e53eba093bc313dddbd3da48` with its pinned Rust toolchain. Set `CLIENT` to the absolute root of this thin-client checkout. Build the node in the separate checkout. Apply the pacing patch once. Use the original release checkout for any production binaries.

```sh
git apply "$CLIENT/ops/testnet/miner.patch"
cargo build --locked --release -p hegemon-node --no-default-features --features development-candidate --bin hegemon-node
cargo build --locked --release -p wallet --features private-spend-dev-artifacts --bin private-spend
cd "$CLIENT"
cargo build --locked --release --manifest-path wallet-reference/Cargo.toml --target-dir target/testnet --features testnet --bin thin-index
```

Preserve the existing encrypted miner wallet, its unlock file, manifest, payout address and data directory. Stop services before swapping binaries. Keep the previous version for rollback. Restore the matching artifacts and restart the units if validation fails. Never generate replacement credentials for an existing chain.

- Place the node as `/opt/hgn-test/testnet-node` with the exact `testnet.json` and `miner.env` containing `HEGEMON_MINER_ADDRESS` from the full testnet wallet. The immutable funding address and solo miner address both belong to this wallet. Persistent block state lives in `/var/lib/hegemon-testnet`.
- Install the native operator wallet as `/root/testnet-faucet/private-spend` alongside [faucet.py](faucet.py), `wallet.db` and `unlock`. Use mode 0700 for the directory and executables and 0600 for data.
- Under `/opt/hgn-test/scan`, preserve the repository layout for `package.json`, `extension/rpc.js`, `ops/lib/{chain,rpc,verifier,thin,scanner-pins,scan-crypto}.js`, `ops/public-rpc/{gateway,scan-pool,scan-keys,thin,index}.mjs`, `ops/testnet/source.mjs` and [ops/testnet/server.mjs](server.mjs). Install `target/testnet/release/thin-index` there as `wallet-reference/target/release/thin-index`. Use Node.js 22 or newer with JSON source support. Keep the installed code root-owned and readable by the service accounts.
- Install both service units under `/etc/systemd/system`. Run `systemctl daemon-reload` and enable and start `hegemon-testnet` and `hegemon-testnet-scan`. Enable [the nginx site](site.nginx) with a valid certificate for its hostname. Keep ACME webroot validation on port 80, automated renewal and the nginx reload hook enabled. Check `nginx -t` before reloading.
- Validate the public identity, scan tip and a disposable wallet before distributing a new client. The user-facing build remains `npm run build` on the master branch.

### Compact mode

Follow the [Compact range deployment](../public-rpc/README.md#compact-wallet-ranges) with the testnet build, `testnet` installer argument and [testnet nginx location](compact.nginx). The service reads the local testnet chain and never receives scanner secrets. It uses the same pinned development genesis as the extension.
