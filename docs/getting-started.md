# Install and use Hegemon Wallet in Chrome

Install Hegemon Wallet in **desktop Chrome 120 or newer** before it reaches the Chrome Web Store. You can send and receive HGN on **Mainnet** or use **Testnet** with funds from the faucet. Both networks work without a Hegemon account or a local node.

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

## 3. Choose a network

The wallet opens on **Mainnet** by default. Keep it selected to send and receive HGN. Click the network button in the upper right to open **Settings**.

![Hegemon Wallet toolbar with the Mainnet button on the right](getting-started/mainnet.png)

To use the test network, choose **Testnet** in **Settings**. The tab reloads with an amber **Testnet** label. Each network has its own wallet list, so choose your network before creating or restoring a wallet.

![Settings showing the Testnet option beside the selected Mainnet network](getting-started/network.png)

## 4. Create and back up your wallet

1. Give the wallet a name such as **Everyday**. Names stay visible when the wallet is locked.
2. Enter a long, unique passphrase of at least 12 characters twice. Select **Create wallet**.
3. Select **Download encrypted backup**. Save the `.db` file outside the extension folder.
4. Click **Choose File** and select the file you just saved. The wallet checks it and shows your receiving address.

| Create your wallet | Verify the saved backup |
| --- | --- |
| ![Create a wallet form with Everyday as the name and both passphrase fields empty](getting-started/create-form.png) | ![Download encrypted backup and Choose File buttons for Everyday](getting-started/backup.png) |

**Recovery requires both the encrypted `.db` and your passphrase.** Keep an offline copy of the file and store the passphrase separately. There is no passphrase reset. Never send either to the faucet, another person or a support contact.

## 5. Receive HGN

Open the receiving screen and check the wallet name and network in the top bar. Select **Copy address** to copy all 2,672 characters, or **Save .txt** to save the address in a text file. Share your full receiving address with the sender. Both networks use the same address format, so confirm which network the sender is using.

![The Everyday wallet on Mainnet showing Copy address, Save .txt and Balance & send](getting-started/receive.png)

To add funds to a Testnet wallet, see the [optional faucet steps](#optional-testnet-faucet).

## 6. Check your balance

Select **Balance & send → Scan balance**. The default node is set for your selected network. The first scan starts at the beginning of the chain.

![The Mainnet balance scan screen with the selected node and Scan balance button](getting-started/scan.png)

After the first scan, **Estimated available** refreshes when you unlock or switch wallets. To check for a deposit while the tab stays open, click the balance and choose **Rescan → Scan balance**.

The balance is an estimate based on data from your selected node. The node sees your IP address and the block ranges you request. Your keys stay on your device.

## Optional Testnet faucet

1. Select **Copy address** in your Testnet wallet.
2. Paste it into **Testnet receiving address** and select **Request 0.1 Test HGN**. Each address can request funds every 24 hours. [Hegemon Testnet faucet](https://testnet.hegemonprotocol.com/faucet)
3. Allow several minutes for **Paid** to appear, then scan the wallet's balance.

![Testnet faucet with the receiving address field and Request 0.1 Test HGN button](getting-started/faucet-form.png)

## 7. Send HGN

Get the recipient's full address and confirm their network. To send between your own wallets, open the wallet menu in the top bar and select **Create wallet** to add a recipient wallet on the same network. Open that wallet, copy its address, then switch back to the wallet you want to pay from.

![Your wallets menu with Everyday selected and the Create wallet button at lower left](getting-started/wallets.png)

1. Open **Balance & send → Send HGN**. On Testnet, the button reads **Send test HGN**.
2. Paste the address into **Recipient**. Enter the **Amount** and **Fee**, then select **Review payment**.
3. Confirm the sending wallet under **From**, the full recipient address and the **Total**. The example below shows 0.01 HGN plus a 0.0001 HGN fee. Choose **Edit payment** to make changes.
4. Enter the sending wallet's passphrase and select **Prove and send**. Keep the tab open while your device builds and checks the proof. Allow about five minutes.

![Review payment from Everyday with a total of 0.01010000 HGN and an empty passphrase field](getting-started/review.png)

**Accepted by RPC** means the payment is pending. Wait for a block, then rescan the sending wallet to check for inclusion. If you control the receiving wallet, switch to it and scan its balance.

> **Submission unconfirmed** means the wallet didn't get a clear answer. Keep the original browser profile and rescan both wallets. **Do not resend** the payment.

## 8. Reopen, restore or update

- **Reopen** the extension in the same Chrome profile, check the network, choose the wallet and enter its passphrase. Use **Lock all** when you're done. The wallet locks after five idle minutes outside active scans and payments.
- **Restore** on the original network with **Restore from backup** on the welcome screen, or **wallet name → Restore backup** if you already have a wallet. Choose a name, select your original `.db`, enter its passphrase and select **Restore wallet**. Compare the full address with the one you saved and scan again.

![Restore from backup form with the .db file chooser and passphrase field](getting-started/restore.png)

- **Update manually** after all payments are resolved. Check your backups, close the wallet tabs, replace the extension files in the same folder and click the circular **Reload** arrow on the Hegemon Wallet card at `chrome://extensions`. Keep the same Chrome profile and leave the extension installed.
- **Moving to the Web Store version?** It may use separate storage. Keep your backups and expect to restore each wallet. Contacts and pending payment records stay in the original profile. Use only one copy of each wallet at a time.

## If something goes wrong

| What you see | What to check |
| --- | --- |
| Chrome can't find the manifest | Select the extracted folder with `manifest.json` directly inside it. A source checkout needs a build first. |
| The wallet list is empty | Check the Chrome profile and the network. Mainnet and Testnet have separate wallet lists. |
| **Unavailable** or **Failed to fetch** | Check your connection. Choose **Change** on the scan screen, select the default node for your network and try again. Stop if the browser warns about an insecure connection. |
| The balance is still zero | Check the wallet, network and receiving address. Wait for the payment to appear in a block and rescan. |
