// Real Chromium, WASM, search index and HTTP transport. Only ever use the
// disposable repository wallet and a fresh loopback-only browser profile.
import { chromium } from "playwright-core";
import { execFileSync } from "node:child_process";
import { cp, mkdir, readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { resolve, join } from "node:path";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { json } from "./node.mjs";
import { compactHandler, compactIndex } from "../ops/public-rpc/compact.mjs";
import { defaultRPC } from "../extension/background-rpc.js";
import { TESTNET } from "../extension/rpc.js";
import { identityFor, newEngine, openRequest } from "./engine-fixture.mjs";

const pass = "disposable test passphrase";
const testnet = process.argv.includes("--testnet");
const network = testnet ? "testnet" : "mainnet";
const currency = testnet ? "Test HGN" : "HGN";
const identity = identityFor(network);
const { config, parameters } = identity;
const genesis = json("genesis");
if (testnet) {
  genesis.header = identity.header0;
  genesis.latest.hash = identity.gh;
  genesis.latest.timestamp = TESTNET.tip.timestampMs;
}
const GENESIS = genesis.latest.hash;
console.log("Offline Chromium payment on", network);
await mkdir("test-results", { recursive: true });
const root = await mkdtemp(resolve("test-results/compact-wallet-"));
const extension = join(root, "extension");
async function fixture() {
  execFileSync(
    "cargo",
    [
      "test",
      "--manifest-path",
      "wallet-reference/Cargo.toml",
      "--locked",
      "--release",
      "--lib",
      "tests::browser_fixture",
      "--",
      "--exact",
      "--ignored",
    ],
    { env: { ...process.env, HGN_TEST_DIR: root, HGN_TEST_NETWORK: network } },
  );
  return JSON.parse(await readFile(join(root, "inputs.json")));
}
const projection = compactIndex(
  testnet ? resolve("target/testnet/release/thin-index") : undefined,
  GENESIS,
);
const paths = [];
let damage = false;
const serveCompact = compactHandler({
  page(start, count) {
    const data = projection.page(start, count);
    if (damage) data[36] ^= 1;
    return data;
  },
});
const hashes = [GENESIS];
const append = async ({ header, data }) => {
  const body = Buffer.from(data.slice(2), "hex");
  await projection.append(header, body);
  hashes.push(header.hash);
};
async function reset() {
  await projection.reset();
  hashes.length = 1;
}
let context, server, payment, included;
let requests = 0;
const methods = {
  rpc_methods: { methods: ["chain_getBlockActionsChunk", "hegemon_submitAction"] },
  hegemon_nodeConfig: config,
  hegemon_privateSpendParameters: parameters,
};
try {
  const { blocks, recipient } = await fixture();
  for (const row of blocks.slice(0, 119)) await append(row);
  server = createServer(async (req, res) => {
    requests++;
    if (req.url.startsWith("/wallet-sync/v1/compact/")) {
      assert.equal(req.method, "GET");
      assert.match(req.url, /^\/wallet-sync\/v1\/compact\/\d+\/\d+$/);
      assert(!req.headers.cookie && !req.headers.authorization && !req.headers.referer);
      paths.push(req.url);
      return serveCompact(req, res);
    }
    try {
      assert.equal(req.url, "/");
      let raw = "";
      for await (const part of req) raw += part;
      assert(!raw.includes(pass) && !raw.includes("shca1") && !raw.includes('"key"'));
      async function respond(q) {
        let result = methods[q.method];
        if (q.method === "chain_getBlockHash")
          result =
            q.params[0] === projection.tip.height ? projection.tip.hash : (hashes[q.params[0]] ?? null);
        if (q.method === "chain_getHeader" && q.params[0] === GENESIS) result = genesis.header;
        if (q.method === "hegemon_latestBlock")
          result = {
            ...genesis.latest,
            ...projection.tip,
            timestamp: projection.tip.height ? Date.now() : genesis.latest.timestamp,
          };
        if (q.method === "hegemon_submitAction") {
          assert(!payment);
          await writeFile(
            join(root, "public-carrier.bin"),
            Buffer.from(q.params[0].public_args, "base64"),
          );
          const native = await fixture(); // Full node library verifies the exact proof and change
          payment = native.receipt;
          included = native.blocks.at(-1);
          result = { success: true, tx_hash: payment };
        }
        assert(result, "Unexpected RPC " + q.method);
        return { jsonrpc: "2.0", id: q.id, result };
      }
      const q = JSON.parse(raw);
      const answer = Array.isArray(q) ? await Promise.all(q.map(respond)) : await respond(q);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(answer));
    } catch {
      res.writeHead(500);
      res.end();
    }
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port + "/";
  await cp(resolve("dist/chromium"), extension, { recursive: true });
  context = await chromium.launchPersistentContext(join(root, "profile"), {
    channel: "chromium",
    headless: true,
    ignoreDefaultArgs: ["--disable-extensions"],
    args: ["--mute-audio", "--disable-extensions-except=" + extension, "--load-extension=" + extension],
  });
  await context.route(/^https?:/, (r) =>
    url === r.request().url() ||
    r
      .request()
      .url()
      .startsWith(url + "wallet-sync/v1/compact/")
      ? r.continue()
      : r.abort(),
  );
  const service = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  const page = await context.newPage();
  await page.goto(new URL("wallet.html", service.url()).href);
  if (testnet) {
    await page.click("#change-network");
    await page.click('[data-network="testnet"]');
    await page.waitForFunction(() => document.querySelector("#network-name").textContent === "Testnet");
  }
  // The particle scene: #scene[data-art] names the form, #art[data-dots] counts what it drew.
  const art = async (name) => {
    await page.waitForFunction((name) => document.querySelector("#scene").dataset.art === name, name);
    if (name)
      await page.waitForFunction(() => Number(document.querySelector("#art").dataset.dots) > 150);
  };
  const state = () => page.getAttribute("#wallet-balance", "data-state");
  const tabs = () =>
    page.evaluate(() => [...document.querySelectorAll(".tab")].map((tab) => tab.disabled));
  const amount = () => page.innerText("#available");
  async function home(expected, value) {
    await page.waitForFunction(
      (expected) => document.querySelector("#wallet-balance").dataset.state === expected,
      expected,
      { timeout: 1800000 },
    );
    if (value !== undefined) assert.equal(await amount(), value);
  }
  async function tab(name) {
    await page.locator('.tab[data-tab="' + name + '"]:visible').click();
    await page.waitForFunction((name) => document.body.dataset.tab === name, name);
  }
  const checkCode = (address) =>
    createHash("sha256")
      .update(address)
      .digest("hex")
      .slice(0, 12)
      .toUpperCase()
      .replace(/(.{4})(?=.)/g, "$1 ");
  async function unlock() {
    await page.locator("#password").waitFor();
    assert(await page.isHidden("#wallet-balance"));
    assert.equal(await page.textContent("#available"), "");
    await page.fill("#password", pass);
    await page.click("#submit");
    await page.waitForFunction(() => document.body.dataset.screen === "wallet");
  }
  await art("mark");
  // Use ID 2 to exercise separation from the default wallet.
  await page.fill("#wallet-name", "Everyday");
  await page.fill("#password", pass + " for Everyday");
  await page.fill("#confirmation", pass + " for Everyday");
  await page.click("#submit");
  const saved = page.waitForEvent("download");
  await page.click("#download");
  await page.setInputFiles("#check-file", await (await saved).path());
  await page.click("#open-wallet");
  await page.locator("#scan").waitFor();
  await page.click("#wallet-picker");
  await page.click("#restore-wallet");
  await page.fill("#wallet-name", "Loopback");
  await page.setInputFiles("#file", {
    name: "backup.db",
    mimeType: "application/octet-stream",
    buffer: await readFile("tests/fixtures/wallet-v20-fresh.bin"),
  });
  await page.fill("#password", pass);
  await page.click("#submit");
  await page.locator("#current-wallet", { hasText: "Loopback" }).waitFor();
  // Home before the first balance check: one button and the node it will use.
  await home("idle");
  assert.equal(await page.innerText("#scan"), "Check balance");
  assert(await page.isHidden("#balance"));
  assert.equal(await page.textContent("#wallet-url"), defaultRPC(network));
  assert.equal(requests, 0);
  await page.click("#change-node");
  assert(await page.isHidden("#rescan")); // nothing to rescan before a first check
  await page.fill("#node-url", url);
  await page.click("#add-node button");
  assert.equal(await page.textContent("#wallet-url"), url);
  async function result() {
    await page.waitForFunction(
      () => ["ready", "error"].includes(document.querySelector("#wallet-balance").dataset.state),
      undefined,
      { timeout: 1800000 },
    );
    if ((await state()) === "error") throw Error(await page.innerText("#home-error-text"));
  }
  // One click checks or refreshes the balance. The tabs wait while it runs.
  async function compactScan() {
    // Observe the transition inside the tab, before even a cached scan can finish.
    await page.evaluate(() => {
      const signal = document.querySelector("#wallet-balance");
      const watcher = new MutationObserver(() => {
        if (signal.dataset.state !== "loading") return;
        watcher.disconnect();
        window.scanTabsDisabled = [...document.querySelectorAll(".tab")].every((tab) => tab.disabled);
      });
      window.scanTabsDisabled = false;
      watcher.observe(signal, { attributes: true, attributeFilter: ["data-state"] });
    });
    await page.locator("#scan:visible, #refresh:visible, #retry:visible").first().click();
    assert(await page.evaluate(() => window.scanTabsDisabled), "tabs enabled during a scan");
    await result();
    assert((await tabs()).every((disabled) => !disabled));
  }
  // Only compare fingerprints. Keep the encrypted records out of assertion output.
  async function checkpoint(tamper = false) {
    return page.evaluate(
      async ({ network, url, tamper }) => {
        const { loadWallet, compactCopy, loadPaymentState } = await import("./wallet-store.js");
        const { backup } = await loadWallet(network, 2);
        let cache = await compactCopy(backup, network, 2, url);
        if (!cache) throw Error("Missing encrypted checkpoint");
        if (tamper) {
          // Keep the base64 framing intact so authentication must catch the damage.
          const i = Math.floor(cache.length / 2);
          cache = cache.slice(0, i) + (cache[i] === "A" ? "B" : "A") + cache.slice(i + 1);
          await compactCopy(backup, network, 2, url, cache);
        }
        const { revision, ledger } = await loadPaymentState(backup, network, 2);
        async function fingerprint(value) {
          const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
          return btoa(String.fromCharCode(...new Uint8Array(hash)));
        }
        return {
          cursor: await fingerprint(cache),
          reservations: { revision, ledger: ledger && (await fingerprint(ledger)) },
        };
      },
      { network, url, tamper },
    );
  }

  async function recoverDamagedCheckpoint() {
    const before = await checkpoint();
    const damaged = await checkpoint(true);
    assert.notEqual(damaged.cursor, before.cursor);
    const from = paths.length;
    await compactScan();
    assert.deepEqual(paths.slice(from), ["/wallet-sync/v1/compact/1/" + projection.tip.height]);
    const repaired = await checkpoint();
    assert.notEqual(repaired.cursor, damaged.cursor);
    assert.deepEqual(repaired.reservations, before.reservations);
    await compactScan();
    assert.equal(paths.length, from + 1);
    assert.deepEqual(await checkpoint(), repaired);
  }
  damage = true;
  await assert.rejects(compactScan(), /inconsistent Compact/);
  damage = false;
  await compactScan();
  assert.match(await page.innerText("#immature"), /4.00000000.*121/);
  assert.equal(await amount(), "0.00000000");
  assert.equal(paths.at(-1), "/wallet-sync/v1/compact/1/119");
  const immature = await checkpoint();
  const beforeRepeat = paths.length;
  await compactScan();
  assert.equal(paths.length, beforeRepeat);
  assert.deepEqual(await checkpoint(), immature);
  for (const row of blocks.slice(119)) await append(row);
  await compactScan();
  assert.match(paths.at(-1), /compact\/120\//);
  assert.notEqual((await checkpoint()).cursor, immature.cursor);
  assert.equal(await amount(), "4.00000000");
  assert.equal(await page.innerText("#note-count"), "1 available note");
  assert.equal(await page.textContent("#balance-unit"), currency);
  assert(await page.isEnabled("#send"));
  await recoverDamagedCheckpoint();
  assert.equal(await amount(), "4.00000000");

  // Same height and public outputs, different canonical tip. Height alone
  // must never select the old checkpoint, even when the balance agrees.
  const original = await checkpoint();
  const beforeFork = paths.length;
  const last = blocks.at(-1);
  await reset();
  for (const row of blocks.slice(0, -1)) await append(row);
  await append({ ...last, header: { ...last.header, hash: "0x" + "ef".repeat(32) } });
  assert.notEqual(projection.tip.hash, last.header.hash);
  await compactScan();
  assert.deepEqual(paths.slice(beforeFork), ["/wallet-sync/v1/compact/1/" + blocks.length]);
  assert.notEqual((await checkpoint()).cursor, original.cursor);
  assert.equal(await amount(), "4.00000000");
  await reset();
  for (const row of blocks) await append(row);
  await compactScan();
  assert.equal(await amount(), "4.00000000");
  const beforeReset = paths.length;
  // Rescan from genesis lives in Settings.
  await page.click("#settings");
  await page.locator("#rescan:visible").click();
  await page.locator("#networks").waitFor({ state: "hidden" });
  await result();
  assert.deepEqual(paths.slice(beforeReset), ["/wallet-sync/v1/compact/1/" + blocks.length]);
  assert.equal(await amount(), "4.00000000");
  console.log("Compact rejected a bad parent, resumed, matured and rescanned without Thin.");
  const mature = await checkpoint();
  const beforeReload = paths.length;
  await page.click("#lock");
  await page.reload();
  await page.locator("#more-wallets").waitFor();
  await unlock();
  await home("ready", "4.00000000");
  assert.equal(paths.length, beforeReload);
  assert.deepEqual(await checkpoint(), mature);
  // The Send form: Max, fee advice and the total, before any review.
  await page.click("#send");
  await page.waitForFunction(() => document.body.dataset.tab === "send");
  assert.equal(await page.innerText("#compose-from"), "Loopback");
  assert.equal(await page.innerText("#from-avail"), "4.00000000 " + currency + " available");
  assert(await page.isVisible("#max"));
  await page.click("#max");
  assert.equal(
    await page.innerText("#feedback"),
    "Enter the fee first. Max is the balance minus the fee.",
  );
  assert.equal(await page.evaluate(() => document.activeElement.id), "fee");
  await page.fill("#fee", "0");
  assert.equal(await page.innerText("#fee-warning"), "Send with no fee? It may never be mined.");
  await page.fill("#fee", "0.00005");
  await page.click("#max");
  assert.equal(await page.inputValue("#amount"), "3.99995000");
  assert.equal(await page.innerText("#compose-total"), "4.00000000 " + currency);
  assert(await page.isHidden("#fee-warning"));
  await page.fill("#amount", "0.0004");
  assert.equal(await page.innerText("#fee-warning"), "This fee is more than 10% of the amount.");
  await page.fill("#amount", "");
  await page.fill("#fee", "");
  // Contacts: Settings checks the address checksum. Send saves a pasted address as a contact.
  await tab("home");
  await page.click("#settings");
  await page.fill("#contact-name", "Avery");
  await page.fill("#contact-address", recipient.slice(0, -1) + (recipient.endsWith("a") ? "q" : "a"));
  await page.click("#contact-form .primary");
  assert.match(await page.innerText("#contact-error"), /checksum/);
  await page.click("#dismiss");
  let reviews = 0;
  const review = async () => {
    await page.click("#send");
    if (!reviews++) {
      await page.fill("#destination", recipient);
      await page.click("#save-contact");
      assert.equal(await page.inputValue("#save-contact-address"), recipient);
      await page.fill("#save-contact-name", "Avery");
      await page.click("#save-contact-form .primary");
      await page.locator("#contacts").waitFor({ state: "hidden" });
      assert.equal(await page.innerText("#chosen-contact"), "Avery");
      assert(await page.isHidden("#save-contact"));
      await page.fill("#destination", "ave");
      await page.click("#matches .contact-row");
    } else {
      await page.fill("#destination", "VERY");
      await page.press("#destination", "ArrowDown");
      await page.press("#destination", "Enter");
    }
    assert.equal(await page.inputValue("#destination"), recipient);
    assert.equal(await page.innerText("#chosen-contact"), "Avery");
    if (reviews === 1) {
      // An error moves focus to its field. A submit stopped by the browser's own
      // validation removes the old error instead of showing both.
      await page.fill("#amount", "one");
      await page.fill("#fee", "0.00005");
      await page.click("#compose button.primary");
      assert.match(await page.innerText("#feedback"), /nonnegative HGN amount/);
      assert.equal(await page.evaluate(() => document.activeElement.id), "amount");
      await page.evaluate(() => (document.getElementById("fee").value = ""));
      await page.click("#compose button.primary");
      assert.equal(await page.innerText("#feedback"), "");
    }
    await page.fill("#amount", "1");
    await page.fill("#fee", "0.00005");
    await page.click("#compose button.primary");
    assert.equal(await page.innerText("#title"), testnet ? "Review test payment" : "Review payment");
    assert.equal(await page.innerText("#review-contact"), "Avery");
    assert.equal(await page.inputValue("#pay-to"), recipient);
    assert.equal(await page.innerText("#pay-from"), "Loopback");
    assert.equal(await page.innerText("#total"), "1.00005000 " + currency);
    assert.match(await page.innerText("#review"), /Sending cannot be undone\./);
    await page.locator("#review-code[data-code]").waitFor();
    assert.equal(await page.getAttribute("#review-code", "data-code"), checkCode(recipient));
  };
  // Refusing an incorrect passphrase must unwind the busy UI and the
  // navigation warning before disclosing a key or reserving any inputs.
  // It is checked on this device before any node call, and the draft stays.
  await review();
  await page.fill("#pay-password", pass + "!");
  assert.equal(await page.locator('#review input[type="checkbox"]').count(), 0);
  const before = requests;
  await page.click("#confirm-send");
  await page.locator("#pay-error:visible").waitFor();
  assert.equal(await page.innerText("#pay-error"), "Incorrect passphrase. Check it and try again.");
  assert.equal(await page.getAttribute("#pay-password", "aria-invalid"), "true");
  assert.equal(await page.evaluate(() => document.activeElement.id), "pay-password");
  assert.equal(requests, before);
  assert(await page.isVisible("#review"));
  assert(await page.isEnabled("#confirm-send"));
  assert.equal(await page.inputValue("#pay-to"), recipient);
  assert.equal(await page.innerText("#pay-amount"), "1.00000000 " + currency);
  assert.equal(await page.innerText("#pay-fee"), "0.00005000 " + currency);
  await home("ready", "4.00000000");
  assert(!payment);
  assert.equal(await page.getAttribute("#scene", "data-step"), null);
  await art("mark");
  assert(await page.isHidden("#journey"));
  assert(await page.isEnabled("#lock"));
  assert((await tabs()).every((disabled) => !disabled));
  assert(
    await page.evaluate(() => window.dispatchEvent(new Event("beforeunload", { cancelable: true }))),
  );
  await page.fill("#pay-password", "x");
  assert(await page.isHidden("#pay-error"));
  await page.click("#edit-payment");
  assert(await page.isVisible("#compose"));
  assert.equal(await page.inputValue("#amount"), "1");
  await tab("home");
  await compactScan();
  assert.equal(await amount(), "4.00000000");
  console.log("Failed payment cleared the animation and released the UI without sharing a key.");
  if (process.env.SCAN_ONLY) {
    console.log("Scan-only run complete.");
  } else {
    await review();
    await page.click("#confirm-send");
    await page.fill("#pay-password", pass);
    await page.evaluate(() => {
      window.paymentStages = [];
      const status = document.getElementById("stage-title");
      new MutationObserver(() =>
        window.paymentStages.push([status.textContent, document.getElementById("scene").dataset.step]),
      ).observe(status, {
        childList: true,
      });
    });
    const began = performance.now();
    await page.click("#confirm-send");
    await page.locator('#steps li:nth-child(2)[aria-current="step"]').waitFor();
    await home("ready", "4.00000000");
    assert(await page.isVisible("#journey"));
    assert(await page.isDisabled("#lock"));
    assert(await page.isDisabled("#wallet-picker"));
    assert(await page.isDisabled("#settings"));
    assert((await tabs()).every(Boolean), "tabs enabled during a payment");
    assert(await page.isHidden("#confirm-send"));
    // The steps sit beside the artwork while the proof runs.
    assert(await page.isVisible("#scene"));
    await art("proof");
    const initial = await page.getAttribute("#art", "data-frame");
    await page.waitForFunction(
      (frame) => document.querySelector("#art").dataset.frame !== frame,
      initial,
    );
    await page.waitForFunction(() => document.getElementById("elapsed").textContent !== "00:00");
    await page.screenshot({
      path: testnet ? "test-results/payment-testnet.png" : "test-results/payment.png",
      fullPage: true,
    });
    console.log("Local proving underway. The clock and the proof form are moving.");
    await page.locator("#receipt:visible, #home-error:visible").first().waitFor({ timeout: 1800000 });
    assert(await page.isVisible("#receipt"), await page.innerText("#home-error-text"));
    assert.deepEqual(await page.evaluate(() => window.paymentStages), [
      ["Checking your balance", "0"],
      ["Building your proof", "1"],
      ["Checking the reference", "2"],
      ["Submitting your payment", "3"],
    ]);
    assert(await page.isHidden("#journey"));
    assert(!(await page.isDisabled("#lock")));
    assert((await tabs()).every((disabled) => !disabled));
    assert.equal(await page.getAttribute("#scene", "data-step"), null);
    await art("mark");
    console.log(
      "Locally proved, independently verified and accepted on loopback in",
      Math.round(performance.now() - began),
      "ms",
    );
    // The receipt: what was sent, to whom, the fee and the change, waiting for a block.
    assert(payment);
    assert.equal(await page.innerText("#title"), "Payment submitted");
    assert.equal(await page.innerText("#receipt-amount"), "1.00000000 " + currency);
    assert.equal(await page.innerText("#receipt-fee"), "0.00005000 " + currency);
    assert.equal(await page.innerText("#receipt-change"), "2.99995000 " + currency);
    assert.equal(await page.innerText("#receipt-id"), payment);
    assert.match(await page.innerText("#receipt-to"), /^Avery/);
    await page.locator("#receipt-to [data-code]").waitFor();
    assert.equal(await page.getAttribute("#receipt-to [data-code]", "data-code"), checkCode(recipient));
    assert.equal(await page.textContent("#receipt .chip"), "Waiting for a block");
    await home("ready");
    assert.equal(await page.innerText("#reserved"), "4.00000000 reserved");
    // Done returns to Home, where the payment is the first activity row, pending.
    await page.click("#done");
    await page.waitForFunction(() => document.body.dataset.tab === "home");
    assert.equal(await amount(), "0.00000000");
    assert.equal(await page.innerText("#pending-count"), "1 payment pending");
    assert(await page.isDisabled("#send"));
    assert.match(await page.innerText("#hold"), /A payment is pending/);
    const row = page.locator("#activity-list .tx").first();
    assert.equal(await row.getAttribute("data-id"), payment);
    assert.equal(await row.getAttribute("data-status"), "pending");
    assert.equal(await row.locator(".tx-title").innerText(), "Sent to Avery");
    assert.equal(await row.locator(".tx-amt").innerText(), "−1.00000000");
    assert.equal(await row.locator(".chip").innerText(), "PENDING");
    assert(await row.locator(".tx-more").isHidden());
    await row.locator(".tx-head").click();
    assert.equal(await row.locator(".tx-head").getAttribute("aria-expanded"), "true");
    await row.locator(".tx-more dl").waitFor();
    const details = await row.locator(".tx-more").innerText();
    for (const line of [
      new RegExp("Fee\\s+0\\.00005000 " + currency),
      new RegExp("Change returning\\s+2\\.99995000 " + currency),
      /Status\s+Waiting for a block/,
      new RegExp("Transaction\\s+" + payment),
    ])
      assert.match(details, line);
    assert.equal(await row.locator("[data-code]").getAttribute("data-code"), checkCode(recipient));
    await page.click("#wallet-picker");
    await page.locator(".choose", { hasText: "Everyday" }).click();
    await page.locator("#current-wallet", { hasText: "Everyday" }).waitFor();
    assert.equal(await page.innerText("#current-wallet"), "Everyday");
    await page.click("#wallet-picker");
    await page.locator(".choose", { hasText: "Loopback" }).click();
    await page.locator("#current-wallet", { hasText: "Loopback" }).waitFor();
    // A wallet switch refreshes by itself. The payment is still pending.
    await home("ready", "0.00000000");
    assert.equal(await row.getAttribute("data-status"), "pending");
    // A fresh page (as after a restart) still holds the reservation, but only this tab knows
    // the amount and recipient: the fresh page shows the journal's count.
    const fresh = await context.newPage();
    await fresh.goto(page.url());
    await fresh.locator("#more-wallets").waitFor();
    assert.equal(await fresh.innerText("#current-wallet"), "Loopback");
    await fresh.fill("#password", pass);
    await fresh.click("#submit");
    await fresh.waitForFunction(
      () => document.querySelector("#wallet-balance").dataset.state === "ready",
      undefined,
      { timeout: 1800000 },
    );
    assert.equal(await fresh.innerText("#reserved"), "4.00000000 reserved");
    assert(await fresh.isDisabled("#send"));
    const journalRow = fresh.locator("#activity-list .tx").first();
    assert.equal(await journalRow.locator(".tx-title").innerText(), "1 payment pending");
    await journalRow.locator(".tx-head").click();
    await journalRow.locator(".tx-more dl").waitFor();
    assert.match(await journalRow.locator(".tx-more").innerText(), new RegExp(payment.slice(2)));
    await fresh.close();
    await page.bringToFront();
    // Inclusion: one Refresh releases the reservation and the row says so.
    await append(included);
    await compactScan();
    assert.equal(await amount(), "2.99995000");
    assert.equal(await page.innerText("#included-count"), "1 payment included");
    assert(await page.isHidden("#pending-count"));
    assert.equal(await row.getAttribute("data-status"), "included");
    assert.equal(await row.locator(".chip").innerText(), "INCLUDED");
    if ((await row.locator(".tx-head").getAttribute("aria-expanded")) !== "true")
      await row.locator(".tx-head").click(); // a wallet switch closed the row
    await row.locator(".tx-more dl").waitFor();
    const settled = await row.locator(".tx-more").innerText();
    assert.match(settled, new RegExp("Status\\s+Included by block " + projection.tip.height));
    assert.match(settled, new RegExp("Change returned\\s+2\\.99995000 " + currency));
    await reset();
    for (const row of blocks) await append(row);
    await compactScan();
    assert.match(paths.at(-1), /compact\/1\//);
    assert.equal(await page.innerText("#reserved"), "4.00000000 reserved");
    assert(await page.isDisabled("#send"));
    assert.equal(await row.getAttribute("data-status"), "pending");
    assert.equal(await row.getAttribute("data-id"), payment);
    assert(await page.isHidden("#included-count"));
    assert.equal(await page.innerText("#pending-count"), "1 payment pending");
    const reverted = await row.locator(".tx-more").textContent();
    assert.match(reverted, /Waiting for a block/);
    assert.doesNotMatch(reverted, /Included by block|Change returned/);
    await page.reload();
    await page.locator("#more-wallets").waitFor();
    assert.equal(await page.innerText("#current-wallet"), "Loopback");
    const journal = await page.evaluate(async (network) => {
      const { loadWallet, loadPaymentState } = await import("./wallet-store.js");
      const first = await loadWallet(network);
      const { backup } = await loadWallet(network, 2);
      const { revision, ledger } = await loadPaymentState(backup, network, 2);
      return { first: first.thinRevision, revision, ledger };
    }, network);
    assert(!journal.first);
    assert.equal(journal.revision, 2);
    assert(journal.ledger);
    const other = testnet ? "mainnet" : "testnet";
    const { run } = await newEngine();
    assert(run({ op: "hello", network: other, proving: false }).ok);
    const open = openRequest(other);
    assert.equal(run({ ...open, ledger: journal.ledger }).error, "storage");
    assert(run(open).ok);
    const reserved = await checkpoint();
    const beforeUnlock = paths.length;
    await unlock();
    await home("ready", "0.00000000");
    assert(await page.isDisabled("#send"));
    assert.equal(await page.innerText("#reserved"), "4.00000000 reserved");
    assert.equal(paths.length, beforeUnlock);
    assert.deepEqual(await checkpoint(), reserved);
    await recoverDamagedCheckpoint();
    assert.equal(await page.innerText("#reserved"), "4.00000000 reserved");
    assert(await page.isDisabled("#send"));
    const beforeInclusion = paths.length;
    await append(included);
    await compactScan();
    assert.equal(await amount(), "2.99995000");
    assert.deepEqual(paths.slice(beforeInclusion), ["/wallet-sync/v1/compact/122/1"]);
    assert.equal(await page.innerText("#included-count"), "1 payment included");
    const beforeReorg = paths.length;
    await reset();
    for (const row of blocks) await append(row);
    await compactScan();
    assert.deepEqual(paths.slice(beforeReorg), ["/wallet-sync/v1/compact/1/" + blocks.length]);
    assert.deepEqual((await checkpoint()).reservations, reserved.reservations);
    assert(await page.isDisabled("#send"));
    assert.equal(await page.innerText("#reserved"), "4.00000000 reserved");
    assert.equal(
      await page.locator("#activity-list .tx-title").first().innerText(),
      "1 payment pending",
    );
    console.log(
      "Payment reservations survived restart and reorg. The included payment returned change.",
    );
  }
} finally {
  await context?.close();
  server?.close();
  projection.stop();
  await rm(root, { recursive: true, force: true });
}
