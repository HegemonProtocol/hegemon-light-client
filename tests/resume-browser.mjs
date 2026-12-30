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
    await page.click("#account");
  };
  await page.goto(new URL("wallet.html", worker.url()).href);
  await page.click("#switch");
  await page.setInputFiles("#file", "tests/fixtures/wallet-v20.bin");
  await unlock();
  await page.click("#change-node");
  await page.fill("#node-url", rpc.url);
  await page.click("#add-node button");
  await page.click("#scan");
  await page.locator("#feedback.error").waitFor({ timeout: 60000 });
  assert.match(await page.innerText("#feedback"), /Progress saved through block 256/);
  assert.deepEqual(paths.splice(0), ["1/256", "257/8", "257/4", "257/2", "257/1"]);
  assert(await page.isHidden("#inventory"));
  assert.equal(await page.getAttribute("#wallet-balance", "data-state"), "error");
  // A completely new unlock must authenticate the partial cursor and check
  // the last saved block with the RPC before asking for the missing suffix.
  fault = null;
  await page.reload();
  await unlock();
  const from = rpc.calls.length;
  await page.click("#scan");
  await page.locator("#inventory").waitFor();
  assert(rpc.calls.slice(from).some((q) => q.method === "chain_getBlockHash" && q.params[0] === 256));
  assert.deepEqual(paths.splice(0), ["257/8"]);
  assert.match(await page.innerText("#at-block"), /^Block 264 /);
  assert.equal(await page.innerText("#available"), "4.00000000");
  await page.click("#again");
  await page.click("#scan");
  await page.locator("#inventory").waitFor();
  assert.deepEqual(paths, []);
  // A failed manual reset must leave its last complete page resumable.
  // A changed hash at that height must force a fresh scan instead.
  for (const fork of [false, true]) {
    fault = "truncate";
    await page.click("#again");
    await page.check("#compact-reset");
    await page.click("#scan");
    await page.locator("#feedback.error").waitFor();
    assert.match(await page.innerText("#feedback"), /inconsistent Compact/);
    assert.deepEqual(paths.splice(0), ["1/256", "257/8"]);
    assert(!(await page.isChecked("#compact-reset")));
    fault = null;
    if (fork) rows[256].latest.hash = "0x" + "ef".repeat(32);
    await page.click("#scan");
    await page.locator("#inventory").waitFor();
    assert.deepEqual(paths.splice(0), fork ? ["1/256", "257/8"] : ["257/8"]);
    assert.equal(await page.innerText("#available"), "4.00000000");
  }
  // Upgrade an encrypted 0.14.2 reservation with no recorded reference.
  // Only explicit dangerous confirmation can release it, even on the first check.
  await page.evaluate(async (ledger) => {
    const { loadWallet, saveReservations } = await import("./wallet-store.js");
    const { backup } = await loadWallet("mainnet");
    await saveReservations(backup, "mainnet", 1, 0, ledger);
  }, json("pending-v0142").ledger);
  const dialog = (state) => page.locator('#pending-dialog[open][data-state="' + state + '"]').waitFor();
  const check = async (state) => {
    await page.click("#settings");
    await page.click("#release-pending");
    await dialog(state);
  };
  await page.setViewportSize({ width: 320, height: 568 });
  const fits = () =>
    page
      .locator("#pending-dialog")
      .evaluate((d) => d.scrollWidth <= d.clientWidth && d.offsetWidth <= innerWidth);
  await check("unknown");
  assert(await fits());
  assert.match(await page.innerText("#pending-title"), /Expiry unknown/);
  assert.match(await page.innerText("#pending-detail"), /pay twice/);
  assert.equal(await page.getAttribute("#pending-art", "src"), "pending-skull.svg");
  assert.equal(await page.innerText("#pending-action"), "Dangerously release pending inputs");
  assert(await page.isEnabled("#pending-action"));
  assert.equal(await page.innerText("#reserved"), "4.00000000");
  await page.click("#pending-dismiss");
  await page.reload();
  await unlock();
  await page.locator('#wallet-balance[data-state="ready"]').waitFor();
  await check("unknown");
  assert.equal(await page.innerText("#reserved"), "4.00000000");
  assert(await page.isEnabled("#pending-action"));
  // A stale response on the confirmation scan must leave the inputs held.
  rows.at(-1).latest.timestamp = Date.now() - 7200000;
  await page.click("#pending-action");
  await dialog("error");
  assert(await page.isDisabled("#pending-action"));
  rows.at(-1).latest.timestamp = Date.now();
  await page.click("#pending-refresh");
  await dialog("unknown");
  await page.click("#pending-dismiss");
  assert.equal(await page.innerText("#reserved"), "4.00000000");
  await check("unknown");
  await page.click("#pending-action");
  await dialog("done");
  assert.match(await page.innerText("#pending-detail"), /could still go through/);
  await page.click("#pending-dismiss");
  assert.equal(await page.innerText("#reserved"), "0.00000000");
  assert.equal(await page.innerText("#available"), "4.00000000");
  await check("empty");
  await page.click("#pending-dismiss");
  assert(await page.isDisabled("#send")); // read-only fixture
  // A rollback below the confirmed override restores the hold.
  rows.pop();
  await check("unknown");
  assert.equal(await page.innerText("#reserved"), "4.00000000");
  assert(await page.isEnabled("#pending-action"));
  console.log("Confirmed an immediate legacy override and restored the hold on rollback.");
  assert(!rpc.calls.some((q) => q.method === "hegemon_submitAction"));
  console.log("Resumed at 257 with the 4 HGN reward, rejected truncation and restarted on a fork.");
} finally {
  await context?.close();
  await rpc.close();
}
