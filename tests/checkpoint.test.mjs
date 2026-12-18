import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { atHeight, restore, sync } from "../extension/chain.js";
import { CHECKPOINT_URL, downloadProof } from "../extension/proofs.js";
import { EXPLORER, explorerSource } from "../extension/explorer.js";
import { explorerReply, json, load } from "./node.mjs";

const bytes = readFileSync("tests/fixtures/smzl/502.bin");
const { block: point } = json("smzl/502");
const { block: child } = json("smzl/503");
const now = child.timestamp_ms + 1;
const wasm = await load();
const verifier = { ...wasm, step: (tip, input) => wasm.step(tip, input, now) };
const check = (proof) => wasm.checkpoint(proof, now);
const signal = new AbortController().signal;
const damage = (offset) => {
  const copy = Buffer.from(bytes);
  copy[offset] ^= 4;
  return copy;
};

test("a real recursive SMZL receipt opens the exact public tip, independent of host metadata", async () => {
  assert.equal(
    createHash("sha256").update(bytes).digest("hex"),
    "7d2026b108f7e05b513f5e6295c9f5b280222304748ddf96df9889ca16b15bb7",
  );
  const tip = check(bytes);
  assert.equal(tip.hash, point.hash);
  assert.equal(tip.work, point.cumulative_work);
  assert.equal(tip.timestampMs, point.timestamp_ms);
  assert.equal(tip.supply, "248800000000");
  assert.equal(tip.actionRoot, point.header.extrinsicsRoot);
  assert.equal(tip.peaks.length, 8);
  assert.equal(tip.txCount, 1);
  assert.throws(() => wasm.checkpoint(bytes, point.timestamp_ms - 90001), /clock/);
  const rehearsal = await load(true);
  assert.throws(() => rehearsal.checkpoint(bytes, now), /Unknown verification request/);
});

test("reject wrong wire version, fake or damaged seals, altered image, start, restart state or tip", () => {
  const end = 12 + bytes.readUInt32LE(8);
  const journal = end - 340;
  const fake = Buffer.from(bytes);
  fake.writeUInt32LE(3, 12);
  for (const bad of [
    fake,
    damage(1),
    damage(12),
    damage(19),
    damage(4782),
    damage(journal + 8),
    damage(journal + 40),
    damage(journal + 72),
    damage(end + 214),
    damage(bytes.length - 320),
    bytes.subarray(0, -1),
    Buffer.concat([bytes, Buffer.of(0)]),
  ]) {
    assert.throws(() => check(bad));
  }
  assert.equal(check(bytes).height, 502);
});

function session(overrides = {}) {
  const writes = [],
    warnings = [],
    chain = [verifier.network.tip];
  const args = {
    source: explorerSource(signal),
    verifier,
    signal,
    chain,
    progress() {},
    checkpoint: { download: downloadProof, verify: check, skipped: (e) => warnings.push(e.message) },
    save: async (key, data) => writes.push({ key, data }),
    ...overrides,
  };
  return { args, writes, warnings, chain: args.chain };
}

test("fetch proof without credentials, verify block 503, persist bytes and reverify offline", async (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(init.method, "GET");
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "error");
    assert.equal(init.referrerPolicy, "no-referrer");
    requests.push(url);
    if (url === CHECKPOINT_URL) return new Response(bytes);
    if (url === EXPLORER + "status")
      return Response.json({
        ...explorerReply("status"),
        hash: child.hash,
        height: child.height,
        block_timestamp_ms: child.timestamp_ms,
      });
    if (url === EXPLORER + "block/502?limit=1") return Response.json({ block: point });
    assert.equal(url, EXPLORER + "block/503?limit=1");
    return Response.json({ block: child });
  });
  const { args, writes, warnings, chain } = session();
  const result = await sync(args);
  assert.deepEqual(warnings, []);
  assert.ok(result.selected);
  assert.deepEqual(
    writes.map((w) => w.key),
    [0, 503],
  );
  assert.equal(atHeight(chain, 501), undefined);
  assert.equal(atHeight(chain, 503).hash, child.hash);
  const records = writes.flatMap((w) => w.data);
  assert.deepEqual(Object.keys(records[0]), ["proof"]);
  assert.deepEqual(await restore(verifier, records, check), chain);
  await assert.rejects(
    restore(verifier, [{ proof: damage(4782), tip: chain[0] }, records[1]], check),
    /Invalid STARK/,
  );
  records[1].header.nonce = "0x" + "00".repeat(32);
  await assert.rejects(restore(verifier, records, check));
  assert.equal(requests.length, 5);
  const resync = await sync(args);
  assert.equal(resync.matched.hash, point.hash);
  assert.equal(writes.length, 2);
});

