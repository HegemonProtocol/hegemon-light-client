import { EXPLORER, explorerURL, rpcClient } from "./chain.js";
import { downloadRange } from "./wallet-ranges.js";
import { requireScanner } from "./wallet-store.js";
import { thinRequest } from "./thin.js";
import { openPage } from "./tabs.js";
import { endpoint, walletClient, networkFor } from "./rpc.js";
self.openDashboard = () => openPage("index.html");
self.openWallet = () => openPage("wallet.html");
chrome.action.onClicked.addListener(self.openWallet);

async function run(message, wallet, signal) {
  const { url, permission } = endpoint(message.url);
  if (explorerURL(url) === EXPLORER || !(await chrome.permissions.contains({ origins: [permission] })))
    throw Error("Allow access to the selected RPC in Chromium.");
  if (
    message.op === "read" &&
    Array.isArray(message.calls) &&
    message.calls.length > 0 &&
    message.calls.length <= 3
  )
    return rpcClient(url, signal)(...message.calls);
  if (!wallet) throw Error("Wallet requests require the wallet tab.");
  if (message.op === "range") return downloadRange(url, message.range, signal);
  const rpc = walletClient(url, signal, networkFor(message.network));
  switch (message.op) {
    case "tip":
      return rpc.tip();
    case "hashAt":
      return rpc.hashAt(message.height);
    case "capabilities":
      return rpc.capabilities();
    case "thinStatus":
    case "thinScan":
      return thinRequest(message, signal, () =>
        requireScanner(message.network, message.walletId, message.consent, message.op),
      );
    case "submit":
      return rpc.submit(message.request, message.id);
    default:
      throw Error("Unsupported RPC request");
  }
}
// Only top-level extension tabs may use this transport.
chrome.runtime.onConnect.addListener((port) => {
  const sender = port.sender;
  const wallet = sender?.url === chrome.runtime.getURL("wallet.html");
  if (
    port.name !== "hegemon-json-rpc" ||
    sender?.id !== chrome.runtime.id ||
    !sender.tab ||
    sender.frameId !== 0 ||
    (!wallet && sender.url !== chrome.runtime.getURL("index.html"))
  ) {
    port.disconnect();
    return;
  }
  const controller = new AbortController();
  port.onDisconnect.addListener(() => controller.abort());
  async function receive(message) {
    port.onMessage.removeListener(receive);
    let reply;
    try {
      reply = { ok: await run(message, wallet, controller.signal) };
    } catch (error) {
      reply = {
        error: error.name === "TimeoutError" ? "The node took too long to respond." : error.message,
        code: error.code,
      };
    }
    if (!controller.signal.aborted) port.postMessage(reply);
  }
  port.onMessage.addListener(receive);
});
