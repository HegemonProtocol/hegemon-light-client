import { test } from "node:test";
import assert from "node:assert/strict";
import { sync, replay, prefers, rpcSource } from "../extension/chain.js";
import { rpcClient, inclusion, endpoint, chunk } from "../extension/rpc.js";
import { json, load, replayRpc, serve } from "./node.mjs";

const release = await load();
const vectors = json("native");
const capturesNow =
  Math.max(vectors.at(-1).latest.timestamp, json("fork").at(-1).latest.timestamp) + 60000;
const wasm = await load(true);
const verifier = { ...wasm, step: (parent, input, now = capturesNow) => wasm.step(parent, input, now) };
const signal = new AbortController().signal;
function run(rows = vectors, options = {}) {
  const chain = [verifier.network.tip];
  const inputs = [];
  const args = {
    chain,
    batch: replayRpc(rows),
    verifier,
    signal,
    save: async (from, records) => inputs.splice(from - 1, Infinity, ...records),
    progress() {},
    ...options,
  };
  return sync({ ...args, source: rpcSource(args.batch, args.signal) }).then((report) => ({
    chain: args.chain,
    inputs,
    report,
  }));
}

test("release matches native genesis and refuses the CPU rehearsal", async () => {
  const result = await run([json("genesis")], { verifier: release, chain: [release.network.tip] });
  assert.equal(result.report.height, 0);
  await assert.rejects(
    run(vectors, { verifier: release, chain: [release.network.tip] }),
    /Wrong network/,
  );
  assert.notEqual(verifier.network.chainId, release.network.chainId);
  assert.equal(release.network.tip.powBits, 0x1903130f);
});

test("native headers verify through ASERT, resume from disk, end on the native tip", async () => {
  const { chain, inputs } = await run();
  assert.equal(chain.length, 4);
  assert.deepEqual(
    chain.map((c) => c.hash),
    vectors.map((r) => r.latest.hash),
  );
  assert.equal(chain.at(-1).supply, String(vectors.at(-1).latest.supply_digest));
  assert.deepEqual(replay(verifier, inputs), chain);
  const { report } = await run(vectors, { chain });
  assert.equal(report.selected, true);
  const earlier = await run(vectors.slice(0, 2), { chain });
  assert.equal(earlier.report.selected, false);
  assert.equal(chain.at(-1).height, 3);
  inputs[0].header.nonce = "0x" + "ff".repeat(32);
  assert.throws(() => replay(verifier, inputs));
});

test("a pinned parent and a valid threshold are required even for well-formed V2 fields", async () => {
  const { chain, inputs } = await run();
  const check = (mutation) => {
    const changed = structuredClone(inputs[0]);
    changed.txCount = chain[1].txCount;
    mutation(changed);
    return () => verifier.step(chain[0], changed);
  };
  const zero = "0x" + "00".repeat(32);
  assert.throws(
    check((i) => (i.header.chainId = zero)),
    /rules hash/,
  );
  assert.throws(
    check((i) => (i.header.rulesHash = zero)),
    /rules hash/,
  );
  assert.throws(
    check((i) => (i.header.parentHash = zero)),
    /parent/,
  );
  assert.throws(
    check((i) => (i.header.powBits = 0x207fffff)),
    /ASERT/,
  );
  assert.throws(
    check((i) => (i.header.headerMmrRoot = zero)),
    /history/,
  );
  assert.throws(
    check((i) => i.header.headerMmrLen++),
    /history/,
  );
  assert.throws(
    check((i) => (i.header.stateRoot = zero)),
    /state root/,
  );
  assert.throws(
    check((i) => (i.header.cumulativeWork = "0x" + "ff".repeat(48))),
    /CumulativeWork/,
  );
  assert.throws(
    check((i) => (i.header.miningVersion = 1)),
    /MiningVersion/,
  );
  assert.throws(check((i) => (i.header.nonce = zero)));
  assert.throws(
    check((i) => i.timestampMs++),
    /TimestampNotWholeSecond/,
  );
  assert.throws(
    check((i) => (i.timestampMs = chain[0].timestampMs)),
    /TimestampDidNotAdvance/,
  );
  assert.throws(check((i) => i.txCount++));
  assert.throws(
    check((i) => (i.hash = zero)),
    /does not match/,
  );
  assert.throws(check((i) => (i.miner = "0")));
  assert.throws(() => verifier.step(chain[0], inputs[0], inputs[0].timestampMs - 90001), /clock/);
});

