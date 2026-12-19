// A single background writer follows the local public-submit node. HTTP
// clients can only read cached files. No request can trigger upstream work.
import { createServer } from "node:http";
import { mkdir, readFile, writeFile, rename, statfs } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { rpcClient, chunk } from "../../extension/rpc.js";
import { rpcInput, rpcSource } from "../../extension/chain.js";
import {
  HEADER_BYTES,
  headerFields,
  MAX_BODY_BYTES,
  MAX_PAGE_BYTES,
  PAGE,
  MAGIC,
  PREFIX,
} from "../../extension/wallet-ranges.js";

const network = {
  chainId: "0x6ff3d5d269d67175f7572bda1ee0e12bd3c3e2859f6a57a8f6688e52f9a8f11c",
  rulesHash: "0xa08fc9ec383eec2bff554c64085bed809160241b89cee84cf2c8f27170a7e41f",
  tip: {
    hash: "0x25650fe1ceeb2ce946fbab2d3a3b5d7f0c624f4d9832879fdae2e60d8f6202b3",
    powBits: 419631887,
    work: "0x" + "00".repeat(48),
    timestampMs: 1797606000000,
  },
};
const ACTION_PREFIX = 32 + 48 + 4;
function fixed(value, n) {
  if (typeof value !== "string" || value.length !== 2 + n * 2 || !/^0x[0-9a-f]+$/.test(value))
    throw Error("Invalid field width");
  return Buffer.from(value.slice(2), "hex");
}
function record(height, input, c) {
  const { header: h, hash, miner, treasury, timestampMs } = input;
  if (
    h.number !== "0x" + height.toString(16) ||
    h.headerMmrLen !== height ||
    h.chainId !== network.chainId ||
    h.extrinsicsRoot !== c.extrinsics_root ||
    h.parentHash !== c.parent_hash ||
    !Number.isSafeInteger(timestampMs) ||
    ![miner, treasury].every((n) => typeof n === "string" && /^\d{1,20}$/.test(n))
  )
    throw Error("Inconsistent range input");
  const b = Buffer.alloc(HEADER_BYTES);
  let i = 0;
  function put(value, size) {
    i += fixed(value, size).copy(b, i);
  }
  put(hash, 32);
  for (const n of [timestampMs, miner, treasury]) i = b.writeBigUInt64LE(BigInt(n), i);
  for (const n of [c.tx_count, h.messageCount, h.powBits, h.miningVersion]) {
    if (!Number.isInteger(n)) throw Error("Invalid header field");
    i = b.writeUInt32LE(n, i);
  }
  for (const [name, size] of headerFields) put(h[name], size);
  if (i !== HEADER_BYTES) throw Error("Header length mismatch");
  const body = c.chunk_count === 1 ? fixed(c.chunk, c.action_body_len) : Buffer.alloc(0);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(body.length);
  return Buffer.concat([b, b.subarray(0, 32), fixed(c.action_body_hash, 48), size, body]);
}
async function atomic(path, data) {
  await writeFile(path + ".tmp", data);
  await rename(path + ".tmp", path);
}
function blockHash(file) {
  return "0x" + file.subarray(0, 32).toString("hex");
}

