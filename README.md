# Hegemon Wallet

A self-custodial Chromium wallet for ordinary HGN on **SMZL mainnet** and the **Hegemon wallet testnet**. The verifier and wallet engine use the Hegemon v0.12.4 wallet release. The node release stays at v0.12.3. Create or restore named wallets, switch between them, receive HGN, scan balances and prove payments locally. No local node, wallet helper or SSH tunnel is needed.

**Install from GitHub.** The illustrated guide shows how to build the extension, load it in Chrome, and use it on Mainnet and Testnet. [Markdown guide](docs/getting-started.md) · [PDF guide](docs/getting-started.pdf)

![Hegemon Wallet proving a payment locally in Chromium](docs/payment.png)

## Build from master

Use Git, tar, a native C compiler, Node.js 24, npm and rustup. The toolchain file pins Rust 1.91.1 and both WebAssembly targets. The first build downloads the pinned Hegemon sources.

```sh
git clone --branch master https://github.com/HegemonProtocol/hegemon-light-client.git
cd hegemon-light-client
npm ci --ignore-scripts
npm run build
```

Open `chrome://extensions`, enable **Developer mode**, select **Load unpacked** and choose **`dist/chromium`**. When rebuilding in place, reload the extension after the build finishes. Wait for any active payment to finish first. The build also writes the release verifier to `dist/scanner` for operators.

[Watch the chalkboard animation](docs/scientist.webp) or [see the courier](docs/courier.webp). For an interactive demo, run `npm run preview` after building and open `test-results/Hegemon-Scientist.html`. Use **Next step** to simulate the payment stages. This offline page has no wallet forms and makes no network requests.

## Package for the Chrome Web Store

From the repository root, install dependencies with `npm ci --ignore-scripts` on a fresh checkout. After editing the extension, run:

```sh
npm run package:chrome
```

The command rebuilds the extension and checks the release archive. Upload `dist/hegemon-light-client.zip` after the checks pass. The archive has `manifest.json` at its root. Chrome Web Store accepts the ZIP and handles signing.

