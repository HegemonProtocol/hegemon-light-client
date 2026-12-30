import { initRPCSettings } from "../extension/rpc-settings.js";
import { PUBLIC_RPC, TESTNET_RPC } from "../extension/background-rpc.js";
import { TESTNET, SMZL, networkFor, exactInteger, identify } from "../extension/rpc.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { rpcClient } from "../ops/lib/rpc.js";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { unzipSync } from "fflate";

test("distribution contains the checked release Wasm and no test or page integration", () => {
  const bytes = readFileSync("dist/hegemon-light-client.zip");
  assert.equal(
    createHash("sha256").update(bytes).digest("hex"),
    readFileSync("dist/hegemon-light-client.zip.sha256", "utf8").split(" ")[0],
  );
  const files = unzipSync(bytes);
  for (const name of [
    "index.html",
    "app.js",
    "style.css",
    "ledger.svg",
    "chain.js",
    "verifier.js",
    "verifier.wasm",
    "proofs.js",
    "proof-worker.js",
    "store.js",
  ]) {
    assert.equal(files[name], undefined, name + " belongs to the dashboard");
  }
  const source = Object.keys(files)
    .filter((k) => k.endsWith(".html") || k.endsWith(".js"))
    .map((k) => Buffer.from(files[k]).toString())
    .join("\n");
  assert.doesNotMatch(
    source,
    /Sync headers|openDashboard|STARK checkpoints|backgroundReads|decodeRange/,
  );
  assert.ok(files["wallet-ranges.js"] && files["rpc-settings.js"]);
  assert.ok(files["wallet.html"] && files["journey.js"]);
  assert.match(source, /class="courier"/);
  assert.ok(files["scientist.js"]);
  assert.match(
    Buffer.from(files["wallet.html"]).toString(),
    /<template id="scientist">\s*<svg[^>]+class="lab"/,
  );
  assert.ok(
    !Object.keys(files).some(
      (name) => name.startsWith("/") || name.includes("..") || /test|fixture|native\.json/.test(name),
    ),
  );
  for (const obsolete of ["wallet-network.js", "thin.js", "scanner-pins.js", "scan-crypto.js"])
    assert.equal(files[obsolete], undefined);
  const manifest = JSON.parse(new TextDecoder().decode(files["manifest.json"]));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(PUBLIC_RPC, "https://mainnet.hegemonprotocol.com/");
  assert.equal(TESTNET_RPC, "https://testnet.hegemonprotocol.com/");
  assert.deepEqual(manifest.host_permissions, [
    "http://127.0.0.1/*",
    PUBLIC_RPC + "*",
    TESTNET_RPC + "*",
  ]);
  for (const key of [
    "permissions",
    "optional_permissions",
    "content_scripts",
    "web_accessible_resources",
    "externally_connectable",
  ]) {
    assert.equal(manifest[key], undefined);
  }
  assert.ok(!manifest.content_security_policy.extension_pages.includes("'unsafe-eval'"));
  assert.deepEqual(
    WebAssembly.Module.imports(new WebAssembly.Module(readFileSync("dist/scanner/verifier.wasm"))),
    [],
  );
  assert.ok(Buffer.from(files["wallet.wasm"]).equals(readFileSync("dist/chromium/wallet.wasm")));
  assert.deepEqual(WebAssembly.Module.imports(new WebAssembly.Module(files["wallet.wasm"])), []);
  assert.equal(Buffer.from(files["wallet.wasm"]).includes("disposable test passphrase"), false);
  assert.deepEqual(
    Object.keys(files)
      .filter((name) => name.endsWith(".wasm"))
      .sort(),
    ["wallet-engine.wasm", "wallet.wasm"],
  );
  const engine = files["wallet-engine.wasm"];
  const names = WebAssembly.Module.exports(new WebAssembly.Module(engine)).map((entry) => entry.name);
  assert.ok(!names.includes("snapshot_ptr") && !names.includes("snapshot_len"));
  for (const pin of [SMZL, TESTNET]) assert.ok(Buffer.from(engine).includes(pin.tip.hash));
  assert.ok(Buffer.from(engine).equals(readFileSync("dist/chromium/wallet-engine.wasm")));
  assert.equal(Buffer.from(engine).includes("disposable test passphrase"), false);
  const imports = WebAssembly.Module.imports(new WebAssembly.Module(engine));
  assert.deepEqual(
    imports.filter((i) => i.module !== "wasi_snapshot_preview1"),
    [
      { module: "env", name: "memory", kind: "memory" },
      { module: "wasi", name: "thread-spawn", kind: "function" },
    ],
  );
  const wasi = imports.filter((i) => i.module === "wasi_snapshot_preview1");
  assert.ok(wasi.every((i) => i.kind === "function"));
  assert.deepEqual(wasi.map((i) => i.name).sort(), [
    "clock_time_get",
    "environ_get",
    "environ_sizes_get",
    "fd_close",
    "fd_prestat_dir_name",
    "fd_prestat_get",
    "fd_write",
    "proc_exit",
    "random_get",
    "sched_yield",
  ]);
});

