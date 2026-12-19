import { backgroundRequest, backgroundReads } from "./background-rpc.js";
import { thinDestination } from "./thin.js";
import { spendEnvelope } from "./rpc.js";
// One explicitly requested operation per worker. Never pass a private request
// or result wholesale to the network worker.
const errors = {
  thin: "The scan server sent inconsistent notes or nullifiers. Balance unavailable.",
  password: "Check the passphrase and the encrypted wallet in this profile.",
  network: "The RPC failed the Hegemon v0.12 release identity checks.",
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
  incomplete: "Scan interrupted. Resume to obtain a balance.",
};
const unavailable = "Could not load the bundled wallet. Check the extension installation.";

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

export async function transact({
  url,
  backup,
  address,
  password,
  payment,
  journal,
  progress,
  signal,
  mode = "enhanced",
  consent,
  fromHeight = 0,
  birthday,
}) {
  const thin = mode === "thin";
  if (thin && (consent !== thinDestination(url) || journal || (payment && payment.url !== url))) {
    password.fill(0);
    throw Error("Confirm the scan server and use Enhanced for journal imports.");
  }
  if (!thin && mode !== "enhanced" && (mode !== "standard" || payment || journal)) {
    password.fill(0);
    throw Error("Use Enhanced verification for payments and working copy imports.");
  }
  const port = new Worker("wallet-local.js", { type: "module" });
  const local = channel((data) => port.postMessage(data), progress, signal);
  const faults = [];
  port.onmessage = ({ data, ports }) => {
    if (!data.watchThread) return local.receive(data);
    const [fault] = ports;
    faults.push(fault);
    fault.onmessage = () => local.stop(errors.engine);
  };
  port.onmessageerror = port.onerror = () => local.stop(unavailable);
  let worker;
  try {
    const startup = setTimeout(() => local.stop(unavailable), 30000);
    const hello = await local
      .call({ op: "hello", proving: Boolean(payment) })
      .finally(() => clearTimeout(startup));
    if (hello.protocol !== 1) throw Error(unavailable);
    worker = new Worker("wallet-network.js", { type: "module" });
    const remote = channel((data) => worker.postMessage(data), progress, signal);
    const read = backgroundReads(url, signal, progress);
    worker.onmessage = async ({ data, ports }) => {
      if (!data.calls && !data.range) return remote.receive(data);
      const [port] = ports;
      try {
        const ok = data.range
          ? await backgroundRequest({ op: "range", url, range: data.range }, signal)
          : await read(...data.calls);
        port.postMessage({ ok });
      } catch (error) {
        port.postMessage({ error: error.message, code: error.code });
      } finally {
        port.close();
      }
    };
    worker.onerror = () => remote.stop("Could not start the wallet data worker.");
    progress(thin ? "Checking the scan server and network…" : "Checking RPC and local header history…");
    const { config, parameters, canSubmit } = await backgroundRequest(
      { op: "capabilities", url },
      signal,
      progress,
    );
    const { height, hash, genesis, checkpoint, timestampMs } = await remote.call({ op: "start", thin });
    if (payment && !canSubmit) throw Error("This node does not allow public submission.");
    if (thin) {
      const supported = await backgroundRequest(
        { op: "thinStatus", url, consent, height, hash },
        signal,
      );
      if (!supported) fromHeight = 0;
      if (fromHeight && fromHeight === birthday?.height) {
        if (
          fromHeight > height ||
          (await remote.call({ op: "birthday", height: fromHeight })) !== birthday.hash
        )
          fromHeight = 0;
      }
      if (!Number.isSafeInteger(fromHeight) || fromHeight < 0 || fromHeight > height)
        throw Error("Choose a starting block between 0 and " + height + ".");
    }
    progress(mode === "standard" ? "Opening the balance cache…" : "Opening the encrypted working copy…");
    let cursor = await local.call({
      op: "open",
      mode,
      backup,
      journal,
      password: Array.from(password),
      address,
      config,
      parameters,
      genesis,
      height,
      hash,
    });
    password.fill(0);
    let balance;
    if (thin) {
      signal.throwIfAborted();
      progress("Finding matching notes on the trusted server…");
      const scan = await local.call({ op: "scanKey" });
      try {
        const data = await backgroundRequest(
          {
            op: "thinScan",
            url,
            consent,
            height,
            hash,
            fromHeight,
            key: scan.key,
            recipient: scan.recipient,
          },
          signal,
        );
        progress("Checking note ownership, witnesses and nullifiers locally…");
        balance = await local.call({ op: "thinSnapshot", snapshot: data });
      } finally {
        delete scan.key;
      }
    } else {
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
      balance = await local.call({ op: "balance" });
    }
    const { behind } = await remote.call({ op: "check", sending: Boolean(payment) });
    const snapshot = {
      height,
      hash,
      checkpoint,
      fromHeight,
      canSubmit: canSubmit && mode !== "standard",
      timestampMs,
      behind,
      url,
      mode,
    };
    if (!payment) return { ...snapshot, ...balance };
    if (
      payment.available !== balance.available ||
      payment.url !== url ||
      balance.pending ||
      balance.otherPending ||
      balance.reserved !== "0"
    )
      throw Error("Your balance changed. Scan again and review the payment.");
    const started = performance.now();
    const report = () => {
      const elapsed = Math.floor((performance.now() - started) / 1000);
      progress(
        "Proving this payment in Chromium · " +
          Math.floor(elapsed / 60) +
          "m " +
          (elapsed % 60) +
          "s · Keep this tab open.",
      );
    };
    report();
    const timer = setInterval(report, 1000);
    const proof = await local
      .call({
        op: "pay",
        recipient: payment.recipient,
        amount: payment.amount,
        fee: payment.fee,
      })
      .finally(() => clearInterval(timer));
    if (!proof?.ready) throw Error(errors.proof);
    progress("Checking the payment reference…");
    await remote.call({ op: "check", sending: true });
    const { id, request, attempt } = await local.call({ op: "release" });
    try {
      progress("Submitting the proved transaction once…");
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
    port.terminate();
    for (const fault of faults) fault.close();
    worker?.terminate();
  }
}
