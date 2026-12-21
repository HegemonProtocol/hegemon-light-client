import { backgroundRequest } from "./background-rpc.js";
import { networkFor, spendEnvelope } from "./rpc.js";
// Send only explicitly allowed fields to the background transport.
const errors = {
  compact: "Invalid or inconsistent Compact history. Check the RPC and rescan from genesis.",
  thin: "The scan server sent inconsistent notes or nullifiers. Balance unavailable.",
  password: "Check the passphrase and the encrypted wallet in this profile.",
  network: "The RPC failed the Hegemon v0.12 network identity checks.",
  storage: "Could not read or save the encrypted wallet. Check browser storage before retrying.",
  engine: "The wallet worker stopped. Check available memory and rescan before retrying.",
  identity: "Working copy and original wallet do not match.",
  existing: "This profile already has a working copy. Rescan without importing a file.",
  block: "A block body failed authentication. Balance unavailable.",
  scan: "The wallet rejected block data. Balance unavailable.",
  address: "Invalid shielded address or checksum.",
  pending: "A payment is still pending. Scan again after it is included.",
  funds: "Insufficient available HGN for the amount and fee.",
  fragmented: "A transfer can use at most two notes. Choose a smaller amount.",
  proof: "Local proof generation failed. Nothing was broadcast.",
  wallet: "The wallet refused this operation. Check pending payments and rescan before retrying.",
  witness: "Could not reconstruct a spending witness. Verify your sources and rescan.",
};
const unavailable = "Could not load the bundled wallet. Check the extension installation.";

// Open the stored encrypted wallet with a payment passphrase, exactly as
// unlocking does, in a short-lived worker. No node is contacted. Resolves to
// the worker's error code (0 when the passphrase opens the wallet).
export function checkPassphrase(backup, password, network) {
  const copy = password.slice();
  return new Promise((resolve, reject) => {
    const worker = new Worker("wallet-worker.js", { type: "module" });
    const end = (fail, code) => {
      clearTimeout(timer);
      worker.terminate();
      // The worker received and wipes the transferred copy.
      if (copy.byteLength) copy.fill(0);
      if (fail) reject(fail);
      else resolve(code);
    };
    const timer = setTimeout(() => end(Object.assign(Error(), { timeout: true })), 30000);
    worker.onerror = worker.onmessageerror = () => end(Error());
    worker.onmessage = ({ data }) => end(null, data.error ?? 0);
    worker.postMessage({ password: copy, backup, network }, [copy.buffer]);
  });
}

function channel(send, signal, progress) {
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

export async function transact({
  url,
  network = "mainnet",
  walletId,
  backup,
  address,
  password,
  scanner,
  authorize,
  payment,
  progress = () => {},
  stage = () => {},
  signal,
  fresh = false,
  ...unknown
}) {
  let port;
  const faults = [];
  try {
    if (
      Object.keys(unknown).length ||
      (payment ? !password || scanner : !scanner || password) ||
      (payment && payment.url !== url)
    )
      throw Error("Confirm the payment with your passphrase and selected RPC.");
    signal.throwIfAborted();
    if (payment) port = new Worker("wallet-worker.js", { type: "module" });
    else {
      const { port1, port2 } = new MessageChannel();
      port = port1;
      scanner.postMessage({}, [port2]);
    }
    const local = channel((data) => port.postMessage(data), signal);
    port.onmessage = ({ data, ports }) => {
      if (!data.watchThread) return local.receive(data);
      const [fault] = ports;
      faults.push(fault);
      fault.onmessage = () => local.stop(errors.engine);
    };
    port.onmessageerror = port.onerror = () => local.stop(unavailable);
    const read = (op, fields = {}) =>
      backgroundRequest({ op, url, network, ...fields }, signal, progress);
    if (payment) stage(0);
    progress("Checking the wallet RPC and network…");
    const startup = setTimeout(() => local.stop(unavailable), 30000);
    const hello = await local
      .call({ op: "hello", network, walletId, proving: Boolean(payment) })
      .finally(() => clearTimeout(startup));
    if (hello.protocol !== 1) throw Error(unavailable);
    const { config, parameters, canSubmit } = await read("capabilities");
    if (payment && !canSubmit) throw Error("This node does not allow public submission.");
    const { height, hash, timestampMs } = await read("tip");
    async function checkReference() {
      const tip = await read("tip");
      if (tip.height < height || (await read("hashAt", { height })) !== hash)
        throw Error("The selected chain changed. Scan again.");
      const behind = tip.height - height;
      if (payment && (!height || behind > 12 || Date.now() - timestampMs > 3600000))
        throw Error("The payment reference is too old. Scan again.");
      return behind;
    }
    progress("Checking your wallet…");
    await local.call({
      op: "open",
      backup,
      ...(payment && { password: Array.from(password) }),
      address,
      config,
      parameters,
      genesis: networkFor(network).tip.hash,
      height,
      hash,
    });
    password?.fill(0);
    signal.throwIfAborted();
    let cursor = await local.call({ op: "compactResume", url, fresh });
    if (
      cursor.height > height ||
      (cursor.height === height
        ? cursor.hash !== hash
        : cursor.height && (await read("hashAt", { height: cursor.height })) !== cursor.hash)
    ) {
      progress("History changed. Scanning from genesis…");
      cursor = await local.call({ op: "compactResume", url, fresh: true });
    }
    while (cursor.height < height) {
      const start = cursor.height + 1;
      const count = Math.min(256, height - cursor.height);
      progress("Scanning Compact notes locally · " + start + " of " + height);
      const range = { kind: "compact", start, count };
      const page = await read("range", { range });
      if (!page)
        throw Error(
          "Compact data unavailable. Check that this RPC supports Compact and try again. Your key stayed on this device.",
        );
      cursor = await local.call({ op: "compactPage", page });
      if (cursor.height < start || cursor.height >= start + count) throw Error(errors.compact);
    }
    if (cursor.hash !== hash) throw Error(errors.compact);
    progress("Checking notes and building spending witnesses locally…");
    const balance = await local.call({ op: "compactFinish" });
    const behind = await checkReference();
    const snapshot = { height, hash, canSubmit, timestampMs, behind, url };
    if (!payment) return { ...snapshot, ...balance };
    if (
      payment.available !== balance.available ||
      payment.url !== url ||
      balance.pending ||
      balance.otherPending ||
      balance.reserved !== "0"
    )
      throw Error("Your balance changed. Scan again and review the payment.");
    stage(1, hello.threads);
    const proof = await local.call({
      op: "pay",
      recipient: payment.recipient,
      amount: payment.amount,
      fee: payment.fee,
    });
    if (!proof?.ready) throw Error(errors.proof);
    stage(2);
    await checkReference();
    const { id, request, attempt } = await local.call({ op: "release" });
    try {
      stage(3);
      const ack = await backgroundRequest(
        { op: "submit", url, network, request: spendEnvelope(request), id },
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
    password?.fill(0);
    if (port && !payment) {
      port.postMessage({ op: "close" });
      port.close();
    } else port?.terminate();
    for (const fault of faults) fault.close();
  }
}