1. Sign in to the [Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole). Register and pay the one-time fee if this is your first submission.
2. Choose **New item** and upload the ZIP. For an update, open the existing item, increase the `version` in `extension/manifest.json` above the uploaded version, rebuild, and upload under **Package**.
3. Complete the listing with an icon, screenshots and a description. In **Privacy**, provide a policy URL and explain the RPC permissions. Describe the public history requests the wallet sends to the RPC. Wallet keys stay on the device.
4. Choose **Submit for review**. See [Google's publishing instructions](https://developer.chrome.com/docs/webstore/publish).

## Switch or add a wallet

Select the **wallet name** in the header, or **Switch or add wallet** on the unlock screen. The list shows only wallets on the current network. A checkmark marks the selected wallet.

![Choosing a named wallet in Chromium](docs/wallet-switcher.png)

- **Switch** by selecting a name. A wallet marked **Unlocked** opens immediately in this tab. An inactive wallet locks five minutes after you leave it, even if you keep using another wallet. Switching clears the previous balance and form fields. Pending payments stay with that wallet. Switching cancels an automatic balance check. Finish any manual scan or payment before switching.
- **Lock all** closes every unlocked wallet in this tab. Reloading, closing the tab or switching networks also clears these sessions. A new tab always starts locked.
- **Create wallet** makes a new wallet with its own keys, address, passphrase and encrypted backup. **Restore backup** opens an original encrypted file under a name you choose. Save and verify a separate backup for every wallet.
- **Rename** with the pencil beside a wallet. Names must be unique within a network. Spaces and capitalization alone do not distinguish names. Names are local labels, visible even when locked. Avoid sensitive information. Changing a name keeps the same keys and address.

The extension remembers the last wallet selected on each network. Open tabs keep their own selection. Before sending, check the wallet name under **From** on the review screen.

## Restore a native wallet

Use a copy of the original 948-byte encrypted v20 backup saved before the first sync. Both `walletd --mode create` and `private-spend bootstrap-new` produce this format in v0.12.2, v0.12.3 and v0.12.4. Choose the correct network, select **Restore backup** and open the copy. Give the copy a `.db` extension if the file picker hides it. Compare the full primary address with the native wallet and scan from genesis.

Chromium scans only address zero. Use the native wallet for additional addresses, payment history and newer stores, including [v0.12.3 recovery files](https://github.com/HegemonProtocol/Hegemon/releases/tag/v0.12.3) in v22 or v23. Keep the latest native store and resolve pending payments there before switching clients.

## Choose a node

Open **Settings** from the Mainnet or Testnet button in the top bar. Under **RPC nodes**, select a saved node or enter a Compact node’s root URL and choose **Add & use**. Use HTTPS or a local HTTP server on `127.0.0.1` or `localhost`. You can also open Settings with **Change** on the scan screen.

Each wallet has its own list on each network. The checked node handles scans and payments. Switching clears the balance until you scan with the new node. To remove a custom node, select another node first. The default node is always available.

## Scan your balance

Select **Balance & send → Scan balance**. The wallet uses Compact on mainnet and testnet. It downloads public encrypted notes and spends, finds your notes locally, and builds the information required to spend them. Your keys stay on this device. The RPC sees your IP, timing and requested ranges. It can supply an incomplete or inaccurate history and misreport your balance.

The first scan starts at genesis. The wallet saves encrypted progress after each batch. If a download times out or you close the tab, open the same wallet in the same browser profile, keep the same RPC and choose **Scan balance** to resume. Leave **Rescan from genesis** unchecked unless you want to rebuild the history.

After a successful scan, the wallet remembers the RPC and refreshes the balance when you unlock or switch wallets. Custom nodes need the [Compact range service](ops/public-rpc/README.md#compact-wallet-ranges). Both default RPCs support it. The mainnet default is `https://mainnet.hegemonprotocol.com/`. If the address changed after an update, choose **Scan balance** once to start a new scan with this endpoint. Previous versions can still use the Hetzner address. See the [Compact benchmark](docs/compact.md#mainnet-benchmark).

Compact checks the network identity and trusts the selected RPC for chain history. The wallet generates and verifies a STARK proof locally when you send a payment. See [verification details](docs/verification.md).

### Upgrade from a wallet with multiple modes

Rebuild and reload the existing extension in the same profile to preserve wallets and payment reservations. The wallet ignores saved scanning modes and Thin approvals. A scanner that previously received an address decryption key can still use its copy.

Compact can check inclusion for earlier Thin and Compact payments using the shared payment journal. If the wallet reports an unresolved Enhanced payment, use [v0.13.1](https://github.com/HegemonProtocol/hegemon-light-client/tree/aa9a5dd36036800b56cfa8c30f7048df1c3c6a53) in the same profile to reconcile it before sending again.

## Choose a network

Select **Mainnet** or **Testnet** in the top right to open **Settings**. Mainnet is the initial default. Switching locks all wallets in this tab and opens the selected network. New tabs remember the selection. Other open tabs keep their own network, and switching is disabled during manual scans and payments.

Mainnet uses HGN. Testnet is available for trying payments with Test HGN. Each network has its own wallet list, scan caches, server preferences and payment reservations. Testnet backup filenames start with `hegemon-testnet-wallet-`. Restore on the wallet's original network and confirm the recipient's network before sending. Both networks use the same address format.

To fund a Testnet wallet, copy its receiving address and request **0.1 Test HGN**. Once the faucet shows **Paid**, select **Balance & send → Scan balance**, or choose **Rescan** if you scanned earlier. [Testnet faucet](https://testnet.hegemonprotocol.com/faucet)

## Receive and check funds

1. Choose a name and a long, unique passphrase for this wallet. Wallet creation works offline. Restoring a backup starts from genesis.
2. Download the encrypted backup and select it again to verify the file. Backup filenames include a local wallet number and a filename-safe label when available, such as `hegemon-wallet-2-Savings.db`. The label is outside the encrypted file. Keep the file outside the project, with an offline copy. Store the passphrase separately. You need both to recover funds.
3. Share only the complete 2,672-character `shca1` address. Use **Copy address** or **Save .txt**. Confirm the full address independently before receiving funds.
4. Select **Balance & send**. Check the RPC and select **Scan balance**. Compact downloads the public history, finds your notes on this device and remembers the RPC after a successful scan. Later unlocks and wallet switches refresh that balance automatically.

The top bar shows **Estimated available** for the selected wallet. Immature rewards and reserved inputs are excluded. Select the amount or **Balance & send** to see the details and block height. These reuse the latest result. To check for a new deposit, choose **Rescan** and then **Scan balance**. The wallet does not poll in the background.

![Wallet balance screen showing available HGN after a scan](docs/balance.png)

**Unavailable** means the scan failed. Select it to review the error or retry. **Scan balance** means you can set up a scan. Locking clears the displayed amount.

The wallet supports primary address zero, ordinary HGN and direct rewards. It excludes solo mining child addresses and specialized notes.

![Creating a wallet in Chromium](docs/wallet.png)

## Contacts

Select **Contacts** on the receive screen to save a name and full address. Select a saved entry to rename it. To change an address, remove the contact and add it again. Contacts are shared across wallets on the same network and stored unencrypted in the local Chromium profile. They are excluded from wallet backups.

In **Send**, type a name or address fragment in **Recipient**. Click a match or use the arrow keys and Enter. You can also paste a full address and choose **Contacts** to save it. Check the full address on the review screen before authorizing a payment. Mainnet and testnet share an address format, so confirm the network with the recipient.

## Send HGN

Review the destination, amount and public fee. A payment can use at most two available notes. Enter your wallet passphrase for each payment and select **Prove and send**.

Chromium refreshes the balance, generates and verifies your STARK proof, checks the reference again and submits once. Keep the tab open. You can use other tabs. Allow several minutes and substantial memory. The elapsed clock covers the entire operation. The current step changes when the wallet reaches it.

The scientist appears only while Chromium builds and checks your own payment proof. The equations are illustrative and contain no transaction data. He repeats the exercise with fresh numbers until the proof is ready. **Show courier** and **Pause animation** affect only the artwork. The drawing respects reduced motion and pauses in background tabs.

**RPC acceptance is pending.** Scan again to check inclusion. If the response is missing, keep the original profile and check the payment in **Settings → Release pending** before trying again. The encrypted payment log lives in this browser profile. It is absent from the original backup. Use one profile at a time and keep that profile until all pending payments are resolved. The wallet locks after five idle minutes outside manual scans and payments.

### Release pending inputs

Unlock the original wallet and select **Settings → Release pending**. The wallet checks the selected RPC and shows the remaining blocks. Use **Check again** to refresh. A payment built against block R can still land in block R + 13. The wallet must scan that block before you can release the inputs.

If an older wallet did not save the reference block, **Expiry unknown** offers **Dangerously release pending inputs** immediately after the scan. The original payment could still go through. Releasing the hold does not cancel it. Check with the recipient before paying again. Use a synced node you trust because missing history can lead to duplicate payment.

For a known, expired payment, choose **Release pending inputs**. The wallet checks the payment and inputs again before removing the hold locally. It never resubmits the payment. If the wallet finds the payment, it accounts for it normally. If it cannot establish that every input remains available, it keeps the hold.

### Native compatibility

The extension uses [Hegemon Wallet v0.12.4](https://github.com/HegemonProtocol/Hegemon/releases/tag/v0.12.4) and keeps the original v20 backup format. [Newer native stores](https://github.com/HegemonProtocol/Hegemon/releases/tag/v0.12.3), including v22 and v23 recovery files, require the native wallet. For an offline address check, run the matching upstream binary against a separate copy.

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

The first suite checks formatting, Rust, RPC boundaries, scanner and publisher tooling, archive contents, network isolation, wallet recovery and the animation. `npm run bench:wallet` runs the native wallet tests and `npm run test:compact`. The latter generates real Chromium proofs on synthetic mainnet and testnet histories and independently checks their authorization with the native wallet. See [test details](tests/README.md), [scanner design](docs/thin-client.md), [load tests](docs/scanner-capacity.md) and [server operations](ops/public-rpc/README.md).
