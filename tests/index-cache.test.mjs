import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { indexCache } from "../ops/public-rpc/index-cache.mjs";
import { follower } from "../ops/public-rpc/index.mjs";
import { GENESIS } from "../extension/rpc.js";
import { json, load, replayRpc } from "./node.mjs";

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), "hgn-cache-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "index");
  const keyPath = join(root, "key");
  await mkdir(directory, { mode: 0o700 });
  await writeFile(keyPath, randomBytes(48), { mode: 0o600 });
  const options = { directory, keyPath, verifierPath: import.meta.filename };
  const index = {
    kind: "compact",
    binary: import.meta.filename,
    checkpoint: () => Buffer.from("public"),
    restore: (tip, data) => {
      index.tip = tip;
      index.data = data;
    },
  };
  return { index, options, file: (name) => join(directory, name) };
}

test("Only a contiguous authenticated prefix for this service and release resumes", async (t) => {
  const { index, options, file } = await setup(t);
  const { network } = await load();
  const open = () => indexCache(index, network, options);
  const cache = await open();
  const head = { height: 64, hash: "0x" + "01".repeat(32) };
  const next = { height: 65, hash: "0x" + "02".repeat(32) };
  await cache.save(head);
  await cache.save(next);
  assert.deepEqual(await (await open()).restore(next), next);
  assert.equal(index.data.toString(), "public");
  await writeFile(file("compact-65.hgi.interrupted.tmp"), "partial");
  assert.deepEqual(await (await open()).restore(next), next);
  const fork = { ...head, hash: "0x" + "03".repeat(32) };
  await (await open()).save(fork);
  assert.deepEqual(await (await open()).restore(next), fork);
  await (await open()).save(head);
  await truncate(file("compact-65.hgi"), 21);
  assert.deepEqual(await (await open()).restore(next), head);
  await copyFile(file("compact-1.hgi"), file("thin-1.hgi"));
  for (const variant of [
    indexCache({ ...index, kind: "thin" }, network, options),
    indexCache({ ...index, binary: "tests/node.mjs" }, network, options),
    indexCache(index, network, { ...options, verifierPath: "tests/node.mjs" }),
    indexCache(index, { ...network, chainId: "other" }, options),
    indexCache(index, { ...network, rulesHash: "other" }, options),
  ])
    assert.deepEqual(await (await variant).restore(next), network.tip);
  await writeFile(options.keyPath, randomBytes(48));
  assert.deepEqual(await (await open()).restore(next), network.tip);
  await chmod(options.keyPath, 0o644);
  await assert.rejects(open());
});

test("A same-height branch change withdraws the cached index before serving", async (t) => {
  const { index, options } = await setup(t);
  const verifier = await load();
  const genesis = verifier.network.tip;
  index.tip = genesis;
  const rpc = replayRpc(
    [json("genesis"), ...json("wallet-blocks")].map((row) => {
      row.latest.state_root = json("genesis").latest.state_root;
      return row;
    }),
  );
  const old = { height: 2, hash: "0x" + "04".repeat(32) };
  await (await indexCache(index, verifier.network, options)).save(old);
  const steps = [];
  index.reset = () => {
    steps.push("reset");
    index.tip = genesis;
  };
  index.append = (header) => {
    steps.push(header.height);
    index.tip = header;
  };
  const sync = await follower(
    index,
    async (...calls) => {
      assert(!sync.healthy());
      return rpc(...calls);
    },
    verifier,
    GENESIS,
    options,
  );
  await sync.refresh();
  assert(sync.healthy());
  assert.deepEqual(steps, ["reset", 1, 2]);
  assert.equal(index.tip.hash, json("wallet-blocks")[1].latest.hash);
});
