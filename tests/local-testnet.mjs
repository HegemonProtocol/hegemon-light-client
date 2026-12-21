// Replay public testnet block 1 and its real reward in an offline profile.
// Testnet follows its validating node. Pin the header and test body and network checks.
import { chromium } from "playwright-core";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import assert from "node:assert/strict";
import { TESTNET, exactInteger } from "../extension/rpc.js";
import { TESTNET_RPC } from "../extension/background-rpc.js";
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
    args: ["--mute-audio", "--disable-extensions-except=" + extension, "--load-extension=" + extension],
  });
  const blocked = [];
  let offline = false;
  await context.route(/^https?:/, (route) => {
    if (offline) return route.abort("internetdisconnected");
    if ([rpc.url, rpc.url + compactPath].includes(route.request().url())) return route.continue();
    blocked.push(route.request().url());
    return route.abort();
  });
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  const page = await context.newPage();
  const url = new URL("wallet.html", worker.url()).href;
  await page.goto(url);
  await page.click("#settings");
  await page.click('[data-network="testnet"]');
  await page.waitForFunction(() => document.querySelector("#network-name").textContent === "Testnet");
  // Preserve old metadata to exercise an actual pre-upgrade profile.
  await page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const request = indexedDB.open("hegemon-testnet-4a815cc3", 1);
        request.onupgradeneeded = () => request.result.createObjectStore("wallet");
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const tx = db.transaction("wallet", "readwrite");
          tx.objectStore("wallet").put("thin", "scanMode");
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onabort = () => {
            db.close();
            reject(tx.error);
          };
        };
      }),
  );
  await page.click("#switch");
  await page.fill("#wallet-name", "Local test");
  assert.equal(await page.inputValue("#wallet-name"), "Local test");
  await page.setInputFiles("#file", "tests/fixtures/wallet-v20.bin");
  const pass = "disposable test passphrase";
  await page.fill("#password", pass);
  await page.click("#submit");
  await page.click("#account");
  assert.equal(await page.locator("#thin-fields").count(), 0);
  assert.equal(await page.textContent("#wallet-url"), TESTNET_RPC);
  await page.click("#change-node");
  await page.fill("#node-url", rpc.url);
  await page.click("#add-node button");
  assert.equal(await page.textContent("#wallet-url"), rpc.url);
  async function scan() {
    await page.click("#scan");
    await page.waitForSelector("#inventory:visible, #feedback.error", { timeout: 60000 });
  }
  // Stale callers cannot access the retired scanner even on a permitted RPC.
  const errors = await page.evaluate(async (url) => {
    const { backgroundRequest } = await import("./background-rpc.js");
    return Promise.all(
      ["thinStatus", "thinScan"].map((op) =>
        backgroundRequest({ op, url, network: "testnet" }).catch((err) => err.message),
      ),
    );
  }, rpc.url);
  assert.deepEqual(errors, ["Unsupported RPC request", "Unsupported RPC request"]);
  header0.chainId = "0x" + "00".repeat(32);
  await scan();
  assert.match(await page.textContent("#feedback"), /Wrong network/);
  header0.chainId = TESTNET.chainId;
  compact[4] ^= 1;
  await scan();
  assert.match(await page.textContent("#feedback"), /inconsistent Compact/);
  compact[4] ^= 1;
  await scan();
  assert(await page.isVisible("#inventory"), await page.textContent("#feedback"));
  assert.match(await page.textContent("#at-block"), /^Block 1 /);
  assert.equal(pages, 2);
  await page.reload();
  await page.fill("#password", pass);
  await page.click("#submit");
  await page.locator('#wallet-balance[data-state="ready"]').waitFor();
  assert.equal(pages, 2);
  await page.click("#settings");
  await page.locator("#node-list button").filter({ hasText: "Default node" }).click();
  assert.equal(await page.getAttribute("#wallet-balance", "data-state"), "idle");
  assert(await page.isHidden("#send"));
  assert.equal(await page.textContent("#wallet-url"), TESTNET_RPC);
  await page.click("#change-node");
  await page.locator("#node-list button").filter({ hasText: rpc.url }).click();
  await scan();
  assert(await page.isVisible("#inventory"));
  assert.match(await page.textContent("#at-block"), /^Block 1 · 0 available notes /);
  // A failed refresh explains itself plainly and keeps the last balance, marked as last known.
  const lastKnown = async () => {
    await page.locator('#wallet-balance[data-state="error"]').waitFor();
    assert.equal(await page.textContent("#balance-caption"), "Last known · block 1");
    assert.equal(await page.textContent("#balance-amount"), "0.00000000 Test HGN");
    assert.match(
      await page.textContent("#feedback"),
      /Last known balance: 0\.00000000 Test HGN at block 1\.$/,
    );
    assert.equal(await page.evaluate(() => document.activeElement?.id), "scan");
  };
  offline = true;
  await page.click("#again");
  await scan();
  assert.match(
    await page.textContent("#feedback"),
    /^Could not reach the node\. Check your internet connection/,
  );
  assert.doesNotMatch(await page.textContent("#feedback"), /fetch|HTTP/i);
  await lastKnown();
  offline = false;
  // Another tab holding the scan lock does not erase the balance either.
  const other = await context.newPage();
  await other.goto(url);
  await other.evaluate(
    () =>
      new Promise((held) =>
        navigator.locks.request("sync", () => {
          held();
          return new Promise((resolve) => (window.releaseSync = resolve));
        }),
      ),
  );
  await page.bringToFront();
  await scan();
  assert.match(await page.textContent("#feedback"), /already running in another tab/);
  await lastKnown();
  await other.evaluate(() => window.releaseSync());
  await other.close();
  await scan();
  assert(await page.isVisible("#inventory"));
  assert.equal(await page.textContent("#balance-caption"), "Estimated available");
  assert.deepEqual(blocked, []);
  assert(!rpc.calls.some((q) => q.method === "hegemon_submitAction"));
  console.log(
    "Compact testnet scans reject invalid pages, ignore retired preferences and reuse the cache.",
  );
} finally {
  await context?.close();
  await rpc.close();
}
