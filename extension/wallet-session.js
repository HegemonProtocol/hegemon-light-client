import { backgroundRequest, backgroundReads } from "./background-rpc.js";
import { DEFAULT_SCAN_MODE } from "./wallet-store.js";
import { thinDestination } from "./thin.js";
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
  consent,
  fromHeight = 0,
  birthday,
  mode = DEFAULT_SCAN_MODE,
  fresh = false,
  journal,
  ...unknown
}) {
  let port, worker, remote;
  const thin = mode === "thin";
  const compact = mode === "compact";
  const localHistory = !thin && !compact;
  const faults = [];
  try {
    if (
      Object.keys(unknown).length ||
      !["thin", "compact", "standard", "enhanced"].includes(mode) ||
      (journal && mode !== "enhanced") ||
      (mode === "standard" && payment) ||
      (thin && (!consent || consent !== thinDestination(url) || typeof authorize !== "function")) ||
      (payment ? !password || scanner : !scanner || password) ||
      (payment && payment.url !== url)
    )
      throw Error("Confirm the exact scan server before sharing a decryption key.");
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
    progress(
      compact
        ? "Checking the Compact RPC and network…"
        : thin
          ? "Checking the scan server and network…"
          : "Checking RPC and local header history…",
    );
    const startup = setTimeout(() => local.stop(unavailable), 30000);
    const hello = await local
      .call({ op: "hello", network, walletId, proving: Boolean(payment) })
      .finally(() => clearTimeout(startup));
    if (hello.protocol !== 1) throw Error(unavailable);
    const { config, parameters, canSubmit } = await read("capabilities");
    if (payment && !canSubmit) throw Error("This node does not allow public submission.");
    if (localHistory) {
      worker = new Worker("wallet-network.js", { type: "module" });
      remote = channel((data) => worker.postMessage(data), signal, progress);
      const publicRead = backgroundReads(url, signal, progress);
      worker.onmessage = async ({ data, ports }) => {
        if (!data.calls && !data.range) return remote.receive(data);
        const [port] = ports;
        try {
          const ok = data.range
            ? await backgroundRequest({ op: "range", url, range: data.range }, signal)
            : await publicRead(...data.calls);
          port.postMessage({ ok });
        } catch (error) {
          port.postMessage({ error: error.message, code: error.code });
        } finally {
          port.close();
        }
      };
      worker.onerror = () => remote.stop("Could not start the wallet data worker.");
    }
    const { height, hash, timestampMs, checkpoint } = !localHistory
      ? await read("tip")
      : await remote.call({ op: "start", network });
    async function checkReference() {
      if (localHistory) return (await remote.call({ op: "check", sending: Boolean(payment) })).behind;
      const tip = await read("tip");
      if (tip.height < height || (await read("hashAt", { height })) !== hash)
        throw Error("The selected chain changed. Scan again.");
      const behind = tip.height - height;
      if (payment && (!height || behind > 12 || Date.now() - timestampMs > 3600000))
        throw Error("The payment reference is too old. Scan again.");
      return behind;
    }
    if (thin) {
      const supported = await read("thinStatus", { walletId, consent, height, hash });
      if (!supported) fromHeight = 0;
      if (
        fromHeight &&
        fromHeight === birthday?.height &&
        (fromHeight > height || (await read("hashAt", { height: fromHeight })) !== birthday.hash)
      )
        fromHeight = 0;
      if (!Number.isSafeInteger(fromHeight) || fromHeight < 0 || fromHeight > height)
        throw Error("Choose a starting block between 0 and " + height + ".");
    }
    progress("Checking your wallet…");
    let cursor = await local.call({
      op: "open",
      mode,
      journal,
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
    let balance;
    signal.throwIfAborted();
    if (thin) {
      progress("Finding matching notes on the trusted server…");
      const scan = await local.call({ op: "scanKey" });
      try {
        // Recheck the wallet's current approval after the public preflight.
        // A displayed approval may have been revoked from another tab.
        signal.throwIfAborted();
        await authorize(consent);
        signal.throwIfAborted();
        const data = await read("thinScan", {
          walletId,
          consent,
          height,
          hash,
          fromHeight,
          key: scan.key,
          recipient: scan.recipient,
        });
        progress("Checking note ownership, witnesses and nullifiers locally…");
        balance = await local.call({ op: "thinSnapshot", snapshot: data });
      } finally {
        delete scan.key;
      }
    } else if (compact) {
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
      balance = await local.call({ op: "compactFinish" });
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
    const behind = await checkReference();
    const snapshot = {
      height,
      hash,
      fromHeight,
      canSubmit: canSubmit && mode !== "standard",
      timestampMs,
      behind,
      url,
      mode,
      checkpoint,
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
    worker?.terminate();
    for (const fault of faults) fault.close();
  }
}
