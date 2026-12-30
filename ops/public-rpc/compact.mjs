// Dedicated public projection service. The only incoming operation is a
// bounded read of already-indexed block data. No wallet or scanner keys.
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { GENESIS } from "../../extension/rpc.js";
import { cacheOptions, PAGE_BYTES } from "./index-cache.mjs";
import { startIndex, follower } from "./index.mjs";
import { source as testnet } from "../testnet/source.mjs";
import { rpcClient } from "../lib/rpc.js";
import { openVerifier } from "../lib/verifier.js";
import { MAX_PAGE_BYTES, rangePath } from "../lib/wallet-ranges.js";

export function compactIndex(path, genesis = GENESIS) {
  const worker = startIndex(path, genesis);
  const blocks = [];
  return {
    kind: worker.kind,
    binary: worker.binary,
    checkpoint(from) {
      const parts = [];
      let size = 0;
      for (const block of blocks.slice(from)) {
        size += 4 + block.length;
        if (size > PAGE_BYTES) throw Error("Compact page too large");
        const n = Buffer.alloc(4);
        n.writeUInt32LE(block.length);
        parts.push(n, block);
      }
      return Buffer.concat(parts, size);
    },
    async restore(tip, page) {
      while (blocks.length < tip.height) {
        const n = page.readUInt32LE();
        if (n < 32 || n > MAX_PAGE_BYTES - 76 || n + 4 > page.length) throw Error("Invalid record");
        blocks.push(page.subarray(4, 4 + n));
        page = page.subarray(4 + n);
      }
      if (page.length || "0x" + blocks.at(-1).subarray(0, 32).toString("hex") !== tip.hash)
        throw Error("Invalid Compact checkpoint");
      await worker.restore(tip);
    },
    get tip() {
      return worker.tip;
    },
    get busy() {
      return worker.busy;
    },
    get stopped() {
      return worker.stopped;
    },
    stop: worker.stop,
    async reset() {
      blocks.length = 0;
      await worker.reset();
    },
    async append(header, bytes) {
      const record = await worker.append(header, bytes);
      if (!record.length || record.length > MAX_PAGE_BYTES - 76) throw Error("Invalid compact block");
      blocks.push(record);
    },
    page(start, count) {
      rangePath("compact", start, count);
      const head = Buffer.alloc(76);
      head.write("HGC1");
      head.write(genesis.slice(2), 4, 32, "hex");
      if (start === 1) head.copy(head, 36, 4, 36);
      else blocks[start - 2]?.copy(head, 36, 0, 32);
      head.writeUInt32LE(start, 68);
      let size = head.length;
      const data = [head];
      for (const block of blocks.slice(start - 1, start - 1 + count)) {
        if (size + block.length > MAX_PAGE_BYTES) break;
        size += block.length;
        data.push(block);
      }
      if (data.length === 1) return null;
      head.writeUInt32LE(data.length - 1, 72);
      return Buffer.concat(data, size);
    },
  };
}

export function compactHandler(index, healthy = () => true) {
  return function handle(req, res) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const fail = (status) => {
      res.writeHead(status);
      res.end();
    };
    if (req.method !== "GET") return fail(405);
    const match = /^\/wallet-sync\/v1\/compact\/([1-9][0-9]{0,9})\/([1-9][0-9]{0,2})$/.exec(req.url);
    if (!match) return fail(404);
    if (req.headers["transfer-encoding"] || Number(req.headers["content-length"] ?? 0) !== 0)
      return fail(400);
    if (!healthy() || index.stopped || index.busy) return fail(503);
    let data;
    try {
      data = index.page(Number(match[1]), Number(match[2]));
    } catch {
      return fail(400);
    }
    if (!data) return fail(404);
    res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": data.length });
    res.end(data);
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.env.COMPACT_NETWORK;
  if (!["mainnet", "testnet"].includes(mode)) throw Error("Set COMPACT_NETWORK");
  const verifier =
    mode === "testnet" ? testnet : await openVerifier(await readFile("dist/scanner/verifier.wasm"));
  const genesis = verifier.network.tip.hash;
  const index = compactIndex(undefined, genesis);
  const batch = rpcClient("http://127.0.0.1:9944/");
  const sync = await follower(
    index,
    async (...queries) => {
      if (queries[0][0] === "chain_getBlockActionsChunk") {
        if (queries[0][2] === 0 && index.tip.height % 500 === 0)
          console.log("Indexed through", index.tip.height);
        await sleep(90);
      }
      for (let n = 0; ; n++) {
        try {
          return await batch(...queries);
        } catch (err) {
          if (n >= 3) throw err;
          await sleep([429, -32075].includes(err.code) ? 61000 : 3000);
        }
      }
    },
    verifier,
    genesis,
    cacheOptions(),
  );
  const server = createServer(
    { requestTimeout: 10000, headersTimeout: 5000 },
    compactHandler(index, sync.healthy),
  );
  server.maxConnections = 64;
  server.listen(19946, "127.0.0.1");
  while (!index.stopped) {
    try {
      const old = index.tip.height;
      await sync.refresh();
      if (old !== index.tip.height) console.log("Synced through", index.tip.height);
    } catch {
      console.error("Index refresh failed");
      await sleep(15000);
    }
    await sleep(2500);
  }
  process.exit(1);
}
