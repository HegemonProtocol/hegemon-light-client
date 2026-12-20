import { workingCopy, observerCopy, compactCopy, thinCopy } from "./wallet-store.js";
import { instantiateWallet } from "./wallet-engine.js";

// Each operation gets a new WASM instance and reads the latest journal.
// Never hand an action to the caller before the strict IDB commit completes.
export function serveOperation(port, scanSession) {
  let engine,
    network,
    walletId,
    backup,
    staged,
    busy,
    snapshotMode,
    compact,
    source,
    observer,
    thinRevision = 0,
    revision = 0;
  async function handle(message) {
    if (
      scanSession &&
      ![
        "hello",
        "open",
        "scanKey",
        "thinSnapshot",
        "compactResume",
        "compactPage",
        "compactFinish",
        "rewind",
        "chunk",
        "balance",
      ].includes(message.op)
    )
      throw Error();
    if (!engine) {
      if (message.op !== "hello") throw Error();
      if (message.proving !== !scanSession) throw Error();
      network = message.network;
      walletId = message.walletId;
      delete message.network;
      delete message.walletId;
      if (!Number.isSafeInteger(walletId) || walletId < 1) throw Error();
      if (!["mainnet", "testnet"].includes(network)) throw Error();
      const name = network === "testnet" ? "testnet-engine.wasm" : "wallet-engine.wasm";
      const file = await fetch(new URL(name, import.meta.url));
      engine = await instantiateWallet(await file.arrayBuffer(), message.proving);
      delete message.proving;
    }
    let previous;
    if (message.op === "open") {
      if (backup) throw Error();
      backup = message.backup;
      if (!["standard", "enhanced", "thin", "compact"].includes(message.mode)) throw Error();
      observer = message.mode === "standard";
      compact = message.mode === "compact";
      snapshotMode = message.mode === "thin" || compact;
      const saved = await thinCopy(backup, network, walletId);
      thinRevision = saved?.revision ?? 0;
      message.ledger = saved?.ledger ?? null;
      if ((snapshotMode || observer) && message.journal) throw Error();
      const current = await workingCopy(backup, undefined, undefined, network, walletId);
      revision = current?.revision ?? 0;
      previous = current?.bytes;
      if (observer) {
        const cached = await observerCopy(backup, revision, undefined, network, walletId);
        if (cached) {
          message.mode = "resumeStandard";
          previous = cached.bytes;
        }
      }
      if (message.journal) {
        if (current) return { error: "existing" };
        if (message.journal.size <= backup.length || message.journal.size > 120 * 1024 * 1024)
          return { error: "identity" };
        previous = new Uint8Array(await message.journal.arrayBuffer());
        if (previous.length !== message.journal.size) throw Error();
      }
      delete message.journal;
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
    if (observer && ["pay", "ack", "release"].includes(message.op)) return { error: "invalid" };
    if (compact && message.op === "compactResume") {
      source = message.url;
      message = {
        op: "compactResume",
        cache: message.fresh ? null : await compactCopy(backup, network, walletId, source),
      };
    }
    let result;
    if (message.op === "release") {
      if (!staged) throw Error();
      result = staged;
      staged = null;
    } else {
      if (staged) throw Error();
      result = engine.run(message, previous);
    }
    const { reply, sealed } = result;
    if (reply.error) return reply;
    if (message.op === "hello") reply.ok.threads = engine.threads;
    if (
      !snapshotMode &&
      !sealed.length &&
      (["open", "pay", "ack", "rewind"].includes(message.op) ||
        (message.op === "chunk" && !reply.ok?.more))
    )
      throw Error();
    if (message.op === "pay") {
      // Keep both the proof and its reservation private while the tab checks
      // freshness again. A stale reference can be discarded before export.
      staged = result;
      return {
        ok: {
          ready: true,
          threads: engine.threads,
          proofMs: reply.ok.proofMs,
          memoryBytes: engine.memory.buffer.byteLength,
        },
      };
    }
    if (snapshotMode) {
      if (compact && message.op === "compactFinish") {
        await compactCopy(backup, network, walletId, source, reply.ok.cache);
        delete reply.ok.cache;
      }
      // A shared sealed journal protects pending sends across both modes. A server result
      // cannot become an Enhanced or Standard wallet snapshot.
      if (message.op === "release" || message.op === "ack") {
        if (!reply.ok?.ledger) throw Error();
        await thinCopy(backup, network, walletId, thinRevision, reply.ok.ledger);
        thinRevision++;
        delete reply.ok.ledger;
      }
      return reply;
    }
    if (sealed.length && observer) {
      await observerCopy(backup, revision, sealed, network, walletId);
    } else if (sealed.length) {
      await workingCopy(backup, revision, sealed, network, walletId);
      revision++;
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
