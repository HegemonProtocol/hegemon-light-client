# What the wallet verifies

The extension trusts the selected server for chain history, the latest state and complete reporting. Independent consensus verification belongs to a full node. The payment proof establishes the validity of a particular spend. It cannot establish that the server found every note.

| Operation | Chromium checks | Trust still required |
| --- | --- | --- |
| Wallet setup | Encrypts keys locally, checks the backup byte for byte and derives primary address zero. | Keep the original encrypted backup and its passphrase secure. |
| First scan block | Pins SMZL network identifiers and saves the reported tip before showing a new address. Checks the saved hash again when using this hint. | A false or late starting height can miss funds. Use 0 for a complete search. |
| Discovery | Confirms the exact server URL, release parameters, protocol, block hash and height before sending the scan key. | The server sees the decryption key, public recipient tag, IP address and requested history. It may retain these indefinitely. |
| Estimated balance | Locally checks candidate notes, ownership, commitments, witness paths, maturity and nullifiers against the supplied snapshot. | A dishonest server can supply a stale fork or false root, omit outputs or withhold spends. |
| Payment | Rechecks available funds and reservations, prepares the spend and verifies its own proof in the pinned WASM wallet. Rechecks the reference before allowing submission. | The RPC can withhold a payment or report misleading network state. |
| Submission | Commits the encrypted reservation before releasing the action, submits once, checks the returned action ID and records acknowledgement. | Acceptance does not establish inclusion or finality. A later scan can restore a reservation if the action disappears. |

## Execution boundaries

- The top-level wallet tab owns the operation lock. Only this tab may request RPC access through the Manifest V3 background service worker. There are no content scripts. The wallet and worker scripts, fonts and illustration ship in the extension.
- The background worker accepts specific operations. The address decryption key is sent only in a single approved scanner POST. No credential forwarding, redirects, automatic scan retries or automatic submission retries are allowed. A public metadata lookup during creation can be disabled.
- A separate private worker opens the encrypted wallet. It uses one to four local threads for proving and drops its WASM instance when the operation ends. The UI receives step changes and a thread count. The animation has no access to wallet inputs through its API.
- The browser reads any older local working copy solely to detect outstanding payments. Existing unresolved payments can block a new send. The original profile is required to reconcile old attempts. Do not use another profile to bypass a reservation.

## Browser and server builds

The extension uses the release manifest and network constants. The build compares those constants to the pinned release identity. The scanner's verifier and the checkpoint publisher stay separate from the extension. No consensus, relay or proof format changes are required.

See [scanner design and wire format](thin-client.md) and [test provenance](../tests/README.md).
