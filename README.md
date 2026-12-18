# Hegemon Light Client

A read-only Chromium extension for the **Hegemon v0.12.0 SMZL** network. It checks proof-of-work headers on your device and answers a narrow question about a known action. Is its 48-byte ID included in the selected block?

This is an experimental header client. It cannot tell you whether a payment is valid or spendable. Keep using a validating node for financial decisions.

![The extension showing its pinned genesis and action inclusion form](docs/extension.png)

## Try it

1. Extract **hegemon-light-client.zip**. To get it from [GitHub Actions](https://github.com/willpiam/hegemon-light-client/actions/workflows/verify.yml?query=branch%3Amaster+event%3Apush), select a successful push to `master` and download **hegemon-light-client** under **Artifacts**. Extract the outer archive, then the ZIP inside it. Alternatively, [build from source](#build-from-master).
2. Open `chrome://extensions` in a desktop Chromium browser. Enable **Developer mode**, select **Load unpacked**, and choose the directory containing **both `manifest.json` and `verifier.wasm`**. For a local build, that directory is `dist/chromium`. Managed browsers may prohibit unpacked extensions.
3. Open **Hegemon Light Client** from the extensions menu. A fresh installation shows **Ready to sync** and height **0** even with the node offline. This is the bundled genesis checkpoint.
4. In **RPC nodes**, check the default local endpoint, `http://127.0.0.1:9944/`, or supply an HTTPS node. A second independent endpoint helps detect a stale or isolated view. Use read-only access. Do not put secrets in URLs.
5. Select **Sync headers**. Leave the tab open during the check. Select any synced block above genesis to inspect its commitments. To check inclusion, enter its height and an action ID with `0x` followed by 96 hex characters.

A node must serve the [v0.12.0 chain](https://github.com/Pauli-Group/Hegemon/blob/539c6c30def0f287e53eba093bc313dddbd3da48/config/mainnet/0.12/smzl.pins.json) and allow the six read methods in [Verification](docs/verification.md). Legacy, development, provisional and v0.11 nodes are intentionally rejected. No public RPC service is bundled or assumed. A remote HTTPS provider can supply the data without running a local node.

## Troubleshooting

**Check installation** or **Verifier unavailable** with a blank height. GitHub's **Code → Download ZIP** contains source code. The `extension` source directory has a manifest but lacks the compiled verifier. Version 0.1.0 incorrectly reported an RPC and cache error when that file was missing. Disable the incomplete copy in `chrome://extensions` and [load the built package](#try-it). Keep the extracted files together. If you replaced an installation in the same folder, click its reload icon and reopen the dashboard. There is no need to clear your cache.

**Sync failed** after clicking **Sync headers**. Check **RPC nodes**. The default `127.0.0.1` refers to the computer running Chromium. Use a compatible local node or enter a reachable HTTPS endpoint.

## What is checked

| Result | What it establishes |
| --- | --- |
| Pinned genesis | The starting block and consensus parameters compiled into this version. |
| PoW verified | Every header from that starting point passed the pinned difficulty, chain, history, time and work checks. Selection uses the greatest cumulative work among the verified headers the client has seen. |
| Included | The ID appears in the ordered action list committed by that header. |
| ID absent | The entire authenticated list for that block excludes this ID. A failed download never counts as absence. |

The client does **not** run the SmallWood transaction verifier, execute blocks, validate rewards, check unspent notes, reconstruct a wallet balance or guarantee finality. A valid header can commit to invalid state. A malicious source can hide a stronger branch. An inclusion result refers to one block hash and may change after a reorganization.

## Build from master

Use Git, a native C compiler, Node.js 22 or newer, npm and rustup. The toolchain file pins Rust 1.91.1 and the WebAssembly target. The initial Cargo build downloads the upstream Hegemon repository at a fixed commit.

```sh
git clone --branch master https://github.com/willpiam/hegemon-light-client.git
cd hegemon-light-client
npm ci --ignore-scripts
npm run build
```

Load `dist/chromium` or extract `dist/hegemon-light-client.zip`. The build checks the compiled genesis, remaps local Rust paths and writes a SHA-256 checksum beside the archive. On Linux with Node.js 24, compare the result of `sha256sum dist/hegemon-light-client.zip` with the build log for the same commit in [GitHub Actions](https://github.com/willpiam/hegemon-light-client/actions/workflows/verify.yml). The Actions artifact wraps the extension ZIP and its checksum in an outer archive. Extract the outer archive first.

```sh
npm exec -- playwright-core install --no-shell chromium
npm run check
```

The full check runs formatting, Clippy, Rust tests, native RPC replay through WebAssembly and headless extension tests. See [test provenance](tests/README.md) for the separate CPU rehearsal build. Only the release build produces a ZIP.

## Privacy and trust

- No keys, signing, injected page scripts, wallet connection, server-side analytics or remote executable code.
- The extension can reach IPv4 loopback by default. Other supported hosts require an explicit Chromium permission. Chrome scopes those grants to the scheme and host across ports. Only the configured URLs are used.
- RPC operators see your IP, block requests and timing. The action ID stays local. A lookup downloads the whole requested action body.
- The extension stores endpoint URLs and public header inputs in the current browser profile. It rechecks those inputs from genesis on opening. Closing the tab ends the work. There is no background polling.

For the exact protocol, costs, limitations and the path toward proof-backed wallet sync, see [Verification](docs/verification.md).
