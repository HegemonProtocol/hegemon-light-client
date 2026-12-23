import { downloadRange } from "./wallet-ranges.js";
import { openPage } from "./tabs.js";
import { endpoint, walletClient, networkFor } from "./rpc.js";
self.openWallet = () => openPage("wallet.html");
chrome.action.onClicked.addListener(self.openWallet);

async function run(message, signal) {
  const { url, permission } = endpoint(message.url);
  if (!(await chrome.permissions.contains({ origins: [permission] })))
    throw Error("Allow access to the selected RPC in Chromium.");
  if (message.op === "range" && message.range?.kind === "compact")
    return downloadRange(url, message.range, signal);
  const rpc = walletClient(url, signal, networkFor(message.network));
  switch (message.op) {
    case "tip":
      return rpc.tip();
    case "hashAt":
      return rpc.hashAt(message.height);
    case "capabilities":
      return rpc.capabilities();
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
    !wallet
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
      reply = { ok: await run(message, controller.signal) };
    } catch (error) {
      // DOMException names are lost when the reply crosses a Chromium port.
      if (error.name === "TimeoutError" || error.name === "AbortError")
        reply = { error: "The node took too long to respond.", code: "timeout" };
      else if (error instanceof TypeError)
        reply = { error: "Could not finish downloading from the node.", code: "connection" };
      else reply = { error: error.message, code: error.code };
    }
    if (!controller.signal.aborted) port.postMessage(reply);
  }
  port.onMessage.addListener(receive);
});
