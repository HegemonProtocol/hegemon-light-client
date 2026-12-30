import { loadPaymentState, compactCopy, saveReservations } from "./wallet-store.js";
import { instantiateWallet } from "./wallet-engine.js";

// Each operation gets a new WASM instance and reads the latest journal.
// Never hand an action to the caller before the strict IDB commit completes.
export function serveOperation(port, scanSession) {
  let engine, network, walletId, backup, staged, busy, source, revision, closed;
  async function handle(message) {
    const scan = ["hello", "open", "compactResume", "compactPage", "compactFinish"];
    if (scanSession) scan.push("reviewPending");
    if (!scan.includes(message.op) && (scanSession || !["pay", "release", "ack"].includes(message.op)))
      throw Error();
    // Never let a second handshake disagree with the storage and worker
    // bindings, even if Rust rejected a malformed first message.
    if (engine && message.op === "hello") return { error: "network" };
    if (!engine) {
      if (message.op !== "hello") throw Error();
      if (message.proving !== !scanSession) throw Error();
      network = message.network;
      walletId = message.walletId;
      delete message.walletId;
      if (!Number.isSafeInteger(walletId) || walletId < 1) throw Error();
      if (!["mainnet", "testnet"].includes(network)) throw Error();
      const file = await fetch(new URL("wallet-engine.wasm", import.meta.url));
      const wasm = await file.arrayBuffer();
      if (closed) return;
      engine = await instantiateWallet(wasm, message.proving, port);
    }
    let previous;
    if (message.op === "open") {
      if (backup) throw Error();
      backup = message.backup;
      const saved = await loadPaymentState(backup, network, walletId);
      if (closed) return;
      revision = saved.revision;
      message.ledger = saved.ledger;
      previous = saved.previous;
      message.backup = btoa(String.fromCharCode(...backup));
      if (scanSession) {
        const bytes = await scanSession(network, backup);
        try {
          message.password = Array.from(bytes);
        } finally {
          bytes.fill(0);
        }
      }
    }
    if (message.op === "compactResume") {
      source = message.url;
      message = {
        op: "compactResume",
        cache: message.fresh ? null : await compactCopy(backup, network, walletId, source),
      };
    }
    if (closed) return;
    let reply;
    if (message.op === "release") {
      if (!staged) throw Error();
      reply = staged;
      staged = null;
    } else {
      if (staged) throw Error();
      reply = engine.run(message, previous);
    }
    if (reply.error) return reply;
    if (message.op === "hello") reply.ok.threads = engine.threads;
    if (message.op === "pay") {
      // Keep both the proof and its reservation private while the tab checks
      // freshness again. A stale reference can be discarded before export.
      staged = reply;
      return { ok: { ready: true } };
    }
    // Commit each complete page before the tab asks for the next one.
    // Only the height and hash cross the worker boundary during discovery.
    if (message.op === "compactPage" || message.op === "compactFinish") {
      if (reply.ok.cache != null) await compactCopy(backup, network, walletId, source, reply.ok.cache);
      delete reply.ok.cache;
    }
    if (
      message.op === "release" ||
      message.op === "ack" ||
      (message.op === "reviewPending" && (reply.ok?.ledger || reply.ok?.reclaimed))
    ) {
      if (!reply.ok?.ledger) throw Error();
      await saveReservations(backup, network, walletId, revision, reply.ok.ledger);
      revision++;
      delete reply.ok.ledger;
    }
    return reply;
  }

  port.onmessage = async ({ data }) => {
    if (scanSession && (data.op === "close" || busy)) {
      closed = true;
      port.close();
      port.onmessage = null;
      // Scans reuse the unlock worker, but never its per-operation pool.
      // A close during asynchronous startup is handled in finally below.
      engine?.close();
      engine = undefined;
      return;
    }
    if (busy) return port.close();
    busy = true;
    try {
      const reply = await handle(data);
      if (!closed) port.postMessage(reply);
    } catch (error) {
      if (!closed)
        port.postMessage({
          error: !engine || error instanceof WebAssembly.RuntimeError ? "engine" : "storage",
        });
    } finally {
      data.password?.fill(0);
      if (closed) {
        engine?.close();
        engine = undefined;
      }
      busy = false;
    }
  };
}
