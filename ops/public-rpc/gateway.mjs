// The only upstream is the local public-submit listener. Never forward raw
// JSON, cookies, client headers, arbitrary methods or unbounded ranges.
import { createServer } from "node:http";
import { isIP } from "node:net";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { readJson, spendEnvelope, exactInteger } from "../../extension/rpc.js";

const submit = "hegemon_submitAction";
const empty = new Set([
  "rpc_methods",
  "hegemon_nodeConfig",
  "hegemon_privateSpendParameters",
  "hegemon_latestBlock",
]);
const methods = new Set([
  ...empty,
  "chain_getBlockHash",
  "chain_getHeader",
  "hegemon_blockReward",
  "hegemon_blockTimestamps",
  "chain_getBlockActionsChunk",
  submit,
]);
const height = (n) => Number.isSafeInteger(n) && n >= 0 && n <= 0xffffffff;
const hash = (h) => typeof h === "string" && /^0x[0-9a-f]{64}$/.test(h);
const endpoint = "http://127.0.0.1:9944/";
const maxBytes = 256 * 1024;

function allowed(q, batch) {
  if (
    !q ||
    q.jsonrpc !== "2.0" ||
    !Number.isSafeInteger(q.id) ||
    !Array.isArray(q.params) ||
    !methods.has(q.method) ||
    Object.keys(q).length !== 4
  )
    return false;
  const { params: p, method: m } = q;
  if (empty.has(m)) return p.length === 0;
  if (m === "chain_getBlockHash") return p.length === 1 && height(p[0]);
  if (m === "chain_getHeader" || m === "hegemon_blockReward") return p.length === 1 && hash(p[0]);
  if (m === "hegemon_blockTimestamps") return p.length === 2 && height(p[0]) && p[0] === p[1];
  if (m === "chain_getBlockActionsChunk")
    return !batch && p.length === 2 && hash(p[0]) && height(p[1]) && p[1] <= 64;
  if (m === submit) return !batch && p.length === 1 && isDeepStrictEqual(p[0], spendEnvelope(p[0]));
  return false;
}

function limits() {
  const clients = new Map();
  return (ip, count, sending) => {
    const now = Date.now();
    let row = clients.get(ip);
    if (!row || row.expires <= now) {
      if (clients.size >= 4096) {
        for (const [key, entry] of clients) if (entry.expires <= now) clients.delete(key);
        if (clients.size >= 4096) return false;
      }
      row = { expires: now + 60000, calls: 0, submissions: 0 };
      clients.set(ip, row);
    }
    row.calls += count;
    return row.calls <= 2400 && (!sending || ++row.submissions <= 3);
  };
}

// The TLS proxy must overwrite X-Real-IP with the TCP peer. The gateway
// has no public listener. The native node also enforces global admission.
export function gateway(upstream = endpoint, sidecar) {
  const admit = limits();
  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (req, res) => {
    const fail = (status) => {
      res.writeHead(status, { Connection: "close" });
      res.end();
    };
    // Only the standalone Thin process supplies a sidecar. Never relay a
    // scan POST (or any other non-root route) to the full node.
    if (sidecar && req.url !== "/") return sidecar(req, res);
    const origin = req.headers.origin;
    if (req.url !== "/" || !["POST", "OPTIONS"].includes(req.method)) return fail(404);
    if (origin !== undefined) {
      if (!/^chrome-extension:\/\/[a-p]{32}$/.test(origin)) return fail(403);
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Methods", "POST");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
      res.setHeader("Vary", "Origin");
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    const ip = req.headers["x-real-ip"] ?? req.socket.remoteAddress;
    if (!isIP(ip)) return fail(400);
    if (
      !/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers["content-type"] || "") ||
      req.headers["content-encoding"]
    )
      return fail(415);
    if (Number(req.headers["content-length"]) > maxBytes) return fail(413);
    let q, calls;
    try {
      let length = 0;
      const chunks = [];
      for await (const b of req) {
        length += b.length;
        if (length > maxBytes) {
          fail(413);
          return;
        }
        chunks.push(b);
      }
      q = JSON.parse(Buffer.concat(chunks).toString());
      const batch = Array.isArray(q);
      calls = batch ? q : [q];
      if (
        !calls.length ||
        calls.length > 3 ||
        !calls.every((item) => allowed(item, batch)) ||
        new Set(calls.map((item) => item.id)).size !== calls.length
      )
        return fail(400);
    } catch {
      return fail(400);
    }
    const sending = q.method === submit;
    if (!admit(ip, calls.length, sending)) return fail(429);
    try {
      const response = await fetch(upstream, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(q),
        redirect: "error",
        signal: AbortSignal.timeout(sending ? 110000 : 25000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return fail(response.status === 429 ? 429 : 502);
      }
      const result = await readJson(
        response,
        q.method === "chain_getBlockActionsChunk" ? 2 * 1024 * 1024 + 4096 : 65536,
        "RPC",
        // Forward the original u64 values as JSON numbers, even above 2^53.
        calls.some((c) => c.method === "hegemon_nodeConfig")
          ? (key, value, context) => {
              const exact = exactInteger(key, value, context);
              return exact === value ? value : JSON.rawJSON(exact);
            }
          : undefined,
      );
      for (const item of Array.isArray(result) ? result : [result]) {
        if (calls.find((c) => c.id === item.id)?.method === "rpc_methods" && item.result) {
          item.result.methods = item.result.methods.filter((m) => methods.has(m));
        }
      }
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(JSON.stringify(result));
    } catch {
      fail(502);
    }
  });
  server.maxConnections = 64;
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  gateway().listen(19944, "127.0.0.1");
