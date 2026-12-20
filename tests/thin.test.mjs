import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { gateway } from "../ops/public-rpc/gateway.mjs";
import { json, load, replayRpc } from "./node.mjs";
import { follower, thinHandler } from "../ops/public-rpc/thin.mjs";
import { GENESIS, THIN_PATH, thinRequest, thinDestination } from "../extension/thin.js";
import { transact } from "../extension/wallet-session.js";

const fields = { height: 0, hash: GENESIS, key: "A".repeat(4224), recipient: "0x" + "23".repeat(32) };
const url = "https://test.invalid/";
const consent = thinDestination(url);
const controller = new AbortController();

test("Thin requires the selected root URL and explicit consent before opening a wallet", async () => {
  for (const bad of [
    "http://example.com",
    "https://example.com/path",
    "https://x@y.example",
    "https://example.com/?key=x",
  ]) {
    assert.throws(() => thinDestination(bad));
  }
  assert.equal(thinDestination("http://127.0.0.1:9999/"), "http://127.0.0.1:9999" + THIN_PATH);
  for (const opts of [
    {},
    { consent: url },
    { consent, journal: {} },
    { consent, payment: { url: "https://other.invalid/" } },
  ]) {
    const password = Uint8Array.of(1, 2, 3);
    await assert.rejects(transact({ password, url, ...opts }), /Confirm/);
    assert.deepEqual(password, new Uint8Array(3));
  }
});

test("An unlocked scan worker cannot serve as payment authorization", async () => {
  const scanner = { postMessage: () => assert.fail("wrong worker") };
  const base = { url, consent, scanner, authorize: () => true, signal: controller.signal };
  const password = Uint8Array.of(1, 2, 3);
  await assert.rejects(transact({ ...base, payment: { url } }), /Confirm/);
  await assert.rejects(transact({ ...base, payment: { url }, password }), /Confirm/);
  assert.deepEqual(password, new Uint8Array(3));
  await assert.rejects(transact({ ...base, authorize: undefined }), /Confirm/);
  await assert.rejects(transact({ ...base, password }), /Confirm/);
});

test("The key is POST-only, scoped to one origin and tip, never retried or echoed", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (dest, opt) => {
    calls++;
    assert.equal(dest, consent);
    assert.equal(opt.cache, "no-store");
    assert.equal(opt.credentials, "omit");
    assert.equal(opt.redirect, "error");
    if (calls === 1) assert.equal(opt.body, undefined);
    else assert.deepEqual(JSON.parse(opt.body), fields);
    return new Response(fields.key, { status: 503 });
  });
  const invoke = (extra) =>
    thinRequest(
      { op: "thinScan", url, consent, ...fields, password: "example", ...extra },
      controller.signal,
    );
  await assert.rejects(invoke({ consent: "https://wrong.invalid/" }), /Confirm/);
  await assert.rejects(invoke({ key: "bad" }), /Invalid/);
  assert.equal(calls, 0);
  await assert.rejects(invoke({ op: "thinStatus" }), /No key was sent/);
  await assert.rejects(
    invoke({}),
    (e) => e.message.startsWith("Scan failed") && !e.message.includes(fields.key),
  );
  assert.equal(calls, 2);
});

test("Thin endpoint refuses extraneous fields, stale requests and cacheable responses", async (t) => {
  let calls = 0;
  const server = gateway(
    "http://127.0.0.1:1/",
    thinHandler({
      tip: { height: 0, hash: GENESIS },
      scan: async () => {
        calls++;
        return "AA==";
      },
    }),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const host = "http://127.0.0.1:" + server.address().port;
  const send = (body) =>
    fetch(host + THIN_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  assert.equal((await fetch(host + THIN_PATH, { headers: { Origin: url } })).status, 403);
  assert.equal((await fetch(host + THIN_PATH)).status, 200);
  assert.equal((await send({ ...fields, spendingKey: "forbidden" })).status, 400);
  assert.equal((await send({ ...fields, height: 3 })).status, 409);
  assert.equal((await send({ ...fields, key: "A".repeat(5000) })).status, 400);
  assert.equal((await send({ ...fields, key: "short" })).status, 400);
  assert.equal(calls, 0);
  const response = await send(fields);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Cache-Control"), /no-store/);
  assert(!(await response.text()).includes(fields.key));
  assert.equal(calls, 1);
});

test("The public follower stops serving on inconsistent data and rebuilds on rollback", async () => {
  const genesis = json("genesis");
  const rows = [genesis, ...json("wallet-blocks")];
  for (const row of rows) row.latest.state_root = genesis.latest.state_root;
  const blocks = [];
  const index = {
    tip: { height: 0, hash: GENESIS },
    reset: async () => (blocks.length = 0),
    append: async (header, body) => {
      assert.equal(header.height, blocks.length + 1);
      assert.equal(header.hash, rows[header.height].latest.hash);
      assert.equal(body.length, rows[header.height].chunk.action_body_len);
      blocks.push(header);
    },
  };
  const sync = await follower(index, replayRpc(rows), await load());
  assert(!sync.healthy());
  await sync.refresh();
  assert(sync.healthy());
  assert.equal(blocks.length, 2);
  const head = rows.pop();
  await sync.refresh();
  assert.equal(blocks.length, 1);
  rows.push({ ...head, chunk: { ...head.chunk, parent_hash: GENESIS } });
  await assert.rejects(sync.refresh(), /Index refresh failed/);
  assert(!sync.healthy());
  assert.equal(blocks.length, 0);
  rows[2] = head;
  await sync.refresh();
  assert(sync.healthy());
  assert.equal(blocks.length, 2);
});

test("Testnet checks the scanner identity before disclosing any key", async (t) => {
  const { TESTNET } = await import("../extension/rpc.js");
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (_, options) => {
    calls++;
    assert.equal(options.body, undefined);
    return Response.json({
      schema: "hegemon.smzl.thin.v1",
      supportsFromHeight: true,
      genesis: GENESIS,
      height: 0,
      hash: TESTNET.tip.hash,
    });
  });
  const message = {
    op: "thinStatus",
    network: "testnet",
    height: 0,
    hash: TESTNET.tip.hash,
    url,
    consent,
  };
  await assert.rejects(thinRequest(message, controller.signal), /No key was sent/);
  await assert.rejects(
    thinRequest({ ...message, network: "other" }, controller.signal),
    /Unknown wallet network/,
  );
  assert.equal(calls, 1);
});
