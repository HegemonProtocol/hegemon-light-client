// Replay public testnet block 1 and its real reward in an offline profile.
// Testnet follows its validating node. Pin the header and test body and network checks.
import { chromium } from "playwright-core";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import assert from "node:assert/strict";
import { TESTNET, exactInteger } from "../extension/rpc.js";
import { TESTNET_RPC } from "../extension/background-rpc.js";
import { chooseMode } from "./mode.mjs";
import { json, serve } from "./node.mjs";

const { config, parameters, gh, h, header0, header, chunk } = json("testnet-first");
config.networkManifest = JSON.parse(readFileSync("wallet-browser/testnet.json", "utf8"), exactInteger);
assert.equal(gh, TESTNET.tip.hash);
const rows = [
  { latest: { hash: gh }, header: header0 },
  {
    latest: {
      height: 1,
      hash: h,
      timestamp: TESTNET.tip.timestampMs + 1,
      state_root: "0x" + "00".repeat(48),
    },
    header,
    chunk,
  },
];
const compactPath = "wallet-sync/v1/compact/1/1";
const compact = readFileSync("tests/fixtures/compact-testnet.bin");
let pages = 0;
const rpc = await serve(
  rows,
  {
    rpc_methods: { methods: ["chain_getBlockActionsChunk", "hegemon_submitAction"] },
    hegemon_nodeConfig: config,
    hegemon_privateSpendParameters: parameters,
  },
  {
    wallet(req, res) {
      assert.equal(req.method, "GET");
      assert.equal(req.url, "/" + compactPath);
      pages++;
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(compact);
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
  const blocked = [];
  await context.route(/^https?:/, (route) => {
    if ([rpc.url, rpc.url + compactPath].includes(route.request().url())) return route.continue();
    blocked.push(route.request().url());
    return route.abort();
  });
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  const page = await context.newPage();
  const url = new URL("wallet.html", worker.url()).href;
  await page.goto(url);
  await chooseMode(page, "enhanced", "#access-mode");
  await page.click("#settings");
  await page.click('[data-network="testnet"]');
  await page.waitForFunction(
    () =>
      document.querySelector("#network-name").textContent === "Testnet" &&
      document.querySelector("#compact").checked,
  );
  await page.click("#switch");
  await page.fill("#wallet-name", "Local test");
  await chooseMode(page, "standard", "#access-mode");
  assert.equal(await page.inputValue("#wallet-name"), "Local test");
  await page.setInputFiles("#file", "tests/fixtures/wallet-v20.bin");
  const pass = "disposable test passphrase";
  await page.fill("#password", pass);
  await page.click("#submit");
  await page.click("#account");
  assert(await page.isHidden("#thin-fields"));
  assert.equal(await page.inputValue("#wallet-url"), TESTNET_RPC);
  await page.fill("#wallet-url", rpc.url);
  async function scan() {
    await page.click("#scan");
    await page.waitForSelector("#inventory:visible, #feedback.error", { timeout: 60000 });
  }
  header.chainId = "0x" + "00".repeat(32);
  await scan();
  assert.match(await page.textContent("#feedback"), /Unexpected testnet header/);
  header.chainId = TESTNET.chainId;
  await scan();
  assert(await page.isVisible("#inventory"), await page.textContent("#feedback"));
  assert.match(await page.textContent("#at-block"), /^Block 1 /);
  assert(await page.isHidden("#send"));
  await chooseMode(page, "enhanced", "#verify-balance");
  await scan();
  assert(await page.isVisible("#inventory"), await page.textContent("#feedback"));
  assert.match(await page.textContent("#balance-label"), /Enhanced/);
  // Simulate an earlier Thin approval. Local sign-in must ignore it.
  await page.evaluate(async (url) => {
    const { loadWallet, scannerApprovals, scanMode } = await import("./wallet-store.js");
    const { thinDestination } = await import("./thin.js");
    const record = await loadWallet("testnet");
    await scannerApprovals("testnet", record, { destination: thinDestination(url), allow: true });
    if ((await scanMode("mainnet")) !== "enhanced") throw Error("Changed mainnet preference");
  }, TESTNET_RPC);
  await page.reload();
  await page.fill("#password", pass);
  await page.click("#submit");
  await page.locator('#wallet-balance[data-state="ready"]').waitFor();
  assert(await page.isChecked("#enhanced"));
  await page.click("#account");
  assert.match(await page.textContent("#balance-label"), /Enhanced/);
  // A stale tab cannot use its old approval through the background worker.
  const error = await page.evaluate(async (url) => {
    const { backgroundRequest } = await import("./background-rpc.js");
    const { thinDestination } = await import("./thin.js");
    return backgroundRequest({
      op: "thinStatus",
      network: "testnet",
      walletId: 1,
      url,
      consent: thinDestination(url),
    }).then(
      () => "",
      (err) => err.message,
    );
  }, TESTNET_RPC);
  assert.match(error, /No key was sent/);
  await chooseMode(page, "compact", "#choose-scanning");
  await page.fill("#wallet-url", rpc.url);
  compact[4] ^= 1;
  await scan();
  assert.match(await page.textContent("#feedback"), /inconsistent Compact/);
  compact[4] ^= 1;
  await scan();
  assert(await page.isVisible("#inventory"), await page.textContent("#feedback"));
  assert.match(await page.textContent("#balance-label"), /Compact/);
  assert.equal(pages, 2);
  await page.reload();
  await page.fill("#password", pass);
  await page.click("#submit");
  await page.locator('#wallet-balance[data-state="ready"]').waitFor();
  assert(await page.isChecked("#compact"));
  assert.equal(pages, 2);
  assert.deepEqual(blocked, []);
  assert(!rpc.calls.some((q) => q.method === "hegemon_submitAction"));
  console.log(
    "Compact, Standard and Enhanced testnet scans, network isolation and local sign-in with a prior grant passed.",
  );
} finally {
  await context?.close();
  await rpc.close();
}
