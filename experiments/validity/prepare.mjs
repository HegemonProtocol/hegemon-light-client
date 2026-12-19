// Build both the relay's input tape and the light client's independent
// expected journal from the v0.8.0 public capture. Never load a wallet.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { openVerifier } from "../../extension/verifier.js";
import { json } from "../../tests/node.mjs";
import { labCall, wasmPath } from "./wasm.mjs";

const [capture, out] = process.argv.slice(2);
const rows = JSON.parse(await readFile(capture));
const wasm = await readFile(wasmPath);
const verifier = await openVerifier(wasm);
const { instance } = await WebAssembly.instantiate(wasm, {});
const tips = [verifier.network.tip],
  bodies = [null];
assert.equal(rows.length, 934);
const rawStateRoot = json("genesis").latest.state_root;
for (const { header, latest, timestamp, chunk, reward, remaining = [] } of rows) {
  const tip = verifier.step(tips.at(-1), {
    header,
    hash: latest.hash,
    timestampMs: timestamp[0].timestamp_ms,
    rawStateRoot,
    txCount: chunk.tx_count,
    miner: reward.miner_amount_atoms,
    treasury: reward.treasury_amount_atoms,
  });
  const body = Buffer.concat([chunk, ...remaining].map((r) => hex(r.chunk)));
  verifier.inclusion(tip, "0x" + "00".repeat(48), chunk.action_body_hash, body);
  tips.push(tip);
  bodies.push(body);
}
assert.equal(tips.at(-1).hash, "0x000000000000000024e38f8877795d9ff5082bc2b615a01971b7e7d9104aa2db");
function hex(s) {
  return Buffer.from(s.slice(2), "hex");
}
function u32(x) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(x);
  return b;
}
await mkdir(out, { recursive: true });
const ranges = [
  [1, 1],
  [2, 1],
  [1, 2],
  [1, 4],
  [1, 8],
  [60, 1],
  [472, 1],
  [490, 1],
  [517, 1],
  [518, 1],
  [519, 1],
  [471, 2],
  [516, 2],
  [517, 3],
];
for (const [first, count] of ranges) {
  const path = join(out, first + "-" + count);
  const prefix = Math.max(0, first - 13);
  const range = [first, count, tips.slice(prefix, first + count)];
  const journal = labCall(instance.exports, { op: "labJournal", range });
  const tape = [u32(first), u32(count), ...tips.slice(prefix, first).map((t) => hex(t.hash))];
  for (let h = first; h < first + count; h++)
    tape.push(hex(tips[h].hash), hex(tips[h].actionRoot), u32(bodies[h].length), bodies[h]);
  await writeFile(path + ".in", Buffer.concat(tape));
  await writeFile(path + ".expected", hex(journal));
  await writeFile(path + ".json", JSON.stringify(range));
}
const workload = tips.map(({ height, timestampMs, txCount, hash }) => ({
  height,
  timestampMs,
  txCount,
  hash,
}));
await writeFile(join(out, "workload.json"), JSON.stringify(workload));
console.log("Verified 934 headers and bodies, prepared", ranges.length, "ranges");
