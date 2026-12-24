// Exercise the packaged WASM directly so JavaScript routing and IDB separation
// cannot mask an incorrect authority or encryption domain in Rust.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { serveOperation } from "../extension/wallet-local.js";
import { newEngine, openRequest } from "./engine-fixture.mjs";
import { json } from "./node.mjs";

const networks = ["mainnet", "testnet"];
const opens = Object.fromEntries(networks.map((network) => [network, openRequest(network)]));
const page = (network) => ({
  op: "compactPage",
  count: opens[network].height,
  page: readFileSync(`tests/fixtures/compact-${network}.bin`, "base64"),
});
const pay = { op: "pay", recipient: opens.mainnet.address, amount: "100000000", fee: "5000" };
const ack = { op: "ack", hash: "0x" + "11".repeat(48) };
const hello = (network, proving) => ({ op: "hello", network, proving });

test("a failed scanner handshake cannot rebind the worker or promote it to proving", async (t) => {
  const wasm = readFileSync("dist/chromium/wallet-engine.wasm");
  const fetch = t.mock.method(globalThis, "fetch", () => new Response(wasm));
  const worker = {};
  serveOperation(worker, () => assert.fail("no wallet access before a valid handshake"));
  const send = async (data) => {
    let reply;
    worker.postMessage = (value) => (reply = value);
    await worker.onmessage({ data });
    return reply;
  };
  assert.equal(
    (await send({ ...hello("mainnet", false), walletId: 1, unknown: true })).error,
    "invalid",
  );
  for (const retry of [hello("testnet", false), hello("mainnet", true)])
    assert.equal((await send({ ...retry, walletId: 1 })).error, "network");
  assert.equal(fetch.mock.callCount(), 1);
});

test("WASM requires an explicit network and role before opening a wallet", async () => {
  const { run } = await newEngine();
  for (const request of [
    { op: "hello" },
    hello(undefined, true),
    hello("development", true),
    hello("Mainnet", true),
    hello("mainnet", undefined),
    hello("testnet", 1),
    { ...hello("mainnet", true), testnet: true },
  ])
    assert.equal(run(request).error, "invalid");
  assert.equal(run(opens.mainnet).error, "network");
  assert.equal(run(pay).error, "locked");
  assert.equal(run(ack).error, "locked");
});

