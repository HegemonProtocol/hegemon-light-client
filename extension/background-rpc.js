// One MV3 port per JSON-RPC operation. Disconnecting cancels in-flight
// downloads. A stopped worker cannot silently replay a submission.
export const PUBLIC_RPC = "https://static.176.218.29.2.clients.your-server.de/";
export const TESTNET_RPC = "https://static.77.36.222.5.clients.your-server.de/";
export function defaultRPC(network) {
  if (network === "mainnet") return PUBLIC_RPC;
  if (network === "testnet") return TESTNET_RPC;
  throw Error("Unknown wallet network.");
}
function once(message, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const port = chrome.runtime.connect({ name: "hegemon-json-rpc" });
    function finish(error, response) {
      signal?.removeEventListener("abort", cancel);
      port.disconnect();
      if (error) reject(error);
      else resolve(response);
    }
    const cancel = () => finish(signal.reason);
    signal?.addEventListener("abort", cancel, { once: true });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      finish(Error("The background RPC connection closed."));
    });
    port.onMessage.addListener(({ ok, error, code }) => {
      if (error) finish(Object.assign(Error(error), { code }));
      else finish(null, ok);
    });
    port.postMessage(message);
  });
}
function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const cancel = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    signal?.addEventListener("abort", cancel, { once: true });
  });
}

// Wallet submissions are single-shot, including on 429, disconnect or timeout.
// Wait in the tab so Chrome may suspend the MV3 service worker between calls.
export async function backgroundRequest(message, signal, progress) {
  const compact = message.op === "range" && message.range?.kind === "compact";
  if (!compact && !["read", "capabilities", "tip", "hashAt"].includes(message.op))
    return once(message, signal);
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await once(message, signal);
      // The public index can lag the node tip by one poll interval.
      if (!compact || result !== null || attempt) return result;
      await wait(3000, signal);
    } catch (error) {
      const limited = [429, -32075].includes(error.code);
      if (attempt >= 3 || (!limited && ![502, 503, 504].includes(error.code))) throw error;
      progress?.(
        limited
          ? "Node read limit reached. Resuming automatically in one minute…"
          : "RPC temporarily unavailable. Retrying the read…",
      );
      await wait(limited ? 61000 : [2000, 6000, 15000][attempt], signal);
      progress?.("Resuming RPC reads…");
    }
  }
}

export function backgroundReads(url, signal, progress) {
  let next = 0;
  return async (...calls) => {
    // A single scan issues serial requests, including at most three calls
    // per POST. Limit bursts even on a fast connection to the shared node.
    if (url === PUBLIC_RPC || url === TESTNET_RPC) {
      const delay = next - performance.now();
      if (delay > 0) await wait(delay, signal);
      next = performance.now() + 100;
    }
    return backgroundRequest({ op: "read", url, calls }, signal, progress);
  };
}
