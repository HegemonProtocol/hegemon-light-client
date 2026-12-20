# What the wallet verifies

The extension trusts the selected server for chain history, the latest state and complete reporting. Independent consensus verification belongs to a full node. The payment proof establishes the validity of a particular spend. It cannot establish that the server found every note.

| Operation | Chromium checks | Trust still required |
| --- | --- | --- |
| Wallet setup | Encrypts keys locally, checks the backup byte for byte and derives primary address zero. | Keep the original encrypted backup and its passphrase secure. |
| First scan block | Pins the selected network identifiers and saves the reported tip before showing a new address. Checks the saved hash again when using this hint. | A false or late starting height can miss funds. Use 0 for a complete search. |
| Discovery | Matches the scanner URL and network to an installed ML-KEM-1024 public key. Checks protocol, fingerprint, block hash and height. Encrypts the request and authenticates the encrypted reply. | The server sees the decryption key, public recipient tag, IP address and requested history. It may retain these indefinitely. |
| Estimated balance | Locally checks candidate notes, ownership, commitments, witness paths, maturity and nullifiers against the supplied snapshot. | A dishonest server can supply a stale fork or false root, omit outputs or withhold spends. |
| Payment | Rechecks available funds and reservations, prepares the spend and verifies its own proof in the pinned WASM wallet. Rechecks the reference before allowing submission. | The RPC can withhold a payment or report misleading network state. |
| Submission | Commits the encrypted reservation before releasing the action, submits once, checks the returned action ID and records acknowledgement. | Acceptance does not establish inclusion or finality. A later scan can restore a reservation if the action disappears. |

## Execution boundaries

- The top-level wallet tab owns the operation lock. Only this tab may request RPC access through the Manifest V3 background service worker. There are no content scripts. The wallet and worker scripts, fonts and illustration ship in the extension.
- The background worker accepts specific operations. The address decryption key is sent only inside a single encrypted, approved scanner POST. The worker refuses unpinned destinations and never accepts a replacement public key over HTTP. No credential forwarding, redirects, automatic scan retries or automatic submission retries are allowed. A public metadata lookup during creation can be disabled.
- Each successful unlock starts a private worker for that wallet in this tab. It holds an encrypted copy of the passphrase in memory under a fresh, non-exportable Web Crypto AES-GCM key. Neither the key nor the copy is written to browser storage. This is a live session. Anyone controlling the unlocked tab can view the address and request scans. Keep your device secure and use **Lock all** before stepping away.
- A scan uses that worker only for its original network and encrypted file. Each scan opens a fresh WASM instance and reads the latest payment journal. The scan interface rejects payment commands. Each send runs in a separate worker with a fresh passphrase and one to four local threads for proving.
- Inactive wallets expire individually after five minutes. A manual scan or payment keeps its own wallet open. Automatic checks leave the idle timer unchanged. Locking all wallets, changing networks, closing the tab or reloading terminates these workers. JavaScript and browser memory cannot guarantee erasure of every temporary copy.
- Scanner approvals are local, unencrypted URL metadata on the wallet record. Opening a verified wallet can send one scan to its approved server using an existing Chromium host permission. This lets that server observe when you open the wallet. The extension checks the current record before each key disclosure, including the refresh for a payment. A saved RPC preference, a browser host permission or a different wallet’s approval cannot grant access. Forgetting an approval blocks future sharing until you approve again. It cannot erase a copy already received by a server. The header balance lives in tab memory for the current wallet only.
- The browser reads any older local working copy solely to detect outstanding payments. Existing unresolved payments can block a new send. The original profile is required to reconcile old attempts. Do not use another profile to bypass a reservation.

## Browser and server builds

The mainnet engine embeds the release manifest. The testnet engine is a separate WASM build with the narrow development payment path enabled and a different pinned manifest, chain ID and genesis. The wallet checks the server’s genesis and header, the scanner’s genesis and tip, and the full manifest and spend parameters before requesting a decryption key. Both networks use the upstream PrivateSpend prover. Testnet permissions do not enable development payments on mainnet.

Mainnet and testnet use different IndexedDB databases and reservation key contexts. Within a network the original wallet keeps the v0.8.0 storage keys. Additional wallets get permanent numeric IDs. The selected ID is a startup preference. The private worker uses the tab’s wallet ID, checks the encrypted backup and verifies the journal revision before writing reservations. Renaming changes only the display label. Names and the selected ID are local, unencrypted metadata. The scan and submit requests omit them.

The extension refuses to import an identical encrypted backup twice, including on another network. It cannot recognize independently re-encrypted copies or wallets in other profiles. Use one copy of a wallet at a time. Each wallet must have its own offline backup. A backup contains neither the display name nor local payment reservations.

The testnet scanner follows its local validating node and checks chain identity, parent links and action bodies. A single operator controls testnet mining and can reset the testnet. The scanner's verifier and the checkpoint publisher stay separate from the extension. No consensus, relay or proof format changes are required.

See [scanner design and wire format](thin-client.md) and [test provenance](../tests/README.md).
