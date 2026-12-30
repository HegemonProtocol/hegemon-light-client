// Native integration test. Reopen a new service process for every measurement.
// Uses only the two captured mainnet rewards, the real verifier and disposable keys.
import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GENESIS } from "../extension/rpc.js";
import { compactIndex } from "../ops/public-rpc/compact.mjs";
import { follower, indexProcess } from "../ops/public-rpc/thin.mjs";
import { scanPool } from "../ops/public-rpc/scan-pool.mjs";
import { json, load, replayRpc } from "./node.mjs";

async function run(kind, root, height, crash) {
  const rows = [json("genesis"), ...json("wallet-blocks").slice(0, height)];
  for (const row of rows) row.latest.state_root = rows[0].latest.state_root;
  const rpc = replayRpc(rows);
  const chunks = [];
  const batch = (...calls) => {
    for (const [method, hash] of calls) {
      if (method === "chain_getBlockActionsChunk")
        chunks.push(rows.findIndex((row) => row.latest.hash === hash));
    }
    return rpc(...calls);
  };
  const cache = root ? { directory: join(root, "index"), keyPath: join(root, "key") } : undefined;
  const start = performance.now();
  const index = kind === "thin" ? scanPool([indexProcess(), indexProcess()]) : compactIndex();
  try {
    if (crash === "before") {
      // Pause after indexing the new block but before replacing the old page.
      index.checkpoint = async () => {
        process.send({ pending: true, chunks });
        await once(process, "message");
      };
    }
    const sync = await follower(index, batch, await load(), GENESIS, cache);
    assert(!sync.healthy());
    assert(await sync.refresh());
    assert(sync.healthy());
    const ms = (performance.now() - start).toFixed(1);
    assert.deepEqual(index.tip, { height, hash: rows.at(-1).latest.hash });
    let data;
    if (kind === "thin") {
      const [{ key }] = JSON.parse(
        execFileSync("wallet-reference/target/release/examples/scan-fixtures"),
      );
      const recipient = rows[1].reward.miner.recipient_key_hex;
      const request = { ...index.tip, recipient, key };
      const before = await index.checkpoint();
      const [a, b] = await Promise.all([index.scan(request), index.scan(request)]);
      assert.equal(a, b, "the replicas must return identical scans");
      assert.deepEqual(await index.checkpoint(), before, "a private scan changed a public page");
      assert(!before.includes(Buffer.from(key, "base64")));
      data = Buffer.from(a, "base64");
      for (const { reward } of rows.slice(1))
        assert(data.includes(Buffer.from(reward.miner.commitment_hex.slice(2), "hex")));
    } else {
      data = index.page(1, height);
      if (height === 2) assert.deepEqual(data, await readFile("tests/fixtures/compact-mainnet.bin"));
    }
    process.send({ data: data.toString("base64"), chunks, ms });
    await once(process, "message");
  } finally {
    index.stop();
  }
}

if (process.argv[2] === "worker") {
  await run(process.argv[3], process.argv[4], Number(process.argv[5]), process.argv[6]);
} else {
  for (const kind of ["compact", "thin"]) {
    test(kind + " resumes after clean exit and SIGKILL", async (t) => {
      const root = await mkdtemp(join(tmpdir(), "hgn-restart-"));
      t.after(() => rm(root, { recursive: true, force: true }));
      const directory = join(root, "index");
      await mkdir(directory, { mode: 0o700 });
      await writeFile(join(root, "key"), randomBytes(48), { mode: 0o600 });
      async function start(height, expected, crash = "", path = root) {
        const child = fork(import.meta.filename, ["worker", kind, path, String(height), crash], {
          timeout: 30000,
        });
        const exit = once(child, "exit");
        const [result] = await Promise.race([once(child, "message"), exit]);
        assert(result, "service exited before reporting its result");
        if (crash) child.kill("SIGKILL");
        else child.send("stop");
        assert.deepEqual(await exit, crash ? [null, "SIGKILL"] : [0, null]);
        assert(crash === "before" ? result.pending : result.data);
        assert.deepEqual(result.chunks, expected);
        return result;
      }
      const cold = await start(2, [1, 2], "", "");
      const first = await start(1, [1]);
      await start(2, [2], "before");
      // The interrupted write kept block 1. Publish block 2 and kill again.
      const suffix = await start(2, [2], "after");
      const killed = await start(2, []);
      const clean = await start(2, []);
      for (const result of [suffix, clean, killed]) assert.equal(result.data, cold.data);
      const file = join(
        directory,
        (await readdir(directory)).find((f) => f.endsWith(".hgi")),
      );
      const damaged = await readFile(file);
      damaged[damaged.length - 1] ^= 1;
      await writeFile(file, damaged);
      assert.equal((await start(2, [1, 2])).data, cold.data, "discard a damaged page");
      assert.equal((await start(1, [1])).data, first.data, "discard a tip ahead of the node");
      t.diagnostic(
        `2 blocks, index start to ready (ms): cold ${cold.ms}, clean ${clean.ms}, SIGKILL ${killed.ms}`,
      );
    });
  }
}
