// Offline. No installed extension or wallet is touched.
import { chromium } from "playwright-core";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { labCall, wasmPath } from "./wasm.mjs";

import { inputs, replay } from "./control.mjs";

const prefix = process.argv[2] ?? "experiments/validity/evidence/1-2";
const receipt = await readFile(prefix + ".receipt");
const wasm = await readFile(wasmPath);
const browser = await chromium.launch({ channel: "chromium", headless: true });
try {
  const page = await browser.newPage();
  await page.route("**/*", (r) => r.abort());
  // Same lab dispatch as the capture step. 'range' comes from local header
  // replay, never from the relay. Compilation is outside the verification timer.
  await page.addScriptTag({ content: labCall.toString() });
  await page.addScriptTag({ content: replay.toString() });
  const result = await page.evaluate(
    async ({ module, inputs, sealed }) => {
      const bytes = (s) => Uint8Array.from(atob(s), (v) => v.charCodeAt(0));
      const t = performance.now();
      const { instance } = await WebAssembly.instantiate(bytes(module), {});
      const loadMs = performance.now() - t;
      const range = replay((r) => labCall(instance.exports, r), inputs);
      const raw = bytes(sealed);
      function verify(chain, proof) {
        return labCall(instance.exports, { op: "labVerify", range: chain }, proof);
      }
      const times = [];
      let claim;
      for (let i = 0; i < 6; i++) {
        const before = performance.now();
        claim = verify(range, raw);
        times.push(performance.now() - before);
      }
      const changed = structuredClone(range);
      changed[2].at(-1).actionRoot = "0x" + "00".repeat(32);
      const damaged = raw.slice();
      damaged[16] ^= 1;
      const errors = [];
      for (const [chain, data] of [
        [changed, raw],
        [range, damaged],
        [range, raw.subarray(0, 10)],
      ]) {
        try {
          verify(chain, data);
        } catch (e) {
          errors.push(e.message);
        }
      }
      return { claim, loadMs, times, errors, memoryBytes: instance.exports.memory.buffer.byteLength };
    },
    { module: wasm.toString("base64"), inputs, sealed: receipt.toString("base64") },
  );
  assert.equal(result.claim.first, 1);
  assert.equal(result.claim.last, 2);
  assert.equal(result.claim.spends, 0);
  assert.equal(result.claim.scope, "partial-action-check");
  assert.deepEqual(result.errors, [
    "Receipt does not match this verified range",
    "Invalid lab proof",
    "Expected bounded succinct STARK",
  ]);
  console.log(JSON.stringify({ chromium: browser.version(), receiptBytes: receipt.length, ...result }));
} finally {
  await browser.close();
}
