import { chooseMode } from "./mode.mjs";
import { PUBLIC_RPC } from "../extension/background-rpc.js";
import { chromium } from "playwright-core";
import { mkdir, readFile, mkdtemp, rm } from "node:fs/promises";
import { resolve, join } from "node:path";
import assert from "node:assert/strict";
import { serve, json } from "./node.mjs";

const pass = "disposable test passphrase";
const { config, parameters } = json("wallet-identity");
const genesis = json("genesis");
const rows = json("wallet-blocks");
for (const row of rows) row.latest.state_root = genesis.latest.state_root;
const rpc = await serve([genesis, ...rows], {
  rpc_methods: { methods: ["chain_getBlockActionsChunk", "hegemon_submitAction"] },
  hegemon_submitAction: { success: true, tx_hash: "0x" + "ac".repeat(48) },
  hegemon_nodeConfig: config,
  hegemon_privateSpendParameters: parameters,
});
await mkdir("test-results", { recursive: true });
const tmp = await mkdtemp(resolve("test-results/scan-"));
const extension = resolve("dist/chromium");
let context;
try {
  context = await chromium.launchPersistentContext(join(tmp, "profile"), {
    channel: "chromium",
    headless: true,
    ignoreDefaultArgs: ["--disable-extensions"],
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension],
  });
  context.setDefaultTimeout(30000);
  const service = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  const page = await context.newPage();
  page.on("pageerror", (e) => console.log("page error", e.message));
  await page.goto(new URL("wallet.html", service.url()).href);
  // Exercise pool startup even in the quick suite, without a paid action.
  await page.evaluate(async () => {
    if (!crossOriginIsolated) throw Error("Wallet page must be isolated");
    const engine = new Worker("wallet-worker.js", { type: "module" });
    const watchers = [];
    try {
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(Error("Proof pool did not start")), 20000);
        engine.onerror = reject;
        engine.onmessage = ({ data, ports }) => {
          if (data.watchThread) {
            watchers.push(ports[0]);
            ports[0].onmessage = () => reject(Error("Proof thread stopped"));
          } else {
            clearTimeout(timeout);
            if (
              data.ok?.protocol !== 1 ||
              watchers.length !== Math.max(0, Math.min(3, navigator.hardwareConcurrency - 2))
            )
              reject(Error("Unexpected proof pool"));
            else resolve();
          }
        };
        engine.postMessage({ op: "hello", proving: true, walletId: 1, network: "mainnet" });
      });
    } finally {
      engine.terminate();
      for (const port of watchers) port.close();
    }
  });
  await chooseMode(page, "enhanced", "#access-mode");
  await page.click("#switch");
  await page.setInputFiles("#file", {
    name: "backup.db",
    mimeType: "application/octet-stream",
    buffer: await readFile("tests/fixtures/wallet-v20.bin"),
  });
  await page.fill("#password", pass);
  await page.click("#submit");
  await page.click("#account");
  assert.equal(await page.inputValue("#wallet-url"), PUBLIC_RPC);
  const url = rpc.url;
  assert.equal(new URL(url).hostname, "127.0.0.1");
  await page.fill("#wallet-url", url);
  async function scan() {
    await page.click("#scan");
    await page.waitForFunction(
      () =>
        !document.getElementById("inventory").hidden ||
        document.getElementById("feedback").classList.contains("error"),
    );
  }
  const body = rows[1].chunk.chunk;
  rows[1].chunk.chunk = "0xff" + body.slice(4);
  await scan();
  assert.match(await page.textContent("#feedback"), /body failed authentication/);
  assert.equal(await page.isVisible("#inventory"), false);
  rows[1].chunk.chunk = body;
  await scan();
  const message = await page.textContent("#feedback");
  assert.equal(await page.isVisible("#inventory"), true, message);
  assert.equal(await page.textContent("#available"), "0.00000000");
  assert.equal(await page.isDisabled("#send"), true);
  assert.equal(await page.locator("#scan-password").count(), 0);
  assert.match(await page.textContent("#at-block"), /Block 2/);
  const reads = () => rpc.calls.filter((q) => q.method === "chain_getBlockActionsChunk");
  assert.deepEqual(
    reads().map((q) => q.params[0]),
    [rows[0].latest.hash, rows[1].latest.hash, rows[1].latest.hash],
  );
  const integrity = await page.evaluate(async () => {
    const { loadWallet, workingCopy } = await import("./wallet-store.js");
    const { backup, revision } = await loadWallet();
    const { bytes } = await workingCopy(backup);
    const stale = await workingCopy(backup, revision - 1, bytes).then(
      () => false,
      () => true,
    );
    const view = await workingCopy(backup, revision, bytes.subarray(1)).then(
      () => false,
      () => true,
    );
    return {
      stale,
      view,
      exact: bytes.buffer.byteLength === bytes.length,
      revision,
      bytes: Array.from(bytes),
    };
  });
  assert(integrity.stale && integrity.view && integrity.exact && integrity.revision > 0);
  const working = Buffer.from(integrity.bytes);
  assert(working.length > 948 && working.length < 1024 * 1024);
  assert(!working.includes(pass) && !working.includes("shca1"));
  assert.deepEqual(
    working.subarray(0, 28),
    (await readFile("tests/fixtures/wallet-v20.bin")).subarray(0, 28),
  );
  const downloaded = page.waitForEvent("download");
  await page.click("#save-journal");
  assert.deepEqual(await readFile(await (await downloaded).path()), working);
  await page.click("#again");
  await scan();
  assert(await page.isVisible("#inventory"));
  assert.equal(reads().length, 3);
  assert(!JSON.stringify(rpc.calls).includes(pass));
  assert(!JSON.stringify(rpc.calls).includes("shca1"));
  assert(!rpc.calls.some((q) => q.method === "hegemon_submitAction"));
  await page.screenshot({ path: "test-results/balance.png", fullPage: true });
  // Recreate a pre-upgrade IDB in this disposable profile. A prior user
  // must explicitly resolve any old attempts. Import must keep the cursor.
  await page.evaluate(async () => {
    const { loadWallet } = await import("./wallet-store.js");
    const { backup, verified } = await loadWallet();
    await new Promise((resolve, reject) => {
      const request = indexedDB.open("hegemon-wallet", 1);
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction("wallet", "readwrite");
        tx.objectStore("wallet").put({ backup, verified }, "primary");
        tx.objectStore("wallet").delete("working");
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
        db.close();
      };
    });
  });
  await page.click("#again");
  await scan();
  assert.match(await page.textContent("#feedback"), /previous working copy/);
  const invalid = Buffer.from(working);
  invalid[invalid.length - 1] ^= 1;
  await page.setInputFiles("#journal", {
    name: "invalid.db",
    mimeType: "application/octet-stream",
    buffer: invalid,
  });
  await scan();
  assert.match(await page.textContent("#feedback"), /passphrase/);
  await page.setInputFiles("#journal", {
    name: "working.db",
    mimeType: "application/octet-stream",
    buffer: working,
  });
  await scan();
  assert(await page.isVisible("#inventory"));
  assert.equal(reads().length, 3);
  // The same operation cannot silently replace the saved journal.
  await page.click("#again");
  await page.waitForSelector("#scan:enabled");
  assert(!(await page.isVisible("#previous")));
  await scan();
  assert(await page.isVisible("#inventory"));
  // The real profile above has no funds. Exercise the payment screens with
  // simulated funds and a loopback-only submission receipt via the real background worker.
  await page.evaluate(() => {
    const id = "0x" + "ac".repeat(48);
    const tip = { height: 121, hash: "0x" + "01".repeat(32), canSubmit: true, timestampMs: Date.now() };
    const funds = {
      available: "400000000",
      reserved: "0",
      immature: "0",
      pending: 0,
      notes: 1,
      included: 0,
    };
    const events = (window.testPayments = []);
    window.expireReference = true;
    // Mock both the unlocked scan port and the fresh proving worker.
    window.NativeChannel = window.MessageChannel;
    window.MessageChannel = class {
      constructor() {
        this.port1 = new Worker();
        this.port1.close = () => {};
        this.port2 = new globalThis.NativeChannel().port2;
      }
    };
    window.Worker = class {
      terminate() {}
      postMessage(msg) {
        if (msg.op === "close") return;
        if (msg.op === "pay") events.push([msg.op, msg.amount, msg.fee]);
        if (msg.op === "release") events.push(["release"]);
        if (msg.op === "check" && window.expireReference && events.length) {
          window.expireReference = false;
          queueMicrotask(() =>
            this.onmessage({ data: { error: "The payment reference is too old. Scan again." } }),
          );
          return;
        }
        const ok = {
          hello: { protocol: 1 },
          open: tip,
          balance: funds,
          pay: { ready: true },
          release: {
            id,
            request: {
              binding_circuit: 12,
              binding_crypto: 7,
              family_id: 1,
              action_id: 15,
              public_args: btoa("HGPSLC02" + "0".repeat(5776) + "SMZL"),
            },
          },
          ack: { ...funds, available: "0", reserved: funds.available, pending: 1, notes: 0 },
        }[msg.op];
        const response = ok || { start: tip, matches: true, check: { behind: 0 } }[msg.op];
        if (!response) throw Error("Unexpected command");
        queueMicrotask(() => this.onmessage({ data: { ok: response } }));
      }
    };
  });
  const recipient = await page.inputValue("#address");
  await page.click("#again");
  await page.fill("#wallet-url", rpc.url);

  await page.click("#scan");
  await page.click("#send");
  await page.fill("#destination", recipient);
  await page.fill("#amount", "4");
  await page.fill("#fee", "0.00005");
  await page.click("#compose button.primary");
  assert.match(await page.textContent("#feedback"), /including the fee/);
  await page.fill("#amount", "1");
  await page.click("#compose button.primary");
  assert.equal(await page.inputValue("#pay-to"), recipient);
  assert.equal(await page.textContent("#total"), "1.00005000 HGN");
  await page.fill("#pay-password", pass);
  await page.click("#back");
  assert.equal(await page.inputValue("#pay-password"), "");
  await page.click("#compose button.primary");
  assert.deepEqual(await page.evaluate(() => window.testPayments), []);
  await page.screenshot({ path: "test-results/review.png", fullPage: true });
  await page.fill("#pay-password", pass);
  await page.click("#confirm-send");
  await page.getByText(/reference is too old/).waitFor();
  assert.deepEqual(await page.evaluate(() => window.testPayments), [["pay", "100000000", "5000"]]);
  assert(!rpc.calls.some((q) => q.method === "hegemon_submitAction"));
  await scan();
  await page.click("#send");
  await page.fill("#destination", recipient);
  await page.fill("#amount", "1");
  await page.fill("#fee", "0.00005");
  await page.click("#compose button.primary");
  await page.fill("#pay-password", pass);
  await page.click("#confirm-send");
  await page.waitForSelector("#inventory:visible");
  assert.match(await page.textContent("#sent"), /Awaiting inclusion/);
  assert.equal(await page.isDisabled("#send"), true);
  assert.deepEqual(await page.evaluate(() => window.testPayments), [
    ["pay", "100000000", "5000"],
    ["pay", "100000000", "5000"],
    ["release"],
  ]);
  assert.equal(rpc.calls.filter((q) => q.method === "hegemon_submitAction").length, 1);
  assert(!JSON.stringify(rpc.calls).includes(pass));
  assert(!JSON.stringify(rpc.calls).includes("shca1"));
  await page.click("#lock");
  assert.equal(await page.textContent("#available"), "");
  assert.equal(await page.textContent("#sent"), "");
  assert.equal(await page.inputValue("#destination"), "");
  console.log(
    "Chromium verified two SMZL blocks, rejected tampering, resumed from encrypted state and sent a mock payment only to loopback.",
  );
} finally {
  await context?.close();
  await rpc.close();
  await rm(tmp, { recursive: true, force: true });
}
