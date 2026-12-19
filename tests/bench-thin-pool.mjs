// Run on the scanner host, against staging on loopback only. Input is the
// public scan-fixtures example. No account registration or transaction calls.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
const rows = JSON.parse(readFileSync(0, "utf8"));
assert.equal(new Set(rows.map((r) => r.key)).size, 96);
const recent = process.argv[2] === "recent";
const port = process.argv[2] === "baseline" ? 8796 : 8797;
const url = "http://127.0.0.1:" + port + "/wallet-sync/v1/thin";
const now = () => performance.now();
const rpc = [];
async function head() {
  const start = now();
  const res = await fetch("http://127.0.0.1:9944/", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "hegemon_latestBlock", params: [] }),
    signal: AbortSignal.timeout(1500),
  });
  const { result } = await res.json();
  const ms = now() - start;
  assert(result?.height && ms < 500, "RPC probe unhealthy");
  rpc.push(ms);
  return result;
}
const stats = (xs) => {
  const a = xs.slice().sort((x, y) => x - y);
  return [0.5, 0.95, 1].map((q) => Math.round(a[Math.ceil(q * a.length) - 1] * 10) / 10);
};
async function burst(n) {
  const tip = await head();
  const pre = await Promise.all(
    rows.slice(0, n).map(async () => {
      const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
      return (await res.json()).hash === tip.hash;
    }),
  );
  if (!pre.every(Boolean)) return null;
  const start = now();
  let done = false;
  const monitor = (async () => {
    while (!done) {
      await sleep(200);
      await head();
    }
  })().catch(() => false);
  const result = await Promise.all(
    rows.slice(0, n).map(async (row) => {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...row,
          height: tip.height,
          hash: tip.hash,
          ...(recent ? { fromHeight: tip.height - 99 } : {}),
        }),
        signal: AbortSignal.timeout(20000),
      });
      const data = await res.json();
      if (!res.ok) return { status: res.status };
      const b = Buffer.from(data.snapshot, "base64");
      assert(
        b.subarray(0, 8).toString() === "HGTHIN01" &&
          b.readUInt32LE(8) === tip.height &&
          "0x" + b.subarray(12, 44).toString("hex") === tip.hash &&
          (data.fromHeight ?? 0) === (recent ? tip.height - 99 : 0) &&
          data.hash === tip.hash,
      );
      return { status: 200, ms: now() - start, bytes: b.length };
    }),
  );
  done = true;
  const elapsed = now() - start;
  assert.notEqual(await monitor, false, "RPC slowdown");
  const ok = result.filter((r) => r.status === 200);
  const codes = {};
  for (const r of result) codes[r.status] = (codes[r.status] ?? 0) + 1;
  console.log(
    JSON.stringify({
      n,
      height: tip.height,
      codes,
      ms: stats(ok.map((r) => r.ms)),
      elapsed: Math.round(elapsed),
      rps: +((1000 * ok.length) / elapsed).toFixed(2),
      bytes: ok[0]?.bytes,
    }),
  );
  if (codes[409] || codes[503]) return null;
  assert(ok.length && elapsed < 12000);
  return true;
}
await head();
await burst(1);
rpc.length = 0;
for (const n of port === 8796 ? [1, 1, 1] : [1, 2, 4, 8, 16, 32, 64, 66, 80, 64, 64]) {
  for (let i = 0; !(await burst(n)); i++) {
    assert(i < 4, "Tip or service unstable");
    await sleep(1300);
  }
  await sleep(350);
}
console.log("RPC probes", rpc.length, stats(rpc));
