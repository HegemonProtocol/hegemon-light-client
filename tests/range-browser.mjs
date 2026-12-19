// With no arguments this is a two-block integrity test. With a capture,
// compare transports or verification modes in fresh profiles over loopback.
import { chromium } from "playwright-core";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { resolve, join } from "node:path";
import assert from "node:assert/strict";
import { json, replayRpc, serve } from "./node.mjs";
import { openCache, rangeServer } from "../ops/public-rpc/ranges.mjs";

const [, , capture, delay = "0", comparison = "transport"] = process.argv;
assert(["modes", "transport"].includes(comparison));
const latency = Number(delay);
assert(Number.isInteger(latency) && latency >= 0 && latency <= 1000);
const genesis = json("genesis");
const rows = [
  genesis,
  ...(capture ? JSON.parse(await readFile(capture, "utf8")) : json("wallet-blocks")),
];
assert(rows.length > 1 && rows.length <= 2049);
for (const r of rows) r.latest.state_root = genesis.latest.state_root;
const { config, parameters } = json("wallet-identity");
const pass = "disposable test passphrase";
const extension = resolve("dist/chromium");
await mkdir("test-results", { recursive: true });
const root = await mkdtemp(resolve("test-results/range-"));
const cache = await openCache(join(root, "cache"), replayRpc(rows), { delay: 0 });
const extra = {
  rpc_methods: { methods: ["chain_getBlockActionsChunk"] },
  hegemon_nodeConfig: config,
  hegemon_privateSpendParameters: parameters,
};

async function measure(mode, verification = "enhanced") {
  const paths = [];
  let corrupt = !capture && mode === "binary";
  const ranges = rangeServer({
    async page(kind, start, count) {
      paths.push([kind, start, count]);
      const data = await cache.page(kind, start, count);
      if (corrupt && kind === "actions") data[data.length - 1] ^= 1;
      return data;
    },
  });
  const rpc = await serve(rows, extra, { ranges: mode === "binary" ? ranges : null, latency });
  let context;
  try {
    context = await chromium.launchPersistentContext(join(root, mode + "-" + verification), {
      channel: "chromium",
      headless: true,
      ignoreDefaultArgs: ["--disable-extensions"],
      args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension],
    });
    await context.route(/^https?:/, (route) =>
      route.request().url().startsWith(rpc.url) ? route.continue() : route.abort(),
    );
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
    const page = await context.newPage();
    await page.goto(new URL("wallet.html", worker.url()).href);
    await page.click("#switch");
    await page.setInputFiles("#file", {
      name: "fixture.db",
      mimeType: "application/octet-stream",
      buffer: await readFile("tests/fixtures/wallet-v20.bin"),
    });
    await page.fill("#password", pass);
    await page.click("#submit");
    await page.click("#account");
    assert(await page.isChecked("#enhanced"));
    await page.check("#" + verification);
    async function scan() {
      await page.fill("#wallet-url", rpc.url);
      await page.fill("#scan-password", pass);
      const start = performance.now(),
        { requests, bytes } = rpc.metrics;
      await page.click("#scan");
      await page.waitForFunction(
        () =>
          !document.getElementById("inventory").hidden ||
          document.getElementById("feedback").classList.contains("error"),
        undefined,
        { timeout: 2400000 },
      );
      const elapsed = Math.round(performance.now() - start);
      if (corrupt) {
        assert(!(await page.isVisible("#inventory")));
        assert.match(await page.textContent("#feedback"), /body failed authentication/);
        return;
      }
      assert(await page.isVisible("#inventory"), await page.textContent("#feedback"));
      const block = await page.textContent("#at-block");
      assert(block.startsWith("Block " + (rows.length - 1) + " "));
      assert.equal(await page.textContent("#available"), "0.00000000");
      assert.equal(await page.isVisible("#verify-balance"), await page.isChecked("#standard"));
      return {
        elapsedMs: elapsed,
        requests: rpc.metrics.requests - requests,
        responseBytes: rpc.metrics.bytes - bytes,
        block,
      };
    }
    if (corrupt) {
      await scan();
      corrupt = false;
    }
    const first = await scan();
    const used = paths.length;
    await page.click("#again");
    const repeat = await scan();
    assert.equal(paths.length, used);
    if (mode === "binary") {
      assert(paths.some(([kind]) => kind === "headers"));
      assert(paths.some(([kind]) => kind === "actions"));
      if (!capture)
        assert.deepEqual(paths, [
          ["headers", 1, 2],
          ["actions", 1, 2],
          ["actions", 2, 1],
        ]);
      assert.equal(
        rpc.calls.filter((q) => q.method === "chain_getBlockActionsChunk").length,
        rows.reduce((n, r) => n + (r.chunk?.chunk_count > 1 ? r.chunk.chunk_count : 0), 0),
      );
    }
    console.log(JSON.stringify({ mode, verification, latency, first, repeat, pages: paths.length }));
    if (verification === "standard" && !capture) {
      assert(await page.isHidden("#send"));
      assert(await page.isDisabled("#send"));
      assert(await page.isHidden("#save-journal"));
      assert.match(await page.textContent("#balance-label"), /Standard/);
      // Resuming Standard did not provision a payment journal. Even deliberately
      // importing the cached ciphertext as a journal must fail authentication.
      const bytes = await page.evaluate(async () => {
        const { loadWallet, workingCopy, observerCopy } = await import("./wallet-store.js");
        const { backup } = await loadWallet();
        if (await workingCopy(backup)) throw Error("Standard wrote the payment journal");
        return [...(await observerCopy(backup, 0)).bytes];
      });
      await page.click("#verify-balance");
      assert(await page.isChecked("#enhanced"));
      await page.setInputFiles("#journal", {
        name: "observer.db",
        mimeType: "application/octet-stream",
        buffer: Buffer.from(bytes),
      });
      await page.fill("#scan-password", pass);
      await page.click("#scan");
      await page.waitForSelector("#feedback.error");
      assert.match(await page.textContent("#feedback"), /passphrase/);
      await page.setInputFiles("#journal", []);
      assert.equal((await scan()).block, first.block);
      assert.deepEqual(paths.slice(used), [["actions", 1, 2]]);
      assert(await page.isVisible("#save-journal"));
      assert.match(await page.textContent("#balance-label"), /Enhanced/);
      assert(
        await page.evaluate(async () => {
          const { loadWallet, observerCopy } = await import("./wallet-store.js");
          const { backup, revision } = await loadWallet();
          return revision > 0 && !(await observerCopy(backup, revision));
        }),
      );
    }
    assert(!rpc.calls.some((q) => q.method === "hegemon_submitAction"));
    return first;
  } finally {
    await context?.close();
    await rpc.close();
  }
}
try {
  const t = performance.now();
  while (cache.height < rows.length - 1) await cache.refresh();
  console.log(
    "Cached",
    cache.height,
    "blocks in",
    Math.round(performance.now() - t),
    "ms from local fixtures",
  );
  const fast = await measure("binary");
  if (!capture || comparison === "modes") {
    const standard = await measure("binary", "standard");
    assert.equal(fast.block, standard.block);
    if (capture) {
      assert.equal(fast.requests, standard.requests);
      assert.equal(fast.responseBytes, standard.responseBytes);
    }
    console.log("Enhanced / Standard cold time", (fast.elapsedMs / standard.elapsedMs).toFixed(2));
  } else {
    const single = await measure("json");
    assert.equal(fast.block, single.block);
    console.log("Cold speedup", (single.elapsedMs / fast.elapsedMs).toFixed(2));
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
