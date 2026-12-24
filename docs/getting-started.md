# Install and use Hegemon Wallet in Chrome

Install Hegemon Wallet in **desktop Chrome 120 or newer** before it reaches the Chrome Web Store. You can send and receive HGN on **Mainnet** or use **Testnet** with funds from the faucet. Both networks work without a Hegemon account or a local node.

## 1. Build the extension from GitHub

Install Git, Node.js 24 with npm, and rustup. The build also uses `tar` and native C build tools. [Git](https://git-scm.com/downloads) · [Node.js](https://nodejs.org/en/download) · [rustup](https://rustup.rs/)

- **macOS.** Run `xcode-select --install` to install Apple's command-line developer tools. macOS includes `tar`.
- **Ubuntu or Debian.** Run `sudo apt update` and `sudo apt install build-essential git tar`.
- **Windows.** Install the **Desktop development with C++** workload and open **Developer Command Prompt**. Windows 11 includes `tar`. [Visual Studio Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/)

In your terminal, go to the folder where you want to keep the project. Run these commands in order. [Hegemon Wallet on GitHub](https://github.com/HegemonProtocol/hegemon-light-client)

```sh
git clone --branch master https://github.com/HegemonProtocol/hegemon-light-client.git
cd hegemon-light-client
npm ci --ignore-scripts
npm run build
```

Allow several minutes for the first build. Rustup installs the pinned toolchain and WebAssembly targets as needed. The extension will be in `hegemon-light-client/dist/chromium`. Keep the checkout in place after installing.

## 2. Install the extension

1. Type `chrome://extensions` into Chrome's address bar and press Enter.
2. Turn on **Developer mode** at the top right. Click **Load unpacked** at the top left.
3. Select `hegemon-light-client/dist/chromium`, the folder containing `manifest.json`. You should see **Hegemon Wallet** with its switch on.
4. Click **Extensions** (the puzzle piece in Chrome's toolbar), then **Hegemon Wallet**. It opens in a new tab. Pin it for quicker access next time.

![Chrome's Extensions page with Developer mode on, Load unpacked at the upper left and the enabled Hegemon Wallet card](getting-started/extensions.png)

## 3. Choose a network

The wallet opens on **Mainnet** by default. Keep it selected to send and receive HGN. To try the wallet with test funds, select **Change network → Testnet** before creating or restoring a wallet. When a wallet is open, use the gear to switch networks in **Settings**.

Check the network in the header. An amber **Testnet** label means you're using Test HGN. Each network has its own wallet list. Create a separate wallet for Testnet.

## 4. Create and back up your wallet

1. Give the wallet a name such as **Everyday**. Names stay visible when the wallet is locked.
2. Enter a long, unique passphrase of at least 12 characters twice. Avoid leading and trailing spaces. Select **Create wallet**.
3. Select **Download encrypted backup**. Save the `.db` file outside the extension folder.
4. Click **Choose File** and select the file you just saved. Once it matches, the wallet shows your address check code. Select **Open wallet** to go to Home.

![Create a wallet form with Everyday as the name and both passphrase fields empty](wallet.png)

**Recovery requires both the encrypted `.db` and your passphrase.** Keep an offline copy of the file and store the passphrase separately. There is no passphrase reset. Never send either to the faucet, another person or a support contact.

## 5. Receive HGN

Open **Receive** and check the wallet name and network in the header. On narrow windows the tabs appear at the bottom. Select **Copy address** to copy all 2,672 characters, or **Save .txt** to save the address in a text file. Share the full address and compare the address check code with the sender. Both networks use the same address format, so confirm the network separately.

To add funds to a Testnet wallet, see the [optional faucet steps](#optional-testnet-faucet).

## 6. Check your balance

Select **Home → Check balance**. Each network has a default node. To use your own, open **Settings → Node**, enter the root URL of a node with the [Compact range service](../ops/public-rpc/README.md#compact-wallet-ranges) and choose **Add & use**.

The first scan starts at the beginning of the chain. The wallet saves encrypted progress after each batch. To resume after an interruption, keep the same wallet, node and Chrome profile. Choose **Try again**, or **Home → Check balance** if you reopened the tab and the scan did not start automatically.

![Home showing the available balance, block height and Refresh button in a test wallet](balance.png)

After a successful scan, the balance refreshes when you unlock or switch wallets. To check for a deposit while the tab stays open, choose **Refresh** on Home. **Settings → Rescan from genesis** rebuilds the saved history.

The balance is an estimate based on data from your selected node. The node sees your IP address and the block ranges you request. Your keys stay on your device.

## Optional Testnet faucet

1. Select **Receive → Copy address** in your Testnet wallet.
2. Paste it into **Testnet receiving address** and select **Request 0.1 Test HGN**. Each address can request funds every 24 hours. [Hegemon Testnet faucet](https://testnet.hegemonprotocol.com/faucet)
3. Allow several minutes for **Paid** to appear, then scan the wallet's balance.

![Testnet faucet with the receiving address field and Request 0.1 Test HGN button](getting-started/faucet-form.png)

## 7. Send HGN

Get the recipient's full address and confirm their network. To send between your own wallets, open the wallet menu in the top bar and select **Create wallet** to add a recipient wallet on the same network. Open **Receive** in that wallet, copy its address, then switch back to the wallet you want to pay from.

![Your wallets menu with Loopback selected and the Create wallet button at lower left](wallet-switcher.png)

1. Check the sending wallet's balance on **Home**. Select **Send**.
2. Paste the address into **Recipient**. Enter the **Amount** and **Fee**, then select **Review**.
3. Confirm the wallet under **From**, the full recipient address, the check code and the **Total**. Choose **Edit payment** to make changes.
4. Enter the sending wallet's passphrase and select **Prove and send**. Keep the tab open while your device builds and checks the proof. Allow several minutes.

![Send screen showing local proof generation at step two of four](payment.png)

**Waiting for a block** means the node accepted your payment and it is pending. Choose **Done**, then **Refresh** on Home to check its status under **Activity**. If you control the receiving wallet, switch to it and check its balance.

> **Submission unconfirmed** means the wallet didn't get a clear answer. Keep the original browser profile and rescan both wallets. **Do not resend** the payment.

## 8. Reopen, restore or update

- **Reopen** the extension in the same Chrome profile, check the network, choose the wallet and enter its passphrase. Use **Lock all** when you're done. The wallet locks after five idle minutes outside active scans and payments.
- **Restore** on the original network with **Restore from a backup** on the create screen, or **wallet name → Restore backup** if you already have a wallet. Choose a name, select your original `.db`, enter its passphrase and select **Restore wallet**. Compare the full address in **Receive** with the one you saved, then check your balance on Home. For a [native wallet](../README.md#restore-a-native-wallet), use the original fresh v20 backup from `walletd --mode create` or `private-spend bootstrap-new`. Keep newer stores and payment history in the native wallet.
- **Update manually** after pending payments are resolved. Close the wallet tabs. In the same checkout, run `git pull --ff-only`, `npm ci --ignore-scripts` and `npm run build`. Then click **Reload** on the Hegemon Wallet card at `chrome://extensions`. Use the same Chrome profile and checkout location.
- **Moving to the Web Store version?** It may use separate storage. Keep your backups and expect to restore each wallet. Contacts and pending payment records stay in the original profile. Use only one copy of each wallet at a time.

## If something goes wrong

| What you see | What to check |
| --- | --- |
| Chrome can't find the manifest | Run `npm run build` in the checkout and select `dist/chromium` in Chrome. That folder contains `manifest.json`. |
| The wallet list is empty | Check the Chrome profile and the network. Mainnet and Testnet have separate wallet lists. |
| The node is unreachable | Check your connection and select **Try again**. To change nodes, select the default node for your network in **Settings → Node**. Stop if the browser warns about an insecure connection. |
| The balance is still zero | Check the wallet, network and receiving address. Wait for the payment to appear in a block and choose **Refresh** on Home. |
