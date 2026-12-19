import { PUBLIC_RPC } from "../extension/background-rpc.js";
import { chromium } from "playwright-core";
import { execFileSync } from "node:child_process";
import { mkdir, cp, readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { resolve, join } from "node:path";
import assert from "node:assert/strict";
import { serve, json } from "./node.mjs";

if (process.platform !== "linux") throw Error("Run this isolated native messaging test on Linux.");
const pass = "disposable test passphrase";
const { config, parameters } = json("wallet-identity");
const rpc = await serve([json("genesis")], {
  rpc_methods: { methods: ["chain_getBlockActionsChunk", "hegemon_submitAction"] },
  hegemon_submitAction: { success: true, tx_hash: "0x" + "ac".repeat(48) },
  hegemon_nodeConfig: config,
  hegemon_privateSpendParameters: parameters,
});
await mkdir("test-results", { recursive: true });
const tmp = await mkdtemp(resolve("test-results/host-"));
const extension = join(tmp, "chromium");
const env = {
  ...process.env,
  HOME: tmp,
  XDG_CONFIG_HOME: join(tmp, ".config"),
  XDG_DATA_HOME: join(tmp, ".local/share"),
  CARGO_HOME: process.env.CARGO_HOME || process.env.HOME + "/.cargo",
  RUSTUP_HOME: process.env.RUSTUP_HOME || process.env.HOME + "/.rustup",
};
let context;
try {
  await cp("dist/chromium", extension, { recursive: true });
  // Chromium's permission prompt is outside the web page. Grant the optional
  // nativeMessaging permission at install time in this disposable copy only.
  const file = join(extension, "manifest.json");
  const manifest = JSON.parse(await readFile(file));
  assert.deepEqual(manifest.optional_permissions, ["nativeMessaging"]);
  manifest.permissions = manifest.optional_permissions;
  delete manifest.optional_permissions;
  await writeFile(file, JSON.stringify(manifest));
  context = await chromium.launchPersistentContext(
    join(env.XDG_CONFIG_HOME, "google-chrome-for-testing"),
    {
      channel: "chromium",
      headless: true,
      env,
      ignoreDefaultArgs: ["--disable-extensions"],
      args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension],
    },
  );
  context.setDefaultTimeout(15000);
  const service = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  const id = new URL(service.url()).host;
  execFileSync(process.execPath, ["scripts/install-wallet.mjs", id], { env, stdio: "inherit" });
  const page = await context.newPage();
  page.on("pageerror", (e) => console.log("page error", e.message));
  await page.goto(new URL("wallet.html", service.url()).href);
  await page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        chrome.runtime.sendNativeMessage("com.hegemon.light_wallet", { op: "hello" }, (reply) => {
          const error = chrome.runtime.lastError;
          if (error) reject(Error(error.message));
          else if (reply?.ok?.protocol !== 1) reject(Error("Unexpected native protocol"));
          else resolve();
        });
      }),
  );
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
  const url = process.env.HGN_LOCAL_WALLET_RPC || rpc.url;
  assert.equal(new URL(url).hostname, "127.0.0.1");
  await page.fill("#wallet-url", url);
  await page.fill("#scan-password", pass);
  await page.click("#scan");
  await page.waitForFunction(
    () =>
      !document.getElementById("inventory").hidden ||
      document.getElementById("feedback").classList.contains("error"),
  );
  const message = await page.textContent("#feedback");
  assert.equal(await page.isVisible("#inventory"), true, message);
  assert.equal(await page.textContent("#available"), "0.00000000");
  assert.equal(await page.isDisabled("#send"), true);
  assert.equal(await page.inputValue("#scan-password"), "");
  assert.match(await page.textContent("#at-block"), /Block 0/);
  assert(!JSON.stringify(rpc.calls).includes(pass));
  assert(!JSON.stringify(rpc.calls).includes("shca1"));
  assert(!rpc.calls.some((q) => q.method === "hegemon_submitAction"));
  await page.screenshot({ path: "test-results/balance.png", fullPage: true });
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
    chrome.runtime.connectNative = () => {
      let receive;
      return {
        onMessage: {
          addListener: (fn) => {
            receive = fn;
          },
        },
        onDisconnect: { addListener() {} },
        disconnect() {},
        postMessage(msg) {
          if (msg.op === "pay") events.push([msg.op, msg.amount, msg.fee]);
          const ok = {
            hello: { protocol: 1 },
            open: tip,
            balance: funds,
            pay: {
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
          if (!ok) throw Error("Unexpected local command");
          queueMicrotask(() => receive({ ok }));
        },
      };
    };
    window.Worker = class {
      terminate() {}
      postMessage(msg) {
        const ok = { start: tip, matches: true, check: { behind: 0 } }[msg.op];
        if (!ok) throw Error("Unexpected network command");
        queueMicrotask(() => this.onmessage({ data: { ok } }));
      }
    };
  });
  const recipient = await page.inputValue("#address");
  await page.click("#again");
  await page.fill("#wallet-url", rpc.url);
  await page.fill("#scan-password", pass);
  await page.click("#scan");
  await page.click("#send");
  await page.fill("#destination", recipient);
  await page.fill("#amount", "4");
  await page.fill("#fee", "0.00005");
  await page.click("#compose button");
  assert.match(await page.textContent("#feedback"), /including the fee/);
  await page.fill("#amount", "1");
  await page.click("#compose button");
  assert.equal(await page.inputValue("#pay-to"), recipient);
  assert.equal(await page.textContent("#total"), "1.00005000 HGN");
  await page.fill("#pay-password", pass);
  await page.click("#back");
  assert.equal(await page.inputValue("#pay-password"), "");
  await page.click("#compose button");
  assert.deepEqual(await page.evaluate(() => window.testPayments), []);
  await page.screenshot({ path: "test-results/review.png", fullPage: true });
  await page.fill("#pay-password", pass);
  await page.click("#confirm-send");
  await page.waitForSelector("#inventory:visible");
  assert.match(await page.textContent("#sent"), /Awaiting inclusion/);
  assert.equal(await page.isDisabled("#send"), true);
  assert.deepEqual(await page.evaluate(() => window.testPayments), [["pay", "100000000", "5000"]]);
  assert.equal(rpc.calls.filter((q) => q.method === "hegemon_submitAction").length, 1);
  assert(!JSON.stringify(rpc.calls).includes(pass));
  assert(!JSON.stringify(rpc.calls).includes("shca1"));
  await page.click("#lock");
  assert.equal(await page.textContent("#available"), "");
  assert.equal(await page.textContent("#sent"), "");
  assert.equal(await page.inputValue("#destination"), "");
  console.log(
    "Chromium opened its local native host, scanned genesis and sent a mock payment only to a loopback fixture.",
  );
} finally {
  await context?.close();
  await rpc.close();
  await rm(tmp, { recursive: true, force: true });
}
