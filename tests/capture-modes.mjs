// Capture the spend-heavy prefix using only read-only public wallet requests.
// Reconstruct the loopback fixture fields consumed by the cache and serve
// original hash-addressed chunks for bodies above the binary range limit.
import { mkdir, writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { PUBLIC_RPC } from "../extension/background-rpc.js";
import { rpcSource } from "../extension/chain.js";
import { chunk, rpcClient } from "../extension/rpc.js";
import { downloadRange, hex, paged } from "../extension/wallet-ranges.js";
import { load } from "./node.mjs";

const end = 934;
const pinned = "0x000000000000000024e38f8877795d9ff5082bc2b615a01971b7e7d9104aa2db";
const verifier = await load();
const rpc = rpcClient(PUBLIC_RPC);
const latest = await rpcSource(rpc).identify(verifier.network);
assert(latest.height >= end);
const signal = new AbortController().signal;
const request = (query) => downloadRange(PUBLIC_RPC, query, signal);
const headers = paged("headers", request);
const actions = paged("actions", request);
const rows = [];
let tip = verifier.network.tip;
for (let height = 1; height <= end; height++) {
  const data = await headers(height, end);
  const row = await actions(height, end);
  assert(data && row, "Public binary ranges unavailable");
  const { header, hash, timestampMs, miner, treasury, txCount } = data;
  assert.equal(row.hash, hash);
  tip = verifier.step(tip, { ...data, rawStateRoot: latest.state_root });
  const parts = [];
  let body = row.body;
  if (body.length) {
    parts.push({
      schema: "hegemon.native.action-body-chunk-v1",
      height,
      block_hash: hash,
      parent_hash: header.parentHash,
      extrinsics_root: header.extrinsicsRoot,
      tx_count: txCount,
      action_body_hash: row.digest,
      action_body_len: body.length,
      chunk_count: 1,
      chunk_index: 0,
      chunk_len: body.length,
      chunk: hex(body),
    });
  } else {
    do {
      const part = await chunk(rpc, hash, height, parts.length, signal);
      assert.equal(part.action_body_hash, row.digest);
      parts.push(part);
    } while (parts.length < parts[0].chunk_count);
    body = Buffer.concat(parts.map((p) => Buffer.from(p.chunk.slice(2), "hex")));
  }
  verifier.inclusion(tip, "0x" + "00".repeat(48), row.digest, body);
  rows.push({
    header,
    timestamp: [{ height, timestamp_ms: timestampMs }],
    chunk: parts[0],
    remaining: parts.slice(1),
    reward: {
      schema: "hegemon.block-reward.v1",
      canonical: true,
      height,
      block_hash: hash,
      chain_id: header.chainId,
      miner_amount_atoms: miner,
      treasury_amount_atoms: treasury,
    },
    latest: { height, hash, timestamp: timestampMs },
  });
}
assert.equal(tip.hash, pinned);
await mkdir("test-results", { recursive: true });
await writeFile("test-results/934.json", JSON.stringify(rows), { flag: "wx" });
console.log(
  "Captured",
  end,
  "blocks,",
  rows.reduce((n, r) => n + r.chunk.tx_count, 0),
  "actions",
);
