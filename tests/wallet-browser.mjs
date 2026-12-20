// Only disposable profiles, test credentials and test wallets. No live network.
import { chooseMode } from "./mode.mjs";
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
  for (const width of [320, 390, 651, 761, 861, 891, 941, 1051, 1280]) {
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
  assert(await page.isChecked("#compact"));
  assert(await page.isHidden("#birthday-choice"));
  assert.match(await page.textContent("#access-mode"), /Compact/);
  await chooseMode(page, "thin", "#access-mode");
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
  assert(await page.isHidden("#wallet-balance"));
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
  assert.deepEqual(saved, [
    ["backup", "birthday", "id", "name", "verified"],
    true,
    Array.from(backup),
    [],
    [],
  ]);
  await page.clock.install();
  await submit(page, pass);
  await ready(page);
  await page.clock.fastForward(301000);
  assert.equal(await page.inputValue("#address"), "");
  assert(await page.isHidden("#wallet-balance"));
  assert.equal(await page.textContent("#balance-amount"), "");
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
  assert(await page.isChecked("#compact"));
  assert(await page.isHidden("#thin-fields"));
  assert.match(await page.textContent("#choose-scanning"), /Compact/);
  await chooseMode(page, "thin", "#choose-scanning");
  assert.equal(await page.inputValue("#thin-from"), "0");
  await page.reload();
  await page.locator("#submit").waitFor();
  assert(await page.isChecked("#thin"));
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
  await chooseMode(page, "thin", "#access-mode");
  await page.uncheck("#birthday");
  await submit(page, pass, pass);
  await page.locator("#download").waitFor();
  assert.equal(
    await page.evaluate(async () => (await (await import("./wallet-store.js")).loadWallet()).birthday),
    null,
  );
});
console.log("Offline creation skips the height lookup.");

await exercise(async (page, context) => {
  assert(await page.isChecked("#compact"));
  await page.setViewportSize({ width: 320, height: 720 });
  await page.click("#settings");
  const options = page.locator('#scan-modes input[type="radio"]');
  assert.deepEqual(await options.evaluateAll((nodes) => nodes.map((n) => n.value)), [
    "compact",
    "thin",
    "standard",
    "enhanced",
  ]);
  assert.equal(await page.textContent("#scan-modes label:has(:checked) em"), "Default");
  assert(await page.locator("#networks").evaluate((d) => d.scrollWidth <= d.clientWidth));
  await page.focus("#compact");
  for (const mode of ["thin", "standard", "enhanced", "compact"]) {
    await page.keyboard.press("ArrowDown");
    await page.locator("#" + mode + ":checked:focus").waitFor();
  }
  await page.waitForSelector('#scan-modes[aria-busy="false"]');
  assert.equal(
    await page.evaluate(async () => (await import("./wallet-store.js")).scanMode("mainnet")),
    "compact",
  );
  await page.click("#dismiss");
  await page.fill("#wallet-name", "Private");
  await chooseMode(page, "standard", "#access-mode");
  assert(await page.isHidden("#birthday-choice"));
  assert.equal(await page.inputValue("#wallet-name"), "Private");
  await submit(page, pass, pass);
  await page.locator("#download").waitFor();
  assert.equal(
    await page.evaluate(async () => (await (await import("./wallet-store.js")).loadWallet()).birthday),
    null,
  );
  const other = await context.newPage();
  await other.goto(page.url());
  await other.locator("#submit").waitFor();
  assert(await other.isChecked("#standard"));
  await chooseMode(other, "enhanced");
  await page.waitForFunction(() => document.querySelector("#enhanced").checked);
  assert(await page.isVisible("#download"));
  await other.close();
  await page.reload();
  await page.locator("#submit").waitFor();
  assert(await page.isChecked("#enhanced"));
});
console.log("Local creation skips RPC and scan preferences persist across tabs.");

