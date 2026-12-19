import { backgroundRequest, backgroundReads } from "./background-rpc.js";
import { spendEnvelope } from "./rpc.js";
// One explicitly requested operation per port. Never pass a native request
// or result wholesale to the network worker.
const errors = {
  password: "Check the passphrase and close any other session using this wallet.",
  network: "The RPC failed the native Hegemon v0.12 release identity checks.",
  storage: "Cannot open the local helper’s encrypted working copy.",
  identity: "Working copy and original wallet do not match.",
  block: "A block body failed authentication. Balance unavailable.",
  scan: "The native wallet rejected block data. Balance unavailable.",
  address: "Invalid shielded address or checksum.",
  pending: "A payment is still pending. Scan again after it is included.",
  funds: "Insufficient available HGN for the amount and fee.",
  fragmented: "A transfer can use at most two notes. Choose a smaller amount.",
  proof: "Local proof generation failed. Nothing was broadcast.",
  wallet:
    "The native wallet refused this operation. Rescan and check the local journal before retrying.",
  witness: "Could not reconstruct a spending witness. Verify your sources and rescan.",
  incomplete: "Scan interrupted. Resume to obtain a balance.",
};
const unavailable = "Wallet helper unavailable. Follow the setup instructions below, then try again.";

function channel(send, progress, signal) {
  let pending, stopped;
  function stop(message) {
    stopped = new Error(message);
    pending?.reject(stopped);
    pending = null;
  }
  signal.addEventListener("abort", () => stop("Operation cancelled."), { once: true });
  return {
    stop,
    receive(reply) {
      if (reply.progress) return progress(reply.progress);
      if (reply.error) pending?.reject(new Error(errors[reply.error] || reply.error));
      else pending?.resolve(reply.ok);
      pending = null;
    },
    call(data) {
      if (stopped) return Promise.reject(stopped);
      return new Promise((resolve, reject) => {
        pending = { resolve, reject };
        send(data);
      });
    },
  };
}

export async function transact({ url, backup, address, password, payment, progress, signal }) {
  const port = chrome.runtime.connectNative("com.hegemon.light_wallet");
  const local = channel((data) => port.postMessage(data), progress, signal);
  port.onMessage.addListener(local.receive);
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    local.stop(unavailable);
  });
  let worker;
  try {
    if ((await local.call({ op: "hello" })).protocol !== 1) throw Error(unavailable);
    worker = new Worker("wallet-network.js", { type: "module" });
    const remote = channel((data) => worker.postMessage(data), progress, signal);
    const read = backgroundReads(url, signal, progress);
    worker.onmessage = async ({ data, ports }) => {
      if (!data.calls) return remote.receive(data);
      const [port] = ports;
      try {
        port.postMessage({ ok: await read(...data.calls) });
      } catch (error) {
        port.postMessage({ error: error.message, code: error.code });
      } finally {
        port.close();
      }
    };
    worker.onerror = () => remote.stop("Could not start the wallet data worker.");
    progress("Checking RPC and local header history…");
    const { config, parameters, canSubmit } = await backgroundRequest(
      { op: "capabilities", url },
      signal,
      progress,
    );
    const { height, hash, genesis, checkpoint, timestampMs } = await remote.call({ op: "start" });
    if (payment && !canSubmit) throw Error("This node does not allow public submission.");
    progress("Opening the encrypted working copy…");
    let cursor = await local.call({
      op: "open",
      backup: btoa(String.fromCharCode(...backup)),
      password: Array.from(password),
      address,
      config,
      parameters,
      genesis,
      height,
      hash,
    });
    password.fill(0);
    while (!(await remote.call({ op: "matches", height: cursor.height, hash: cursor.hash }))) {
      cursor = await local.call({ op: "rewind" });
    }
    for (let h = cursor.height + 1; h <= height; h++) {
      progress("Scanning encrypted outputs · " + h + " of " + height);
      for (let index = 0; ; index++) {
        const { header, data, last } = await remote.call({ op: "chunk", height: h, index });
        cursor = await local.call({ op: "chunk", header, data, index });
        if (last) break;
        if (!cursor.more) throw Error("Incomplete wallet block.");
      }
      if (cursor.height !== h) throw Error("Interrupted wallet scan.");
    }
    const { behind } = await remote.call({ op: "check", sending: Boolean(payment) });
    const snapshot = { height, hash, checkpoint, canSubmit, timestampMs, behind, url };
    const balance = await local.call({ op: "balance" });
    if (!payment) return { ...snapshot, ...balance };
    if (
      payment.available !== balance.available ||
      payment.url !== url ||
      balance.pending ||
      balance.reserved !== "0"
    )
      throw Error("Your balance changed. Scan again and review the payment.");
    progress("Generating and checking a private spend proof locally…");
    const { id, request, attempt } = await local.call({
      op: "pay",
      recipient: payment.recipient,
      amount: payment.amount,
      fee: payment.fee,
    });
    try {
      progress("Submitting the proved transaction once…");
      await remote.call({ op: "check", sending: true });
      const ack = await backgroundRequest(
        { op: "submit", url, request: spendEnvelope(request), id },
        signal,
      );
      const updated = await local.call({ op: "ack", hash: ack });
      return { ...snapshot, ...updated, id };
    } catch {
      throw Error(
        "Submission unconfirmed. Inputs remain reserved. Scan again before taking further action. Transaction " +
          id +
          " · Attempt " +
          attempt,
      );
    }
  } finally {
    password.fill(0);
    port.disconnect();
    worker?.terminate();
  }
}
