import { rpcClient } from "./chain.js";
import { openPage } from "./tabs.js";

self.openDashboard = () => openPage("index.html");
chrome.runtime.onConnect.addListener((port) => {
  if (port.sender.url !== chrome.runtime.getURL("index.html")) return port.disconnect();
  const controller = new AbortController();
  port.onDisconnect.addListener(() => controller.abort());
  port.onMessage.addListener(async ({ op, url, calls }) => {
    try {
      if (op !== "read") throw Error("Wallet requests require the wallet tab.");
      const ok = await rpcClient(url, controller.signal)(...calls);
      port.postMessage({ ok });
    } catch (error) {
      if (!controller.signal.aborted) port.postMessage({ error: error.message });
    }
  });
});
