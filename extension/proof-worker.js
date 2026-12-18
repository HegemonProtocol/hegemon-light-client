import { openVerifier } from "./verifier.js";
self.onmessage = async ({ data: { proof, now } }) => {
  try {
    const response = await fetch(new URL("./verifier.wasm", import.meta.url));
    if (!response.ok) throw new Error("Bundled verifier unavailable");
    const verifier = await openVerifier(await response.arrayBuffer());
    self.postMessage({ tip: verifier.checkpoint(proof, now) });
  } catch (error) {
    self.postMessage({
      error: error instanceof WebAssembly.RuntimeError ? "Invalid STARK proof" : error.message,
    });
  }
};
