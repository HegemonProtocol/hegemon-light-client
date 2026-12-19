import { thinRequest } from "./thin.js";
import { openPage } from "./tabs.js";
import { downloadRange } from "./wallet-ranges.js";
import { endpoint, rpcClient, walletClient } from "./rpc.js";
import { EXPLORER, explorerURL } from "./explorer.js";
self.openDashboard = () => openPage("index.html");
chrome.action.onClicked.addListener(self.openDashboard);

// Only top-level tabs shipped by this extension may use this transport.
// Neither the dashboard nor a content script can authorize a payment.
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
  if (wallet && ["thinStatus", "thinScan"].includes(message.op)) return thinRequest(message, signal);
  if (wallet && message.op === "range") return downloadRange(url, message.range, signal);
  if (wallet && message.op === "capabilities") return walletClient(url, signal).capabilities();
  if (wallet && message.op === "submit")
    return walletClient(url, signal).submit(message.request, message.id);
  throw Error("Unsupported RPC request");
}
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
