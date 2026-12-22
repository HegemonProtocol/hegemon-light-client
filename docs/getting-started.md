# Install and use Hegemon Wallet in Chrome

You can try Hegemon Wallet before it reaches the Chrome Web Store. You'll install it in **desktop Chrome 120 or newer**, receive free Test HGN and send a payment between two wallets you control. You don't need a Hegemon account, a local node or real funds.

> **Use a new Testnet wallet.** The extension is experimental and unaudited. Test HGN has no monetary value. Never import a Mainnet backup into Testnet.

## 1. Get the wallet files

Choose one of the options below. Only install software from a source you trust. Anyone who supplies a modified wallet could steal your keys.

- **Wallet ZIP from a maintainer.** If you don't have GitHub access, ask a Hegemon maintainer for the built wallet ZIP. Confirm its source and extract it into a permanent folder such as `Documents/Hegemon Wallet`.
- **GitHub download.** With repository access, sign in and open [Verify light client builds for master](https://github.com/HegemonProtocol/hegemon-light-client/actions/workflows/verify.yml?query=branch%3Amaster+event%3Apush). Choose the latest successful **push** to `master`. Under **Artifacts**, download **hegemon-light-client**. Extract the download once to find `hegemon-light-client.zip` and its `.sha256` checksum. Extract that **inner ZIP** into your permanent folder.
- **Build from source.** Follow [Build from master](../README.md#build-from-master) and use `dist/chromium` as your wallet folder. GitHub's **Code → Download ZIP** contains source files and needs a build first.

**Check the folder.** Look for `manifest.json`, `wallet.html` and `wallet-engine.wasm` together. If you see another ZIP, extract it. Chrome reads these files each time you use the wallet, so keep the folder in place.

## 2. Install the extension

1. Type `chrome://extensions` into Chrome's address bar and press Enter.
2. Turn on **Developer mode** at the top right. Click **Load unpacked** at the top left.
3. Select the folder containing `manifest.json`. You should see **Hegemon Wallet** with its switch on, as shown below.
4. Click **Extensions** (the puzzle piece in Chrome's toolbar), then **Hegemon Wallet**. It opens in a new tab. Pin it for quicker access next time.

![Chrome's Extensions page with Developer mode on, Load unpacked at the upper left and the enabled Hegemon Wallet card](getting-started/extensions.png)

## 3. Switch to Testnet

On first launch the wallet opens on **Mainnet**, which uses real HGN. Click **Mainnet** in the upper right to open **Settings**.

![Hegemon Wallet toolbar with the Mainnet button on the right](getting-started/mainnet.png)

Choose **Testnet**. Wait for the tab to reload and check that the network button turns amber and says **Testnet**. Both networks use the same address format. Always confirm the network with the recipient.

![Settings showing the Testnet option beside the selected Mainnet network](getting-started/network.png)

## 4. Create and back up your wallet

1. Name the wallet **Practice**. Names stay visible when the wallet is locked.
2. Enter a long, unique passphrase of at least 12 characters twice. Select **Create wallet**.
3. Select **Download encrypted backup**. Save the `.db` file outside the extension folder.
4. Click **Choose File** and select the file you just saved. The wallet checks it and opens **Receive test HGN**.

| Create your Testnet wallet | Verify the saved backup |
| --- | --- |
| ![Create a testnet wallet form with Practice as the name and both passphrase fields empty](getting-started/create-form.png) | ![Download encrypted backup and Choose File buttons for Practice](getting-started/backup.png) |

**Recovery requires both the encrypted `.db` and your passphrase.** Keep an offline copy of the file and store the passphrase separately. There is no passphrase reset. Never send either to the faucet, another person or a support contact.

## 5. Receive free Test HGN

On **Receive test HGN**, check that **Practice** and **Testnet** appear together in the top bar. Click **Copy address**. This copies all 2,672 characters, including the part you can't see. **Save .txt** saves the same receiving address. Share only your own full address, never an address from a screenshot.

![The Practice wallet on Testnet showing Copy address, Save .txt and Balance & send](getting-started/receive.png)

1. Open the [Hegemon Testnet faucet](https://testnet.hegemonprotocol.com/faucet) in another tab.
2. Paste the address into **Testnet receiving address**. Select **Request 0.1 Test HGN** once.
3. Wait for **Paid**. This can take several minutes. The faucet sees your address and IP and allows one request per address every 24 hours.

## 6. Check your balance

Unlock **Practice** if prompted. Click **Balance & send**, keep the default Testnet node and click **Scan balance**. The first scan starts at the beginning of the chain. Once the payment arrives, expect **0.10000000 Test HGN**.

| In the faucet tab | In the wallet tab |
| --- | --- |
| ![Testnet faucet with the address field and Request 0.1 Test HGN button](getting-started/faucet-form.png) | ![Scan balance with the default testnet.hegemonprotocol.com node](getting-started/scan.png) |

After the first scan, **Estimated available** refreshes when you unlock or switch wallets. To check for a deposit while the tab stays open, click the balance and choose **Rescan → Scan balance**.

Your keys stay on your device. The node sees your IP address and requested block ranges. It can omit data or misreport your balance.

## 7. Send a practice payment

Click **Practice** in the top bar and choose **Create wallet**. Name the second Testnet wallet **Receiver**. Give it its own passphrase, download and verify its own backup, then click **Copy address**.

![Your wallets menu with Practice selected and the Create wallet button at lower left](getting-started/wallets.png)

1. Click **Receiver** in the top bar and switch back to **Practice**. Open **Balance & send → Send test HGN**.
2. Paste Receiver's full address into **Recipient**. Enter `0.01` for **Amount** and `0.0001` for **Fee**. Select **Review payment**.
3. Check that **From** says **Practice**. Compare the full recipient address with Receiver's. The **Total** should be **0.01010000 Test HGN**, including the public fee. Choose **Edit payment** if anything is wrong.
4. To authorize the payment, enter Practice's passphrase and click **Prove and send** once. Payments are irreversible. Keep the tab open while your device builds and checks the proof. Allow about five minutes.

![Review test payment from Practice with a total of 0.01010000 Test HGN and an empty passphrase field](getting-started/review.png)

**Accepted by RPC** means the payment is still pending. Wait for a block, then rescan Practice to check for inclusion. Switch to Receiver and scan its balance to see **0.01000000 Test HGN**.

> **Submission unconfirmed** means the wallet didn't get a clear answer. Keep the original browser profile and rescan both wallets. **Do not resend** the payment.

## 8. Reopen, restore or update

- **Reopen** the extension in the same Chrome profile, check the network, choose the wallet and enter its passphrase. Use **Lock all** when you're done. The wallet locks after five idle minutes outside active scans and payments.
- **Restore** on the original network with **Restore from backup** on the welcome screen, or **wallet name → Restore backup** if you already have a wallet. Choose a name, select your original `.db`, enter its passphrase and select **Restore wallet**. Compare the full address with the one you saved and scan again.

![Restore from backup form for a Testnet wallet with the .db file chooser and passphrase field](getting-started/restore.png)

- **Update manually** after all payments are resolved. Check your backups, close the wallet tabs, replace the extension files in the same folder and click the circular **Reload** arrow on the Hegemon Wallet card at `chrome://extensions`. Keep the same Chrome profile and leave the extension installed.
- **Moving to the Web Store version?** It may use separate storage. Keep your backups and expect to restore each wallet. Contacts and pending payment records stay in the original profile. Use only one copy of each wallet at a time.

## If something goes wrong

| What you see | What to check |
| --- | --- |
| Chrome can't find the manifest | Select the extracted folder with `manifest.json` directly inside it. A source checkout needs a build first. |
| The wallet list is empty | Check the Chrome profile and the network. Mainnet and Testnet have separate wallet lists. |
| **Unavailable** or **Failed to fetch** | Check your connection. Choose **Change** on the scan screen, select the default Testnet node and try again. Stop if the browser warns about an insecure connection. |
| The balance is still zero | Check that the faucet says **Paid** and that you copied the right wallet's address. Wait for another block and rescan. |
