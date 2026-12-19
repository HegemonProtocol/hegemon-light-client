# Hegemon Light Client

A Chromium extension for **Hegemon v0.12.0 SMZL**. Create a shielded wallet offline, verify STARK checkpoints and proof-of-work headers locally, or check if a known 48-byte action ID is included in a block.

**Experimental and unaudited.** The extension cannot tell you whether a payment is valid or spendable. Use Hegemon's native wallet with a validating node for scanning, balances and spending.

![The extension showing the verified STARK checkpoint and subsequent proof-of-work headers](docs/extension.png)

## Try it

1. Extract **hegemon-light-client.zip**. To get it from [GitHub Actions](https://github.com/willpiam/hegemon-light-client/actions/workflows/verify.yml?query=branch%3Amaster+event%3Apush), select a successful push to `master` and download **hegemon-light-client** under **Artifacts**. Extract the outer archive, then the ZIP inside it. Alternatively, [build from source](#build-from-master).
2. Open `chrome://extensions` in a desktop Chromium browser. Enable **Developer mode**, select **Load unpacked**, and choose the directory containing `manifest.json`, `verifier.wasm` and `wallet.wasm`. For a local build, that directory is `dist/chromium`. Managed browsers may prohibit unpacked extensions.
3. Open **Hegemon Light Client** from the extensions menu. A fresh installation shows **Ready to sync** and height **0** even with the node offline. This is the bundled genesis checkpoint.
4. **Without a local node**, select **Use public explorer**. Leave **Use STARK checkpoints with the explorer** checked, select **Save nodes** and allow the explorer and proof archive. If upgrading from 0.2.0, open **RPC nodes** to enable the new option. Existing settings never grant a new permission automatically.
5. Select **Sync headers** and keep the tab open. The client verifies the checkpoint on your device, compares the block hash with the explorer and checks each newer header. **View checkpoint** opens the proved block. An unavailable or invalid download triggers ordinary header verification from the last verified point.

The [public STARK archive](https://hegemon-proofs.effortlesshornbill4.chatgpt.site/) works alongside the [mainnet explorer](https://hegemonprotocol.com/explorer/). Both see your IP. Only the explorer receives requested heights. The proof compresses earlier history, so individual headers before the checkpoint are unavailable for lookup. Uncheck the option before syncing for full history. To rebuild a proof-based cache, use **RPC nodes → Resync from genesis**. This clears the cache after confirmation and disables new proof downloads.

For local-only use, keep `http://127.0.0.1:9944/` or configure a compatible read-only HTTPS RPC source. Keep secrets out of URLs. An independent second node can help detect stale views and supply data missing from the explorer.

For **action inclusion**, add a full RPC source in either slot, then enter the block height and an action ID with `0x` followed by 96 hex characters. The explorer omits the full action bodies. The extension never sends your ID to a lookup service.

An RPC node must serve the [v0.12.0 chain](https://github.com/Pauli-Group/Hegemon/blob/539c6c30def0f287e53eba093bc313dddbd3da48/config/mainnet/0.12/smzl.pins.json) and allow the six read methods in [Verification](docs/verification.md). Legacy, development, provisional and v0.11 nodes are intentionally rejected.

## Create a wallet

Wallet setup works offline as of v0.4.0. You can skip header sync and RPC permissions. If you already load `dist/chromium`, build the updated `master` in the same directory and click **Reload** in `chrome://extensions`. Reopen the dashboard.

1. Select **Wallet** in the top bar. Use a trusted browser profile and a long, unique passphrase of at least 12 characters. Confirm it and select **Create wallet**.
2. Choose **Download encrypted backup**. Store `hegemon-wallet.db` outside the project and keep a separate offline copy. The build replaces `dist/chromium`. Keep the passphrase in a different safe place. **Recovery requires both the file and passphrase. There is no seed phrase or password reset.**
3. Select the file you just saved. The extension compares every byte with the encrypted local wallet before showing address zero. If interrupted, reopen **Wallet** and unlock to resume.
4. Use **Copy address** or **Save .txt** to share the complete 2,672-character `shca1` address on one line. Keep the .db file private. Check the full address in the native wallet before receiving any funds.

Use **Lock wallet** when finished. The page locks on reload or after five minutes of inactivity. One encrypted wallet is stored per extension installation in the browser profile. Resetting the header cache leaves it intact. Removing the extension, clearing its storage or changing the unpacked path may lose access to that copy.

![The local wallet creation form in Chromium](docs/wallet.png)

### Recovery and native use

On a fresh profile, select **Wallet → Restore from backup** and supply your original encrypted .db file and passphrase. This also lets you rehearse recovery without touching the first profile. The extension refuses to overwrite a wallet or import a database with transaction history.

The backup is a full [Hegemon v0.12.0 wallet](https://github.com/Pauli-Group/Hegemon/tree/539c6c30def0f287e53eba093bc313dddbd3da48/wallet) in native store format v20, with address zero registered. From the native repository, run this offline check on a **private working copy** of the file. Enter the passphrase when prompted.

```sh
./target/release/private-spend --wallet /path/to/working-copy.db bootstrap-address --index 0
```

Compare the entire returned address with the saved text. After using the native wallet, retain and back up its updated store. The extension's original backup does not track subsequent addresses, local notes or transaction records. Avoid using two copies for spending.

## Troubleshooting

**Check installation** or **Verifier unavailable** with a blank height. GitHub's **Code → Download ZIP** contains source code. The `extension` source directory has a manifest but lacks the compiled verifier. Version 0.1.0 incorrectly reported an RPC and cache error when that file was missing. Disable the incomplete copy in `chrome://extensions` and [load the built package](#try-it). Keep the extracted files together. If you replaced an installation in the same folder, click its reload icon and reopen the dashboard. There is no need to clear your cache.

**Sync failed** at `127.0.0.1:9944`. This is the computer running Chromium. If there is no local node, open **RPC nodes**, select **Use public explorer**, save, grant the permission and sync again. Keep your clock accurate. If the explorer rate limits requests, wait a minute before resuming.

## What is checked

| Result | What it establishes |
| --- | --- |
| Pinned genesis | The starting block and consensus parameters compiled into this version. |
| STARK verified | The pinned RISC Zero guest proved the header transitions from SMZL genesis through the displayed checkpoint. The client also verified the restart state and tip header. |
| PoW verified | The headers after genesis or the proved checkpoint passed local difficulty, chain, history, time and work checks. |
| Included | The ID appears in the ordered action list committed by that header. |
| ID absent | The entire authenticated list for that block excludes this ID. A failed download never counts as absence. |

The client does **not** run the SmallWood transaction verifier, execute blocks, validate rewards, check unspent notes, reconstruct a wallet balance or guarantee finality. A valid header can commit to invalid state. A malicious source can hide a stronger branch. An inclusion result refers to one block hash and may change after a reorganization.

## Build from master

Use Git, a native C compiler, Node.js 24, npm and rustup. The toolchain file pins Rust 1.91.1 and the WebAssembly target. The initial Cargo build downloads the upstream Hegemon repository at a fixed commit.

```sh
git clone --branch master https://github.com/willpiam/hegemon-light-client.git
cd hegemon-light-client
npm ci --ignore-scripts
npm run build
```

Load `dist/chromium` or extract `dist/hegemon-light-client.zip`. The build checks the compiled genesis, remaps local Rust paths and writes a SHA-256 checksum beside the archive. On Linux with Node.js 24, compare the result of `sha256sum dist/hegemon-light-client.zip` with the build log for the same commit in [GitHub Actions](https://github.com/willpiam/hegemon-light-client/actions/workflows/verify.yml). The Actions artifact wraps the extension ZIP and its checksum in an outer archive. Extract the outer archive first.

```sh
npm exec -- playwright-core install --no-shell chromium
npm run check
```

The full check runs formatting, Clippy, Rust tests, native RPC replay through WebAssembly and headless extension tests. See [test provenance](tests/README.md) for the separate CPU rehearsal build. Only the release build produces a ZIP.

## Privacy and trust

- The wallet creates keys on the device and stores only the encrypted file and backup confirmation. No transaction signing, injected page scripts, website wallet connection, analytics or remote executable code.
- The extension can reach IPv4 loopback by default. Other supported hosts require an explicit Chromium permission. Chrome scopes those grants to the scheme and host across ports. Only the configured URLs are used.
- Source operators see your IP, block requests and timing. The action ID stays local. A lookup downloads the whole requested action body from an RPC source.
- The extension stores endpoint URLs, the original checkpoint bytes when used as a starting point and subsequent header inputs in the browser profile. It rechecks these locally on opening. Closing the tab ends the work. There is no background polling.

See [Verification](docs/verification.md) for the proof format, trust assumptions and wallet limitations. [Publisher operations](ops/README.md) covers the separate, outbound-only archive updater.
