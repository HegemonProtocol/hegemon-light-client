// Real Chromium, WASM, search index and HTTP transport. Only ever use the
// disposable repository wallet and a fresh loopback-only browser profile.
import { chooseMode } from "./mode.mjs";
import { chromium } from "playwright-core";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cp, mkdir, readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { resolve, join } from "node:path";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { json, load, replayRpc } from "./node.mjs";
import { follower, indexProcess, thinHandler } from "../ops/public-rpc/thin.mjs";
import { compactHandler, compactIndex } from "../ops/public-rpc/compact.mjs";
import { PUBLIC_RPC } from "../extension/background-rpc.js";
import { THIN_PATH, GENESIS } from "../extension/thin.js";
import { keyId, scanSize, scanSuite } from "../extension/scan-crypto.js";

const pass = "disposable test passphrase";
const { config, parameters } = json("wallet-identity");
const genesis = json("genesis");
await mkdir("test-results", { recursive: true });
const root = await mkdtemp(resolve("test-results/thin-"));
const extension = join(root, "extension");
const keys = await scanSuite.kem.generateKeyPair();
const pin = Buffer.from(await scanSuite.kem.serializePublicKey(keys.publicKey));
const capture = process.argv[2];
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
const index = indexProcess();
const compactSend = Boolean(process.env.COMPACT_SEND);
const projection = capture ? null : compactIndex();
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
  await index.append(header, body);
  await projection.append(header, body);
  hashes.push(header.hash);
};
async function reset() {
  await index.reset();
  await projection.reset();
  hashes.length = 1;
}
let context,
  server,
  expectedScan,
  payment,
  included,
  holdStatus,
  scans = 0,
  responseBytes = 0,
  corrupt = false;
