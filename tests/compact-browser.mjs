// Real Chromium, WASM, search index and HTTP transport. Only ever use the
// disposable repository wallet and a fresh loopback-only browser profile.
import { chromium } from "playwright-core";
import { execFileSync } from "node:child_process";
import { cp, mkdir, readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { resolve, join } from "node:path";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { json } from "./node.mjs";
import { compactHandler, compactIndex } from "../ops/public-rpc/compact.mjs";
import { PUBLIC_RPC } from "../extension/background-rpc.js";

const pass = "disposable test passphrase";
const { config, parameters } = json("wallet-identity");
const genesis = json("genesis");
const GENESIS = genesis.latest.hash;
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
    { env: { ...process.env, HGN_TEST_DIR: root } },
  );
  return JSON.parse(await readFile(join(root, "inputs.json")));
}
const projection = compactIndex();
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
  // The particle scene: #scene[data-art] names the form, #art[data-dots] counts what it drew.
  const art = async (name) => {
    await page.waitForFunction((name) => document.querySelector("#scene").dataset.art === name, name);
    if (name)
      await page.waitForFunction(() => Number(document.querySelector("#art").dataset.dots) > 150);
  };
  async function header(state, value) {
    await page.locator('#wallet-balance[data-state="' + state + '"]').waitFor();
    assert.equal(await page.innerText("#balance-amount"), value);
  }
  async function unlock() {
    await page.locator("#password").waitFor();
    assert(await page.isHidden("#wallet-balance"));
    assert.equal(await page.textContent("#balance-amount"), "");
    await page.fill("#password", pass);
    await page.click("#submit");
    await page.locator("#account").waitFor();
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
  await page.locator("#account").waitFor();
  await page.click("#wallet-picker");
  await page.click("#restore-wallet");
  await page.fill("#wallet-name", "Loopback");
  await page.setInputFiles("#file", {
    name: "backup.db",
    mimeType: "application/octet-stream",
    buffer: await readFile("tests/fixtures/wallet-v20.bin"),
  });
  await page.fill("#password", pass);
  await page.click("#submit");
  await header("idle", "Scan balance");
  await page.click("#account");
  assert.equal(await page.textContent("#wallet-url"), PUBLIC_RPC);
  await page.click("#change-node");
  await page.fill("#node-url", url);
  await page.click("#add-node button");
  assert.equal(await page.textContent("#wallet-url"), url);
  async function result() {
    await page.waitForSelector("#inventory:visible, #feedback.error", { timeout: 1800000 });
    assert(await page.isVisible("#inventory"), await page.innerText("#feedback"));
  }
  async function compactScan() {
    await page.click("#scan");
    return result();
  }
  assert(await page.isHidden("#compact-options"));
  damage = true;
  await assert.rejects(compactScan(), /inconsistent Compact/);
  damage = false;
  await compactScan();
  assert.match(await page.innerText("#immature"), /4.00000000.*121/);
  assert.equal(await page.innerText("#available"), "0.00000000");
  assert.equal(paths.at(-1), "/wallet-sync/v1/compact/1/119");
  const beforeRepeat = paths.length;
  await page.click("#again");
  await compactScan();
  assert.equal(paths.length, beforeRepeat);
  for (const row of blocks.slice(119)) await append(row);
  await page.click("#again");
  await compactScan();
  assert.match(paths.at(-1), /compact\/120\//);
  assert.equal(await page.innerText("#available"), "4.00000000");
  assert.match(await page.innerText("#at-block"), /· 1 available note ·/);
  assert(await page.isEnabled("#send"));
  await page.click("#again");
  assert(await page.isVisible("#compact-options"));
  await page.check("#compact-reset");
  await compactScan();
  assert.match(paths.at(-1), /compact\/1\//);
  console.log("Compact rejected a bad parent, resumed, matured and rescanned without Thin.");
  await page.click("#lock");
  await unlock();
  await header("ready", "4.00000000 HGN");
  await page.click("#account");
  await result();
  let reviews = 0;
  const review = async () => {
    await page.click("#send");
    if (!reviews++) {
      await page.fill("#destination", recipient);
      await page.click("#manage-contacts");
      assert.equal(await page.inputValue("#contact-address"), recipient);
      await page.fill("#contact-name", "Avery");
      await page.fill(
        "#contact-address",
        recipient.slice(0, -1) + (recipient.endsWith("a") ? "q" : "a"),
      );
      await page.click("#contact-form .primary");
      assert.match(await page.innerText("#contact-error"), /checksum/);
      await page.fill("#contact-address", recipient);
      await page.click("#contact-form .primary");
      await page.locator("#contacts").waitFor({ state: "hidden" });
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
    assert.equal(await page.innerText("#review-contact"), "Avery");
    assert.equal(await page.inputValue("#pay-to"), recipient);
    assert.equal(await page.innerText("#pay-from"), "Loopback");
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
  assert.equal(await page.innerText("#pay-amount"), "1.00000000 HGN");
  assert.equal(await page.innerText("#pay-fee"), "0.00005000 HGN");
  await header("ready", "4.00000000 HGN");
  assert(!payment);
  assert.equal(await page.getAttribute("#scene", "data-step"), null);
  await art("mark");
  assert(await page.isHidden("#journey"));
  assert(await page.isEnabled("#lock"));
  assert(
    await page.evaluate(() => window.dispatchEvent(new Event("beforeunload", { cancelable: true }))),
  );
  await page.fill("#pay-password", "x");
  assert(await page.isHidden("#pay-error"));
  await page.click("#back");
  await page.click("#back");
  await page.click("#again");
  await compactScan();
  assert.equal(await page.innerText("#available"), "4.00000000");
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
    await header("ready", "4.00000000 HGN");
    assert(await page.isVisible("#journey"));
    assert(await page.isDisabled("#lock"));
    assert(await page.isDisabled("#wallet-picker"));
    assert(await page.isDisabled("#settings"));
    assert(await page.isHidden("#confirm-send"));
    await art("proof");
    const initial = await page.getAttribute("#art", "data-frame");
    await page.waitForFunction(
      (frame) => document.querySelector("#art").dataset.frame !== frame,
      initial,
    );
    await page.waitForFunction(() => document.getElementById("elapsed").textContent !== "00:00");
    await page.screenshot({ path: "test-results/payment.png", fullPage: true });
    console.log("Local proving underway. The clock and the proof form are moving.");
    await result();
    assert.deepEqual(await page.evaluate(() => window.paymentStages), [
      ["Checking your balance", "0"],
      ["Building your proof", "1"],
      ["Checking the reference", "2"],
      ["Submitting your payment", "3"],
    ]);
    assert(await page.isHidden("#journey"));
    assert(!(await page.isDisabled("#lock")));
    assert.equal(await page.getAttribute("#scene", "data-step"), null);
    await art("mark");
    assert(payment && (await page.innerText("#sent")).endsWith(payment));
    console.log(
      "Locally proved, independently verified and accepted on loopback in",
      Math.round(performance.now() - began),
      "ms",
    );
    assert.equal(await page.innerText("#reserved"), "4.00000000");
    await header("ready", "0.00000000 HGN");
    await page.click("#wallet-picker");
    await page.locator(".choose", { hasText: "Everyday" }).click();
    await page.locator("#current-wallet", { hasText: "Everyday" }).waitFor();
    assert.equal(await page.innerText("#current-wallet"), "Everyday");
    await page.click("#wallet-picker");
    await page.locator(".choose", { hasText: "Loopback" }).click();
    await page.locator("#current-wallet", { hasText: "Loopback" }).waitFor();
    await page.reload();
    await page.locator("#more-wallets").waitFor();
    assert.equal(await page.innerText("#current-wallet"), "Loopback");
    assert(
      await page.evaluate(async () => {
        const { loadWallet } = await import("./wallet-store.js");
        return !(await loadWallet()).thinRevision && (await loadWallet("mainnet", 2)).thinRevision === 2;
      }),
    );
    await unlock();
    await header("ready", "0.00000000 HGN");
    await page.click("#account");
    await page.locator("#inventory").waitFor();
    assert(await page.isDisabled("#send"));
    assert.equal(await page.innerText("#reserved"), "4.00000000");
    await append(included);
    await page.click("#again");
    await compactScan();
    assert.equal(await page.innerText("#available"), "2.99995000");
    assert.match(await page.textContent("#attempts"), /1 included/);
    await reset();
    for (const row of blocks) await append(row);
    await page.click("#again");
    await compactScan();
    assert.match(paths.at(-1), /compact\/1\//);
    assert.equal(await page.innerText("#reserved"), "4.00000000");
    assert(await page.isDisabled("#send"));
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
