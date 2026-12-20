import { legacyCopy, thinCopy } from "./wallet-store.js";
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
    revision = 0;
  async function handle(message) {
    if (scanSession && !["hello", "open", "scanKey", "thinSnapshot"].includes(message.op)) throw Error();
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
      const saved = await thinCopy(backup, network, walletId);
      revision = saved?.revision ?? 0;
      message.ledger = saved?.ledger ?? null;
      previous = (await legacyCopy(backup, network, walletId))?.bytes;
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
      // Hold the proof privately until the tab checks that its reference is still fresh.
      staged = reply;
      return { ok: { ready: true } };
    }
    if (message.op === "release" || message.op === "ack") {
      if (!reply.ok?.ledger) throw Error();
      await thinCopy(backup, network, walletId, revision, reply.ok.ledger);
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
