# Hegemon Wallet

A self-custodial Chromium wallet for ordinary HGN on **SMZL mainnet v0.12.0** and the **Hegemon wallet testnet**. Create or restore named wallets, switch between them, receive HGN, scan balances and prove payments locally. No local node, wallet helper or SSH tunnel is needed.

**Experimental and unaudited.** Use a disposable wallet for testing. The [upstream release](https://github.com/Pauli-Group/Hegemon/releases/tag/v0.12.0) reports incomplete production qualification. Avoid significant funds.

![Hegemon Wallet proving a payment locally in Chromium](docs/payment.png)

## Build from thin-client

Use Git, tar, a native C compiler, Node.js 24, npm and rustup. The toolchain file pins Rust 1.91.1 and both WebAssembly targets. The first build downloads the pinned Hegemon sources.

```sh
git clone --branch thin-client https://github.com/willpiam/hegemon-light-client.git
cd hegemon-light-client
npm ci --ignore-scripts
npm run build
```

Open `chrome://extensions`, enable **Developer mode**, select **Load unpacked** and choose **`dist/chromium`**. When rebuilding in place, reload the extension after the build finishes. Wait for any active payment to finish first. The optional archive retains its existing filename, `dist/hegemon-light-client.zip`. The server verifier is built separately under `dist/scanner` and stays out of both the ZIP and the unpacked extension.

**Upgrading to 0.11.0** requires running `npm ci --ignore-scripts` before rebuilding. Reload the same unpacked extension in the same profile to preserve your wallets and scanner approvals. The hosted scanners now require encrypted requests. Earlier clients stop at the public compatibility check.

[Watch the chalkboard animation](docs/scientist.webp) or [see the courier](docs/courier.webp). For an interactive demo, run `npm run preview` after building and open `test-results/Hegemon-Scientist.html`. Use **Next step** to simulate the payment stages. This offline page has no wallet forms and makes no network requests.

## Switch or add a wallet

Select the **wallet name** in the header, or **Switch or add wallet** on the unlock screen. The list shows only wallets on the current network. A checkmark marks the selected wallet.

![Choosing a named wallet in Chromium](docs/wallet-switcher.png)

- **Switch** by selecting a name. A wallet marked **Unlocked** opens immediately in this tab. An inactive wallet locks five minutes after you leave it, even if you keep using another wallet. Switching clears the previous balance and form fields. Pending payments stay with that wallet. Switching cancels an automatic balance check. Finish any manual scan or payment before switching.
- **Lock all** closes every unlocked wallet in this tab. Reloading, closing the tab or switching networks also clears these sessions. A new tab always starts locked.
- **Create wallet** makes a new wallet with its own keys, address, passphrase and encrypted backup. **Restore backup** opens an original encrypted file under a name you choose. Save and verify a separate backup for every wallet.
- **Rename** with the pencil beside a wallet. Names must be unique within a network. Spaces and capitalization alone do not distinguish names. Names are local labels, visible even when locked. Avoid sensitive information. Changing a name keeps the same keys and address.

The extension remembers the last wallet selected on each network. Open tabs keep their own selection. Each wallet remembers its own scan server and starting block. Before sending, check the wallet name under **From** on the review screen.

**Updating to v0.11.0** — Rebuild in the same directory and reload the existing extension in the same Chromium profile. Keep the extension installed and preserve its local data. Wallets from v0.9.0 keep their names. The original v0.8.0 wallet appears as **Wallet 1** on its network with its existing backup and payment records. Saved approvals from v0.10.0 enable automatic balance checks. If you used an earlier version, approve your scanner once per wallet.

## Choose a network

Select **Mainnet** or **Testnet** in the top right to open **Network settings**. Mainnet is the initial default. Switching locks all wallets in this tab and opens the selected network. New tabs remember the selection. Other open tabs keep their own network, and switching is disabled during manual scans and payments.

**Use a separate testnet wallet.** Create it while the amber Testnet indicator is visible. Testnet backup filenames start with `hegemon-testnet-wallet-`. The mainnet wallet, scan start, server preference and payment reservations stay separate. Both networks use the same address format. Never import a mainnet backup on testnet or assume a pasted address identifies the correct chain.

For test funds, send the operator your full **testnet receiving address** and requested amount. You can attach the file from **Save .txt**. Keep your backup and passphrase private. Test HGN has no monetary value. Once the payment is mined, unlock your approved wallet or use **Rescan** in the balance details. The [testnet scanner status](https://static.77.36.222.5.clients.your-server.de/wallet-sync/v1/thin) shows its current block. See [operator notes](ops/testnet/README.md).

## Receive and check funds

1. Choose a name and a long, unique passphrase for this wallet. By default a new wallet asks the public RPC for the current block before revealing the address. Uncheck this option for offline creation. Restoring a backup always defaults to full history.
2. Download the encrypted backup and select it again to verify the file. Backup filenames include a local wallet number and a filename-safe label when available, such as `hegemon-wallet-2-Savings.db`. The label is outside the encrypted file. Keep the file outside the project, with an offline copy. Store the passphrase separately. You need both to recover funds.
3. Share only the complete 2,672-character `shca1` address. Use **Copy address** or **Save .txt**. Confirm the full address independently before receiving funds.
4. Select **Balance & send**. Review the scan server, first block and disclosure before scanning. The mainnet default is the [dedicated Hegemon RPC](https://static.176.218.29.2.clients.your-server.de/) with the scanner at `/wallet-sync/v1/thin`. Use block 0 for full history. Setting the height too late can hide funds.
5. The first time you use this server with this wallet, check the box and select **Scan balance**. The browser remembers your approval for this exact scanner on this network, including the balance refresh before a payment. On later visits, unlocking the wallet or switching back to it starts one automatic check with its approved server. Scanning takes no additional passphrase.

The top bar shows **Estimated available** for the selected wallet. Immature rewards and reserved inputs are excluded. Select the amount or **Balance & send** to see the details and block height. These reuse the latest result. To check for a new deposit, choose **Rescan** and then **Scan balance**. The wallet does not poll in the background.

![An unlocked disposable wallet showing the available balance from a local test chain](docs/balance.png)

**Unavailable** means the scan failed. Select it to review the error or retry. **Scan balance** means you can set up a scan. Locking clears the displayed amount.

The wallet encrypts each scan for a [pinned ML-KEM-1024 public key](extension/scanner-pins.js) and authenticates the encrypted reply. HTTPS stays on. Mainnet and testnet use different keys. Only scanner URLs with a key built into this extension can receive requests. [Self-hosted scanners](docs/thin-client.md#try-it-on-loopback) require a custom build.

**The scanner receives a long-lived address decryption key.** It can read and link past and future incoming notes and change, hide notes or spends and report a false balance. To stop future sharing, open **Balance & send**, choose **Rescan** if you see a balance, then select **Forget approval** beside the server. A server may already have saved a copy. Your wallet root, spending key and passphrase stay on your device. The scanner cannot authorize a payment. See [what the wallet checks](docs/verification.md).

This branch supports primary address zero, ordinary HGN and direct rewards. It excludes solo mining child addresses and specialized notes. There is no dashboard, header sync, checkpoint download, explorer fallback, local scanning mode or proof check of everyone else's transfers in the extension.

![Creating a wallet in Chromium](docs/wallet.png)

## Contacts

Select **Contacts** on the receive screen to save a name and full address. Select a saved entry to rename it. To change an address, remove the contact and add it again. Contacts are shared across wallets on the same network and stored unencrypted in the local Chromium profile. They are excluded from wallet backups.

In **Send**, type a name or address fragment in **Recipient**. Click a match or use the arrow keys and Enter. You can also paste a full address and choose **Contacts** to save it. Check the full address on the review screen before authorizing a payment. Mainnet and testnet share an address format, so confirm the network with the recipient.

## Send HGN

Review the destination, amount, public fee and approved scanner. A payment can use at most two available notes. Enter your wallet passphrase for each payment and select **Prove and send**.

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
npm run test:thin
```

The first suite checks formatting, Rust, RPC boundaries, scanner and publisher tooling, archive contents, wallet recovery and the animation. The second runs a real Chromium proof and independent native verification using only a synthetic loopback chain. See [test details](tests/README.md), [scanner design](docs/thin-client.md), [load tests](docs/scanner-capacity.md) and [server operations](ops/public-rpc/README.md).
