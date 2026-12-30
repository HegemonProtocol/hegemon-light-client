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
import { defaultRPC } from "../extension/background-rpc.js";
import { TESTNET } from "../extension/rpc.js";
import { identityFor, newEngine, openRequest } from "./engine-fixture.mjs";

const pass = "disposable test passphrase";
const testnet = process.argv.includes("--testnet");
const network = testnet ? "testnet" : "mainnet";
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
let rpcSubmissions = 0;
const methods = {
  rpc_methods: { methods: ["chain_getBlockActionsChunk", "hegemon_submitAction"] },
  hegemon_nodeConfig: config,
  hegemon_privateSpendParameters: parameters,
};
try {
  const { blocks, recipient } = await fixture();
  for (const row of blocks.slice(0, 119)) await append(row);
  server = createServer(async (req, res) => {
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
          rpcSubmissions++;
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
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension],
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
    await page.click("#settings");
    await page.click('[data-network="testnet"]');
    await page.waitForFunction(() => document.querySelector("#network-name").textContent === "Testnet");
  }
  const chalkboard = page.locator("#scene .lab");
  async function header(state, value) {
    await page.locator('#wallet-balance[data-state="' + state + '"]').waitFor();
    assert.equal(
      await page.innerText("#balance-amount"),
      testnet ? value.replace(" HGN", " Test HGN") : value,
    );
  }
  async function unlock() {
    await page.locator("#password").waitFor();
    assert(await page.isHidden("#wallet-balance"));
    assert.equal(await page.textContent("#balance-amount"), "");
    await page.fill("#password", pass);
    await page.click("#submit");
    await page.locator("#account").waitFor();
  }
  assert.equal(await chalkboard.count(), 0);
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
    buffer: await readFile("tests/fixtures/wallet-v20-fresh.bin"),
  });
  await page.fill("#password", pass);
  await page.click("#submit");
  await header("idle", "Scan balance");
  await page.click("#account");
  assert.equal(await page.textContent("#wallet-url"), defaultRPC(network));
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
    await page.click("#again");
    await compactScan();
    assert.deepEqual(paths.slice(from), ["/wallet-sync/v1/compact/1/" + projection.tip.height]);
    const repaired = await checkpoint();
    assert.notEqual(repaired.cursor, damaged.cursor);
    assert.deepEqual(repaired.reservations, before.reservations);
    await page.click("#again");
    await compactScan();
    assert.equal(paths.length, from + 1);
    assert.deepEqual(await checkpoint(), repaired);
  }
  assert(await page.isHidden("#compact-options"));
  damage = true;
  await assert.rejects(compactScan(), /inconsistent Compact/);
  damage = false;
  await compactScan();
  assert.match(await page.innerText("#immature"), /4.00000000.*121/);
  assert.equal(await page.innerText("#available"), "0.00000000");
  assert.equal(paths.at(-1), "/wallet-sync/v1/compact/1/119");
  const immature = await checkpoint();
  const beforeRepeat = paths.length;
  await page.click("#again");
  await compactScan();
  assert.equal(paths.length, beforeRepeat);
  assert.deepEqual(await checkpoint(), immature);
  for (const row of blocks.slice(119)) await append(row);
  await page.click("#again");
  await compactScan();
  assert.match(paths.at(-1), /compact\/120\//);
  assert.notEqual((await checkpoint()).cursor, immature.cursor);
  assert.equal(await page.innerText("#available"), "4.00000000");
  assert(await page.isEnabled("#send"));
  await recoverDamagedCheckpoint();
  assert.equal(await page.innerText("#available"), "4.00000000");

  // Same height and public outputs, different canonical tip. Height alone
  // must never select the old checkpoint, even when the balance agrees.
  const original = await checkpoint();
  const beforeFork = paths.length;
  const last = blocks.at(-1);
  await reset();
  for (const row of blocks.slice(0, -1)) await append(row);
  await append({ ...last, header: { ...last.header, hash: "0x" + "ef".repeat(32) } });
  assert.notEqual(projection.tip.hash, last.header.hash);
  await page.click("#again");
  await compactScan();
  assert.deepEqual(paths.slice(beforeFork), ["/wallet-sync/v1/compact/1/" + blocks.length]);
  assert.notEqual((await checkpoint()).cursor, original.cursor);
  assert.equal(await page.innerText("#available"), "4.00000000");
  await reset();
  for (const row of blocks) await append(row);
  await page.click("#again");
  await compactScan();
  assert.equal(await page.innerText("#available"), "4.00000000");
  // The explicit reset must also fetch genesis while the tip still matches.
  await page.click("#again");
  assert(await page.isVisible("#compact-options"));
  await page.check("#compact-reset");
  const beforeReset = paths.length;
  await compactScan();
  assert.deepEqual(paths.slice(beforeReset), ["/wallet-sync/v1/compact/1/" + blocks.length]);
  console.log("Compact rejected a bad parent, resumed, matured and rescanned without Thin.");
  const mature = await checkpoint();
  const beforeReload = paths.length;
  await page.click("#lock");
  await page.reload();
  await page.locator("#more-wallets").waitFor();
  await unlock();
  await header("ready", "4.00000000 HGN");
  assert.equal(paths.length, beforeReload);
  assert.deepEqual(await checkpoint(), mature);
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
    await page.fill("#amount", "1");
    await page.fill("#fee", "0.00005");
    await page.click("#compose button.primary");
    assert.equal(await page.innerText("#review-contact"), "Avery");
    assert.equal(await page.inputValue("#pay-to"), recipient);
    assert.equal(await page.innerText("#pay-from"), "Loopback");
  };
  // Refusing an incorrect passphrase must unwind the busy UI and the
  // navigation warning before disclosing a key or reserving any inputs.
  await review();
  await page.fill("#pay-password", pass + "!");
  assert.equal(await page.locator('#review input[type="checkbox"]').count(), 0);
  await page.click("#confirm-send");
  await page.locator("#feedback.error").waitFor();
  assert.match(await page.innerText("#feedback"), /passphrase/);
  assert(!payment);
  assert.equal(await chalkboard.count(), 0);
  assert(await page.isHidden("#journey"));
  assert(await page.isEnabled("#lock"));
  assert(
    await page.evaluate(() => window.dispatchEvent(new Event("beforeunload", { cancelable: true }))),
  );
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
        window.paymentStages.push([status.textContent, Boolean(document.querySelector("#scene .lab"))]),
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
    assert(await chalkboard.isVisible());
    const initial = await page.getAttribute("#lab-grip", "transform");
    await page.waitForFunction(
      (position) => document.querySelector("#lab-grip")?.getAttribute("transform") !== position,
      initial,
    );
    await page.waitForFunction(() => document.getElementById("elapsed").textContent !== "00:00");
    await page.screenshot({
      path: testnet ? "test-results/payment-testnet.png" : "test-results/payment.png",
      fullPage: true,
    });
    console.log("Local proving underway. The clock and chalk hand are moving.");
    await result();
    assert.deepEqual(await page.evaluate(() => window.paymentStages), [
      ["Checking your balance", false],
      ["Building your proof", true],
      ["Checking the reference", false],
      ["Submitting your payment", false],
    ]);
    assert(await page.isHidden("#journey"));
    assert(!(await page.isDisabled("#lock")));
    assert.equal(await chalkboard.count(), 0);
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
    await header("ready", "0.00000000 HGN");
    await page.click("#account");
    await page.locator("#inventory").waitFor();
    assert(await page.isDisabled("#send"));
    assert.equal(await page.innerText("#reserved"), "4.00000000");
    assert.equal(paths.length, beforeUnlock);
    assert.deepEqual(await checkpoint(), reserved);
    await recoverDamagedCheckpoint();
    assert.equal(await page.innerText("#reserved"), "4.00000000");
    assert(await page.isDisabled("#send"));
    const beforeInclusion = paths.length;
    await append(included);
    await page.click("#again");
    await compactScan();
    assert.equal(await page.innerText("#available"), "2.99995000");
    assert.deepEqual(paths.slice(beforeInclusion), ["/wallet-sync/v1/compact/122/1"]);
    assert.match(await page.textContent("#attempts"), /1 included/);
    const recovery = (state) =>
      page.locator('#pending-dialog[open][data-state="' + state + '"]').waitFor();
    const inspect = async (state) => {
      await page.click("#settings");
      await page.click("#release-pending");
      await recovery(state);
    };
    await inspect("empty");
    await page.click("#pending-dismiss");
    const beforeReorg = paths.length;
    await reset();
    for (const row of blocks) await append(row);
    await page.click("#again");
    await compactScan();
    assert.deepEqual(paths.slice(beforeReorg), ["/wallet-sync/v1/compact/1/" + blocks.length]);
    assert.deepEqual((await checkpoint()).reservations, reserved.reservations);
    assert.equal(await page.innerText("#reserved"), "4.00000000");
    assert(await page.isDisabled("#send"));
    // The actual payment used reference 121. Start the first check at
    // R+12 to exercise the final eligible block before ordinary release.
    async function emptyBlock(height) {
      const hash = "0x" + (height + 1000).toString(16).padStart(64, "0");
      const empty = blocks.at(-1);
      await append({ ...empty, header: { ...empty.header, hash, height, parent: hashes.at(-1) } });
    }
    for (let h = 122; h <= 133; h++) await emptyBlock(h);
    await inspect("waiting");
    assert.match(await page.innerText("#pending-status"), /1 block left/);
    assert.equal(await page.getAttribute("#pending-art", "src"), "pending-skull.svg");
    assert(await page.isDisabled("#pending-action"));
    await emptyBlock(134);
    await page.click("#pending-refresh");
    await recovery("expired");
    assert.match(await page.innerText("#pending-title"), /Womp womp/);
    assert.equal(await page.getAttribute("#pending-art", "src"), "expired-hourglass.svg");
    assert.deepEqual((await checkpoint()).reservations, reserved.reservations);
    // Inclusion can change between opening the dialog and confirming it.
    await reset();
    for (const row of [...blocks, included]) await append(row);
    await page.click("#pending-action");
    await recovery("empty");
    assert.match(await page.innerText("#pending-detail"), /Nothing was released/);
    assert.deepEqual((await checkpoint()).reservations, reserved.reservations);
    assert.equal(await page.innerText("#available"), "2.99995000");
    await page.click("#pending-dismiss");
    await reset();
    for (const row of blocks) await append(row);
    for (let h = 122; h <= 134; h++) await emptyBlock(h);
    await inspect("expired");
    await page.click("#pending-action");
    await recovery("done");
    await page.click("#pending-dismiss");
    assert.equal(await page.innerText("#available"), "4.00000000");
    assert.equal(await page.innerText("#reserved"), "0.00000000");
    assert(await page.isEnabled("#send"));
    assert.equal((await checkpoint()).reservations.revision, 3);
    assert.equal(rpcSubmissions, 1);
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