export async function openCache(dir, batch, { delay = 100 } = {}) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = (h) => join(dir, String(h) + ".bin");
  const cursor = join(dir, "height");
  const rpc = rpcSource(batch);
  let published = 0,
    epoch = 0;
  async function read(h) {
    const bytes = await readFile(file(h));
    if (
      bytes.length < HEADER_BYTES + ACTION_PREFIX ||
      bytes.length > HEADER_BYTES + ACTION_PREFIX + MAX_BODY_BYTES ||
      bytes.readUInt32LE(HEADER_BYTES + 80) !== bytes.length - HEADER_BYTES - ACTION_PREFIX ||
      !bytes.subarray(0, 32).equals(bytes.subarray(HEADER_BYTES, HEADER_BYTES + 32))
    )
      throw Error("Corrupt range cache");
    return bytes;
  }
  let height = 0;
  try {
    height = Number(await readFile(cursor, "utf8"));
    if (!Number.isSafeInteger(height) || height < 0 || height > 0xffffffff)
      throw Error("Invalid cursor");
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  async function publish(h) {
    await atomic(cursor, String(h));
    if (h < published) epoch++;
    height = published = h;
  }
  // Only immutable, parent-linked prefixes are published. The cursor is
  // rewound before replacing any files from a displaced branch.
  async function refresh() {
    const latest = await rpc.identify(network);
    let common = Math.min(height, latest.height),
      parent = network.tip.hash;
    while (common) {
      parent = blockHash(await read(common));
      if (parent === (await rpc.hashAt(common))) break;
      common = Math.max(0, common - 32);
      parent = network.tip.hash;
    }
    if (common !== height || height !== published) await publish(common);
    if (common === latest.height) return { height, target: latest.height };
    const fs = await statfs(dir);
    if (fs.bavail * fs.bsize < 2 * 1024 ** 3) throw Error("Less than 2 GiB free for cache");
    const end = Math.min(latest.height, common + 32);
    for (let h = common + 1; h <= end; h++) {
      const input = await rpcInput(batch, h, latest, network);
      if (input.header.parentHash !== parent) throw Error("Chain changed during cache fill");
      const c = await chunk(batch, input.hash, h, 0);
      await atomic(file(h), record(h, input, c));
      parent = input.hash;
      if (delay) await sleep(delay);
    }
    if (parent !== (await rpc.hashAt(end)) || (end === latest.height && parent !== latest.hash))
      throw Error("Chain changed before cache publication");
    await publish(end);
    return { height, target: latest.height };
  }
  async function page(kind, start, count) {
    const generation = epoch;
    const last = Math.min(published, start + count - 1);
    if (last < start) return null;
    const prefix = Buffer.alloc(12);
    prefix.write(MAGIC[kind]);
    prefix.writeUInt32LE(start, 4);
    const parts = [prefix];
    let bytes = prefix.length;
    for (let h = start; h <= last; h++) {
      const row = await read(h);
      const part = kind === "headers" ? row.subarray(0, HEADER_BYTES) : row.subarray(HEADER_BYTES);
      if (bytes + part.length > MAX_PAGE_BYTES) break;
      // Copy to avoid retaining a large action backing a small header.
      parts.push(Buffer.from(part));
      bytes += part.length;
    }
    if (generation !== epoch) return null;
    prefix.writeUInt32LE(parts.length - 1, 8);
    return Buffer.concat(parts, bytes);
  }
  return {
    refresh,
    page,
    get height() {
      return published;
    },
  };
}

const route = new RegExp("^" + PREFIX + "(headers|actions)/([1-9][0-9]{0,9})/([1-9][0-9]{0,2})$");
export function rangeServer(cache) {
  let active = 0;
  const server = createServer({ requestTimeout: 10000, headersTimeout: 8000 }, async (req, res) => {
    const reject = (status) => {
      res.writeHead(status, { "Cache-Control": "no-store" });
      res.end();
    };
    const match = route.exec(req.url);
    if (
      !match ||
      req.method !== "GET" ||
      req.headers["transfer-encoding"] ||
      Number(req.headers["content-length"] || 0) !== 0
    )
      return reject(404);
    const origin = req.headers.origin;
    if (origin !== undefined) {
      if (!/^chrome-extension:\/\/[a-p]{32}$/.test(origin)) return reject(403);
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
    }
    const start = Number(match[2]),
      count = Number(match[3]);
    if (count > PAGE || start + count - 1 > 0xffffffff) return reject(400);
    if (active >= 8) return reject(503);
    active++;
    res.once("close", () => active--);
    try {
      const page = await cache.page(match[1], start, count);
      if (!page) return reject(404);
      res.setHeader("Content-Length", page.length);
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "cross-origin",
      });
      res.end(page);
    } catch {
      return reject(503);
    }
  });
  server.maxConnections = 32;
  server.setTimeout(20000, (s) => s.destroy());
  return server;
}
async function main() {
  const port = Number(process.env.RPC_PORT || 9944);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error("Invalid local node port");
  const cache = await openCache(
    process.env.STATE_DIRECTORY || "./wallet-cache",
    rpcClient("http://127.0.0.1:" + port + "/"),
  );
  const server = rangeServer(cache);
  server.listen(19945, "127.0.0.1");
  for (;;) {
    try {
      const previous = cache.height;
      const { height, target } = await cache.refresh();
      if (previous !== height) console.log("Published wallet blocks through", height, "of", target);
      await sleep(height === target ? 10000 : 250);
    } catch (e) {
      console.warn("Wallet cache refresh paused", e.message);
      await sleep(e.code === 429 || e.code === -32075 ? 61000 : 15000);
    }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
