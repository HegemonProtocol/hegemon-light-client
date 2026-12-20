import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gateway } from "../ops/public-rpc/gateway.mjs";
import { json, load, replayRpc } from "./node.mjs";
import { follower, thinHandler } from "../ops/public-rpc/thin.mjs";
import { scannerIdentity } from "../ops/public-rpc/scan-keys.mjs";
import {
  GENESIS,
  THIN_SCHEMA,
  THIN_PATH,
  thinRequest,
  thinDestination,
  scannerPin,
} from "../extension/thin.js";
import { transact } from "../extension/wallet-session.js";
import { PUBLIC_RPC as url, TESTNET_RPC } from "../extension/background-rpc.js";
import { keyId, sealScan, openScan, scanSuite, scanSize } from "../extension/scan-crypto.js";
import { TESTNET } from "../extension/rpc.js";

const fields = { height: 0, hash: GENESIS, key: "A".repeat(4224), recipient: "0x" + "23".repeat(32) };
async function newScanner() {
  const keys = await scanSuite.kem.generateKeyPair();
  const pin = await scanSuite.kem.serializePublicKey(keys.publicKey);
  return { keys, pin, keyId: await keyId(pin) };
}

const consent = thinDestination(url);
const controller = new AbortController();

test("Provisioning exports only a stable public pin and refuses to overwrite the seed", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hgn-test-scanner-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "scan-kem");
  const command = (action) =>
    spawnSync(process.execPath, ["ops/public-rpc/scan-keys.mjs", action, path], { encoding: "utf8" });
  const init = command("init");
  assert.equal(init.status, 0);
  const file = await stat(path);
  assert.equal(file.size, 64);
  if (process.platform !== "win32") assert.equal(file.mode & 0o777, 0o600);
  const identity = await scannerIdentity(path);
  assert.equal(init.stdout.trim(), Buffer.from(identity.pin).toString("base64"));
  assert.equal(init.stderr.trim(), "ML-KEM-1024 SHA-256 " + identity.keyId);
  assert.notEqual(command("init").status, 0);
  assert.equal(command("public").stdout, init.stdout);
  const scan = await sealScan(identity.pin, GENESIS, fields);
  assert.deepEqual((await openScan(identity.keys, GENESIS, scan.body)).query, fields);
});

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
    await assert.rejects(transact({ mode: "thin", password, url, ...opts }), /Confirm/);
    assert.deepEqual(password, new Uint8Array(3));
  }
});

test("An unlocked scan worker cannot serve as payment authorization", async () => {
  const scanner = { postMessage: () => assert.fail("wrong worker") };
  const base = { mode: "thin", url, consent, scanner, authorize: () => true, signal: controller.signal };
  const password = Uint8Array.of(1, 2, 3);
  await assert.rejects(transact({ ...base, payment: { url } }), /Confirm/);
  await assert.rejects(transact({ ...base, payment: { url }, password }), /Confirm/);
  assert.deepEqual(password, new Uint8Array(3));
  await assert.rejects(transact({ ...base, authorize: undefined }), /Confirm/);
  await assert.rejects(transact({ ...base, password }), /Confirm/);
});

