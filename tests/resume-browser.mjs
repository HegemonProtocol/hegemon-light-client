// Real worker, WASM and IndexedDB. The only reward is in the first batch.
// The second batch alone cannot reconstruct the correct balance.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { chromium } from "playwright-core";
import { json, serve } from "./node.mjs";

const rows = [json("genesis")];
for (let height = 1; height <= 264; height++) {
  const hash = "0x" + height.toString(16).padStart(64, "0");
  rows.push({ latest: { ...rows[0].latest, hash, height, timestamp: Date.now() } });
}
const captured = readFileSync("tests/fixtures/compact-reward.bin");
function pageBytes(start, count) {
  const header = Buffer.from(captured.subarray(0, 76));
  header.write(rows[start - 1].latest.hash.slice(2), 36, 32, "hex");
  header.writeUInt32LE(start, 68);
  header.writeUInt32LE(count, 72);
  const blocks = start === 1 ? [captured.subarray(76)] : [];
  for (let h = Math.max(start, 2); h < start + count; h++) {
    const block = Buffer.alloc(34); // hash, zero rewards, zero transfers
    block.write(rows[h].latest.hash.slice(2), 0, 32, "hex");
    blocks.push(block);
  }
  return Buffer.concat([header, ...blocks]);
}

const paths = [];
let fault = "stall";
const { config, parameters } = json("wallet-identity");
const rpc = await serve(
  rows,
  {
    rpc_methods: { methods: [] },
    hegemon_nodeConfig: config,
    hegemon_privateSpendParameters: parameters,
  },
  {
    wallet(req, res) {
      const [, start, count] = /^\/wallet-sync\/v1\/compact\/(\d+)\/(\d+)$/.exec(req.url);
      paths.push(start + "/" + count);
      const bytes = pageBytes(Number(start), Number(count));
      if (fault === "stall" && start === "257") {
        if (count !== "8") {
          res.writeHead(200, { "Content-Type": "application/octet-stream" });
          res.write(bytes.subarray(0, 80));
        }
        return; // Stall once before headers, then partway through the body.
      }
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(fault === "truncate" && start === "257" ? bytes.subarray(0, -1) : bytes);
    },
  },
);
const extension = resolve("dist/chromium");
let context;
try {
  context = await chromium.launchPersistentContext("", {
    channel: "chromium",
    headless: true,
    ignoreDefaultArgs: ["--disable-extensions"],
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension],
  });
  await context.route(/^https?:/, (route) =>
    route.request().url().startsWith(rpc.url) ? route.continue() : route.abort(),
  );
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  // Shorten only the range deadline. Keep actual fetch aborts and port messages.
  await worker.evaluate(() => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    AbortSignal.timeout = (ms) => timeout(ms === 20000 ? 500 : ms);
  });
  const page = await context.newPage();
  const unlock = async () => {
    await page.fill("#password", "disposable test passphrase");
    await page.click("#submit");
    await page.locator("#scan").waitFor();
  };
  async function scan(button, expected) {
    await page.click(button);
    await page.waitForFunction(
      () => ["ready", "error"].includes(document.querySelector("#wallet-balance").dataset.state),
      undefined,
      { timeout: 60000 },
    );
    assert.equal(
      await page.getAttribute("#wallet-balance", "data-state"),
      expected,
      await page.textContent("#home-error-text"),
    );
  }
  async function interruptedRescan() {
    fault = "truncate";
    await page.click("#settings");
    await scan("#rescan", "error");
    assert.match(await page.innerText("#home-error-text"), /inconsistent Compact/);
    assert.deepEqual(paths.splice(0), ["1/256", "257/8"]);
    fault = null;
  }
  async function verifyReward() {
    await page.locator("#available").waitFor();
    assert.equal(await page.innerText("#at-block"), "Updated at block 264");
    assert.equal(await page.innerText("#available"), "4.00000000");
  }
  await page.goto(new URL("wallet.html", worker.url()).href);
  await page.click("#switch");
  await page.setInputFiles("#file", "tests/fixtures/wallet-v20.bin");
  await unlock();
  await page.click("#change-node");
  await page.fill("#node-url", rpc.url);
  await page.click("#add-node button");
  await scan("#scan", "error");
  assert.match(await page.innerText("#home-error-text"), /Progress saved through block 256/);
  assert.deepEqual(paths.splice(0), ["1/256", "257/8", "257/4", "257/2", "257/1"]);
  assert(await page.isHidden("#balance"));
  // Even before the first successful scan, Settings must offer a fresh start.
  await page.click("#settings");
  assert(await page.isVisible("#rescan"));
  assert(await page.isEnabled("#rescan"));
  await page.click("#dismiss");
  fault = null;
  // A completely new unlock must authenticate the partial cursor and check
  // the last saved block with the RPC before asking for the missing suffix.
  await page.reload();
  await unlock();
  const from = rpc.calls.length;
  await scan("#scan", "ready");
  assert(rpc.calls.slice(from).some((q) => q.method === "chain_getBlockHash" && q.params[0] === 256));
  assert.deepEqual(paths.splice(0), ["257/8"]);
  await verifyReward();
  await scan("#refresh", "ready");
  assert.deepEqual(paths, []);
  // A failed manual reset must leave its last complete page resumable.
  // A changed hash at that height must force a fresh scan instead.
  for (const fork of [false, true]) {
    await interruptedRescan();
    assert(await page.isVisible("#balance.stale"));
    assert(await page.isDisabled("#send"));
    if (fork) rows[256].latest.hash = "0x" + "ef".repeat(32);
    await scan("#retry", "ready");
    assert.deepEqual(paths.splice(0), fork ? ["1/256", "257/8"] : ["257/8"]);
    await verifyReward();
  }
  assert(!rpc.calls.some((q) => q.method === "hegemon_submitAction"));
  console.log("Resumed at 257 with the 4 HGN reward, rejected truncation and restarted on a fork.");
} finally {
  await context?.close();
  await rpc.close();
}
