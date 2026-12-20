// The proof host distributes bytes only. Its manifest, server clock and
// summaries never determine network identity or the accepted program.
export const CHECKPOINT_URL = "https://hegemon-proofs.effortlesshornbill4.chatgpt.site/v1/latest.bin";
const LIMIT = 12 + 512 * 1024 + 1536 + 724;

export async function downloadProof(signal) {
  const response = await fetch(CHECKPOINT_URL, {
    method: "GET",
    headers: { Accept: "application/octet-stream" },
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    referrerPolicy: "no-referrer",
    signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
  });
  if (!response.ok || !response.body) throw new Error("Proof archive returned HTTP " + response.status);
  const reader = response.body.getReader();
  const bytes = new Uint8Array(LIMIT);
  let pos = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) return bytes.slice(0, pos);
    if (value.byteLength > LIMIT - pos) {
      await reader.cancel();
      throw new Error("Checkpoint exceeded the size limit");
    }
    bytes.set(value, pos);
    pos += value.byteLength;
  }
}

// A separate, disposable Wasm instance keeps malformed proof failures and
// CPU cost away from the dashboard and its header verifier.
export async function verifyProof(proof, signal) {
  if (!(proof instanceof Uint8Array) || proof.length > LIMIT) throw new Error("Invalid proof file");
  const timeout = AbortSignal.timeout(15000);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  stop.throwIfAborted();
  const worker = new Worker(new URL("./proof-worker.js", import.meta.url), { type: "module" });
  let abort;
  try {
    return await new Promise((resolve, reject) => {
      abort = () => reject(stop.reason);
      stop.addEventListener("abort", abort, { once: true });
      worker.onerror = () => reject(new Error("Could not start the local proof verifier"));
      worker.onmessage = ({ data }) => (data.tip ? resolve(data.tip) : reject(new Error(data.error)));
      worker.postMessage({ proof, now: Date.now() });
    });
  } finally {
    stop.removeEventListener("abort", abort);
    worker.terminate();
  }
}
