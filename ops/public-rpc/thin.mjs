// Separate opt-in service. Only public blocks go into the persistent process.
// A scan key lives in the request and native scan call, never in a log or file.
import { cacheOptions } from "./index-cache.mjs";
import { scanPool, ScanError } from "./scan-pool.mjs";
import { gateway } from "./gateway.mjs";
import { setTimeout as sleep } from "node:timers/promises";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { rpcClient } from "../../ops/lib/rpc.js";
import { openVerifier } from "../../ops/lib/verifier.js";
import { GENESIS, THIN_SCHEMA, THIN_PATH, scanFields } from "../lib/thin.js";
import { openScan, scanSize } from "../lib/scan-crypto.js";
import { scannerIdentity } from "./scan-keys.mjs";

import { startIndex, follower } from "./index.mjs";
export { follower };
export const indexProcess = (path, genesis) => startIndex(path, genesis, scanFields);

export function thinHandler(index, { keys, keyId }, healthy = () => true, genesis = GENESIS) {
  return async function handle(req, res) {
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    res.setHeader("Content-Type", "application/json");
    res.setHeader("X-Content-Type-Options", "nosniff");
    function reject(status) {
      res.writeHead(status);
      res.end("{}");
    }
    if (req.url !== THIN_PATH) return reject(404);
    if (req.headers.origin !== undefined && !/^chrome-extension:\/\/[a-p]{32}$/.test(req.headers.origin))
      return reject(403);
    if (!healthy() || index.busy || index.stopped) return reject(503);
    const meta = { supportsFromHeight: true, schema: THIN_SCHEMA, keyId, genesis, ...index.tip };
    if (req.method === "GET") return res.end(JSON.stringify(meta));
    if (
      req.method !== "POST" ||
      req.headers["content-type"] !== "application/octet-stream" ||
      req.headers["content-encoding"] ||
      req.headers["transfer-encoding"] ||
      req.headers["content-length"] !== String(scanSize)
    )
      return reject(400);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    res.once("close", cancel);
    const body = Buffer.alloc(scanSize);
    try {
      let offset = 0;
      for await (const part of req) {
        if (offset + part.length > body.length) throw Error();
        offset += part.copy(body, offset);
        part.fill(0);
      }
      if (offset !== scanSize) return reject(400);
      const { query, seal } = await openScan(keys, genesis, body);
      if (
        !["hash,height,key,recipient", "fromHeight,hash,height,key,recipient"].includes(
          Object.keys(query).sort().join(),
        )
      )
        return reject(400);
      if (query.height !== meta.height || query.hash !== meta.hash || !healthy()) return reject(409);
      const fields = scanFields(query);
      body.fill(0);
      const snapshot = await index.scan(fields, controller.signal);
      if (res.destroyed) return;
      const reply = await seal({ ...meta, fromHeight: fields.fromHeight ?? 0, snapshot });
      res.setHeader("Content-Type", "application/octet-stream");
      res.end(reply);
    } catch (err) {
      if (!res.destroyed) reject(err instanceof ScanError ? err.status : 400);
    } finally {
      body.fill(0);
      res.off("close", cancel);
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const upstream = process.env.THIN_NODE ?? "http://127.0.0.1:9944/";
  if (!/^http:\/\/127\.0\.0\.1:\d+\/$/.test(upstream)) throw Error("Use a loopback RPC");
  const verifier = await openVerifier(
    await readFile(
      process.env.THIN_VERIFIER ?? new URL("../../dist/scanner/verifier.wasm", import.meta.url),
    ),
  );
  const index = scanPool([indexProcess(process.env.THIN_INDEX), indexProcess(process.env.THIN_INDEX)]);
  const sync = await follower(
    index,
    rpcClient(upstream),
    verifier,
    GENESIS,
    cacheOptions(process.env.THIN_VERIFIER),
  );
  const server = gateway(upstream, thinHandler(index, await scannerIdentity(), sync.healthy));
  server.listen(Number(process.env.THIN_PORT ?? 8796), "127.0.0.1");
  while (!index.stopped) {
    try {
      await sync.refresh();
    } catch {
      console.error("Thin index unavailable. Rebuilding.");
    }
    await sleep(4000);
  }
  server.close();
  process.exitCode = 1;
}
