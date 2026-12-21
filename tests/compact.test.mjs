import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { compactHandler } from "../ops/public-rpc/compact.mjs";
import { downloadRange, rangePath } from "../ops/lib/wallet-ranges.js";
import { instantiateWallet } from "../extension/wallet-engine.js";
import { GENESIS } from "../extension/rpc.js";
import { json } from "./node.mjs";

const page = await readFile("tests/fixtures/compact-mainnet.bin");

test("Compact only serves bounded, public GETs while the index is healthy", async (t) => {
  let ready = true;
  const seen = [];
  const handler = compactHandler(
    {
      page(start, count) {
        rangePath("compact", start, count);
        seen.push([start, count]);
        return start === 1 ? page : null;
      },
    },
    () => ready,
  );
  const server = createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const root = "http://127.0.0.1:" + server.address().port + "/";
  const path = root + "wallet-sync/v1/compact/";
  const read = () =>
    downloadRange(root, { kind: "compact", start: 1, count: 2 }, new AbortController().signal);
  assert.equal(await read(), page.toString("base64"));
  assert.equal((await fetch(path + "1/2", { method: "POST", body: "unexpected" })).status, 405);
  assert.equal((await fetch(path + "1/2?key=invalid")).status, 404);
  assert.equal((await fetch(path + "1/257")).status, 400);
  assert.equal((await fetch(path + "4294967295/2")).status, 400);
  assert.equal((await fetch(path + "0/1")).status, 404);
  assert.equal((await fetch(path + "5/1")).status, 404);
  ready = false;
  await assert.rejects(read(), { code: 503 });
  assert.deepEqual(seen, [
    [1, 2],
    [5, 1],
  ]);
});

test("Compact WASM refuses scan key export, malformed history and Thin snapshots", async () => {
  const file = await readFile("tests/fixtures/wallet-v20.bin");
  const password = Buffer.from("disposable test passphrase");
  const { instance } = await WebAssembly.instantiate(await readFile("dist/chromium/wallet.wasm"), {});
  const wasm = instance.exports;
  const offset = wasm.wallet_buffer();
  new Uint8Array(wasm.memory.buffer, offset).set(Buffer.concat([file, password]));
  assert.equal(wasm.wallet_run(0, password.length), 0);
  const address = Buffer.from(wasm.memory.buffer, offset + file.length, 2672).toString();
  const engine = await instantiateWallet(await readFile("dist/chromium/wallet-engine.wasm"), false);
  const { run } = engine;
  const { height, hash } = json("wallet-blocks").at(-1).latest;
  const open = {
    op: "open",
    backup: file.toString("base64"),
    password: [...password],
    address,
    ...json("wallet-identity"),
    genesis: GENESIS,
    height,
    hash,
  };
  for (const mode of ["thin", "standard", "enhanced"])
    assert.equal(run({ ...open, mode }).error, "invalid");
  const damaged = Buffer.from(file);
  damaged[damaged.length - 1] ^= 1;
  assert.equal(run(open, damaged).error, "password");
  damaged[27] ^= 1;
  assert.equal(run(open, damaged).error, "identity");
  const opened = run(open, file);
  assert(!opened.error, opened.error);
  assert.equal(run({ op: "balance" }).error, "invalid");
  assert.equal(run({ op: "scanKey" }).error, "invalid");
  assert.equal(run({ op: "thinSnapshot", snapshot: "" }).error, "invalid");
  const resume = (cache) => run({ op: "compactResume", cache }).ok;
  const apply = (data) => run({ op: "compactPage", page: data.toString("base64") });
  for (const offset of [0, 4, 36, 68, 72]) {
    const corrupt = Buffer.from(page);
    corrupt[offset] ^= 1;
    assert.equal(resume(null).height, 0);
    assert.equal(apply(corrupt).error, "compact");
    assert.equal(run({ op: "compactFinish" }).error, "compact");
  }
  for (const bad of [page.subarray(0, -1), Buffer.concat([page, Buffer.from([1])])]) {
    resume(null);
    assert.equal(apply(bad).error, "compact");
    assert.equal(run({ op: "compactFinish" }).error, "compact");
  }
  resume(null);
  assert.equal(apply(page).ok.hash, hash);
  const snapshot = run({ op: "compactFinish" }).ok;
  assert.equal(snapshot.available, "0");
  const encrypted = Buffer.from(snapshot.cache, "base64");
  assert(!encrypted.includes(Buffer.from(hash.slice(2), "hex")));
  assert.equal(resume(snapshot.cache).height, height);
  encrypted[0] ^= 1;
  assert.equal(resume(encrypted.toString("base64")).height, 0);
  assert.equal(run({ op: "scanKey" }).error, "invalid");
});
