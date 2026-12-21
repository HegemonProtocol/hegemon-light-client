import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { openCache, rangeServer } from "../ops/public-rpc/ranges.mjs";
import { downloadRange, MAX_PAGE_BYTES, rangePath } from "../ops/lib/wallet-ranges.js";
import { decodeRange, hex, paged } from "./range-reader.mjs";
import { json, load, replayRpc } from "./node.mjs";

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), "smzl-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const rows = [json("genesis"), ...json("wallet-blocks")];
  for (const r of rows) r.latest.state_root = rows[0].latest.state_root;
  const calls = [];
  const batch = async (...q) => {
    calls.push(...q);
    return replayRpc(rows)(...q);
  };
  const reopen = () => openCache(dir, batch, { delay: 0 });
  const cache = await reopen();
  return { cache, rows, calls, reopen };
}
test("persistent binary pages restore exact PoW inputs and canonical bodies with no RPC on read", async (t) => {
  const { cache, rows, calls, reopen } = await setup(t);
  assert.equal(await cache.page("headers", 1, 1), null);
  assert.equal((await cache.refresh()).height, 2);
  const reopened = await reopen();
  assert.equal(reopened.height, 0);
  calls.length = 0;
  await reopened.refresh();
  assert(!calls.some(([m]) => m === "chain_getBlockActionsChunk"));
  const before = calls.length;
  const server = rangeServer(reopened).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const url = "http://127.0.0.1:" + server.address().port + "/";
  const signal = new AbortController().signal;
  const get = (query) => downloadRange(url, query, signal);
  const q = { kind: "headers", start: 1, count: 256 };
  const head = paged("headers", get),
    action = paged("actions", get);
  const v = await load();
  let tip = v.network.tip;
  for (let h = 1; h <= 2; h++) {
    const row = await head(h, 256);
    tip = v.step(tip, { ...row, rawStateRoot: rows[0].latest.state_root });
    assert.equal(tip.hash, rows[h].latest.hash);
    const a = await action(h, 256);
    assert.equal(a.hash, tip.hash);
    assert.equal(hex(a.body), rows[h].chunk.chunk);
    assert.deepEqual(v.inclusion(tip, hex(a.body.subarray(3, 51)), a.digest, a.body), { index: 0 });
  }
  assert.equal(await get({ ...q, start: 3 }), null);
  assert.equal(await get({ ...q, kind: "actions", start: 10 }), null);
  assert.equal((await fetch(url + "wallet-sync/v1/actions/1/257")).status, 400);
  assert.equal(
    (await fetch(url + "wallet-sync/v1/actions/1/2", { headers: { Origin: "https://bad.example" } }))
      .status,
    403,
  );
  assert.equal((await fetch(url + "wallet-sync/v1/actions/1/2", { method: "POST" })).status, 404);
  assert.equal((await fetch(url + "wallet-sync/v1/actions/1/2?q=1")).status, 404);
  assert.equal(calls.length, before);
});
test("reorg with an invalid replacement withdraws old pages before refilling", async (t) => {
  const { cache, rows } = await setup(t);
  await cache.refresh();
  const hash = "0x" + "55".repeat(32);
  rows[2].latest.hash = hash;
  rows[2].reward.block_hash = hash;
  await assert.rejects(cache.refresh(), /Invalid block chunk/);
  assert.equal(cache.height, 0);
  assert.equal(await cache.page("actions", 2, 1), null);
  rows[2].chunk.block_hash = hash;
  await cache.refresh();
  assert.equal(decodeRange(await cache.page("headers", 2, 1), "headers", 2, 1)[0].hash, hash);
  // A node that drops its tip must not leave an orphan tail exposed.
  rows.pop();
  await cache.refresh();
  assert.equal(cache.height, 1);
  assert.equal(await cache.page("headers", 2, 1), null);
});
test("framing rejects incorrect heights, bounds, kinds, extra bytes and truncation", async (t) => {
  const { cache } = await setup(t);
  await cache.refresh();
  const p = await cache.page("actions", 1, 2);
  for (const [kind, h, n] of [
    ["headers", 1, 2],
    ["actions", 2, 2],
    ["actions", 1, 1],
  ])
    assert.throws(() => decodeRange(p, kind, h, n));
  for (const x of [
    p.subarray(0, 10),
    p.subarray(0, -1),
    Buffer.concat([p, Buffer.alloc(1)]),
    Buffer.alloc(MAX_PAGE_BYTES + 1),
  ])
    assert.throws(() => decodeRange(x, "actions", 1, 2));
  for (const args of [
    ["headers", 0, 1],
    ["headers", 1, 257],
    ["actions", 1.4, 1],
    ["actions", 4294967295, 2],
    ["../", 1, 1],
  ])
    assert.throws(() => rangePath(...args));
  let calls = 0;
  const miss = paged("headers", async () => {
    calls++;
    return null;
  });
  assert.equal(await miss(1, 10), null);
  assert.equal(await miss(2, 10), null);
  assert.equal(calls, 1);
});
test("a block larger than one chunk directs the scanner to chunk RPC", async (t) => {
  const { cache, rows } = await setup(t);
  const c = rows[1].chunk;
  Object.assign(c, {
    action_body_len: 1048577,
    chunk_count: 2,
    chunk_len: 1048576,
    chunk: "0x" + "01".repeat(1048576),
  });
  await cache.refresh();
  const a = decodeRange(await cache.page("actions", 1, 2), "actions", 1, 2);
  assert.equal(a[0].body.length, 0);
  assert.equal(a[1].body.length, 2524);
});

