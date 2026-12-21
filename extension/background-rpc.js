// One MV3 port per JSON-RPC operation. Disconnecting cancels in-flight
// downloads. A stopped worker cannot silently replay a submission.
export const PUBLIC_RPC = "https://static.176.218.29.2.clients.your-server.de/";
export const TESTNET_RPC = "https://testnet.hegemonprotocol.com/";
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

// Replace transport errors with plain advice. The original stays as the cause.
const plain = {
  unreachable:
    "Could not reach the node. Check your internet connection and try again, or choose another node.",
  slow: "The node did not answer in time. Check your internet connection and try again, or choose another node.",
  busy: "The node is busy right now. Wait a few minutes and try again, or choose another node.",
  failing: "The node has a problem right now. Try again later or choose another node.",
  refused: "The node refused the request. Try again later or choose another node.",
};
export function plainError(error) {
  const code = error?.code;
  const message = String(error?.message ?? "");
  let text;
  if (code === 429 || code === -32075) text = plain.busy;
  else if (code >= 500 && code <= 599) text = plain.failing;
  else if (/^(Failed to fetch|NetworkError|Load failed)/.test(message)) text = plain.unreachable;
  else if (message === "The node took too long to respond.") text = plain.slow;
  else if (/ returned HTTP \d+$|^\w+ failed\. Check the node's RPC access/.test(message))
    text = plain.refused;
  return text ? Object.assign(Error(text, { cause: error }), { code }) : error;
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
      if (attempt >= 3 || (!limited && ![502, 503, 504].includes(error.code))) throw plainError(error);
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
