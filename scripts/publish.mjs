// Node 24. Run on a read-only replica of the mainnet checkpoint store.
// No SSH client, RPC access, Ethereum keys or prover control path.
import assert from "node:assert/strict";
import { createHash, createPrivateKey, sign } from "node:crypto";
import { open, lstat } from "node:fs/promises";
import { constants } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openVerifier } from "../extension/verifier.js";
import { CHECKPOINT_URL } from "../extension/proofs.js";
import { explorerSource } from "../extension/explorer.js";
import { readJson } from "../extension/rpc.js";

const sha = (data) => createHash("sha256").update(data).digest("hex");
const target = (name) => new URL(name, CHECKPOINT_URL).href;

async function read(path, limit) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    assert(stat.isFile() && stat.size > 0 && stat.size <= limit, "Unexpected checkpoint file size");
    const data = Buffer.alloc(stat.size);
    const { bytesRead } = await file.read(data);
    assert.equal(bytesRead, data.length, "Truncated file");
    return data;
  } finally {
    await file.close();
  }
}

export async function bundle(store, database) {
  const name = (await read(join(store, "CURRENT"), 256)).toString().trim();
  const match = /^(\d{20})-([0-9a-f]{64})-([0-9a-f]{64})$/.exec(name);
  assert(match, "Invalid checkpoint pointer");
  const dir = join(store, name);
  assert((await lstat(dir)).isDirectory(), "Expected a checkpoint directory");
  const meta = await read(join(dir, "manifest.json"), 4096);
  assert.equal(sha(meta), match[3], "Manifest digest mismatch");
  const manifest = JSON.parse(meta);
  assert.equal(manifest.version, 1);
  assert.equal(manifest.kind, "fold", "Only SMZL recursive folds can be published");
  assert.equal(manifest.block_id, match[2]);
  assert.equal(manifest.height, Number(match[1]));
  const part = async (file, limit) => {
    const data = await read(join(dir, file), limit);
    assert.equal(sha(data), manifest.sha256[file], "Unexpected digest for " + file);
    return data;
  };
  const receipt = await part("fold.receipt", 524288);
  const journal = await part("fold.journal", 308);
  const state = await part("fold.state", 1536);
  assert(receipt.subarray(-340, -32).equals(journal), "Detached journal differs from receipt");
  assert.equal(journal.subarray(8, 40).toString("hex"), manifest.images.fold);
  assert.equal(journal.subarray(72, 104).toString("hex"), manifest.state_digest);
  let header;
  if (database) {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      const row = db
        .prepare("SELECT raw FROM headers WHERE id=? AND height=? AND length(raw)=724")
        .get(match[2], manifest.height);
      assert(row?.raw instanceof Uint8Array, "Missing header in observer cache");
      header = row.raw;
    } finally {
      db.close();
    }
  } else {
    header = await read(join(dir, "tip.scale"), 724);
  }
  const prefix = Buffer.alloc(12);
  prefix.write("HGCP0001");
  prefix.writeUInt32LE(receipt.length, 8);
  const data = Buffer.concat([prefix, receipt, state, header]);
  const wasm = await read(
    fileURLToPath(new URL("../dist/chromium/verifier.wasm", import.meta.url)),
    8 * 1024 * 1024,
  );
  const verifier = await openVerifier(wasm);
  const tip = verifier.checkpoint(data);
  assert.equal(verifier.network.chainId, "0x" + manifest.network);
  assert.equal(tip.hash, "0x" + match[2]);
  assert.equal(tip.height, manifest.height);
  return { data, tip, network: verifier.network, digest: sha(data) };
}

export async function publish(store, database, keyPath) {
  const { data, tip, digest, network } = await bundle(store, database);
  console.log("Verified SMZL block", tip.height, tip.hash, "SHA-256", digest);
  if (!keyPath) return;
  const options = {
    redirect: "error",
    credentials: "omit",
    cache: "no-store",
    signal: AbortSignal.timeout(30000),
  };
  const current = await readJson(await fetch(target("latest.json"), options), 4096, "Archive");
  if (current?.sha256?.["checkpoint.bin"] === digest) return;
  const explorer = explorerSource(options.signal);
  const latest = await explorer.identify(network);
  assert(
    latest.height >= tip.height && (await explorer.hashAt(tip.height)) === tip.hash,
    "Explorer does not corroborate this checkpoint",
  );
  const key = createPrivateKey(await read(keyPath, 4096));
  assert.equal(key.asymmetricKeyType, "ed25519");
  const signature = sign(null, data, key).toString("base64");
  const response = await fetch(target("publish"), {
    ...options,
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream", "X-Hegemon-Signature": signature },
    body: data,
  });
  assert(response.ok, "Publishing failed with HTTP " + response.status);
  assert.equal(await response.text(), digest, "Unexpected archive response");
  console.log("Published", target(digest + "/checkpoint.bin"));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, store, db, ...extra] = process.argv.slice(2);
  assert(
    ["check", "publish"].includes(mode) && store && !extra.length,
    "Use check|publish STORE [HEADERS_DB]",
  );
  const key = mode === "publish" ? join(process.env.CREDENTIALS_DIRECTORY, "publisher.pem") : undefined;
  await publish(store, db, key);
}