for (const network of networks) {
  const other = network === "mainnet" ? "testnet" : "mainnet";
  const open = opens[network];
  const foreign = opens[other];
  test(`${network} partial discovery resumes without authorizing a payment or trusting another network`, async () => {
    const { run } = await newEngine();
    const target = { ...open, height: open.height + 1, hash: "0x" + "ab".repeat(32) };
    assert(run(hello(network, true)).ok);
    assert(run(target).ok);
    assert(run({ op: "compactResume", cache: null }).ok);
    const { cache, height, hash } = run(page(network)).ok;
    assert.equal(height, open.height);
    assert.equal(hash, open.hash);
    assert.equal(typeof cache, "string");
    assert(!Buffer.from(cache, "base64").includes(Buffer.from(hash.slice(2), "hex")));
    assert.equal(run({ op: "compactFinish" }).error, "compact");
    assert.equal(run(pay).error, "incomplete");

    const { run: resume } = await newEngine();
    assert(resume(hello(network, true)).ok);
    assert(resume(target).ok);
    const damaged = Buffer.from(cache, "base64");
    damaged[12] ^= 1;
    assert.equal(resume({ op: "compactResume", cache: damaged.toString("base64") }).ok.height, 0);
    assert.deepEqual(resume({ op: "compactResume", cache }).ok, { height, hash });
    assert.equal(resume(pay).error, "incomplete");
    assert.equal(resume({ op: "compactFinish" }).error, "compact");
    const { run: separate } = await newEngine();
    assert(separate(hello(other, false)).ok);
    assert(separate(foreign).ok);
    assert.deepEqual(separate({ op: "compactResume", cache }).ok, { height: 0, hash: foreign.genesis });
  });

  test(`${network} retains its previous scan cache and pending payment across the upgrade`, async () => {
    const legacy = json("compact-v1-storage");
    const { run } = await newEngine();
    assert(run(hello(network, true)).ok);
    assert.equal(run({ ...open, ledger: legacy[other].ledger }).error, "storage");
    assert(run({ ...open, ledger: legacy[network].ledger }).ok);
    const resume = (source) => run({ op: "compactResume", cache: legacy[source].cache }).ok;
    assert.deepEqual(resume(other), { height: 0, hash: open.genesis });
    assert.deepEqual(resume(network), { height: open.height, hash: open.hash });
    const balance = run({ op: "compactFinish" }).ok;
    assert.equal(typeof balance.cache, "string");
    assert.notEqual(balance.cache, legacy[network].cache);
    assert.equal(balance.pending, 1);
    assert.equal(balance.uncertain, 1);
    assert.equal(balance.attempt, "49".repeat(48));
    assert.equal(run(pay).error, "pending");
    const { run: reopen } = await newEngine();
    assert(reopen(hello(network, true)).ok);
    assert(reopen({ ...open, ledger: legacy[network].ledger }).ok);
    assert.deepEqual(reopen({ op: "compactResume", cache: balance.cache }).ok, {
      height: open.height,
      hash: open.hash,
    });
    assert.deepEqual(balance.receipts, {});
    const known = "0x" + balance.attempt;
    const unknown = "0x" + "45".repeat(48);
    assert.deepEqual(reopen({ op: "compactFinish", receipts: [known, unknown] }).ok, {
      ...balance,
      cache: null,
      receipts: { [known]: "pending" },
    });
    assert.equal(reopen(pay).error, "pending");
  });

  test(`${network} proving requires the pinned identity and authorized parameters`, async () => {
    const { run } = await newEngine();
    assert.deepEqual(run(hello(network, true)).ok, {
      protocol: 2,
      genesis: open.genesis,
      proving: true,
    });
    const { config, parameters } = open;
    for (const request of [
      foreign,
      { ...open, genesis: foreign.genesis },
      { ...open, height: 0, hash: foreign.genesis },
      { ...open, height: 2 ** 32 },
      { ...open, config: foreign.config },
      ...["chainId", "networkManifestDigest", "networkProfile", "networkManifest"].map((field) => ({
        ...open,
        config: { ...config, [field]: foreign.config[field] },
      })),
      { ...open, config: { ...config, networkManifest: { ...config.networkManifest, pow_bits: 1 } } },
      ...["relation_digest", "action_id", "public_words", "ciphertext_bytes"].map((field) => ({
        ...open,
        parameters: { ...parameters, [field]: 0 },
      })),
    ])
      assert.equal(run(request).error, "network");
    if (network === "testnet") {
      const end = config.networkManifest.development_candidate.deactivation_height_exclusive;
      assert.equal(run({ ...open, height: end - 1 }).error, "network");
      assert.equal(
        run({ ...open, parameters: { ...parameters, production_authorized: true } }).error,
        "network",
      );
      const rounded = structuredClone(open);
      rounded.config.networkManifest.development_candidate.note_genesis_root =
        rounded.config.networkManifest.development_candidate.note_genesis_root.map(Number);
      assert.equal(run(rounded).error, "network");
    }
    assert.equal(run({ ...open, network: other }).error, "invalid");
    assert.equal(run(hello(other, true)).error, "network");
    assert.equal(run(pay).error, "locked");
    assert.equal(run({ ...open, password: [1] }).error, "password");
    assert.equal(run(pay).error, "locked");
    assert(run(open).ok);
    assert.equal(run(open).error, "network");
    assert.equal(run(foreign).error, "network");
    assert.equal(run(hello(other, true)).error, "network");
    assert.equal(run({ ...pay, network: other }).error, "invalid");
    assert.equal(run(pay).error, "incomplete");
    assert.equal(run(ack).error, "invalid");
    assert(run({ op: "compactResume", cache: null }).ok);
    assert.equal(run(page(other)).error, "compact");
    assert.equal(run(pay).error, "incomplete");
  });
}

test("concurrent scans keep pages and encrypted cursors separate and cannot authorize spends", async () => {
  const [main, dev] = await Promise.all([newEngine(), newEngine()]);
  assert.notEqual(main.memory.buffer, dev.memory.buffer);
  const engines = { mainnet: main, testnet: dev };
  const caches = {};
  for (const network of networks) {
    const { run } = engines[network];
    const open = opens[network];
    assert.deepEqual(run(hello(network, false)).ok, {
      protocol: 2,
      genesis: open.genesis,
      proving: false,
    });
    assert(run(open).ok);
    assert.deepEqual(run({ op: "compactResume", cache: null }).ok, { height: 0, hash: open.genesis });
    assert.equal(run(page(network)).ok.hash, open.hash);
    caches[network] = run({ op: "compactFinish" }).ok.cache;
    assert(caches[network]);
  }
  for (const network of networks) {
    const other = network === "mainnet" ? "testnet" : "mainnet";
    const { run } = engines[network];
    const { height, hash, genesis } = opens[network];
    assert.equal(run(hello(network, true)).error, "network");
    assert.equal(run(hello(other, false)).error, "network");
    assert.equal(run(pay).error, "unauthorized");
    assert.equal(run(ack).error, "unauthorized");
    // Production opens a fresh instance to resume a completed scan.
    const { run: next } = await newEngine();
    assert(next(hello(network, false)).ok);
    assert(next(opens[network]).ok);
    const resume = (cache) => next({ op: "compactResume", cache }).ok;
    assert.deepEqual(resume(caches[other]), { height: 0, hash: genesis });
    assert.equal(next(page(other)).error, "compact");
    assert.equal(next({ op: "compactFinish" }).error, "compact");
    assert.deepEqual(resume(caches[network]), { height, hash });
    const result = next({ op: "compactFinish" }).ok;
    assert.equal(result.height, height);
    assert.equal(result.cache, null);
  }
});