// A saved scanner approval cannot request a new Chromium host permission
// during sign-in, or silently fall back to another RPC.
await exercise(async (page) => {
  await page.click("#switch");
  await select(page, "#file", native);
  await submit(page, pass);
  await ready(page);
  const url = PUBLIC_RPC;
  await page.evaluate(async (url) => {
    const { scannerApprovals, loadWallet } = await import("./wallet-store.js");
    const { thinDestination } = await import("./thin.js");
    await scannerApprovals("mainnet", await loadWallet(), {
      destination: thinDestination(url),
      allow: true,
    });
    localStorage.setItem("thinRPC", "https://scanner.invalid:9443/");
  }, url);
  // The previous implicit Thin default could leave a grant without a saved
  // mode. Compact must ignore it, including on sign-in and in the worker.
  await page.reload();
  await submit(page, pass);
  await ready(page);
  assert(await page.isChecked("#compact"));
  assert.equal(await page.getAttribute("#wallet-balance", "data-state"), "idle");
  assert(
    await page.evaluate(async (url) => {
      const { requireScanner } = await import("./wallet-store.js");
      const { thinDestination } = await import("./thin.js");
      return requireScanner("mainnet", 1, thinDestination(url), "thinScan").then(
        () => false,
        () => true,
      );
    }, url),
  );
  await chooseMode(page, "thin", "#receive-mode");
  await page.reload();
  await page.evaluate(() => {
    window.requests = 0;
    chrome.permissions.contains = async () => false;
    chrome.permissions.request = async () => {
      window.requests++;
      return false;
    };
  });
  await submit(page, pass);
  await ready(page);
  assert.equal(await page.getAttribute("#wallet-balance", "data-state"), "idle");
  await page.click("#lock");
  await page.evaluate((url) => localStorage.setItem("thinRPC", url), url);
  await submit(page, pass);
  await ready(page);
  await page.locator('#wallet-balance[data-state="error"]').waitFor();
  assert.equal(await page.evaluate(() => window.requests), 0);
  await page.click("#wallet-balance");
  assert.equal(await page.inputValue("#wallet-url"), url);
  assert.match(await page.innerText("#feedback"), /Chromium access/);
  assert(await page.isVisible("#forget-scanner"));
  await page.click("#scan");
  await page.getByText(/Allow access to the selected wallet RPC/).waitFor();
  assert.equal(await page.evaluate(() => window.requests), 1);
  await page.fill("#wallet-url", "https://scanner.invalid:8443/");
  await page.check("#thin-consent");
  await page.click("#scan");
  await page.getByText(/No pinned scanner key/).waitFor();
  assert.equal(await page.evaluate(() => window.requests), 1);
  // The same saved grant is usable only while Thin is selected.
  const allowed = () =>
    page.evaluate(async (url) => {
      const { requireScanner } = await import("./wallet-store.js");
      const { thinDestination } = await import("./thin.js");
      return requireScanner("mainnet", 1, thinDestination(url), "thinScan").then(
        () => true,
        () => false,
      );
    }, url);
  assert(await allowed());
  for (const mode of ["compact", "standard", "enhanced"]) {
    await chooseMode(page, mode, "#choose-scanning");
    assert(!(await allowed()));
    assert(await page.isHidden("#thin-fields"));
    assert(await page.isVisible("#local-info"));
    await page.click("#scan");
    await page.getByText(/Allow access to the selected wallet RPC/).waitFor();
    assert(await page.isChecked("#" + mode));
  }
  await chooseMode(page, "thin");
  assert(await allowed());
  assert(await page.isVisible("#forget-scanner"));
  await page.click("#forget-scanner");
  await page.locator("#thin-consent").waitFor();
  assert(!(await allowed()));
});
console.log("Automatic scans respect the exact server and existing Chromium permissions.");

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
  await page.click("#open-contacts");
  await page.fill("#contact-name", "Avery");
  await page.fill("#contact-address", main);
  await page.click("#contact-form .primary");
  await page.locator("#contact-list .contact-row").waitFor();
  await page.setViewportSize({ width: 320, height: 800 });
  assert(
    await page.evaluate(() => {
      const d = document.querySelector("#contacts");
      return d.scrollWidth <= d.clientWidth;
    }),
  );
  await page.click("#contacts-close");
  await chooseMode(page, "thin", "#receive-mode");
  await page.evaluate(() => localStorage.setItem("thinRPC", "http://127.0.0.1:9922/"));
  await choose("testnet");
  await page.locator("#confirmation").waitFor();
  assert(await page.isHidden("#wallet-balance"));
  assert(await page.isVisible("#test-warning"));
  await page.click("#switch");
  await select(page, "#file", native);
  await submit(page, pass);
  await page.getByText(/backup belongs to your other network/).waitFor();
  await select(page, "#file", backup);
  await submit(page, pass);
  const test = await ready(page);
  assert.notEqual(main, test);
  assert(await page.isChecked("#compact"));
  await chooseMode(page, "thin", "#receive-mode");
  await page.click("#open-contacts");
  assert.equal(await page.locator("#contact-list .contact-row").count(), 0);
  await page.click("#contacts-close");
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
  assert(await page.isHidden("#wallet-balance"));
  assert(await page.isHidden("#address"));
  await submit(page, pass);
  assert.equal(await ready(page), main);
  await page.click("#open-contacts");
  await page.locator("#contact-list .contact-row").click();
  assert.equal(await page.inputValue("#contact-address"), main);
  await page.fill("#contact-name", "Avery Jones");
  await page.click("#contact-form .primary");
  await page.getByText("Avery Jones", { exact: true }).waitFor();
  page.once("dialog", (d) => d.accept());
  await page.getByRole("button", { name: "Remove Avery Jones" }).click();
  await page.locator("#contact-list .contact-row").waitFor({ state: "detached" });
  await page.click("#contacts-close");
  await page.click("#account");
  assert.equal(await page.inputValue("#wallet-url"), "http://127.0.0.1:9922/");
  assert(!(await page.isChecked("#thin-consent")));
  await page.click("#wallet-public");
  assert.equal(await page.inputValue("#wallet-url"), PUBLIC_RPC);
  await choose("testnet");
  await submit(page, pass);
  assert.equal(await ready(page), test);
  await page.click("#wallet-picker");
  await page.click("#add-wallet");
  await page.fill("#wallet-name", "Test payments");
  await page.uncheck("#birthday");
  await submit(page, pass, pass);
  await page.locator("#download").waitFor();
  const testBackup = await download(page, "#download");
  await select(page, "#check-file", testBackup);
  const secondTest = await ready(page);
  assert.notEqual(secondTest, test);
  await choose("mainnet");
  await page.click("#more-wallets");
  await page.locator("#wallets[open]").waitFor();
  assert.deepEqual(await page.locator(".choose bdi").allInnerTexts(), ["Wallet 1"]);
  await page.click("#restore-wallet");
  await select(page, "#file", testBackup);
  await submit(page, pass);
  await page.getByText(/backup belongs to your other network/).waitFor();
  await choose("testnet");
  await page.locator("#more-wallets").waitFor();
  assert.equal(await page.innerText("#current-wallet"), "Test payments");
  await submit(page, pass);
  assert.equal(await ready(page), secondTest);
  await page.click("#wallet-picker");
  await page.locator("#wallets[open]").waitFor();
  await page.screenshot({ path: output + "/testnet-wallet-switcher.png" });
  console.log("Network switching locks and isolates wallets, scanner consent and RPC preferences.");
});