const stats = { inbound: 0, outbound: 0, count: 0 };
const handler = thinHandler(
  {
    get tip() {
      return index.tip;
    },
    async scan(query) {
      scans++;
      assert.equal(query.key.length, 4224);
      assert.equal(query.recipient.length, 66);
      assert.equal(query.key.includes(pass), false);
      if (expectedScan) {
        const hash = createHash("sha256").update(Buffer.from(query.key, "base64")).digest("hex");
        assert.equal(hash, expectedScan.keyDigest);
        assert.equal(query.recipient, expectedScan.tag);
      }
      const encoded = await index.scan(query);
      const bytes = Buffer.from(encoded, "base64");
      responseBytes = bytes.length;
      if (corrupt) bytes[44] ^= 1; // root after magic, height and hash
      return bytes.toString("base64");
    },
  },
  { keys, keyId: await keyId(pin) },
);
const methods = {
  rpc_methods: { methods: ["chain_getBlockActionsChunk", "hegemon_submitAction"] },
  hegemon_nodeConfig: config,
  hegemon_privateSpendParameters: parameters,
};
try {
  let recipient, blocks, timestamp;
  if (capture) {
    const rows = JSON.parse(await readFile(capture));
    assert.equal(rows.length, 934);
    for (const row of rows) row.latest.state_root = genesis.latest.state_root;
    const first = performance.now();
    const local = await follower(index, replayRpc([genesis, ...rows]), await load());
    assert(await local.refresh());
    assert.equal(index.tip.hash, "0x000000000000000024e38f8877795d9ff5082bc2b615a01971b7e7d9104aa2db");
    timestamp = rows.at(-1).timestamp[0].timestamp_ms;
    console.log("Indexed 934 public blocks in", Math.round(performance.now() - first), "ms");
  } else {
    ({ blocks, recipient, scan: expectedScan } = await fixture());
    assert(expectedScan?.keyDigest);
    for (const row of blocks.slice(0, 119)) await append(row);
  }
  server = createServer(async (req, res) => {
    stats.outbound += Number(req.headers["content-length"] || 0);
    stats.count++;
    const finish = res.end.bind(res);
    res.end = (data, ...args) => {
      stats.inbound += data ? Buffer.byteLength(data) : 0;
      return finish(data, ...args);
    };
    if (req.url.startsWith("/wallet-sync/v1/compact/")) {
      assert.equal(req.method, "GET");
      assert.match(req.url, /^\/wallet-sync\/v1\/compact\/\d+\/\d+$/);
      assert(!req.headers.cookie && !req.headers.authorization && !req.headers.referer);
      paths.push(req.url);
      return serveCompact(req, res);
    }
    if (req.url === THIN_PATH) {
      assert(!req.headers.cookie && !req.headers.referer);
      if (req.method === "POST") {
        assert.equal(req.headers["content-type"], "application/octet-stream");
        assert.equal(Number(req.headers["content-length"]), scanSize);
      }
      if (req.method === "GET" && holdStatus) {
        server.emit("held-status");
        await holdStatus.promise;
        if (res.destroyed) return;
      }
      const end = res.end.bind(res);
      res.end = (data, ...args) => {
        if (req.method === "POST") stats.bytes = Buffer.byteLength(data);
        return end(data, ...args);
      };
      return handler(req, res);
    }
    try {
      assert.equal(req.url, "/");
      let raw = "";
      for await (const part of req) raw += part;
      assert(!raw.includes(pass) && !raw.includes("shca1") && !raw.includes('"key"'));
      async function respond(q) {
        let result = methods[q.method];
        if (q.method === "chain_getBlockHash")
          result = q.params[0] === index.tip.height ? index.tip.hash : (hashes[q.params[0]] ?? null);
        if (q.method === "chain_getHeader" && q.params[0] === GENESIS) result = genesis.header;
        if (q.method === "hegemon_latestBlock")
          result = {
            ...genesis.latest,
            ...index.tip,
            timestamp: index.tip.height ? (timestamp ?? Date.now()) : genesis.latest.timestamp,
          };
        if (q.method === "hegemon_submitAction") {
          assert(!capture && !payment);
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
  // Give this temporary installation exactly one disposable, loopback-only pin.
  await cp(resolve("dist/chromium"), extension, { recursive: true });
  const pins = { mainnet: { [new URL(THIN_PATH, url).href]: pin.toString("base64") } };
  await writeFile(
    join(extension, "scanner-pins.js"),
    "export const scannerPins = " + JSON.stringify(pins) + ";",
  );
  context = await chromium.launchPersistentContext(join(root, "profile"), {
    channel: "chromium",
    headless: true,
    ignoreDefaultArgs: ["--disable-extensions"],
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension],
  });
  await context.route(/^https?:/, (r) =>
    [url, new URL(THIN_PATH, url).href].includes(r.request().url()) ||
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
  const chalkboard = page.locator("#scene .lab");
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
  assert.equal(await chalkboard.count(), 0);
  await chooseMode(page, "thin", "#access-mode");
  if (!capture) {
    // Exercise the real scanner, prover and journal with a non-default ID.
    await page.fill("#wallet-name", "Everyday");
    await page.uncheck("#birthday");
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
  } else await page.click("#switch");
  await page.setInputFiles("#file", {
    name: "backup.db",
    mimeType: "application/octet-stream",
    buffer: await readFile("tests/fixtures/wallet-v20.bin"),
  });
  await page.fill("#password", pass);
  await page.click("#submit");
  await header("idle", "Scan balance");
  await page.click("#account");
  assert(await page.isChecked("#thin"));
  assert.equal(await page.inputValue("#thin-from"), "0");
  assert.equal(await page.inputValue("#wallet-url"), PUBLIC_RPC);
  await page.fill("#wallet-url", url);
  await page.check("#thin-consent");
  await page.fill("#wallet-url", url + "other");
  assert(!(await page.isChecked("#thin-consent")));
  await page.fill("#wallet-url", url);
  assert.equal(await page.locator('#scan-form input[type="password"]').count(), 0);
  await page.click("#scan");
  assert.equal(scans, 0);
  assert(await page.isHidden("#inventory"));
  if (!capture) {
    await page.focus("#wallet-url");
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 1100 });
      assert(await page.evaluate(() => document.body.scrollWidth <= innerWidth));
      await page.screenshot({ path: "test-results/thin-" + width + ".png", fullPage: true });
    }
  }
  async function result() {
    await page.waitForFunction(
      () =>
        !document.getElementById("inventory").hidden ||
        document.getElementById("feedback").classList.contains("error"),
      undefined,
      { timeout: 15 * 60 * 1000 },
    );
    if (!(await page.isVisible("#inventory"))) throw Error(await page.textContent("#feedback"));
  }
  async function scan(first = false) {
    if (first) {
      assert(!(await page.isChecked("#thin-consent")));
      await page.check("#thin-consent");
    } else {
      assert(await page.isHidden("#thin-consent"));
      assert(await page.isVisible("#forget-scanner"));
    }
    await page.click("#scan");
    await result();
    assert.match(await page.textContent("#balance-label"), /Estimated/);
    await header("ready", (await page.innerText("#available")) + " HGN");
    assert.equal(await chalkboard.count(), 0);
    assert(await page.isHidden("#save-journal"));
    assert(await page.isHidden("#verify-balance"));
  }
  async function compactScan() {
    assert(await page.isHidden("#thin-consent"));
    assert(await page.isVisible("#local-info"));
    await page.click("#scan");
    await result();
    assert.match(await page.textContent("#balance-label"), /Compact/);
    assert(await page.isHidden("#save-journal"));
    assert(await page.isHidden("#verify-balance"));
  }
  const start = performance.now();
  await scan(true);
  console.log(
    "Thin",
    index.tip.height,
    "blocks",
    Math.round(performance.now() - start),
    "ms",
    responseBytes,
    "binary bytes",
    stats.bytes,
    "encrypted reply bytes",
    stats,
  );
  assert.equal(await page.innerText("#available"), "0.00000000");
  if (!capture) {
    assert.match(await page.innerText("#immature"), /4.00000000.*121/);
    await page.click("#again");
    assert(await page.isHidden("#thin-consent"));
    await page.screenshot({ path: "test-results/scan-approved.png", fullPage: true });
    await page.fill("#wallet-url", "http://127.0.0.1:1111/");
    assert(await page.isVisible("#thin-consent"));
    await page.click("#scan");
    assert.equal(scans, 1);
    await page.fill("#wallet-url", url);
    assert(await page.isHidden("#thin-consent"));
    await page.click("#wallet-picker");
    await page.locator(".choose", { hasText: "Everyday" }).click();
    await header("idle", "Scan balance");
    await page.click("#account");
    await page.fill("#wallet-url", url);
    assert(await page.isVisible("#thin-consent"));
    await page.click("#wallet-picker");
    await page.locator(".choose", { hasText: "Loopback" }).click();
    await header("ready", "0.00000000 HGN");
    assert(await page.isVisible("#address"));
    await page.click("#wallet-balance");
    assert.match(await page.innerText("#immature"), /4.00000000.*121/);
    await page.click("#back");
    await header("ready", "0.00000000 HGN");
    await page.click("#account");
    await page.click("#again");
    assert.equal(await page.inputValue("#wallet-url"), url);
    assert.equal(scans, 2);
    await page.fill("#thin-from", "2");
    await scan();
    assert.equal(await page.innerText("#immature"), "0.00000000");
    assert.match(await page.textContent("#at-block"), /from block 2/);
    await page.click("#again");
    await page.fill("#thin-from", "1");
    await page.click("#forget-scanner");
    await page.locator("#thin-consent").waitFor();
    await header("idle", "Scan balance");
    await page.click("#scan");
    assert.equal(scans, 3);
    await page.click("#lock");
    await unlock();
    await header("idle", "Scan balance");
    assert.equal(scans, 3);
    await page.click("#account");
    await page.fill("#thin-from", "1");
    await scan(true);
    assert.match(await page.innerText("#immature"), /4.00000000.*121/);
    await page.reload();
    await unlock();
    await header("ready", "0.00000000 HGN");
    assert.equal(scans, 5);
    assert(await page.isVisible("#address"));
    await page.click("#account");
    await page.locator("#inventory").waitFor();
    assert.equal(scans, 5);
    console.log("First approval, port and wallet isolation, switch, revocation and reload passed.");
    console.log("Full restore, exclusive skip and inclusive start passed.");
    const initialScans = scans;
    await chooseMode(page, "compact");
    await page.fill("#wallet-url", url);
    assert(await page.isHidden("#compact-options"));
    damage = true;
    await assert.rejects(compactScan(), /inconsistent Compact/);
    assert.equal(scans, initialScans);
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
    assert(await page.isEnabled("#send"));
    await page.click("#again");
    assert(await page.isVisible("#compact-options"));
    await page.check("#compact-reset");
    await compactScan();
    assert.match(paths.at(-1), /compact\/1\//);
    assert.equal(scans, initialScans);
    console.log("Compact rejected a bad parent, resumed, matured and rescanned without Thin.");
    await chooseMode(page, "thin");
    await scan();
    await page.click("#again");
    corrupt = true;
    await assert.rejects(scan(), /witness/);
    await header("error", "Unavailable");
    corrupt = false;
    await scan();
    assert.equal(await page.innerText("#available"), "4.00000000");
    assert(!(await page.isDisabled("#send")));
    // Hold the public preflight so switching away can cancel the auto scan
    // before a single private request is issued.
    const beforeSwitch = scans;
    const status = once(server, "held-status", { signal: AbortSignal.timeout(30000) });
    holdStatus = Promise.withResolvers();
    await page.click("#lock");
    await unlock();
    await header("loading", "Checking…");
    await status;
    await page.click("#wallet-picker");
    await page.locator(".choose", { hasText: "Everyday" }).click();
    await page.locator("#password").waitFor();
    assert(await page.isHidden("#wallet-balance"));
    assert.equal(await page.textContent("#balance-amount"), "");
    holdStatus.resolve();
    holdStatus = undefined;
    await page.click("#wallet-picker");
    await page.locator(".choose", { hasText: "Loopback" }).click();
    await header("ready", "4.00000000 HGN");
    assert.equal(scans, beforeSwitch + 1);
    assert(await page.isVisible("#address"));
    for (const width of [320, 390, 760, 761, 861, 1051, 1280]) {
      await page.setViewportSize({ width, height: 850 });
      assert(await page.evaluate(() => document.body.scrollWidth <= innerWidth));
      if ([390, 1280].includes(width))
        await page.screenshot({ path: "test-results/balance-" + width + ".png", fullPage: true });
    }
    // An invalid automatic result stays unavailable. The user can recover
    // through the normal form without authorizing the same server again.
    corrupt = true;
    await page.click("#lock");
    await unlock();
    await header("error", "Unavailable");
    assert(await page.isVisible("#address"));
    await page.click("#wallet-balance");
    assert.match(await page.innerText("#feedback"), /witness/);
    corrupt = false;
    await scan();
    const beforeDetails = scans;
    await page.click("#lock");
    await unlock();
    await page.click("#account");
    await result();
    await header("ready", "4.00000000 HGN");
    assert.equal(scans, beforeDetails + 1);
    console.log("Automatic balance, cancellation, navigation, recovery and responsive header passed.");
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
    const beforeError = scans;
    await page.fill("#pay-password", pass + "!");
    assert.equal(await page.locator('#review input[type="checkbox"]').count(), 0);
    await page.click("#confirm-send");
    await page.locator("#feedback.error").waitFor();
    assert.match(await page.innerText("#feedback"), /passphrase/);
    assert.equal(scans, beforeError);
    assert(!payment);
    assert.equal(await chalkboard.count(), 0);
    assert(await page.isHidden("#journey"));
    assert(await page.isEnabled("#lock"));
    assert(
      await page.evaluate(() => window.dispatchEvent(new Event("beforeunload", { cancelable: true }))),
    );
    await scan();
    assert.equal(await page.innerText("#available"), "4.00000000");
    console.log("Failed payment cleared the animation and released the UI without sharing a key.");
    // Revoke from outside this tab, without notifying the open review screen.
    // A valid passphrase still cannot approve another disclosure by itself.
    await review();
    const beforeRevoke = scans;
    const other = await context.newPage();
    await other.goto(page.url());
    await other.evaluate(async (destination) => {
      const { scannerApprovals, loadWallet } = await import("./wallet-store.js");
      await scannerApprovals("mainnet", await loadWallet("mainnet", 2), { destination, allow: false });
    }, new URL(THIN_PATH, url).href);
    await other.close();
    await page.fill("#pay-password", pass);
    await page.click("#confirm-send");
    await page.locator("#feedback.error").waitFor();
    assert.match(await page.innerText("#feedback"), /approval was removed/);
    assert.equal(scans, beforeRevoke);
    assert(!payment);
    await scan(true);
    console.log("A stale payment screen honored a scanner revocation in another tab.");
    const beforeCompactSend = scans;
    if (compactSend) {
      await chooseMode(page, "compact");
      await compactScan();
    }
    if (process.env.SCAN_ONLY) {
      console.log("Scan-only run complete.");
    } else {
      await review();
      const before = scans;
      await page.click("#confirm-send");
      assert.equal(scans, before);
      await page.fill("#pay-password", pass);
      await page.evaluate(() => {
        window.paymentStages = [];
        const status = document.getElementById("stage-title");
        new MutationObserver(() =>
          window.paymentStages.push([
            status.textContent,
            Boolean(document.querySelector("#scene .lab")),
          ]),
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
      await page.screenshot({ path: "test-results/payment.png", fullPage: true });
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
      assert(
        await page.evaluate(async () => {
          const { loadWallet } = await import("./wallet-store.js");
          return (
            !(await loadWallet()).thinRevision && (await loadWallet("mainnet", 2)).thinRevision === 2
          );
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
      if (compactSend) await compactScan();
      else await scan();
      assert.equal(await page.innerText("#available"), "2.99995000");
      assert.match(await page.textContent("#attempts"), /1 included/);
      await reset();
      for (const row of blocks) await append(row);
      await page.click("#again");
      if (compactSend) {
        await compactScan();
        assert.match(paths.at(-1), /compact\/1\//);
        assert.equal(scans, beforeCompactSend);
        await chooseMode(page, "thin");
        await scan();
      } else {
        await scan();
        await chooseMode(page, "compact");
        await compactScan();
      }
      assert.equal(await page.innerText("#reserved"), "4.00000000");
      assert(await page.isDisabled("#send"));
      console.log(
        "Consent, maturity, witness mismatch, restart, spent filtering, change and reorg passed.",
      );
    }
  }
  assert(
    await page.evaluate(async () => {
      const { loadWallet } = await import("./wallet-store.js");
      return !(await loadWallet()).revision;
    }),
  );
  if (!capture) {
    // The synthetic headers are not a PoW chain. Rewind the fixture to
    // the real genesis and verify that local scans still see a Thin hold.
    await reset();
    const beforeLocal = scans;
    for (const mode of ["standard", "enhanced"]) {
      await chooseMode(page, mode);
      await page.fill("#wallet-url", url);
      await page.click("#scan");
      await result();
      assert.equal(scans, beforeLocal);
      assert(await page.isDisabled("#send"));
      assert.equal((await page.innerText("#feedback")).includes("unresolved"), Boolean(payment));
    }
    await chooseMode(page, "thin");
    assert(await page.isVisible("#forget-scanner"));
    assert.equal(scans, beforeLocal);
    console.log(
      "Saved approval stayed inactive during both local scans. Pending state matched the Thin ledger.",
    );
  }
} finally {
  await context?.close();
  server?.close();
  index.stop();
  projection?.stop();
  await rm(root, { recursive: true, force: true });
}
