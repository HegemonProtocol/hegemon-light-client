import { loadPaymentState, compactCopy, saveReservations } from "./wallet-store.js";
import { instantiateWallet } from "./wallet-engine.js";

// Each operation gets a new WASM instance and reads the latest journal.
// Never hand an action to the caller before the strict IDB commit completes.
export function serveOperation(port, scanSession) {
  let engine, network, walletId, backup, staged, busy, source, revision;
  async function handle(message) {
    const scan = ["hello", "open", "compactResume", "compactPage", "compactFinish"];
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
      engine = await instantiateWallet(await file.arrayBuffer(), message.proving);
    }
    let previous;
    if (message.op === "open") {
      if (backup) throw Error();
      backup = message.backup;
      const saved = await loadPaymentState(backup, network, walletId);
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
    if (message.op === "compactFinish") {
      await compactCopy(backup, network, walletId, source, reply.ok.cache);
      delete reply.ok.cache;
    }
    if (message.op === "release" || message.op === "ack") {
      if (!reply.ok?.ledger) throw Error();
      await saveReservations(backup, network, walletId, revision, reply.ok.ledger);
      revision++;
      delete reply.ok.ledger;
    }
    return reply;
  }

  port.onmessage = async ({ data }) => {
    if (scanSession && data.op === "close") {
      port.close();
      port.onmessage = null;
      if (engine) new Uint8Array(engine.memory.buffer).fill(0);
      engine = undefined;
      return;
    }
    if (busy) return port.close();
    busy = true;
    try {
      port.postMessage(await handle(data));
    } catch (error) {
      port.postMessage({
        error: !engine || error instanceof WebAssembly.RuntimeError ? "engine" : "storage",
      });
    } finally {
      data.password?.fill(0);
      busy = false;
    }
  };
}
