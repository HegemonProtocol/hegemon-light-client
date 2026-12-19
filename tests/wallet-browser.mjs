// Only disposable profiles, test credentials and test wallets. No live network.
import { json } from "./node.mjs";
import { PUBLIC_RPC, TESTNET_RPC } from "../extension/background-rpc.js";
import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const extension = resolve("dist/chromium");
const pass = "disposable test passphrase";
const native = await readFile("tests/fixtures/wallet-v20.bin");
const output = "test-results";
await mkdir(output, { recursive: true });

async function exercise(run) {
  const context = await chromium.launchPersistentContext("", {
    channel: "chromium",
    headless: true,
    ignoreDefaultArgs: ["--disable-extensions"],
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension],
  });
  context.setDefaultTimeout(10000);
  const external = [],
    errors = [];
  context.on("request", (request) => {
    if (/^https?:/.test(request.url())) external.push(request.url());
  });
  context.on("weberror", (event) => errors.push(event.error().message));
  try {
    const service = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
    const opened = context.waitForEvent("page");
    await service.evaluate(() => self.openWallet());
    const page = await opened;
    await page.waitForURL(new URL("wallet.html", service.url()).href);
    await page.locator("#submit").waitFor();
    assert.equal(await page.locator(".lab").count(), 0);
    assert(await page.isHidden("#change-art"));
    await run(page, context, service);
    assert.deepEqual(external, []);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

async function responsive(page) {
  for (const width of [320, 390, 651, 891, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    assert.equal(
      await page.evaluate(() => document.body.scrollWidth <= innerWidth),
      true,
      "overflow at " + width,
    );
  }
}
async function download(page, button) {
  const pending = page.waitForEvent("download");
  await page.click(button);
  return readFile(await (await pending).path());
}
async function submit(page, password, confirm) {
  await page.fill("#password", password);
  if (confirm) await page.fill("#confirmation", confirm);
  await page.click("#submit");
}
async function select(page, selector, bytes) {
  await page.setInputFiles(selector, {
    name: "backup.db",
    mimeType: "application/octet-stream",
    buffer: bytes,
  });
}
async function ready(page) {
  await page.locator("#address").waitFor();
  const address = await page.inputValue("#address");
  assert.match(address, /^shca1[a-z0-9]{2667}$/);
  return address;
}
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
let backup, original;
await exercise(async (page, context, service) => {
  await responsive(page);
  await page.screenshot({ path: output + "/wallet-create.png", fullPage: true });
  const other = await context.newPage();
  await other.goto(page.url());
  await other.locator("#confirmation").waitFor();
  await page.bringToFront();
  await submit(page, "short", "short");
  await page.getByText(/Use at least 12/).waitFor();
  await submit(page, pass, pass + "x");
  await page.getByText(/do not match/).waitFor();
  // Simulate a public metadata lookup in the service worker. No network.
  await service.evaluate(
    ({ genesis, url }) => {
      self.tipRequests = [];
      self.fetch = async (input, init) => {
        const calls = JSON.parse(init.body);
        self.tipRequests.push({ url: input, calls });
        const data = [
          genesis.latest.hash,
          genesis.header,
          { ...genesis.latest, height: 37, hash: "0x" + "23".repeat(32), timestamp: Date.now() },
        ];
        if (input !== url) throw Error();
        return Response.json(calls.map(({ id }, i) => ({ jsonrpc: "2.0", id, result: data[i] })));
      };
    },
    { genesis: json("genesis"), url: PUBLIC_RPC },
  );
  await submit(page, pass, pass);
  await page.locator("#download").waitFor();
  assert.equal(
    await page.evaluate(async () => {
      const { loadWallet } = await import("./wallet-store.js");
      return (await loadWallet()).birthday?.height;
    }),
    37,
  );
  const metadata = await service.evaluate(() => self.tipRequests);
  assert.deepEqual(metadata, [
    {
      url: PUBLIC_RPC,
      calls: [
        { jsonrpc: "2.0", method: "chain_getBlockHash", params: [0], id: 1 },
        { jsonrpc: "2.0", method: "chain_getHeader", params: [json("genesis").latest.hash], id: 2 },
        { jsonrpc: "2.0", method: "hegemon_latestBlock", params: [], id: 3 },
      ],
    },
  ]);
  assert.equal(await page.inputValue("#password"), "");
  assert.equal(await page.inputValue("#confirmation"), "");
  assert.equal(await page.inputValue("#address"), "");
  backup = await download(page, "#download");
  assert.equal(backup.length, 948);
  assert.equal(backup.includes(pass), false);
  assert.equal(backup.equals(native), false);
  await select(page, "#check-file", native);
  await page.getByText(/does not match this wallet/).waitFor();
  // A second tab from before creation cannot overwrite the encrypted record.
  await other.uncheck("#birthday");
  await submit(other, pass, pass);
  await other.getByText(/already exists/).waitFor();
  await other.close();
  await page.reload();
  await page.getByText("Unlock wallet", { exact: true }).first().waitFor();
  await submit(page, pass + "!");
  await page.getByText(/Incorrect passphrase/).waitFor();
  await submit(page, pass);
  await page.locator("#download").waitFor();
  assert.deepEqual(await download(page, "#download"), backup);
  await select(page, "#check-file", backup);
  original = await ready(page);
  await responsive(page);
  assert.deepEqual(await download(page, "#export"), backup);
  assert.equal((await download(page, "#save-address")).toString(), original);
  await page.bringToFront();
  await page.click("#copy-address");
  await page.getByText(/Full address copied/).waitFor();
  await context.grantPermissions(["clipboard-read"]);
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), original);
  await page.click("#lock");
  assert.equal(await page.inputValue("#address"), "");
  await submit(page, pass);
  assert.equal(await ready(page), original);
  await page.click("#account");
  assert.equal(await page.inputValue("#thin-from"), "37");
  await page.click("#lock");
  assert.equal(await page.inputValue("#address"), "");
  await service.evaluate(() => self.openWallet());
  await page.waitForFunction(() => document.hasFocus());
  assert.equal(context.pages().filter((p) => p.url() === page.url()).length, 1);
  await page.reload();
  const saved = await page.evaluate(async () => {
    const { loadWallet } = await import("./wallet-store.js");
    const record = await loadWallet();
    return [
      Object.keys(record).sort(),
      record.verified,
      Array.from(record.backup),
      Object.keys(sessionStorage),
      Object.keys(localStorage),
    ];
  });
  assert.deepEqual(saved, [["backup", "birthday", "verified"], true, Array.from(backup), [], []]);
  await page.clock.install();
  await submit(page, pass);
  await ready(page);
  await page.clock.fastForward(301000);
  assert.equal(await page.inputValue("#address"), "");
  await page.locator("#password").waitFor();
  if (process.env.HGN_TEST_WALLET_DIR) {
    const dir = process.env.HGN_TEST_WALLET_DIR;
    await writeFile(resolve(dir, "browser.db"), backup, { flag: "wx", mode: 0o600 });
    await writeFile(resolve(dir, "browser.txt"), original, { flag: "wx", mode: 0o600 });
  }
});
console.log(
  "Offline creation, encrypted backup, lock, clipboard and concurrent profile protection passed.",
);