test("the byte cap splits action pages without skipping the next height", async (t) => {
  const { cache, rows } = await setup(t);
  const hash = (h) => "0x" + h.toString(16).padStart(64, "0");
  const origin = rows[1];
  rows.length = 1;
  for (let h = 1; h <= 4; h++) {
    const row = structuredClone(origin);
    row.latest.height = row.reward.height = row.timestamp[0].height = row.chunk.height = h;
    row.header.number = "0x" + h.toString(16);
    row.header.headerMmrLen = h;
    row.header.parentHash = row.chunk.parent_hash = rows.at(-1).latest.hash;
    row.latest.hash = row.reward.block_hash = row.chunk.block_hash = hash(h);
    row.chunk.chunk_len = row.chunk.action_body_len = 1048576;
    row.chunk.chunk = "0x" + "12".repeat(1048576);
    rows.push(row);
  }
  await cache.refresh();
  const page = await cache.page("actions", 1, 4);
  assert(page.length <= MAX_PAGE_BYTES);
  const rows1 = decodeRange(page, "actions", 1, 4);
  assert.deepEqual(
    rows1.map((x) => x.hash),
    [hash(1), hash(2), hash(3)],
  );
  const tail = decodeRange(await cache.page("actions", 4, 1), "actions", 4, 1);
  assert.equal(tail[0].hash, hash(4));
});

test("range transport bounds the decoded response and uses only the selected origin", async (t) => {
  const signal = new AbortController().signal;
  const q = { kind: "actions", start: 2, count: 1 };
  const get = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url.href, "https://example.invalid/wallet-sync/v1/actions/2/1");
    assert.equal(options.credentials, "omit");
    assert.equal(options.redirect, "error");
    return new Response(new Uint8Array(MAX_PAGE_BYTES + 1), {
      headers: { "Content-Type": "application/octet-stream" },
    });
  });
  assert.equal(await downloadRange("https://example.invalid/custom", q, signal), null);
  assert.equal(get.mock.callCount(), 0);
  await assert.rejects(downloadRange("https://example.invalid/", q, signal), /Oversized/);
  get.mock.mockImplementation(async () => new Response(null, { status: 404 }));
  assert.equal(await downloadRange("https://example.invalid/", q, signal), null);
});
