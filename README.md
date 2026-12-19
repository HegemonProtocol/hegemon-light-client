# Hegemon Light Client

A Chromium extension for **Hegemon v0.12.0 SMZL**. Create a shielded wallet offline, verify STARK checkpoints and proof-of-work headers, and check action inclusion. Scan balances and prove ordinary HGN payments with the bundled WebAssembly wallet.

**Experimental and unaudited.** The [upstream release](https://github.com/Pauli-Group/Hegemon/releases/tag/v0.12.0) reports incomplete production qualification and paid mainnet testing. A balance reflects the chain you could retrieve and check. Use a validating node for independent consensus verification. Avoid using significant funds.

![The extension showing the verified STARK checkpoint and subsequent proof-of-work headers](docs/extension.png)

## Try it

This branch includes **[Thin mode](docs/thin-client.md)**, an opt-in experiment. Use the [branch build instructions](#build-from-thin-client) and a separate test wallet. The release ZIP on master lacks this mode. A Thin scanner receives an address decryption key and can read past and future incoming notes and change. Enhanced remains the default.

1. [Build this branch from source](#build-from-thin-client). Load the generated directory directly or extract the ZIP in a separate test profile.
2. Open `chrome://extensions` in a desktop Chromium browser. Enable **Developer mode**, select **Load unpacked**, and choose the directory containing `manifest.json`, `verifier.wasm`, `wallet.wasm` and `wallet-engine.wasm`. For a local build, that directory is `dist/chromium`. Managed browsers may prohibit unpacked extensions.
3. Open **Hegemon Light Client** from the extensions menu. A fresh installation shows **Ready to sync** and height **0** even with the node offline. This is the bundled genesis checkpoint.
4. New installs use the [public mainnet RPC](https://static.176.218.29.2.clients.your-server.de/) for manual header sync and action lookup. Upgrades keep saved settings. Choose **RPC nodes → Use public RPC → Save nodes** to switch. To use the explorer and STARK archive, select **Use public explorer**, keep **Use STARK checkpoints with the explorer** checked and grant access when saving.
5. Select **Sync headers** and keep the tab open. With STARK checkpoints enabled, the client verifies the checkpoint on your device, compares the block hash with the explorer and checks each newer header. **View checkpoint** opens the proved block. An unavailable or invalid download triggers ordinary header verification from the last verified point.

The [public STARK archive](https://hegemon-proofs.effortlesshornbill4.chatgpt.site/) works alongside the [mainnet explorer](https://hegemonprotocol.com/explorer/). Both see your IP. Only the explorer receives requested heights. The proof compresses earlier history, so individual headers before the checkpoint are unavailable for lookup. Uncheck the option before syncing for full history. To rebuild a proof-based cache, use **RPC nodes → Resync from genesis**. This clears the cache after confirmation and disables new proof downloads.

For local-only use, explicitly enter `http://127.0.0.1:9944/` in both the dashboard and wallet and disable the public sources. Keep secrets out of URLs. A second independent provider can reveal stale views.

For **action inclusion**, add a full RPC source in either slot, then enter the block height and an action ID with `0x` followed by 96 hex characters. The explorer omits the full action bodies. The extension never sends your ID to a lookup service.

An RPC node must serve the [v0.12.0 chain](https://github.com/Pauli-Group/Hegemon/blob/539c6c30def0f287e53eba093bc313dddbd3da48/config/mainnet/0.12/smzl.pins.json) and allow the six read methods in [Verification](docs/verification.md). Legacy, development, provisional and v0.11 nodes are intentionally rejected.

## Create a wallet

Wallet setup works offline as of v0.4.0. You can skip header sync and RPC permissions. Use a separate path and test profile for this experiment. After rebuilding the experiment in that path, click **Reload** in `chrome://extensions` and reopen the dashboard.

1. Select **Wallet** in the top bar. Use a trusted browser profile and a long, unique passphrase of at least 12 characters. Confirm it and select **Create wallet**.
2. Choose **Download encrypted backup**. Store `hegemon-wallet.db` outside the project and keep a separate offline copy. The build replaces `dist/chromium`. Keep the passphrase in a different safe place. **Recovery requires both the file and passphrase. There is no seed phrase or password reset.**
3. Select the file you just saved. The extension compares every byte with the encrypted local wallet before showing address zero. If interrupted, reopen **Wallet** and unlock to resume.
4. Use **Copy address** or **Save .txt** to share the complete 2,672-character `shca1` address on one line. Keep the .db file private. Check the full address in the native wallet before receiving any funds.

Use **Lock wallet** when finished. The page locks on reload or after five minutes of inactivity. One encrypted wallet is stored per extension installation in the browser profile. Resetting the header cache leaves it intact. Removing the extension, clearing its storage or changing the unpacked path may lose access to that copy.

![The local wallet creation form in Chromium](docs/wallet.png)

## Scan and send HGN

The explorer and STARK archive cover headers. They omit the encrypted action bodies a wallet needs and provide no broadcast method. You can use a remote Hegemon **v0.12.0 SMZL** RPC without running your own full node. The default wallet RPC is `https://static.176.218.29.2.clients.your-server.de/`. It is a dedicated public-submit node. The proof publisher and its private RPC are separate.

Choose a verification mode in **Wallet → Balance & send**. Enhanced and Standard check proof of work, the header chain and the complete ordered actions. Thin trusts a chosen server for history and note discovery. All three use local nullifier matching and enforce reward maturity.

| Mode | What checks PrivateSpend proofs | Best use |
| --- | --- | --- |
| **Enhanced** (default) | Your browser independently checks each proof | Sending, importing payment history or checking a payment you received |
| **Standard** (view only) | You rely on full nodes to reject invalid spends | Quickly checking an estimated balance |
| **[Thin](docs/thin-client.md)** (experimental) | Full nodes validate history. Chromium proves and verifies your own spend. | Scanning and sending with a trusted scanner and reduced privacy |

For Thin, follow the [separate setup](docs/thin-client.md#try-it-on-loopback). The public RPC at `https://static.176.218.29.2.clients.your-server.de/` also offers a Thin scanner. Enter that root URL only if you trust its operator with a long-lived decryption key. The instructions below cover local scanning.

**Switch to Enhanced** and scan before relying on a Standard estimate. A chain with valid work could contain invalid transactions. The current STARK checkpoints cover headers only. Enhanced resumes from the last Enhanced scan, or from genesis if necessary. Standard and Thin never advance that cursor. If you intend to send immediately, start with Enhanced to avoid scanning the same history twice.

Enhanced and Standard use [cached binary ranges](ops/public-rpc/README.md#binary-wallet-cache) of up to 256 blocks with JSON-RPC fallback. The action IDs commit to the full inline proofs, so both download the same bytes. The [scan benchmark](tests/README.md#verification-modes) compares local verification time.

1. Install the extension or rebuild this branch in the same directory and reload it in `chrome://extensions`. Complete the backup check. No separate wallet program or native messaging permission is needed.
2. Open **Wallet → Balance & send**. Keep the prefilled public RPC or choose a custom HTTPS or loopback endpoint. To cross-check the chain, first sync the dashboard with the explorer and STARK checkpoint.
3. Enter your passphrase and select **Scan balance**. The first scan downloads public block data from genesis. Leave the tab open. Later scans resume from the saved history for that mode. If a scan pauses after a 2,048-header page, scan again. **Lock wallet** stops the operation.
4. Check the scanned block, available HGN, immature rewards and reserved amounts. **Send HGN** requires a current public-submit endpoint. Enter the full shielded address, amount and fee with up to eight decimal places. A payment can spend one or two ordinary notes. Change goes back to address zero.
5. Check the recipient, RPC, amount, fee and total. Confirm with your passphrase and **Prove and send**. Keep the tab open. Proving can take several minutes and substantial RAM. The wallet rechecks the chain before submission and discards an unsubmitted proof if its reference has expired. **Rescan** to check inclusion after RPC acceptance.

**What is the proof for?** HGN is held in encrypted notes. To spend them, the browser constructs a PrivateSpend proof that the inputs belong to the committed note tree, the spender is authorized and the input value covers the recipient, change and public fee exactly. Public nullifiers let the network detect a second spend of the same note. The spending key stays on your machine. Enhanced and Standard keep note decryption local. In Thin, the scanner can see incoming amounts and change. Chromium checks the returned notes and observed spends. It does not generate a payment proof. The public STARK checkpoints cover header history separately.

On our [offline test](tests/README.md#proof-benchmark), one browser proof with four workers took **4 minutes 42 seconds** and grew WASM memory to **1.58 GiB**. Budget additional RAM for Chromium. The v0.12 node permits up to 12 newer blocks at the inclusion parent. Slow devices, suspended tabs or a fast chain can make a payment expire. There is no remote proving fallback.

**If a payment is interrupted or unconfirmed**, avoid paying again from another copy. The browser records the reservation before releasing a completed transaction. There is no automatic resend. Rescan against a current source and preserve the encrypted working copy. If needed, inspect a private copy with the v0.12 `private-spend --wallet /path/to/working.db attempts` command. A rejected transaction can leave a reservation outstanding. The original backup can recover keys and confirmed notes, but lacks pending-payment history. Thin reservations live only in the current profile. Wait for independent confirmation of any Thin payment before switching profiles or versions.

### Moving from v0.5 or another profile

Stop using the previous wallet before switching. Restore the original encrypted backup if the new profile needs it. **Before the first scan**, choose **Enhanced**, expand **Move an existing payment history** and select the latest encrypted working `.db` for this exact backup. Only the first Enhanced scan can import a working file. The wallet authenticates it, checks the address, and rechecks the cursor against the chain. If you have no outstanding payments, you can instead start with the original backup and rescan from genesis.

The v0.5 installer stored working copies under **Hegemon Light Client / extension ID / wallets** in the account’s local application data directory. This is typically `~/.local/share` on Linux, `~/Library/Application Support` on macOS or `%LOCALAPPDATA%` on Windows. The filename is the SHA-256 of the original backup followed by `.db`. Upgrading leaves these files untouched. For later transfers between profiles, use **Download encrypted working copy** after an Enhanced scan. Keep your original backup too.

### Recovery and native use

On a fresh profile, select **Wallet → Restore from backup** and supply your original encrypted .db file and passphrase. This also lets you rehearse recovery without touching the first profile. The initial restore screen accepts only the original backup. Import any working copy separately on the first Enhanced scan.

The backup is a full [Hegemon v0.12.0 wallet](https://github.com/Pauli-Group/Hegemon/tree/539c6c30def0f287e53eba093bc313dddbd3da48/wallet) in native store format v20, with address zero registered. From the native repository, run this offline check on a **private working copy** of the file. Enter the passphrase when prompted.

```sh
./target/release/private-spend --wallet /path/to/working-copy.db bootstrap-address --index 0
```

Compare the entire returned address with the saved text. After using the native wallet, retain and back up its updated store. The extension's original backup does not track subsequent addresses, local notes or transaction records. Avoid using two copies for spending.

## Troubleshooting

**Check installation** or **Verifier unavailable** with a blank height. GitHub's **Code → Download ZIP** contains source code. The `extension` source directory has a manifest but lacks the compiled verifier. Version 0.1.0 incorrectly reported an RPC and cache error when that file was missing. Disable the incomplete copy in `chrome://extensions` and [load the built package](#try-it). Keep the extracted files together. If you replaced an installation in the same folder, click its reload icon and reopen the dashboard. There is no need to clear your cache.

**Sync failed** at `127.0.0.1:9944`. This is the computer running Chromium. If there is no local node, open **RPC nodes**, choose **Use public RPC**, save and sync again. Alternatively use **Use public explorer** for headers. Keep your clock accurate.

## What is checked

| Result | What it establishes |
| --- | --- |
| Pinned genesis | The starting block and consensus parameters compiled into this version. |
| STARK verified | The pinned RISC Zero guest proved the header transitions from SMZL genesis through the displayed checkpoint. The client also verified the restart state and tip header. |
| PoW verified | The headers after genesis or the proved checkpoint passed local difficulty, chain, history, time and work checks. |
| Included | The ID appears in the ordered action list committed by that header. |
| ID absent | The entire authenticated list for that block excludes this ID. A failed download never counts as absence. |

The bundled wallet checks its own spend proof. Enhanced and Standard reconstruct inventory from authenticated action data. Thin displays a server-dependent estimate. The client does **not** execute every block, independently validate all transactions and rewards, or guarantee finality. A valid header can commit to invalid state. A malicious source can hide a stronger branch.

## Build from thin-client

Use Git, tar, a native C compiler, Node.js 24, npm and rustup. The toolchain file pins Rust 1.91.1 and both WebAssembly targets. The initial Cargo build downloads the upstream Hegemon repository at a fixed commit.

```sh
git clone --branch thin-client https://github.com/willpiam/hegemon-light-client.git
cd hegemon-light-client
npm ci --ignore-scripts
npm run build
```

Load `dist/chromium` or extract `dist/hegemon-light-client.zip`. The build checks the compiled genesis, remaps local Rust paths and writes a SHA-256 checksum beside the archive. On Linux, run `(cd dist && sha256sum --check hegemon-light-client.zip.sha256)` to check the archive against that local build.

```sh
npm exec -- playwright-core install --no-shell chromium
npm run check
npm run test:thin     # optional, exercises the scanner and a loopback payment
npm run bench:wallet  # optional, builds and checks real offline Rust and Chromium proofs
```

The full check runs formatting, Clippy, Rust tests, native RPC replay through WebAssembly and headless extension tests. See [test provenance](tests/README.md) for the separate CPU rehearsal build. Only the release build produces a ZIP.

## Privacy and trust

- The browser stores an encrypted backup, a backup confirmation and a separate encrypted working copy with notes and payment attempts. Standard uses an additional encrypted balance cache. Thin uses a separate encrypted payment log. The local wallet runs in a dedicated worker for each operation. There is no injected script, website wallet connection, analytics or remote executable code.
- Chromium grants access to the dedicated public RPC hostname and IPv4 loopback on installation. Other hosts require explicit permission. JSON-RPC POSTs, binary range GETs and opt-in Thin requests go through the Manifest V3 service worker only when you request an operation. Host grants span ports. The selected URLs are used without credentials, cookies or redirects.
- Operators see your IP, timing, block requests and any public transaction you submit. Action lookup downloads a whole action body without sending the searched ID. Enhanced and Standard never query by address, viewing key or note. Each approved Thin scan discloses the primary address decryption key and recipient tag to the server displayed in the wallet. Correlating scans with submissions can still reveal activity.
- The extension stores endpoint URLs, the original checkpoint bytes when used as a starting point and subsequent header inputs in the browser profile. It rechecks these locally on opening. Closing the tab ends the work. There is no background polling.

See [Verification](docs/verification.md) for the proof format, trust assumptions and wallet limitations. [Publisher operations](ops/README.md) covers the separate, outbound-only archive updater.
