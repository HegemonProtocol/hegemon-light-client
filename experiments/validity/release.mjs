// Run after npm run build. Even a correctly formed request must be unknown.
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { labCall } from "./wasm.mjs";
import { inputs, replay } from "./control.mjs";

const wasm = await readFile("dist/chromium/verifier.wasm");
const { instance } = await WebAssembly.instantiate(wasm, {});
const call = (req) => labCall(instance.exports, req);
const range = replay(call, inputs);
for (const op of ["labJournal", "labVerify"]) {
  assert.throws(() => call({ op, range }), /Unknown verification request/);
}
console.log("Both experiment requests are absent from the Chromium release build.");