await exercise(async (page) => {
  await page.click("#switch");
  await select(page, "#file", Buffer.alloc(10));
  await submit(page, pass);
  await page.getByText(/original .db backup/).waitFor();
  const corrupt = Buffer.from(backup);
  corrupt[100] ^= 1;
  await select(page, "#file", corrupt);
  await submit(page, pass);
  await page.getByText(/Incorrect passphrase/).waitFor();
  await select(page, "#file", backup);
  await submit(page, pass);
  assert.equal(await ready(page), original);
  await page.click("#account");
  assert.equal(await page.inputValue("#thin-from"), "0");
  await page.reload();
  await submit(page, pass);
  assert.equal(await ready(page), original);
});
await exercise(async (page) => {
  await page.click("#switch");
  await select(page, "#file", native);
  await submit(page, pass);
  assert.equal(
    hash(await ready(page)),
    "00eac1b27a53374fc19dff1796537e17f31d28dec947c84fb453533b3178bab4",
  );
});
console.log(
  "Fresh profiles recovered browser and native Hegemon v20 backups, rejecting malformed files.",
);

await exercise(async (page) => {
  await page.uncheck("#birthday");
  await submit(page, pass, pass);
  await page.locator("#download").waitFor();
  assert.equal(
    await page.evaluate(async () => (await (await import("./wallet-store.js")).loadWallet()).birthday),
    null,
  );
});
console.log("Offline creation skips the height lookup.");

await exercise(async (page) => {
  const choose = async (id) => {
    await page.click("#settings");
    await page.click('[data-network="' + id + '"]');
    await page.locator("#submit").waitFor();
    await page.waitForFunction(
      (id) => document.querySelector("#network-name").textContent.toLowerCase() === id,
      id,
    );
  };
  await page.click("#switch");
  await select(page, "#file", native);
  await submit(page, pass);
  const main = await ready(page);
  await page.evaluate(() => localStorage.setItem("thinRPC", "http://127.0.0.1:9922/"));
  await choose("testnet");
  await page.locator("#confirmation").waitFor();
  assert(await page.isVisible("#test-warning"));
  await page.click("#switch");
  await select(page, "#file", native);
  await submit(page, pass);
  await page.getByText(/backup belongs to your other network/).waitFor();
  await select(page, "#file", backup);
  await submit(page, pass);
  const test = await ready(page);
  assert.notEqual(main, test);
  await responsive(page);
  await page.click("#account");
  assert.equal(await page.inputValue("#wallet-url"), TESTNET_RPC);
  assert.equal(await page.inputValue("#thin-from"), "0");
  await page.check("#thin-consent");
  await page.click("#settings");
  await page.screenshot({ path: output + "/network-settings.png" });
  await page.click("#dismiss");
  await choose("mainnet");
  assert(await page.isHidden("#test-warning"));
  assert(await page.isHidden("#address"));
  await submit(page, pass);
  assert.equal(await ready(page), main);
  await page.click("#account");
  assert.equal(await page.inputValue("#wallet-url"), "http://127.0.0.1:9922/");
  assert(!(await page.isChecked("#thin-consent")));
  await page.click("#wallet-public");
  assert.equal(await page.inputValue("#wallet-url"), PUBLIC_RPC);
  await choose("testnet");
  await submit(page, pass);
  assert.equal(await ready(page), test);
  console.log("Network switching locks and isolates wallets, scanner consent and RPC preferences.");
});
