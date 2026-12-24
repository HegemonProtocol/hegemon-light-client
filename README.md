# Hegemon Wallet

A self-custodial Chromium wallet for ordinary HGN on **SMZL mainnet** and the **Hegemon wallet testnet**. The verifier and wallet engine use [Hegemon Wallet v0.12.4](https://github.com/HegemonProtocol/Hegemon/releases/tag/v0.12.4). The node release stays at v0.12.3. Create or restore named wallets, switch between them, receive HGN, scan balances and prove payments locally. No local node, wallet helper or SSH tunnel is needed.

New wallets open on **Home**. **Send** and **Receive** are tabs in the header, or in a bar at the bottom on narrow windows. The gear opens **Settings**.

**Experimental and unaudited.** Use a disposable wallet for testing. Avoid significant funds.

[Install from GitHub and use the tabbed wallet](docs/getting-started.md) · [PDF guide to the previous interface](docs/getting-started.pdf)

![Hegemon Wallet proving a payment locally in Chromium](docs/payment.png)

## Build from master

Needs Git, tar, a C compiler, Node.js 24, npm and rustup. The toolchain file pins Rust 1.91.1 and both WebAssembly targets. The first build downloads the pinned Hegemon sources.

```sh
git clone --branch master https://github.com/HegemonProtocol/hegemon-light-client.git
cd hegemon-light-client
npm ci --ignore-scripts
npm run build
```

Open `chrome://extensions`, enable **Developer mode**, choose **Load unpacked** and select **`dist/chromium`**. After a rebuild, reload the extension once no payment is running. The build also writes `dist/hegemon-light-client.zip` and the release verifier in `dist/scanner`.

For an offline demo, run `npm run preview` and open `test-results/Hegemon-Journey.html`. The demo has no wallet forms. [See the artwork](docs/artwork.png).

## Package for the Chrome Web Store

```sh
npm run package:chrome
```

This rebuilds the extension and checks the archive. Upload `dist/hegemon-light-client.zip`, which has `manifest.json` at its root. The store signs it. On a fresh checkout, run `npm ci --ignore-scripts` first.

1. Sign in to the [Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole). For a first submission, register and pay the one-time fee.
2. Choose **New item** and upload the ZIP. For an update, raise `version` in `extension/manifest.json`, rebuild and upload under **Package**.
3. Add an icon, screenshots and a description. Under **Privacy**, give a policy URL, explain the RPC permissions and describe the public history requests sent to the RPC. Wallet keys stay on the device.
4. Choose **Submit for review**. See [Google's publishing instructions](https://developer.chrome.com/docs/webstore/publish).

## Switch or add a wallet

Select the **wallet name** in the header, or **Switch or add wallet** on the unlock screen. The list shows wallets on the current network. A checkmark shows which one is selected.

![Choosing a named wallet in Chromium](docs/wallet-switcher.png)

- **Switch** by selecting a name. An **Unlocked** wallet opens at once. An inactive wallet locks after five minutes. Switching clears the balance and form fields and cancels an automatic balance check. Pending payments stay with their wallet. Finish a manual balance check or payment first.
- **Lock all** locks every wallet in this tab. So does reloading, closing the tab or switching networks. A new tab starts locked.
- **Create wallet** makes a wallet with its own keys, address, passphrase and encrypted backup. **Restore backup** opens an encrypted file under a name you choose. Save and verify a backup for every wallet.
- **Rename** with the pencil. Names must be unique per network, ignoring capitalization and extra spaces. They are local labels, visible when locked, so avoid sensitive information. Keys and address stay the same.

The extension remembers the last wallet per network. Each tab keeps its own selection. Before sending, check the name under **From** on the review screen.

## Restore a native wallet

Use a copy of the original 948-byte encrypted v20 backup saved before the first sync. Both `walletd --mode create` and `private-spend bootstrap-new` produce this format in v0.12.2, v0.12.3 and v0.12.4. Choose the original network, select **Restore from a backup** on the create screen or **Restore backup** in the wallet menu, and open the copy. Give the copy a `.db` extension if the file picker hides it. Compare the full primary address with the native wallet and scan from genesis.

Chromium scans only address zero. Use the native wallet for additional addresses, payment history and newer stores, including [v0.12.3 recovery files](https://github.com/HegemonProtocol/Hegemon/releases/tag/v0.12.3) in v22 or v23. Keep the latest native store and resolve pending payments there before switching clients.

## Choose a node

Open **Settings** with the gear, or **Change node** on Home. Under **Node**, select a saved node, or enter a Compact node's root URL and choose **Add & use**. Use HTTPS, or HTTP on `127.0.0.1` or `localhost`.

Each wallet has its own list per network. The checked node handles balance checks and payments. Switching nodes clears the balance until you check again. To remove a custom node, select another first. The default node always stays.

## Check your balance

On Home, select **Check balance**. A new wallet makes its first node request here. It downloads public encrypted notes and spends, finds your notes locally and builds what it needs to spend them. Keys stay on this device. The node sees your IP, timing and requested ranges. It can supply incomplete or wrong history and misreport your balance.

The first check starts at genesis. The wallet saves encrypted progress after each batch. If a download fails, choose **Try again**. If you closed the tab, reopen the same wallet in the same browser profile. Select **Home → Check balance** if the scan does not start automatically. Keep the same node to resume. **Settings → Rescan from genesis** rebuilds the history and keeps pending payments reserved.

After a successful scan the wallet remembers the node, refreshes on unlock or switch and reuses encrypted local history. **Refresh** on Home checks again. Custom nodes need the [Compact range service](ops/public-rpc/README.md#compact-wallet-ranges). Both default RPCs support it. See [how scans resume](docs/compact.md#resuming-and-sending) and the [Compact benchmark](docs/compact.md#mainnet-benchmark).

Compact checks the network identity and trusts the RPC for chain history. Payment proofs are generated and verified locally. See [verification details](docs/verification.md).

### Upgrade from a wallet with multiple modes

Rebuild and reload the extension in the same profile to keep wallets and payment reservations. Saved scanning modes and Thin approvals are ignored. A scanner that already received an address decryption key can still use its copy.

Compact can check inclusion for earlier Thin and Compact payments. For an unresolved Enhanced payment, reconcile it with [v0.13.1](https://github.com/HegemonProtocol/hegemon-light-client/tree/aa9a5dd36036800b56cfa8c30f7048df1c3c6a53) in the same profile before sending again.

## Choose a network

Open **Settings**, or **Change network** on the create and unlock screens, and select **Mainnet** or **Testnet**. The badge in the header shows the current one. Mainnet is the default. Switching locks all wallets in this tab. New tabs remember the choice. Other open tabs keep theirs. Switching is disabled during manual balance checks and payments.

**Use a separate Testnet wallet.** Create it while the amber Testnet indicator shows. Testnet backup filenames start with `hegemon-testnet-wallet-`. Each network has its own wallet list, scan caches, node preferences and payment reservations. Restore on the original network and confirm the recipient's network before sending. Both networks use the same address format. The warning about a backup from another network checks only the filename.

Open **Receive** in your Testnet wallet and copy the full address to request **0.1 Test HGN** from the [Testnet faucet](https://testnet.hegemonprotocol.com/faucet). Once the faucet shows **Paid**, select **Home → Check balance**, or **Refresh** if you scanned earlier. Keep your backup and passphrase private.

## Receive and check funds

1. Choose a name and a long, unique passphrase. Use at least 12 characters with no leading or trailing spaces. Creation works offline. A restored backup scans from genesis.
2. Download the encrypted backup and select it again to verify it. The filename carries a wallet number and a label, such as `hegemon-wallet-2-Savings.db`. The label is not encrypted. Keep the file outside the project with an offline copy, and the passphrase somewhere else. You need both to recover funds. Select **Open wallet** after verification. Download another copy later under **Settings → Backup**.
3. Open **Receive**. Share only the complete 2,672-character `shca1` address, with **Copy address** or **Save .txt**. Confirm the full address independently before receiving funds. The address check code is a short code derived from the address. Ask the sender to compare it.
4. On Home, check the node and select **Check balance**.

Home shows the available balance. Immature rewards, reserved notes and pending payments are excluded and listed under it when present. The wallet does not poll. To check for a deposit, select **Refresh**.

![Wallet balance screen showing available HGN after a scan](docs/balance.png)

If a check fails, Home shows the error and **Try again**. After a failed refresh, the last balance stays, marked **Last known** with its block. Locking clears the amount.

The wallet supports ordinary HGN and direct rewards at primary address zero. Use the native wallet for solo mining child addresses and specialized notes.

![Creating a wallet in Chromium](docs/wallet.png)

## Contacts

**Settings → Contacts** saves a name and a full address, and renames or removes entries. To change an address, remove the contact and add it again. Contacts are shared across wallets on a network, stored unencrypted in the Chromium profile and left out of backups.

In **Send**, type a name or part of an address in **Recipient** and pick a match. Or paste a full address and choose **Save as contact**. Check the full address and its check code on the review screen. Both networks share an address format, so confirm the network with the recipient.

## Send HGN

Open **Send**, enter the recipient, amount and public fee, and select **Review**. A payment can use at most two notes. With one or two available notes, enter the fee and choose **Max** to send the available balance minus that fee. The wallet warns if the fee is zero or exceeds 10% of the amount. Check the destination and check code, enter your passphrase and select **Prove and send**. A wrong passphrase keeps the payment on the review screen.

Chromium refreshes the balance, builds and verifies the STARK proof, checks the reference again and submits once. Keep the tab open. Other tabs are fine. Allow several minutes and substantial memory. The clock covers the whole operation. A receipt then shows the amount, recipient, fee and change, and the payment appears under **Activity** on Home.

Each step has its own drawing. The drawings are illustrative and hold no transaction data. **Pause animation** stops only the artwork, which also respects reduced motion and pauses in background tabs.

**A payment stays pending after the node accepts it.** Select **Home → Refresh** to check inclusion. If the chain reorganizes, a previously included payment can return to pending. If no response arrives, keep the profile, check the transaction independently and do not pay twice.

The browser profile keeps an encrypted payment log separate from the backup. It holds no amounts or recipients, so full activity details stay only in the tab that sent the payment, until it locks or reloads. Use one profile at a time and resolve pending payments before a move or upgrade. The wallet locks after five idle minutes, except during manual balance checks and payments.

## Verify an address offline

For an offline check of your primary address, run the matching native binary against a separate copy of your original v20 backup.

```sh
./target/release/private-spend --wallet /path/to/working-copy.db bootstrap-address --index 0
```

## Development

```sh
npm exec -- playwright-core install --no-shell chromium
npm run check
npm run bench:wallet
```

`npm run check` covers formatting, Rust, RPC boundaries, scanner and publisher tooling, archive contents, network isolation, wallet recovery, interrupted scans and the animation. `npm run bench:wallet` runs the native wallet tests and `npm run test:compact`. The latter generates real Chromium proofs on synthetic mainnet and testnet histories and independently checks their authorization with the native wallet. See [test details](tests/README.md), [scanner design](docs/thin-client.md), [load tests](docs/scanner-capacity.md) and [server operations](ops/public-rpc/README.md).
