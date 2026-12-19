// Optional, read-only capture for the fixed-height scan benchmark. No user
// wallet or extension profile is loaded. Only public chain data goes to disk.
import { mkdir, writeFile } from "node:fs/promises";
import { setTimeout as pause } from "node:timers/promises";
import assert from "node:assert/strict";
import { PUBLIC_RPC } from "../extension/background-rpc.js";
import { chunk, rpcClient } from "../extension/rpc.js";
import { rpcSource } from "../extension/chain.js";
import { json, load } from "./node.mjs";

const verifier = await load();
const rpc = rpcClient(PUBLIC_RPC);
const source = rpcSource(rpc);
const latest = await source.identify(verifier.network);
const end = json("explorer").feeBlock;
assert(latest.height >= end.height);
let tip = verifier.network.tip;
const rows = [];
for (let height = 1; height <= end.height; height++) {
  const hash = await source.hashAt(height);
  const [header, timestamp, reward] = await rpc(
    ["chain_getHeader", hash],
    ["hegemon_blockTimestamps", height, height],
    ["hegemon_blockReward", hash],
  );
  const part = await chunk(rpc, hash, height, 0);
  assert.equal(part.chunk_count, 1);
  const timestampMs = timestamp[0].timestamp_ms;
  tip = verifier.step(tip, {
    header,
    hash,
    timestampMs,
    rawStateRoot: latest.state_root,
    txCount: part.tx_count,
    miner: reward.miner_amount_atoms,
    treasury: reward.treasury_amount_atoms,
  });
  verifier.inclusion(
    tip,
    "0x" + "00".repeat(48),
    part.action_body_hash,
    Buffer.from(part.chunk.slice(2), "hex"),
  );
  rows.push({
    header,
    timestamp,
    chunk: part,
    reward,
    latest: { height, hash, timestamp: timestampMs },
  });
  if (height % 64 === 0) console.log("Checked", height);
  await pause(150);
}
assert.equal(tip.hash, end.hash);
await mkdir("test-results", { recursive: true });
await writeFile("test-results/517.json", JSON.stringify(rows), { flag: "wx" });
