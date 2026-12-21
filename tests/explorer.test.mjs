import { test } from "node:test";
import assert from "node:assert/strict";
import { EXPLORER, explorerSource, explorerURL, scheduledAmounts } from "../ops/lib/explorer.js";
import { sync, replay } from "../ops/lib/chain.js";
import { explorerReply, json, load } from "./node.mjs";

const wasm = await load();
const fixture = json("explorer");
const verifier = {
  ...wasm,
  step: (parent, input) => wasm.step(parent, input, fixture.status.block_timestamp_ms + 60000),
};
const signal = new AbortController().signal;
function serveExplorer(t, change = (_path, data) => data) {
  return t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.ok(url.startsWith(EXPLORER));
    assert.equal(init.method, "GET");
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "error");
    assert.equal(init.referrerPolicy, "no-referrer");
    const path = url.slice(EXPLORER.length);
    return Response.json(change(path, explorerReply(path)));
  });
}

test("public headers use the native verifier and resume through the same cache", async (t) => {
  const requests = serveExplorer(t);
  const chain = [verifier.network.tip];
  const inputs = [];
  const report = await sync({
    source: explorerSource(signal),
    chain,
    verifier,
    signal,
    save: async (from, rows) => inputs.splice(from - 1, Infinity, ...rows),
    progress() {},
  });
  assert.equal(report.selected, true);
  assert.equal(report.height, 2);
  assert.deepEqual(
    chain.slice(1).map((t) => t.hash),
    fixture.blocks.map((b) => b.hash),
  );
  assert.deepEqual(replay(verifier, inputs), chain);
  assert.equal(requests.mock.calls.length, 4);
  assert.equal(explorerURL(EXPLORER.slice(0, -1)), EXPLORER);
});

test("a changed nonce, even under a correctly advertised tip, cannot advance the chain", async (t) => {
  serveExplorer(t, (_, data) => {
    if (data.block?.height === 1) data.block.header.nonce = "0x" + "00".repeat(32);
    return data;
  });
  const chain = [verifier.network.tip];
  await assert.rejects(
    sync({
      source: explorerSource(signal),
      chain,
      verifier,
      signal,
      save: async () => assert.fail("must never save"),
      progress() {},
    }),
    /cannot reconstruct block 1/,
  );
  assert.equal(chain.length, 1);
});

test("wrong chain, stale observations, busy nodes and oversized responses are rejected", async (t) => {
  const request = serveExplorer(t);
  async function reject(data, reason) {
    request.mock.mockImplementation(async () =>
      data instanceof Response ? data : Response.json({ ...explorerReply("status"), ...data }),
    );
    await assert.rejects(explorerSource(signal).identify(verifier.network), reason);
  }
  await reject({ genesis_hash: "0x" + "00".repeat(32) }, /Wrong network/);
  await reject({ node_release: "0.12.0" }, /Wrong network/);
  await reject({ manifest_digest: "" }, /Wrong network/);
  await reject({ chain_id: "" }, /Wrong network/);
  await reject({ updated_at: new Date(Date.now() - 40000).toISOString() }, /stale/);
  await reject({ syncing: true }, /offline or syncing/);
  await reject(new Response(null, { status: 429 }), /rate limit/);
  await reject(new Response("a".repeat(32769)), /size limit/);
  await assert.rejects(explorerSource(AbortSignal.abort()).identify(verifier.network), /abort/i);
});

test("public subsidy hints cover treasury boundaries and the first halving", () => {
  assert.deepEqual(scheduledAmounts(59), { miner: "400000000", treasury: "0" });
  assert.deepEqual(scheduledAmounts(60), { miner: "400000000", treasury: "6000000000" });
  assert.deepEqual(scheduledAmounts(2100001), { miner: "200000000", treasury: "0" });
});

test("a captured fee-paying mainnet block matches only with the correct issuance field", async (t) => {
  const { feeBlock: block, parent } = fixture;
  t.mock.method(globalThis, "fetch", async () => Response.json({ block }));
  const hints = explorerSource(signal).candidates(block.height);
  const first = (await hints.next()).value;
  assert.throws(() => verifier.step(parent, first), /NeedActionCount/);
  const second = (await hints.next()).value;
  assert.throws(() => verifier.step(parent, second), /NeedActionCount/);
  const third = (await hints.next()).value;
  assert.equal(third.miner, "400002000");
  const tip = verifier.step(parent, third);
  assert.equal(tip.hash, block.hash);
  assert.equal(tip.txCount, 3);
});
