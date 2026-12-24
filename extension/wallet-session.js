import { backgroundRequest, interruptedRead } from "./background-rpc.js";
import { networkFor, spendEnvelope } from "./rpc.js";
// Send only explicitly allowed fields to the background transport.
const errors = {
  compact:
    "Invalid or inconsistent Compact history. Check the RPC and retry. If it persists, rescan from genesis.",
  password: "Check the passphrase and the encrypted wallet in this profile.",
  network: "The RPC failed the Hegemon v0.12 network identity checks.",
  storage: "Could not read or save the encrypted wallet. Check browser storage before retrying.",
  engine: "The wallet worker stopped. Check available memory and rescan before retrying.",
  identity: "Working copy and original wallet do not match.",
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

function channel(send, signal) {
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
  network,
  walletId,
  backup,
  address,
  password,
  scanner,
  onScanFault = (_, worker) => worker.terminate(),
  payment,
  progress = () => {},
  stage = () => {},
  signal,
  fresh = false,
  receipts = [],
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
      fault.onmessage = () => {
        local.stop(errors.engine);
        // A trapped thread can leave the scanner parked in an atomic wait,
        // unable to handle the usual close message. Retire this unlock only.
        if (!payment) onScanFault(walletId, scanner);
      };
    };
    port.onmessageerror = port.onerror = () => local.stop(unavailable);
    let cursor;
    async function read(op, fields = {}) {
      try {
        const result = await backgroundRequest({ op, url, network, ...fields }, signal, progress);
        if (op === "range" && !result.page)
          throw Error("Compact data unavailable. Check that this RPC supports Compact.");
        return result;
      } catch (error) {
        signal.throwIfAborted();
        if (op !== "range" && !interruptedRead(error)) throw error;
        const hint = cursor?.height
          ? " Progress saved through block " + cursor.height + ". Check your balance again to resume."
          : op === "range"
            ? " Could not download the first batch of blocks."
            : " Could not check the network. Your saved progress is unchanged.";
        throw Error(error.message + hint);
      }
    }
    if (payment) stage(0);
    progress("Checking the wallet RPC and network…");
    const startup = setTimeout(() => local.stop(unavailable), 30000);
    const hello = await local
      .call({ op: "hello", network, walletId, proving: Boolean(payment) })
      .finally(() => clearTimeout(startup));
    const genesis = networkFor(network).tip.hash;
    if (hello.protocol !== 2 || hello.genesis !== genesis || hello.proving !== Boolean(payment))
      throw Error(unavailable);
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
      genesis,
      height,
      hash,
    });
    password?.fill(0);
    signal.throwIfAborted();
    cursor = await local.call({ op: "compactResume", url, fresh });
    if (
      cursor.height > height ||
      (cursor.height === height
        ? cursor.hash !== hash
        : cursor.height && (await read("hashAt", { height: cursor.height })) !== cursor.hash)
    ) {
      progress("History changed. Scanning from genesis…");
      cursor = await local.call({ op: "compactResume", url, fresh: true });
    }
    let pageSize = 256;
    while (cursor.height < height) {
      const start = cursor.height + 1;
      const range = { kind: "compact", start, count: Math.min(pageSize, height - cursor.height) };
      progress(
        cursor.height
          ? "Saved through block " + cursor.height + " of " + height + ". Scanning from " + start + "…"
          : "Scanning Compact notes locally · 1 of " + height,
      );
      const { page, count } = await read("range", { range });
      cursor = await local.call({ op: "compactPage", page, count });
      if (cursor.height < start || cursor.height >= start + count) throw Error(errors.compact);
      pageSize = count;
    }
    if (cursor.hash !== hash) throw Error(errors.compact);
    progress("Checking notes and building spending witnesses locally…");
    const balance = await local.call({ op: "compactFinish", receipts });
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
        { op: "submit", url, network, request: spendEnvelope(request, networkFor(network)), id },
        signal,
      );
      const updated = await local.call({ op: "ack", hash: ack });
      // The acknowledgement reserves the new payment. Only the completed
      // scan can report inclusion of the tab's earlier receipts.
      return { ...snapshot, ...updated, id, receipts: balance.receipts };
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
