import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { join } from "node:path";
import { mkdir, mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { bundle, publish } from "../scripts/publish.mjs";
import { CHECKPOINT_URL } from "../extension/proofs.js";
import { EXPLORER } from "../extension/explorer.js";
import { json, explorerReply } from "./node.mjs";

test("the publisher reads a verified fold and only its exact public header, checks the explorer and signs the upload", async (t) => {
  t.mock.method(Date, "now", () => json("smzl/503").block.timestamp_ms + 1);
  const root = await mkdtemp(join(tmpdir(), "proof-publisher-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const raw = await readFile("tests/fixtures/smzl/502.bin");
  const metadata = await readFile("tests/fixtures/smzl/manifest.json");
  const manifest = JSON.parse(metadata);
  const name =
    String(manifest.height).padStart(20, "0") +
    "-" +
    manifest.block_id +
    "-" +
    createHash("sha256").update(metadata).digest("hex");
  const dir = join(root, name);
  await mkdir(dir);
  const current = join(root, "CURRENT");
  await writeFile(current, name + "\n");
  const end = 12 + raw.readUInt32LE(8);
  for (const [file, data] of Object.entries({
    "fold.receipt": raw.subarray(12, end),
    "fold.journal": raw.subarray(end - 340, end - 32),
    "fold.state": raw.subarray(end, -724),
    "tip.scale": raw.subarray(-724),
    "manifest.json": metadata,
    "private.log": "never upload",
  }))
    await writeFile(join(dir, file), data);
  assert.deepEqual((await bundle(root)).data, raw);
  const path = join(root, "headers.db");
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE headers(id TEXT PRIMARY KEY, height INTEGER,raw BLOB)");
  db.prepare("INSERT INTO headers VALUES(?,?,?)").run(manifest.block_id, 502, raw.subarray(-724));
  db.close();
  const { digest, data } = await bundle(root, path);
  assert.deepEqual(data, raw);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = join(root, "test.pem");
  await writeFile(key, privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
  let stored = false;
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push(url);
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "error");
    if (url === new URL("latest.json", CHECKPOINT_URL).href)
      return Response.json({ sha256: { "checkpoint.bin": stored ? digest : null } });
    if (url === EXPLORER + "status")
      return Response.json({
        ...explorerReply("status"),
        height: 502,
        hash: "0x" + manifest.block_id,
        block_timestamp_ms: json("smzl/502").block.timestamp_ms,
      });
    if (url === EXPLORER + "block/502?limit=1") return Response.json(json("smzl/502"));
    assert.equal(url, new URL("publish", CHECKPOINT_URL).href);
    assert.equal(init.method, "PUT");
    assert.deepEqual(init.body, raw);
    assert(
      verify(null, init.body, publicKey, Buffer.from(init.headers["X-Hegemon-Signature"], "base64")),
    );
    stored = true;
    return new Response(digest, { status: 201 });
  });
  await publish(root, path, key);
  assert(stored);
  await publish(root, path, key);
  assert.equal(calls.length, 5);
  await writeFile(join(dir, "fold.receipt"), "corrupt");
  await assert.rejects(publish(root, path, key), /digest/);
  await writeFile(current, "../other-store");
  await assert.rejects(publish(root, path, key), /pointer/);
  assert.equal(calls.length, 5);
});
