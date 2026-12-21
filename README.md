# Hegemon Wallet

A self-custodial Chromium wallet for ordinary HGN on **SMZL mainnet v0.12.0** and the **Hegemon wallet testnet**. Create or restore named wallets, switch between them, receive HGN, scan balances and prove payments locally. No local node, wallet helper or SSH tunnel is needed.

**Experimental and unaudited.** Use a disposable wallet for testing. The [upstream release](https://github.com/Pauli-Group/Hegemon/releases/tag/v0.12.0) reports incomplete production qualification. Avoid significant funds.

![Hegemon Wallet proving a payment locally in Chromium](docs/payment.png)

## Build from master

Use Git, tar, a native C compiler, Node.js 24, npm and rustup. The toolchain file pins Rust 1.91.1 and both WebAssembly targets. The first build downloads the pinned Hegemon sources.

```sh
git clone --branch master https://github.com/willpiam/hegemon-light-client.git
cd hegemon-light-client
npm ci --ignore-scripts
npm run build
```

Open `chrome://extensions`, enable **Developer mode**, select **Load unpacked** and choose **`dist/chromium`**. When rebuilding in place, reload the extension after the build finishes. Wait for any active payment to finish first. The optional archive retains its existing filename, `dist/hegemon-light-client.zip`. The build also writes the release verifier to `dist/scanner` for operators.

[Watch the chalkboard animation](docs/scientist.webp) or [see the courier](docs/courier.webp). For an interactive demo, run `npm run preview` after building and open `test-results/Hegemon-Scientist.html`. Use **Next step** to simulate the payment stages. This offline page has no wallet forms and makes no network requests.

## Package for the Chrome Web Store

From the repository root, install dependencies with `npm ci --ignore-scripts` on a fresh checkout. After editing the extension, run:

```sh
npm run package:chrome
```

The command rebuilds the extension and checks the release archive. Upload `dist/hegemon-light-client.zip` after the checks pass. The archive has `manifest.json` at its root. Chrome Web Store accepts the ZIP and handles signing.

1. Sign in to the [Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole). Register and pay the one-time fee if this is your first submission.
2. Choose **New item** and upload the ZIP. For an update, open the existing item, increase the `version` in `extension/manifest.json` above the uploaded version, rebuild, and upload under **Package**.
3. Complete the listing with an icon, screenshots and a description. In **Privacy**, provide a policy URL and explain the RPC permissions. Disclose that optional Thin scanning gives the selected server the wallet's address decryption key after approval. The spending key stays on the device.
4. Choose **Submit for review**. See [Google's publishing instructions](https://developer.chrome.com/docs/webstore/publish).

## Switch or add a wallet

Select the **wallet name** in the header, or **Switch or add wallet** on the unlock screen. The list shows only wallets on the current network. A checkmark marks the selected wallet.

![Choosing a named wallet in Chromium](docs/wallet-switcher.png)

- **Switch** by selecting a name. A wallet marked **Unlocked** opens immediately in this tab. An inactive wallet locks five minutes after you leave it, even if you keep using another wallet. Switching clears the previous balance and form fields. Pending payments stay with that wallet. Switching cancels an automatic balance check. Finish any manual scan or payment before switching.
- **Lock all** closes every unlocked wallet in this tab. Reloading, closing the tab or switching networks also clears these sessions. A new tab always starts locked.
- **Create wallet** makes a new wallet with its own keys, address, passphrase and encrypted backup. **Restore backup** opens an original encrypted file under a name you choose. Save and verify a separate backup for every wallet.
- **Rename** with the pencil beside a wallet. Names must be unique within a network. Spaces and capitalization alone do not distinguish names. Names are local labels, visible even when locked. Avoid sensitive information. Changing a name keeps the same keys and address.

The extension remembers the last wallet selected on each network. Open tabs keep their own selection. Each wallet remembers its own scan server and starting block. Before sending, check the wallet name under **From** on the review screen.

**Updating to wallet v0.13.1** follows the build steps above. Rebuild in the same directory and reload the existing extension in the same Chromium profile. Keep the extension installed and preserve its local data. Wallets from v0.9.0 keep their names. The original v0.8.0 wallet appears as **Wallet 1** on its network with its existing backup and payment records. Saved scanner approvals apply only in Thin mode. A previous local scan or saved RPC URL never counts as approval to send a key.

## Choose how to scan

**Compact is the default on mainnet and testnet.** If you previously selected a mode, that choice stays in place. Profiles with no saved choice start in Compact, even if they have an existing Thin approval.

Open the network button in the top bar and choose **Settings → Balance scanning**, or select the mode link on the wallet screen. Select a mode to save it immediately for all wallets on this network in this browser profile. Switch networks to set the other network independently. Changing the mode clears the displayed balance. Select **Scan balance** to refresh it.

![Wallet settings with Compact selected on mainnet](docs/scanning-settings.png)

| Mode | Where notes are found | What the wallet verifies | Sending |
| --- | --- | --- | --- |
| **Compact** (default) | On this device, from public encrypted notes and spend identifiers | Checks ownership and builds spending witnesses locally. Trusts the RPC for accurate and complete history. | Yes |
| **Thin** | The approved server receives the address decryption key | Checks returned notes locally. The server can hide activity or show an incorrect balance. | Yes |
| **Standard** (experimental) | On this device | Checks downloaded block data and relies on validating nodes for other private transaction proofs. | View only |
| **Enhanced** (experimental) | On this device | Also checks every private transaction proof in the processed history. | Yes |

**Selecting Thin does not grant permission to share a key.** You approve each wallet and exact server separately. Switching to a local mode stops scanner requests, including on sign-in and after failures. Returning to Thin reuses saved approvals. A server could keep a key you already shared and see future activity. Start a new wallet in a local mode for a fresh, unshared key. Spending keys always stay local.

**Compact** downloads the same public records for every wallet requesting a given block range. Neither your address nor your decryption key is sent to find notes. The RPC sees your IP, timing and requested ranges. It can omit or invent activity and misreport your balance. The first scan starts at genesis. Subsequent scans reuse encrypted local history. Select **Rescan from genesis** on the scan form to rebuild it. A plain JSON-RPC node also needs the [Compact range service](ops/public-rpc/README.md#compact-wallet-ranges). Both default networks support it. See [scan times and download sizes](docs/compact.md#mainnet-benchmark).

Standard and Enhanced use the public RPC for block data. The RPC sees your IP and requests. The first scan can take a long time. Start it with **Balance & send → Scan balance**. A successful local scan enables automatic refresh for that wallet, mode and RPC. Standard keeps a separate encrypted balance cache. Switching to Enhanced may require processing that history again. Resolve any outstanding payment in its original mode before sending another one.

For mainnet header verification, open **Settings → Advanced → Open mainnet chain overview**. The dashboard supports RPC nodes, the explorer, optional STARK checkpoints and inclusion checks. A checkpoint can speed up header sync. Standard and Enhanced still need the corresponding block bodies to find private outputs. The single-node testnet uses its own pinned genesis and relies on the testnet node for chain selection. Its development wallet verifies private proofs in Standard and Enhanced. Standard stays view only. See [verification details](docs/verification.md).

## Choose a network

Select **Mainnet** or **Testnet** in the top right to open **Settings**. Mainnet is the initial default. Switching locks all wallets in this tab and opens the selected network. New tabs remember the selection. Other open tabs keep their own network, and switching is disabled during manual scans and payments.

**Use a separate testnet wallet.** Create it while the amber Testnet indicator is visible. Testnet backup filenames start with `hegemon-testnet-wallet-`. The mainnet wallet, scan start, server preference and payment reservations stay separate. Both networks use the same address format. Never import a mainnet backup on testnet or assume a pasted address identifies the correct chain.

For test funds, send the operator your full **testnet receiving address** and requested amount. You can attach the file from **Save .txt**. Keep your backup and passphrase private. Test HGN has no monetary value. Once the payment is mined, unlock your approved wallet or use **Rescan** in the balance details. The [testnet scanner status](https://static.77.36.222.5.clients.your-server.de/wallet-sync/v1/thin) shows its current block. See [operator notes](ops/testnet/README.md).

## Receive and check funds

1. Choose a name and a long, unique passphrase for this wallet. Compact creates wallets offline. Thin optionally asks the public RPC for the current height to skip earlier history. Restoring a backup starts from genesis.
2. Download the encrypted backup and select it again to verify the file. Backup filenames include a local wallet number and a filename-safe label when available, such as `hegemon-wallet-2-Savings.db`. The label is outside the encrypted file. Keep the file outside the project, with an offline copy. Store the passphrase separately. You need both to recover funds.
3. Share only the complete 2,672-character `shca1` address. Use **Copy address** or **Save .txt**. Confirm the full address independently before receiving funds.
4. Select **Balance & send** (or **View balance** in Standard). Check the RPC and select **Scan balance**. Compact downloads the public history, finds your notes on this device and remembers the RPC after a successful scan. Later unlocks and wallet switches refresh that balance automatically.
5. If you choose Thin, review the scan server, first block and disclosure before scanning. The mainnet scanner is on the [dedicated Hegemon RPC](https://static.176.218.29.2.clients.your-server.de/) at `/wallet-sync/v1/thin`. Use block 0 for full history. Setting the height too late can hide funds.
6. In Thin, the first time you use this server with this wallet, check the box and select **Scan balance**. The browser remembers your approval for this exact scanner on this network, including the balance refresh before a payment. On later visits, unlocking the wallet or switching back to it starts one automatic check with its approved server. Scanning takes no additional passphrase.

The top bar shows **Estimated available** for the selected wallet. Immature rewards and reserved inputs are excluded. Select the amount or **Balance & send** to see the details and block height. These reuse the latest result. To check for a new deposit, choose **Rescan** and then **Scan balance**. The wallet does not poll in the background.

![An unlocked disposable wallet showing the available balance from a local test chain](docs/balance.png)

**Unavailable** means the scan failed. Select it to review the error or retry. **Scan balance** means you can set up a scan. Locking clears the displayed amount.

Thin encrypts each scan for a [pinned ML-KEM-1024 public key](extension/scanner-pins.js) and authenticates the encrypted reply. HTTPS stays on. Mainnet and testnet use different keys. Only scanner URLs with a key built into this extension can receive requests. [Self-hosted scanners](docs/thin-client.md#try-it-on-loopback) require a custom build.

**The scanner receives a long-lived address decryption key.** It can read and link past and future incoming notes and change, hide notes or spends and report a false balance. To stop future sharing, open **Balance & send**, choose **Rescan** if you see a balance, then select **Forget approval** beside the server. A server may already have saved a copy. Your wallet root, spending key and passphrase stay on your device. The scanner cannot authorize a payment. See [what the wallet checks](docs/verification.md).

The wallet supports primary address zero, ordinary HGN and direct rewards. It excludes solo mining child addresses and specialized notes.

![Creating a wallet in Chromium](docs/wallet.png)

## Contacts

Select **Contacts** on the receive screen to save a name and full address. Select a saved entry to rename it. To change an address, remove the contact and add it again. Contacts are shared across wallets on the same network and stored unencrypted in the local Chromium profile. They are excluded from wallet backups.

In **Send**, type a name or address fragment in **Recipient**. Click a match or use the arrow keys and Enter. You can also paste a full address and choose **Contacts** to save it. Check the full address on the review screen before authorizing a payment. Mainnet and testnet share an address format, so confirm the network with the recipient.

## Send HGN

Choose Thin, Compact or Enhanced. Review the destination, amount and public fee. In Thin, also check the approved scanner. A payment can use at most two available notes. Enter your wallet passphrase for each payment and select **Prove and send**.

Chromium refreshes the balance, generates and verifies your STARK proof, checks the reference again and submits once. Keep the tab open. You can use other tabs. Allow several minutes and substantial memory. The elapsed clock covers the entire operation. The current step changes when the wallet reaches it.

The scientist appears only while Chromium builds and checks your own payment proof. The equations are illustrative and contain no transaction data. He repeats the exercise with fresh numbers until the proof is ready. **Show courier** and **Pause animation** affect only the artwork. The drawing respects reduced motion and pauses in background tabs.

**RPC acceptance is pending.** Scan again to check inclusion. If the response is missing, keep the original profile, check the transaction independently and avoid paying twice. The encrypted payment log lives in this browser profile. It is absent from the original backup. Use one profile at a time and resolve pending payments before a move or upgrade. The wallet locks after five idle minutes outside manual scans and payments.

The original backup uses the native [Hegemon v20 wallet format](https://github.com/Pauli-Group/Hegemon/tree/539c6c30def0f287e53eba093bc313dddbd3da48/wallet). For an offline address check, run the matching upstream binary against a separate copy.

```sh
./target/release/private-spend --wallet /path/to/working-copy.db bootstrap-address --index 0
```

## Development

```sh
npm exec -- playwright-core install --no-shell chromium
npm run check
npm run bench:wallet
npm run test:compact
```

The first suite checks formatting, Rust, RPC boundaries, scanner and publisher tooling, archive contents, wallet recovery and the animation. The payment tests exercise the native wallet and generate real Chromium proofs in Thin, Enhanced and Compact with independent native verification on a synthetic loopback chain. See [test details](tests/README.md), [scanner design](docs/thin-client.md), [load tests](docs/scanner-capacity.md) and [server operations](ops/public-rpc/README.md).
