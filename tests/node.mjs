import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { openVerifier } from "../ops/lib/verifier.js";

export const json = (file) => JSON.parse(readFileSync("tests/fixtures/" + file + ".json"));
export const load = (vectors = false) =>
  openVerifier(readFileSync((vectors ? "target/vectors" : "dist/scanner") + "/verifier.wasm"));

// Keep the captured release headers intact. Advertise just those two blocks
// so the tests can reproduce an entire public sync with no network access.
export function explorerReply(path, now = Date.now()) {
  const { status, blocks } = json("explorer");
  const tip = blocks.at(-1);
  if (path === "status")
    return {
      ...status,
      // Replay the original v0.12.0 headers behind the current explorer status API.
      node_release: "0.12.3",
      height: tip.height,
      hash: tip.hash,
      block_timestamp_ms: tip.timestamp_ms,
      updated_at: new Date(now).toISOString(),
    };
  const block = blocks.find((b) => path === "block/" + b.height + "?limit=1");
  if (!block) throw new Error("Unexpected explorer request " + path);
  return { block };
}

// Serve captured native RPC results, including the original SCALE bodies.
// Return batches in reverse order to exercise ID correlation.
export function replayRpc(rows) {
  return async (...queries) =>
    queries.map(([method, arg, index]) => {
      const byHash = rows.find((r) => r.latest.hash === arg);
      switch (method) {
        case "chain_getBlockHash":
          return rows[arg]?.latest.hash ?? null;
        case "chain_getHeader":
          return byHash?.header ?? null;
        case "hegemon_latestBlock":
          return rows.at(-1).latest;
        case "hegemon_blockReward":
          return byHash.reward;
        case "hegemon_blockTimestamps":
          return rows[arg].timestamp;
        case "chain_getBlockActionsChunk":
          return index === 0 ? byHash.chunk : (byHash.remaining?.[index - 1] ?? null);
        default:
          throw new Error("Unexpected method " + method);
      }
    });
}

export async function serve(rows, extra = {}, { ranges, wallet, latency = 0 } = {}) {
  const calls = [];
  const metrics = { requests: 0, bytes: 0 };
  const rpc = replayRpc(rows);
  const server = createServer(async (request, response) => {
    try {
      if (latency) await new Promise((resolve) => setTimeout(resolve, latency));
      metrics.requests++;
      if (wallet && request.url.startsWith("/wallet-sync/v1/")) {
        const finish = response.end.bind(response);
        response.end = (data, ...args) => {
          metrics.bytes += data ? Buffer.byteLength(data) : 0;
          return finish(data, ...args);
        };
        return wallet(request, response);
      }
      if (request.method === "GET" && ranges) {
        response.on(
          "finish",
          () => (metrics.bytes += Number(response.getHeader("content-length") ?? 0)),
        );
        ranges.emit("request", request, response);
        return;
      }
      let data = "";
      for await (const part of request) data += part;
      const requests = JSON.parse(data);
      async function reply(q) {
        calls.push(q);
        return {
          jsonrpc: "2.0",
          id: q.id,
          result: Object.hasOwn(extra, q.method)
            ? extra[q.method]
            : (await rpc([q.method, ...q.params]))[0],
        };
      }
      const result = Array.isArray(requests)
        ? (await Promise.all(requests.map(reply))).reverse()
        : await reply(requests);
      response.writeHead(200, { "Content-Type": "application/json" });
      const encoded = JSON.stringify(result);
      metrics.bytes += Buffer.byteLength(encoded);
      response.end(encoded);
    } catch {
      response.writeHead(400);
      response.end("unexpected RPC");
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: "http://127.0.0.1:" + server.address().port + "/",
    calls,
    metrics,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}