test("bounded transport rejects duplicate/missing response IDs and refuses redirects and credentials", async (t) => {
  const batch = rpcClient("https://rpc.example.org/");
  const query = ["chain_getBlockHash", 1];
  const reply = { jsonrpc: "2.0", id: 1, result: "anything" };
  const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.redirect, "error");
    assert.equal(options.credentials, "omit");
    assert.equal(options.referrerPolicy, "no-referrer");
    return Response.json([reply, reply]);
  });
  await assert.rejects(batch(query, query), /Invalid response ID/);
  fetch.mock.mockImplementation(async () => new Response("a".repeat(65537)));
  await assert.rejects(batch(query), /size limit/);
  fetch.mock.mockImplementation(async () =>
    Response.json({ jsonrpc: "2.0", id: 4, error: { code: -32058 } }),
  );
  await assert.rejects(batch(query), (err) => err.code === -32058);
  fetch.mock.mockImplementation(async () => Response.json([reply]));
  await assert.rejects(batch(query, query), /Incomplete/);
});

test("network selection rejects swapped identities and preserves large manifest words", async () => {
  assert.equal(networkFor("mainnet"), SMZL);
  assert.equal(networkFor("testnet"), TESTNET);
  assert.throws(() => networkFor("other"));
  assert.notEqual(SMZL.tip.hash, TESTNET.tip.hash);
  assert.notEqual(SMZL.chainId, TESTNET.chainId);
  const g = TESTNET.tip;
  const batch = async () => [
    g.hash,
    {
      chainId: TESTNET.chainId,
      rulesHash: TESTNET.rulesHash,
      number: "0x0",
      powBits: g.powBits,
      cumulativeWork: g.work,
    },
    { height: 0, hash: g.hash, timestamp: g.timestampMs, state_root: "0x" + "00".repeat(48) },
  ];
  await assert.rejects(identify(batch, SMZL), /Wrong network/);
  assert.equal((await identify(batch, TESTNET)).hash, g.hash);
  await assert.rejects(
    identify(async () => [SMZL.tip.hash, ...(await batch()).slice(1)], TESTNET),
    /Wrong network/,
  );
  const manifest = JSON.parse(readFileSync("wallet-browser/testnet.json", "utf8"), exactInteger);
  assert.equal(manifest.profile, "development");
  assert.equal(manifest.genesis_timestamp_ms, g.timestampMs);
  assert.equal(manifest.pow_bits, g.powBits);
  assert.equal(manifest.development_candidate.note_genesis_root[2], "17930985046722462302");
});

test("mainnet upgrades the former default and preserves custom selections", () => {
  const prior = "https://static.176.218.29.2.clients.your-server.de/";
  const custom = "https://node.example.org/";
  const storage = new Map([
    ["compactRPC:mainnet:1", prior],
    ["rpcNodes:mainnet:2", JSON.stringify({ active: prior, custom: [custom] })],
    ["rpcNodes:mainnet:3", JSON.stringify({ active: custom, custom: [custom] })],
    ["rpcNodes:mainnet:4", JSON.stringify({ active: prior, custom: [prior] })],
  ]);
  const globals = ["document", "localStorage"].map((name) => [
    name,
    Object.getOwnPropertyDescriptor(globalThis, name),
  ]);
  try {
    Object.defineProperties(globalThis, {
      document: { configurable: true, value: { getElementById: () => ({}) } },
      localStorage: { configurable: true, value: { getItem: (key) => storage.get(key) } },
    });
    const { preferences } = initRPCSettings("mainnet");
    assert.deepEqual(preferences(1), { active: PUBLIC_RPC, custom: [] });
    assert.deepEqual(preferences(2), { active: PUBLIC_RPC, custom: [custom] });
    assert.deepEqual(preferences(3), { active: custom, custom: [custom] });
    assert.deepEqual(preferences(4), { active: prior, custom: [prior] });
  } finally {
    for (const [name, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
});