// Start with the actual v0.8 shape. These journal sentinels only exercise
// storage isolation. The real encrypted spending path is in thin-browser.mjs.
await exercise(async (page, context) => {
  await page.evaluate(async (backup) => {
    await new Promise((resolve, reject) => {
      const request = indexedDB.open("hegemon-wallet", 1);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction("wallet", "readwrite");
        const store = tx.objectStore("wallet");
        store.add(
          {
            backup: new Uint8Array(backup),
            verified: true,
            birthday: { height: 29, hash: "0x" + "11".repeat(32) },
            revision: 7,
            thinRevision: 1,
          },
          "primary",
        );
        store.add({ revision: 7, bytes: new Uint8Array([42]) }, "working");
        store.add({ revision: 1, ledger: "existing reservation" }, "thin");
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
        db.close();
      };
    });
    localStorage.setItem("thinRPC", "http://127.0.0.1:9911/");
  }, Array.from(native));
  const active = async (name) => {
    await page.locator("#current-wallet", { hasText: name }).waitFor();
    assert.equal(await page.innerText("#current-wallet"), name);
  };
  const pick = async (name) => {
    await page.click("#wallet-picker");
    await page.locator(".choose", { hasText: name }).click();
    await page.locator("#wallets").waitFor({ state: "hidden" });
    await active(name);
    assert.equal(await page.inputValue("#password"), "");
    assert.equal(await page.inputValue("#pay-password"), "");
    assert.equal(await page.isChecked("#thin-consent"), false);
  };
  await page.clock.install();
  await page.reload();
  await active("Wallet 1");
  await submit(page, pass);
  const first = await ready(page);
  await page.click("#wallet-picker");
  await page.click(".rename");
  await page.fill("#rename-input", "  Everyday  ");
  await page.press("#rename-input", "Enter");
  await active("Everyday");
  await page.click("#close-wallets");
  assert.equal(await ready(page), first);
  assert.deepEqual(await download(page, "#export"), native);
  await page.click("#account");
  assert(await page.isChecked("#compact"));
  assert(await page.isHidden("#thin-consent"));
  assert.equal(await page.inputValue("#wallet-url"), PUBLIC_RPC);
  await chooseMode(page, "thin", "#choose-scanning");
  assert.equal(await page.inputValue("#thin-from"), "29");
  assert.equal(await page.inputValue("#wallet-url"), "http://127.0.0.1:9911/");
  await page.check("#thin-consent");
  assert.equal(await page.locator("#scan-password").count(), 0);
  await page.click("#wallet-picker");
  await page.click("#add-wallet");
  assert(!(await page.isChecked("#thin-consent")));
  assert.equal(await page.inputValue("#address"), "");
  assert.equal(await page.inputValue("#wallet-name"), "Wallet 2");
  await page.uncheck("#birthday");
  const secondPass = "other disposable wallet";
  await page.fill("#wallet-name", "  eVeRyDaY ");
  await submit(page, secondPass, secondPass);
  await page
    .locator("#name-error")
    .filter({ hasText: /already exists/ })
    .waitFor();
  await page.fill("#wallet-name", "   ");
  await page.click("#submit");
  await page
    .locator("#name-error")
    .filter({ hasText: /visible characters/ })
    .waitFor();
  await page.fill("#wallet-name", "Savings");
  await submit(page, secondPass, secondPass);
  await page.locator("#download").waitFor();
  await active("Savings");
  const saved = page.waitForEvent("download");
  const secondBackup = await download(page, "#download");
  assert.equal((await saved).suggestedFilename(), "hegemon-wallet-2-Savings.db");
  assert(!secondBackup.equals(native));
  await select(page, "#check-file", native);
  await page.getByText(/does not match this wallet/).waitFor();
  await page.click("#wallet-picker");
  await page.locator("#wallets[open]").waitFor();
  assert.deepEqual(await page.locator(".choose small:visible").allInnerTexts(), [
    "Unlocked",
    "Backup needed",
  ]);
  await page.press("#close-wallets", "Escape");
  await pick("Everyday");
  assert.equal(await ready(page), first);
  await pick("Savings");
  assert(await page.isVisible("#download"));
  assert.equal(await page.inputValue("#address"), "");
  await select(page, "#check-file", secondBackup);
  const second = await ready(page);
  assert.notEqual(first, second);
  await page.click("#account");
  assert.equal(await page.inputValue("#wallet-url"), PUBLIC_RPC);
  assert.equal(await page.inputValue("#thin-from"), "0");
  await page.check("#thin-consent");
  await pick("Everyday");
  assert.equal(await ready(page), first);
  await page.click("#account");
  assert(!(await page.isChecked("#thin-consent")));
  await pick("Savings");
  assert.equal(await ready(page), second);
  // Working in Savings must not keep Everyday open indefinitely.
  await page.clock.fastForward(180000);
  await page.click("#account");
  await page.clock.fastForward(121000);
  assert(await page.isVisible("#scan"));
  await pick("Everyday");
  assert(await page.isVisible("#password"));
  assert.equal(await page.inputValue("#address"), "");
  assert(await page.isVisible("#lock"));
  await submit(page, secondPass);
  await page.getByText(/Incorrect passphrase/).waitFor();
  await submit(page, pass);
  assert.equal(await ready(page), first);
  await page.click("#wallet-picker");
  await page.click("#restore-wallet");
  await select(page, "#file", secondBackup);
  await submit(page, secondPass);
  await page.getByText(/already saved as/).waitFor();
  await page.fill("#wallet-name", "Travel fund");
  await select(page, "#file", backup);
  await submit(page, pass);
  assert.equal(await ready(page), original);
  await active("Travel fund");
  await pick("Everyday");
  assert.equal(await ready(page), first);
  await page.setViewportSize({ width: 1280, height: 830 });
  await page.click("#wallet-picker");
  await page.locator("#wallets[open]").waitFor();
  assert.deepEqual(await page.locator(".choose bdi").allInnerTexts(), [
    "Everyday",
    "Savings",
    "Travel fund",
  ]);
  assert.equal(await page.locator('.choose[aria-pressed="true"] bdi').innerText(), "Everyday");
  await page.screenshot({ path: output + "/wallet-switcher.png" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: output + "/wallet-switcher-narrow.png" });
  await page.keyboard.press("ArrowDown");
  assert.equal(await page.locator(".choose:focus bdi").innerText(), "Savings");
  await active("Everyday");
  await page.getByRole("button", { name: "Rename Savings" }).click();
  await page.fill("#rename-input", "Travel    FUND");
  await page.click("#save-name");
  await page
    .locator("#picker-error")
    .filter({ hasText: /already exists/ })
    .waitFor();
  await page.fill("#rename-input", "Rainy day");
  await page.click("#save-name");
  await page.locator(".choose", { hasText: "Rainy day" }).click();
  await active("Rainy day");
  assert.equal(await ready(page), second);
  await page.click("#lock");
  assert(await page.isHidden("#lock"));
  await pick("Everyday");
  assert(await page.isVisible("#password"));
  await pick("Rainy day");
  assert(await page.isVisible("#password"));
  await submit(page, secondPass);
  assert.equal(await ready(page), second);
  await page.reload();
  await active("Rainy day");
  await submit(page, secondPass);
  assert.equal(await ready(page), second);
  assert.deepEqual(await download(page, "#export"), secondBackup);

  // A selection in a second tab cannot change the first tab's active wallet.
  const other = await context.newPage();
  await other.goto(page.url());
  await other.click("#more-wallets");
  await other.locator(".choose", { hasText: "Everyday" }).click();
  await other.locator("#current-wallet", { hasText: "Everyday" }).waitFor();
  assert.equal(await ready(page), second);
  await active("Rainy day");
  await other.close();
  await page.bringToFront();
  await page.click("#wallet-picker");
  await page.getByRole("button", { name: "Rename Rainy day" }).click();
  const longName = "W".repeat(32);
  await page.fill("#rename-input", longName);
  await page.click("#save-name");
  await active(longName);
  await responsive(page);
  assert(
    await page.evaluate(
      () =>
        document.querySelector("#wallet-list").scrollWidth <=
        document.querySelector("#wallet-list").clientWidth,
    ),
  );
  await page.click("#close-wallets");
  await responsive(page);
  await page.click("#wallet-picker");
  await page.click("#add-wallet");
  await page.click("#cancel-add");
  await active(longName);
  assert.equal(await ready(page), second);

  const result = await page.evaluate(async () => {
    const { loadWallet, workingCopy, thinCopy, listWallets, scannerApprovals, renameWallet } =
      await import("./wallet-store.js");
    const first = await loadWallet("mainnet", 1);
    const second = await loadWallet("mainnet", 2);
    const destination = "http://127.0.0.1:9911/wallet-sync/v1/thin";
    const approve = { destination, allow: true };
    await scannerApprovals("mainnet", second, approve);
    await renameWallet("mainnet", 2, "Renamed");
    await thinCopy(second.backup, "mainnet", 2, 0, "second reservation");
    const failures = await Promise.allSettled([
      thinCopy(first.backup, "mainnet", 2),
      thinCopy(second.backup, "mainnet", 2, 0, "stale"),
      workingCopy(second.backup, undefined, undefined, "mainnet", 1),
      scannerApprovals("mainnet", { ...second, backup: first.backup }, approve),
      scannerApprovals("testnet", second, approve),
    ]);
    return [
      (await listWallets("mainnet")).wallets.length,
      (await thinCopy(first.backup, "mainnet", 1)).ledger,
      (await thinCopy(second.backup, "mainnet", 2)).ledger,
      (await workingCopy(first.backup)).bytes[0],
      (await scannerApprovals("mainnet", first)).length,
      (await scannerApprovals("mainnet", second)).join() === destination,
      failures.every((f) => f.status === "rejected"),
    ];
  });
  assert.deepEqual(result, [3, "existing reservation", "second reservation", 42, 0, true, true]);
});
console.log(
  "Named wallets, v0.8 storage, switch, rename, backups, consent and separate journals passed.",
);
