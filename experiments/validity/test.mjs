import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import assert from "node:assert/strict";
import { openVerifier } from "../../extension/verifier.js";
import { labCall, wasmPath } from "./wasm.mjs";
import { inputs, replay } from "./control.mjs";

const dir = process.argv[2] ?? "experiments/validity/evidence";
const wasm = await readFile(wasmPath);
const {
  instance: { exports },
} = await WebAssembly.instantiate(wasm, {});
const range = replay((r) => labCall(exports, r), inputs);
assert.equal(range[1], 2);
if (process.argv[2]) assert.deepEqual(range, JSON.parse(await readFile(join(dir, "1-2.json"))));
const journal = (chain) => labCall(exports, { op: "labJournal", range: chain });
const expected = journal(range);
assert.equal(expected, "0x" + (await readFile(join(dir, "1-2.expected"))).toString("hex"));
assert.throws(() => journal([1, 2, range[2].slice(0, 2)]), /Incomplete/);
const fork = structuredClone(range);
fork[2][2].parentHash = "0x" + "ff".repeat(32);
assert.throws(() => journal(fork), /Disconnected/);
const wrong = structuredClone(range);
wrong[2][1].txCount++;
assert.notEqual(journal(wrong), expected);
const checkpoint = await readFile("tests/fixtures/smzl/502.bin");
const verifier = await openVerifier(wasm);
assert.equal(verifier.checkpoint(checkpoint).height, 502);
// A real header proof is never evidence of transaction validity.
assert.throws(
  () =>
    labCall(
      exports,
      { op: "labVerify", range },
      checkpoint.subarray(12, 12 + checkpoint.readUInt32LE(8)),
    ),
  /Receipt does not match/,
);
const receipt = await readFile("experiments/validity/evidence/1-2.receipt");
assert.equal(
  createHash("sha256").update(receipt).digest("hex"),
  "f68034a7a3c37119858120e58a5911a885dda5cbe0146679d22c413cd28d9295",
);
const verify = (chain, proof) => labCall(exports, { op: "labVerify", range: chain }, proof);
assert.deepEqual(verify(range, receipt), {
  first: 1,
  last: 2,
  scope: "partial-action-check",
  spends: 0,
});
assert.throws(() => verify(wrong, receipt), /Receipt does not match/);
assert.throws(() => verify(range, Buffer.concat([receipt, Buffer.of(0)])), /Malformed lab receipt/);
assert.throws(() => verifier.checkpoint(receipt), /Unknown checkpoint/);
console.log("Range coverage, chain continuity, counts and separation from header proofs passed.");
