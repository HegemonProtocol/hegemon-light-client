// Separate opt-in service. Only public blocks go into the persistent process.
// A scan key lives in the request and native scan call, never in a log or file.
import { scanPool, ScanError } from "./scan-pool.mjs";
import { spawn } from "node:child_process";
import { gateway } from "./gateway.mjs";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { rpcClient, chunk } from "../../ops/lib/rpc.js";
import { rpcInput, rpcSource } from "../../ops/lib/chain.js";
import { openVerifier } from "../../ops/lib/verifier.js";
import { GENESIS, THIN_SCHEMA, THIN_PATH, scanFields } from "../../extension/thin.js";
import { openScan, scanSize } from "../../extension/scan-crypto.js";
import { scannerIdentity } from "./scan-keys.mjs";

const binary = fileURLToPath(
  new URL("../../wallet-reference/target/release/thin-index", import.meta.url),
);
export function indexProcess(path = binary, genesis = GENESIS) {
  const child = spawn(path, [], { stdio: ["pipe", "pipe", "ignore"] });
  const lines = createInterface({ input: child.stdout });
  let pending,
    stopped = false,
    tip = { height: 0, hash: genesis };
  function stop() {
    stopped = true;
    pending?.reject(Error("Index stopped"));
    pending = undefined;
    child.kill();
  }
  child.once("error", stop);
  child.once("exit", stop);
  child.stdin.on("error", stop);
  lines.on("line", (line) => {
    const call = pending;
    pending = undefined;
    if (!call) return stop();
    if (!line.startsWith("ok")) call.reject(Error("Index rejected input"));
    else call.resolve(line.slice(2));
  });
  function run(command) {
    return new Promise((resolve, reject) => {
      if (stopped || pending) return reject(Error("Index unavailable"));
      pending = { resolve, reject };
      child.stdin.write(JSON.stringify(command) + "\n");
    });
  }
  return {
    get tip() {
      return tip;
    },
    get stopped() {
      return stopped;
    },
    get busy() {
      return Boolean(pending);
    },
    stop,
    async reset() {
      await run({ op: "reset" });
      tip = { height: 0, hash: genesis };
    },
    async append(header, bytes) {
      const { height, hash, parent, root, count, digest } = header;
      await run({
        op: "append",
        height,
        hash,
        parent,
        root,
        count,
        digest,
        body: bytes.toString("base64"),
      });
      tip = { height, hash };
    },
    scan: (input) => run({ op: "scan", ...scanFields(input) }),
  };
}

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

// Only the background follower can trigger chain RPC reads. Rebuild the
// in-memory public index after a fork. Stop serving until caught up.
export async function follower(index, batch, verifier, genesis = GENESIS) {
  const network = verifier.network;
  if (network.tip.hash !== genesis || index.tip.hash !== genesis)
    throw Error("Unexpected release identity");
  const source = rpcSource(batch);
  let parent = network.tip,
    refreshed = 0,
    changing = false,
    writing = false;
  return {
    healthy: () => !changing && Date.now() - refreshed < 30000,
    async refresh() {
      if (index.busy || writing) return false;
      writing = true;
      try {
        const latest = await source.identify(network);
        changing = parent.height !== latest.height || parent.hash !== latest.hash;
        if (
          parent.height > latest.height ||
          (parent.height && (await source.hashAt(parent.height)) !== parent.hash)
        ) {
          await index.reset();
          parent = network.tip;
        }
        while (parent.height < latest.height) {
          const height = parent.height + 1;
          const input = await rpcInput(batch, height, latest, network);
          const first = await chunk(batch, input.hash, height, 0);
          const next = verifier.step(parent, { ...input, txCount: first.tx_count });
          if (first.extrinsics_root !== next.actionRoot || first.parent_hash !== parent.hash)
            throw Error();
          const pieces = [Buffer.from(first.chunk.slice(2), "hex")];
          for (let i = 1; i < first.chunk_count; i++) {
            const part = await chunk(batch, input.hash, height, i);
            if (
              part.action_body_hash !== first.action_body_hash ||
              part.chunk_count !== first.chunk_count
            )
              throw Error();
            pieces.push(Buffer.from(part.chunk.slice(2), "hex"));
          }
          const bytes = Buffer.concat(pieces);
          if (bytes.length !== first.action_body_len) throw Error();
          await index.append(
            {
              height,
              hash: next.hash,
              parent: parent.hash,
              root: next.actionRoot,
              count: next.txCount,
              digest: first.action_body_hash,
            },
            bytes,
          );
          parent = next;
        }
        if (parent.hash !== latest.hash || (await source.hashAt(parent.height)) !== parent.hash)
          throw Error();
        refreshed = Date.now();
        return true;
      } catch {
        refreshed = 0;
        parent = network.tip;
        await index.reset();
        throw Error("Index refresh failed");
      } finally {
        changing = false;
        writing = false;
      }
    },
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
  const sync = await follower(index, rpcClient(upstream), verifier);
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
