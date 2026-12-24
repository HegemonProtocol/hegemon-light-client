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
  await page.click("#change-network");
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
  // A restore lands on Home. Nothing has contacted a node yet.
  await page.locator("#scan").waitFor();
  assert.equal(await page.evaluate(() => document.body.dataset.tab), "home");
  assert.equal(await page.locator("#thin-fields").count(), 0);
  assert.equal(await page.textContent("#wallet-url"), TESTNET_RPC);
  await page.click("#change-node");
  await page.fill("#node-url", rpc.url);
  await page.click("#add-node button");
  assert.equal(await page.textContent("#wallet-url"), rpc.url);
  const state = () => page.getAttribute("#wallet-balance", "data-state");
  const tabs = () =>
    page.evaluate(() => [...document.querySelectorAll(".tab")].map((tab) => tab.disabled));
  // One click checks the balance: Check balance before the first scan, Refresh after one,
  // Try again after a failed refresh. The tabs wait while it runs.
  let seenLoading = 0;
  async function scan() {
    const button = page.locator("#scan:visible, #refresh:visible, #retry:visible").first();
    await button.click();
    // A cached scan can finish between Playwright calls. Read the state and
    // the controls together so that a completed scan cannot look unlocked early.
    const locked = await page.evaluate(() => {
      if (document.querySelector("#wallet-balance").dataset.state !== "loading") return null;
      return (
        document.querySelector("#settings").disabled &&
        document.querySelector("#wallet-picker").disabled &&
        [...document.querySelectorAll(".tab")].every((el) => el.disabled)
      );
    });
    if (locked !== null) {
      seenLoading++;
      assert(locked, "navigation enabled during a manual scan");
    }
    await page.waitForFunction(
      () => ["ready", "error"].includes(document.querySelector("#wallet-balance").dataset.state),
      undefined,
      { timeout: 60000 },
    );
    assert(
      (await tabs()).every((disabled) => !disabled),
      "tabs disabled after a scan",
    );
  }
  const error = () => page.textContent("#home-error-text");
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
  assert.match(await error(), /Wrong network/);
  assert(await page.isVisible("#home-error"));
  assert(await page.isHidden("#retry")); // no balance yet: Check balance tries again
  assert.equal(await page.evaluate(() => document.activeElement?.id), "scan");
  header0.chainId = TESTNET.chainId;
  compact[4] ^= 1;
  await scan();
  assert.match(await error(), /inconsistent Compact/);
  compact[4] ^= 1;
  await scan();
  assert(await page.isVisible("#balance"), await error());
  assert.equal(await page.textContent("#at-block"), "Updated at block 1");
  assert(await page.isHidden("#home-error"));
  assert.equal(await page.textContent("#available"), "0.00000000");
  assert.equal(await page.textContent("#balance-unit"), "Test HGN");
  assert.equal(
    await page.textContent("#node-trust"),
    "Scanned on this device. " +
      new URL(rpc.url).host +
      " can omit notes or spends and misreport your balance.",
  );
  assert.equal(pages, 2);
  await page.reload();
  await page.fill("#password", pass);
  await page.click("#submit");
  // After one scan, unlocking refreshes by itself and the tabs stay usable.
  await page.waitForFunction(() => document.querySelector("#wallet-balance").dataset.state === "ready");
  assert((await tabs()).every((disabled) => !disabled));
  assert.equal(pages, 2);
  // Rescan from genesis is in Settings once a scan exists for this node.
  await page.click("#settings");
  assert(await page.isVisible("#rescan"));
  await page.locator("#node-list button").filter({ hasText: "Default node" }).click();
  assert.equal(await state(), "idle");
  assert(await page.isHidden("#send"));
  assert(await page.isVisible("#scan"));
  assert.equal(await page.textContent("#wallet-url"), TESTNET_RPC);
  await page.click("#change-node");
  assert(await page.isHidden("#rescan")); // no scan saved for the default node
  await page.locator("#node-list button").filter({ hasText: rpc.url }).click();
  await scan();
  assert(await page.isVisible("#balance"));
  assert.equal(await page.textContent("#at-block"), "Updated at block 1");
  // Zero details stay out: no available notes, nothing immature, reserved or pending.
  assert(await page.isHidden("#details"));
  assert.equal(
    await page.textContent("#activity-empty-text"),
    "No activity yet. Share your address to receive Test HGN.",
  );
  assert(await page.isHidden("#activity-list"));
  await page.click("#empty-receive");
  await page.waitForFunction(() => document.body.dataset.tab === "receive");
  await page.locator('.tab[data-tab="home"]:visible').click();
  // One click refreshes.
  const before = rpc.calls.length;
  await scan();
  assert.equal(await state(), "ready");
  assert(rpc.calls.length > before);
  // A failed refresh explains itself plainly and keeps the last balance, marked as last known.
  const lastKnown = async () => {
    assert.equal(await state(), "error");
    assert.equal(await page.textContent("#at-block"), "Last known · block 1");
    assert.equal(await page.textContent("#available"), "0.00000000");
    assert.equal(await page.textContent("#balance-unit"), "Test HGN");
    assert(await page.locator("#balance").evaluate((el) => el.classList.contains("stale")));
    assert.match(await error(), /Last known balance: 0\.00000000 Test HGN at block 1\.$/);
    assert(await page.isHidden("#refresh"));
    assert(await page.isVisible("#retry"));
    assert.equal(await page.evaluate(() => document.activeElement?.id), "retry");
  };
  offline = true;
  await scan();
  assert.match(await error(), /^Could not reach the node\. Check your internet connection/);
  assert.doesNotMatch(await error(), /fetch|HTTP/i);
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
  assert.match(await error(), /already running in another tab/);
  await lastKnown();
  await other.evaluate(() => window.releaseSync());
  await other.close();
  await scan();
  assert(await page.isVisible("#balance"));
  assert.equal(await page.textContent("#at-block"), "Updated at block 1");
  assert(await page.isHidden("#home-error"));
  assert(seenLoading > 0, "no manual scan was seen running");
  assert.deepEqual(blocked, []);
  assert(!rpc.calls.some((q) => q.method === "hegemon_submitAction"));
  console.log(
    "Compact testnet scans reject invalid pages, ignore retired preferences and reuse the cache.",
  );
} finally {
  await context?.close();
  await rpc.close();
}
