import { legacyCopy, thinCopy } from "./wallet-store.js";
import { instantiateWallet } from "./wallet-engine.js";

// One private worker per operation. The tab owns the cross-tab sync lock.
// Never hand an action to the caller before the strict IDB commit completes.
let engine,
  backup,
  staged,
  busy,
  revision = 0;
async function handle(message) {
  if (!engine) {
    if (message.op !== "hello") throw Error();
    const file = await fetch(new URL("wallet-engine.wasm", import.meta.url));
    engine = await instantiateWallet(await file.arrayBuffer(), message.proving);
    delete message.proving;
  }
  let previous;
  if (message.op === "open") {
    if (backup) throw Error();
    backup = message.backup;
    const saved = await thinCopy(backup);
    revision = saved?.revision ?? 0;
    message.ledger = saved?.ledger ?? null;
    previous = (await legacyCopy(backup))?.bytes;
    message.backup = btoa(String.fromCharCode(...backup));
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
    await thinCopy(backup, revision, reply.ok.ledger);
    revision++;
    delete reply.ok.ledger;
  }
  return reply;
}

self.onmessage = async ({ data }) => {
  if (busy) return self.close();
  busy = true;
  try {
    self.postMessage(await handle(data));
  } catch (error) {
    self.postMessage({
      error: !engine || error instanceof WebAssembly.RuntimeError ? "engine" : "storage",
    });
  } finally {
    data.password?.fill(0);
    busy = false;
  }
};