test("The key is encrypted, scoped to one origin and tip, never retried or echoed", async (t) => {
  const requests = [];
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (dest, opt) => {
    calls++;
    assert.equal(dest, consent);
    assert.equal(opt.cache, "no-store");
    assert.equal(opt.credentials, "omit");
    assert.equal(opt.redirect, "error");
    if (calls === 1) assert.equal(opt.body, undefined);
    else requests.push(opt);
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
  assert.equal(requests.length, 1);
  const [{ body, headers }] = requests;
  assert.equal(headers["Content-Type"], "application/octet-stream");
  assert.equal(body.length, scanSize);
  assert.equal(Buffer.from(body).includes(fields.key), false);
  assert.equal(Buffer.from(body).includes(fields.recipient), false);
  assert.equal(Buffer.from(body).includes("example"), false);
});

test("Pinned scanner keys are distinct and cannot be replaced or downgraded by HTTP", async (t) => {
  const main = Buffer.from(scannerPin("mainnet", consent), "base64");
  const other = Buffer.from(scannerPin("testnet", thinDestination(TESTNET_RPC)), "base64");
  assert.equal(main.length, 1568);
  assert.equal(other.length, 1568);
  assert.notDeepEqual(main, other);
  const signal = controller.signal;
  const status = { op: "thinStatus", url, consent, height: 0, hash: GENESIS };
  const meta = {
    schema: THIN_SCHEMA,
    genesis: GENESIS,
    height: 0,
    hash: GENESIS,
    supportsFromHeight: true,
    keyId: await keyId(main),
  };
  let reply;
  const mock = t.mock.method(globalThis, "fetch", async () => Response.json(reply));
  for (const root of [
    "https://scanner.invalid/",
    url.replace(".de/", ".de:9000/"),
    TESTNET_RPC,
    "http://localhost:8000/",
  ]) {
    const unknown = { ...status, url: root, consent: thinDestination(root) };
    await assert.rejects(thinRequest(unknown, signal), /No pinned/);
    await assert.rejects(thinRequest({ ...unknown, ...fields, op: "thinScan" }, signal), /No pinned/);
  }
  assert.equal(mock.mock.callCount(), 0);
  for (reply of [
    { ...meta, keyId: undefined },
    { ...meta, keyId: await keyId(other), publicKey: "alternate" },
    { ...meta, schema: "hegemon.smzl.thin.v1" },
  ]) {
    await assert.rejects(thinRequest(status, signal), /No key was sent/);
  }
  reply = meta;
  assert.equal(await thinRequest(status, signal), true);
  // The scanner must also authenticate its reply, even if preflight was correct.
  reply = { ...meta, snapshot: "AA==" };
  await assert.rejects(thinRequest({ ...status, ...fields, op: "thinScan" }, signal), /Scan failed/);
  assert.equal(mock.mock.callCount(), 5);
});

test("HPKE protects both directions and binds replies to a fresh request and chain", async () => {
  const { keys, pin } = await newScanner();
  const input = { ...fields, height: 0xffffffff, fromHeight: 0xffffffff };
  const a = await sealScan(pin, GENESIS, input);
  const b = await sealScan(pin, GENESIS, input);
  assert.notDeepEqual(a.body, b.body);
  const received = await openScan(keys, GENESIS, a.body);
  assert.deepEqual(received.query, input);
  await assert.rejects(openScan((await newScanner()).keys, GENESIS, a.body));
  await assert.rejects(openScan(keys, TESTNET.tip.hash, a.body));
  for (const i of [0, 1568, scanSize - 1]) {
    const modified = a.body.slice();
    modified[i] ^= 1;
    await assert.rejects(openScan(keys, GENESIS, modified));
  }
  const data = { snapshot: "confidential notes" };
  const reply = await received.seal(data);
  assert(!Buffer.from(reply).includes(data.snapshot));
  assert.deepEqual(await a.open(reply), data);
  await assert.rejects(b.open(reply));
  reply[12] ^= 1;
  await assert.rejects(a.open(reply));
  await assert.rejects(a.open(reply.subarray(0, 27)));
});

test("Thin endpoint refuses extraneous fields, stale requests and cacheable responses", async (t) => {
  let calls = 0;
  const identity = await newScanner();
  const server = gateway(
    "http://127.0.0.1:1/",
    thinHandler(
      {
        tip: { height: 0, hash: GENESIS },
        scan: async () => {
          calls++;
          return "AA==";
        },
      },
      identity,
    ),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const host = "http://127.0.0.1:" + server.address().port;
  const post = (body, type = "application/octet-stream") =>
    fetch(host + THIN_PATH, { method: "POST", headers: { "Content-Type": type }, body });
  const send = async (input) => post((await sealScan(identity.pin, GENESIS, input)).body);
  assert.equal((await fetch(host + THIN_PATH, { headers: { Origin: url } })).status, 403);
  const status = await (await fetch(host + THIN_PATH)).json();
  assert.equal(status.keyId, identity.keyId);
  assert.equal(status.schema, THIN_SCHEMA);
  assert.equal((await post(JSON.stringify(fields), "application/json")).status, 400);
  assert.equal((await post(new Uint8Array(scanSize))).status, 400);
  assert.equal((await post(new Uint8Array(scanSize + 1))).status, 400);
  assert.equal((await send({ ...fields, spendingKey: "forbidden" })).status, 400);
  assert.equal((await send({ ...fields, height: 3 })).status, 409);
  await assert.rejects(send({ ...fields, key: "A".repeat(5000) }), /too large/);
  assert.equal((await send({ ...fields, key: "short" })).status, 400);
  assert.equal(calls, 0);
  const request = await sealScan(identity.pin, GENESIS, fields);
  const response = await post(request.body);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Cache-Control"), /no-store/);
  assert.equal(response.headers.get("Content-Type"), "application/octet-stream");
  const result = await request.open(new Uint8Array(await response.arrayBuffer()));
  assert.deepEqual(result, { ...status, fromHeight: 0, snapshot: "AA==" });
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
  const url = TESTNET_RPC,
    consent = thinDestination(url);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (_, options) => {
    calls++;
    assert.equal(options.body, undefined);
    return Response.json({
      schema: THIN_SCHEMA,
      keyId: await keyId(Buffer.from(scannerPin("testnet", consent), "base64")),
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
