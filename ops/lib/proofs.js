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