test("changed branches, storage errors and aborted requests cannot advance the saved tip", async () => {
  const chain = [verifier.network.tip];
  const rpc = replayRpc(vectors);
  let count = 0;
  const batch = (...args) =>
    args[0][0] === "chain_getBlockHash" && args[0][1] === 3 && ++count > 1
      ? [vectors[1].latest.hash]
      : rpc(...args);
  await assert.rejects(run(vectors, { batch, chain }), /Branch changed/);
  await assert.rejects(
    run(vectors, {
      chain,
      save() {
        throw new Error("disk");
      },
    }),
    /disk/,
  );
  await assert.rejects(run(vectors, { chain, signal: AbortSignal.abort() }), /abort/i);
  assert.deepEqual(chain, [verifier.network.tip]);
});

test("a stronger native fork replaces the cached suffix and survives replay and stale RPCs", async () => {
  const fork = json("fork");
  const { chain, inputs } = await run(vectors.slice(0, 3));
  assert.notEqual(chain[1].hash, fork[1].latest.hash);
  const saved = [];
  const save = async (from, rows) => {
    saved.push(from);
    inputs.splice(from - 1, Infinity, ...rows);
  };
  const change = await run(fork, { chain, save });
  assert.equal(change.report.replaced, true);
  assert.deepEqual(saved, [1]);
  assert.equal(chain.at(-1).hash, fork.at(-1).latest.hash);
  assert.deepEqual(replay(verifier, inputs), chain);
  const winner = [vectors.at(-1).latest.hash, fork.at(-1).latest.hash].sort()[0];
  for (const rows of [vectors, fork, vectors.slice(0, 2)]) {
    await run(rows, { chain, save });
    assert.equal(chain.at(-1).hash, winner);
    assert.deepEqual(replay(verifier, inputs), chain);
  }
});

test("greatest work wins before height and then the lower hash", () => {
  const a = { height: 4, work: "0x0010", hash: "0x01" };
  assert.equal(prefers({ ...a, work: "0x000f", height: 10 }, a), false);
  assert.equal(prefers({ ...a, work: "0x0011", height: 3 }, a), true);
  assert.equal(prefers({ ...a, height: 5 }, a), true);
  assert.equal(prefers({ ...a, hash: "0x00" }, a), true);
  assert.equal(prefers(a, a), false);
});

test("authenticated action presence and absence are local, bodies load only on demand", async (t) => {
  const server = await serve(vectors);
  t.after(server.close);
  const batch = rpcClient(server.url, signal);
  const { chain } = await run(vectors, { batch });
  assert.ok(server.calls.every((q) => q.method !== "chain_getBlockActionsChunk"));
  const part = vectors[1].chunk;
  const body = Buffer.from(part.chunk.slice(2), "hex");
  const id = "0x" + body.subarray(3, 51).toString("hex");
  assert.equal(await inclusion(batch, verifier, chain[1], id, signal), 0);
  assert.equal(await inclusion(batch, verifier, chain[1], "0x" + "00".repeat(48), signal), null);
  assert.ok(!JSON.stringify(server.calls).includes(id));
  body[100] ^= 1;
  assert.throws(() => verifier.inclusion(chain[1], id, part.action_body_hash, body), /digest/);
  const corrupt = structuredClone(vectors);
  corrupt[1].chunk.extrinsics_root = vectors[2].header.extrinsicsRoot;
  await assert.rejects(inclusion(replayRpc(corrupt), verifier, chain[1], id, signal), /binding/);
  corrupt[1].chunk.action_body_len = 2 ** 32;
  await assert.rejects(chunk(replayRpc(corrupt), chain[1].hash, 1, 0), /chunk/);
});

test("only scoped HTTP loopback and HTTPS origins, with no credentials or state-changing calls", async () => {
  for (const url of [
    "http://example.com",
    "javascript:alert(1)",
    "https://*.example.org",
    "https://user:pass@example.org",
    "https://example.org/?key=1",
    "file:///home",
  ]) {
    assert.throws(() => endpoint(url));
  }
  assert.equal(endpoint("https://rpc.example.org:8443/hgn").permission, "https://rpc.example.org/*");
  assert.equal(endpoint("http://localhost:9944").permission, "http://localhost/*");
  await assert.rejects(rpcClient("http://127.0.0.1:9944")(["hegemon_submitAction"]), /Unsupported/);
});
