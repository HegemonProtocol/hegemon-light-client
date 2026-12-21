// Only disposable profiles, test credentials and test wallets. No live network.
import { PUBLIC_RPC, TESTNET_RPC } from "../extension/background-rpc.js";
import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const extension = resolve("dist/chromium");
const pass = "disposable test passphrase";
const native = await readFile("tests/fixtures/wallet-v20.bin");
const freshNative = await readFile("tests/fixtures/wallet-v20-fresh.bin");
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
  await page.focus("#password");
  const warning = page.getByText("Caps Lock is on", { exact: true });
  await page.dispatchEvent("#password", "keydown", { key: "A", modifierCapsLock: true });
  assert(await warning.isVisible());
  await page.focus("#confirmation");
  assert(await page.locator("#confirmation + .caps-lock").isVisible());
  await page.dispatchEvent("#confirmation", "keyup", { key: "CapsLock", modifierCapsLock: false });
  assert.equal(await warning.count(), 0);
  const other = await context.newPage();
  await other.goto(page.url());
  await other.locator("#confirmation").waitFor();
  await page.bringToFront();
  await submit(page, "short", "short");
  await page.getByText(/Use at least 12/).waitFor();
  await submit(page, pass, pass + "x");
  await page.getByText(/do not match/).waitFor();
  await submit(page, pass, pass);
  await page.locator("#download").waitFor();
  assert(await page.isHidden("#wallet-balance"));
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
  assert.deepEqual(saved, [["backup", "id", "name", "verified"], true, Array.from(backup), [], []]);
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
  await page.locator("#scan").waitFor();
  assert.equal(await page.locator("#choose-scanning").count(), 0);
});
// The same native test wallet before and after explicitly issuing address zero.
for (const fixture of [freshNative, native]) {
  await exercise(async (page) => {
    await page.click("#switch");
    await select(page, "#file", fixture);
    await submit(page, pass);
    const address = await ready(page);
    assert.equal(hash(address), "00eac1b27a53374fc19dff1796537e17f31d28dec947c84fb453533b3178bab4");
    await page.reload();
    await page.getByText("Unlock wallet", { exact: true }).first().waitFor();
    await submit(page, pass);
    assert.equal(await ready(page), address);
    assert.deepEqual(await download(page, "#export"), fixture);
  });
}
console.log(
  "Fresh profiles recovered browser and native Hegemon v20 backups, rejecting malformed files.",
);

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
  await page.evaluate(() => localStorage.setItem("compactRPC:mainnet:1", "http://127.0.0.1:9922/"));
  await page.evaluate(() =>
    localStorage.setItem("compactRPC:testnet:1", "https://static.77.36.222.5.clients.your-server.de/"),
  );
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
  await page.click("#open-contacts");
  assert.equal(await page.locator("#contact-list .contact-row").count(), 0);
  await page.click("#contacts-close");
  await responsive(page);
  await page.click("#account");
  assert.equal(await page.textContent("#wallet-url"), TESTNET_RPC);
  await page.click("#settings");
  assert.equal(await page.locator("#networks input[type=radio]").count(), 0);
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
  assert.equal(await page.textContent("#wallet-url"), "http://127.0.0.1:9922/");
  await page.click("#change-node");
  assert.equal(await page.locator("#node-list > div").count(), 2);
  await page.fill("#node-url", "http://example.org");
  await page.click("#add-node button");
  assert.match(await page.innerText("#node-error"), /HTTPS/);
  await page.fill("#node-url", "https://other.example.org");
  await page.click("#add-node button");
  assert.equal(await page.textContent("#wallet-url"), "https://other.example.org/");
  await page.click("#settings");
  assert.equal(await page.locator("#node-list > div").count(), 3);
  const size = page.viewportSize();
  await page.setViewportSize({ width: 320, height: 640 });
  assert(await page.locator("#networks").evaluate((dialog) => dialog.scrollWidth <= dialog.clientWidth));
  await page.setViewportSize(size);
  await page.getByRole("button", { name: "Remove http://127.0.0.1:9922/" }).click();
  assert.equal(await page.locator("#node-list > div").count(), 2);
  await page.locator("#node-list button").filter({ hasText: "Default node" }).click();
  assert.equal(await page.textContent("#wallet-url"), PUBLIC_RPC);
  await choose("testnet");
  await submit(page, pass);
  assert.equal(await ready(page), test);
  await page.click("#wallet-picker");
  await page.click("#add-wallet");
  await page.fill("#wallet-name", "Test payments");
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
  console.log("Network switching locks and isolates wallets, contacts and RPC preferences.");
});

// Start with the actual v0.8 shape. These journal sentinels only exercise
// storage isolation. The real encrypted spending path is in compact-browser.mjs.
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
            scanners: ["http://127.0.0.1:9911/wallet-sync/v1/thin"],
            birthday: { height: 29, hash: "0x" + "11".repeat(32) },
            revision: 7,
            thinRevision: 1,
          },
          "primary",
        );
        store.add("thin", "scanMode");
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
  assert.equal(await page.textContent("#wallet-url"), PUBLIC_RPC);
  assert.equal(await page.locator("#scan-password").count(), 0);
  await page.click("#wallet-picker");
  await page.click("#add-wallet");
  assert.equal(await page.inputValue("#address"), "");
  assert.equal(await page.inputValue("#wallet-name"), "Wallet 2");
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
  assert.equal(await page.textContent("#wallet-url"), PUBLIC_RPC);
  await pick("Everyday");
  assert.equal(await ready(page), first);
  await page.click("#account");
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
    const { loadWallet, loadPaymentState, saveReservations, listWallets, renameWallet } =
      await import("./wallet-store.js");
    const first = await loadWallet("mainnet", 1);
    const second = await loadWallet("mainnet", 2);
    await renameWallet("mainnet", 2, "Renamed");
    await saveReservations(second.backup, "mainnet", 2, 0, "second reservation");
    const failures = await Promise.allSettled([
      loadPaymentState(first.backup, "mainnet", 2),
      saveReservations(second.backup, "mainnet", 2, 0, "stale"),
      saveReservations(second.backup, "mainnet", 2, 1, ""),
      loadPaymentState(second.backup, "mainnet", 1),
    ]);
    const original = await loadPaymentState(first.backup, "mainnet", 1);
    const added = await loadPaymentState(second.backup, "mainnet", 2);
    return [
      (await listWallets("mainnet")).wallets.length,
      original.ledger,
      added.ledger,
      original.previous[0],
      added.previous === undefined,
      failures.every((f) => f.status === "rejected"),
    ];
  });
  assert.deepEqual(result, [3, "existing reservation", "second reservation", 42, true, true]);

  // A missing legacy working copy must not make its reserved funds spendable.
  await assert.rejects(
    page.evaluate(async () => {
      const { loadWallet, loadPaymentState } = await import("./wallet-store.js");
      const { backup } = await loadWallet("mainnet", 1);
      await new Promise((resolve, reject) => {
        const request = indexedDB.open("hegemon-wallet", 1);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const tx = db.transaction("wallet", "readwrite");
          tx.objectStore("wallet").delete("working");
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(tx.error);
          db.close();
        };
      });
      await loadPaymentState(backup, "mainnet", 1);
    }),
    /Wallet journal mismatch/,
  );
});
console.log("Named wallets, v0.8 storage, switch, rename, backups and separate journals passed.");
