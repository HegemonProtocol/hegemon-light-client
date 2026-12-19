import { workingCopy, observerCopy } from "./wallet-store.js";
import { instantiateWallet } from "./wallet-engine.js";

// One private worker per operation. The tab owns the cross-tab sync lock.
// Never hand an action to the caller before the strict IDB commit completes.
let engine,
  backup,
  staged,
  observer,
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
    if (!["standard", "enhanced"].includes(message.mode ?? "enhanced")) throw Error();
    observer = message.mode === "standard";
    if (observer && message.journal) throw Error();
    const current = await workingCopy(backup);
    revision = current?.revision ?? 0;
    previous = current?.bytes;
    if (observer) {
      const cached = await observerCopy(backup, revision);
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
  }
  if (observer && ["pay", "ack", "release"].includes(message.op)) return { error: "invalid" };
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
  if (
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
  if (sealed.length && observer) {
    await observerCopy(backup, revision, sealed);
  } else if (sealed.length) {
    await workingCopy(backup, revision, sealed);
    revision++;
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