test("mirror outages and invalid proofs fall back to ordinary header verification", async (t) => {
  for (const reply of [
    () => new Response(null, { status: 503 }),
    () => new Response(damage(4782)),
    () => new Response(new Uint8Array(530000)),
  ]) {
    const mock = t.mock.method(globalThis, "fetch", async (url) =>
      url === CHECKPOINT_URL ? reply() : Response.json(explorerReply(url.slice(EXPLORER.length))),
    );
    const { args, writes, warnings, chain } = session();
    await sync(args);
    assert.equal(warnings.length, 1);
    assert.deepEqual(
      writes.map((w) => w.key),
      [1],
    );
    assert.equal(chain.at(-1).height, 2);
    assert.equal(chain[0].height, 0);
    mock.mock.restore();
  }
});

test("a mismatched explorer, abort, or storage failure cannot install an anchor", async () => {
  const known = check(bytes);
  const source = {
    identify: async () => ({ height: 503, hash: child.hash, timestamp: now }),
    hashAt: async () => child.hash,
    async *candidates() {
      throw Error("no next header");
    },
  };
  const { args, writes, warnings, chain } = session({ source });
  args.checkpoint.download = async () => bytes;
  await assert.rejects(sync(args), /no next header/);
  assert.match(warnings[0], /disagrees/);
  assert.equal(chain[0].height, 0);
  await assert.rejects(sync({ ...args, chain: [known], checkpoint: null }), /disagrees/);
  source.hashAt = async () => point.hash;
  const partial = [verifier.network.tip, { ...known, height: 1, hash: "different", work: "0x00" }];
  await assert.rejects(sync({ ...args, chain: partial }), /no next header/);
  assert.match(warnings.at(-1), /changed branches/);
  assert.equal(partial[0].height, 0);
  await assert.rejects(
    sync({
      ...args,
      save: async () => {
        throw Error("disk full");
      },
    }),
    /disk full/,
  );
  assert.equal(chain[0].height, 0);
  const controller = new AbortController();
  args.checkpoint.download = async () => {
    controller.abort();
    return bytes;
  };
  await assert.rejects(sync({ ...args, signal: controller.signal }), { name: "AbortError" });
  assert.deepEqual(writes, []);
  assert.equal(warnings.length, 2);
});

test("reorg comparison uses actual heights and cannot roll back below a saved proof", async () => {
  const anchor = check(bytes);
  const existing = { ...anchor, height: 503, hash: "old", work: "0x02" };
  const preferred = { ...existing, hash: "new", work: "0x03", timestampMs: now };
  const chain = [anchor, existing];
  const source = {
    identify: async () => ({ height: 503, hash: "new", timestamp: now }),
    hashAt: async (h) => (h === 502 ? anchor.hash : "new"),
    async *candidates() {
      yield { header: {}, hash: "new", timestampMs: now };
    },
  };
  const { args, writes } = session({
    chain,
    source,
    checkpoint: null,
    verifier: { ...verifier, step: () => preferred },
  });
  const report = await sync(args);
  assert.ok(report.replaced);
  assert.deepEqual(chain, [anchor, preferred]);
  assert.equal(writes[0].key, 503);
  source.identify = async () => ({ height: 501 });
  await assert.rejects(sync(args), /behind/);
  assert.equal(chain.at(-1), preferred);
});
