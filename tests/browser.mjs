import { bundleModule } from "../scripts/bundle.mjs";
import { PUBLIC_RPC, TESTNET_RPC } from "../extension/background-rpc.js";
import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { cp, mkdir, mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { json, serve, explorerReply } from "./node.mjs";
import { EXPLORER } from "../ops/lib/explorer.js";
import { CHECKPOINT_URL } from "../ops/lib/proofs.js";

const output = "test-results";
await mkdir(output, { recursive: true });

// Exercise the standalone verifier in a disposable extension, outside the wallet ZIP.
async function dashboard(vectors) {
  const dir = await mkdtemp(resolve(output, "dashboard-"));
  await cp("dist/chromium", dir, { recursive: true });
  for (const name of ["app.js", "index.html", "style.css", "store.js", "ledger.svg", "proof-worker.js"])
    await cp("extension/" + name, resolve(dir, name));
  for (const name of ["proofs.js", "verifier.js"]) await cp("ops/lib/" + name, resolve(dir, name));
  await cp(
    (vectors ? "target/vectors" : "dist/scanner") + "/verifier.wasm",
    resolve(dir, "verifier.wasm"),
  );
  await writeFile(resolve(dir, "chain.js"), await bundleModule("chain.js"));
  await cp("tests/dashboard-worker.js", resolve(dir, "worker.js"));
  return dir;
}

async function launch(extension) {
  const context = await chromium.launchPersistentContext("", {
    channel: "chromium",
    headless: true,
    ignoreDefaultArgs: ["--disable-extensions"],
    args: ["--mute-audio", "--disable-extensions-except=" + extension, "--load-extension=" + extension],
  });
  context.setDefaultTimeout(10000);
  return context;
}

async function exerciseIncompleteInstall() {
  const dir = await mkdtemp(resolve(output, "incomplete-"));
  let context;
  try {
    const fixture = await dashboard(false);
    await cp(fixture, dir, {
      recursive: true,
      filter: (file) => !file.endsWith(".wasm"),
    });
    await rm(fixture, { recursive: true });
    context = await launch(dir);
    const requests = [];
    context.on("request", (request) => {
      if (/^https?:/.test(request.url())) requests.push(request.url());
    });
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
    const page = await context.newPage();
    await page.goto(new URL("index.html", worker.url()).href);
    await page.getByText("Check installation", { exact: true }).waitFor();
    const message = await page.textContent("#notice");
    assert.match(message, /verifier\.wasm file is missing/);
    assert.match(message, /dist\/chromium/);
    assert.doesNotMatch(message, /cache|node|RPC/i);
    assert.equal(await page.textContent("#provider"), "");
    assert.equal(await page.isDisabled("#sync"), true);
    assert.equal(await page.isDisabled("#settings"), true);
    assert.equal(await page.locator("#notice button").count(), 0);
    await writeFile(resolve(dir, "verifier.wasm"), "invalid");
    await page.reload();
    await page.getByText(/Could not start verifier\.wasm/).waitFor();
    const opened = context.waitForEvent("page");
    await page.click("#wallet");
    const wallet = await opened;
    await wallet.fill("#password", "disposable test passphrase");
    await wallet.fill("#confirmation", "disposable test passphrase");
    await wallet.click("#submit");
    await wallet.getByText(/Wallet unavailable.*wallet\.wasm/).waitFor();
    assert.equal(await wallet.inputValue("#password"), "");
    assert.equal(await wallet.inputValue("#address"), "");
    assert.equal(
      await wallet.evaluate(
        async () => (await (await import("./wallet-store.js")).listWallets("mainnet")).wallets.length,
      ),
      0,
    );
    assert.deepEqual(requests, []);
    console.log(
      "Missing and invalid Wasm show local installation help without RPC calls or cache deletion.",
    );
  } finally {
    await context?.close();
    await rm(dir, { recursive: true, force: true });
  }
}

async function exercise(vectors) {
  // Start with the losing tip so the second node triggers a same-work reorg.
  const [rows, winner] = vectors
    ? [json("native"), json("fork")].sort((a, b) =>
        b.at(-1).latest.hash.localeCompare(a.at(-1).latest.hash),
      )
    : [[json("genesis")]];
  const rpc = await serve(rows);
  const second = winner && (await serve(winner));
  const extension = await dashboard(vectors);
  let context;
  try {
    context = await launch(extension);
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
    const errors = [];
    context.on("weberror", (e) => errors.push(e.error().message));
    const opened = context.waitForEvent("page");
    await worker.evaluate(() => openDashboard());
    const page = await opened;
    const status = async (value) => {
      await page.waitForFunction(
        (expected) => document.getElementById("state")?.textContent === expected,
        value,
      );
    };
    await page.setViewportSize({ width: 1320, height: 960 });
    await status("Ready to sync");
    if (vectors)
      await page.clock.setFixedTime(
        new Date(Math.max(rows.at(-1).latest.timestamp, winner.at(-1).latest.timestamp) + 60000),
      );
    await page.evaluate(() => document.fonts.ready);
    assert.equal(rpc.calls.length, 0);
    assert.equal(new URL(page.url()).protocol, "chrome-extension:");
    const origin = new URL(worker.url()).hostname;
    assert.equal(new URL(page.url()).hostname, origin);
    await worker.evaluate(() => openDashboard());
    assert.equal(context.pages().filter((p) => p.url() === page.url()).length, 1);
    const permissions = await worker.evaluate(() => chrome.permissions.getAll());
    assert.deepEqual(
      permissions.origins.sort(),
      ["http://127.0.0.1/*", PUBLIC_RPC + "*", TESTNET_RPC + "*"].sort(),
    );
    assert.deepEqual(permissions.permissions, []);
    if (!vectors) await page.screenshot({ path: output + "/extension.png", fullPage: true });

    await page.click("#settings");
    assert.equal(await page.inputValue("#primary"), PUBLIC_RPC);
    await page.fill("#primary", "http://example.org");
    await page.click("#configure button.primary");
    await page.locator("#problem").waitFor({ state: "visible" });
    const url = (!vectors && process.env.HGN_LOCAL_GENESIS_RPC) || rpc.url;
    assert.equal(new URL(url).hostname, "127.0.0.1");
    await page.click("#public-rpc");
    assert.equal(await page.inputValue("#primary"), PUBLIC_RPC);
    // Even an explicit RPC message from the dashboard is read-only.
    assert.equal(
      await page.evaluate(async (url) => {
        const { backgroundRequest } = await import("./background-rpc.js");
        try {
          await backgroundRequest({ op: "submit", url });
        } catch (e) {
          return e.message;
        }
      }, url),
      "Wallet requests require the wallet tab.",
    );
    assert.equal(rpc.calls.length, 0);
    await page.fill("#primary", url);
    await page.click("#configure button.primary");
    await page.click("#sync");
    await status(vectors ? "Headers checked" : "Genesis matched");
    assert.equal(await page.textContent("#height"), String(rows.length - 1));
    assert.equal(await page.locator("#rows tr").count(), rows.length);
    await page.getByRole("button", { name: "Inspect block " + (rows.length - 1) }).click();
    assert.ok((await page.textContent("#attributes")).includes(rows.at(-1).latest.hash));
    if (vectors) {
      await page.click("#select");
      const id = "0x" + rows.at(-1).chunk.chunk.slice(8, 104);
      await page.fill("#action", id);
      await page.click("#verify");
      await page.getByText(/Included in block 3/).waitFor();
      assert.ok(!JSON.stringify(rpc.calls).includes(id));
      await page.screenshot({ path: output + "/rehearsal.png", fullPage: true });
      await page.reload();
      await status("Restored from device");
      assert.equal(await page.textContent("#height"), "3");
      assert.equal(await page.inputValue("#action"), "");
      assert.equal(await page.getAttribute("#hash", "title"), rows.at(-1).latest.hash);
      await page.click("#settings");
      await page.fill("#secondary", second.url);
      await page.click("#configure button.primary");
      await page.click("#sync");
      await status("Check node reports");
      assert.match(await page.textContent("#notice"), /switched to a preferred fork/);
      await page.reload();
      await status("Restored from device");
      assert.equal(await page.getAttribute("#hash", "title"), winner.at(-1).latest.hash);
      assert.ok(!JSON.stringify(second.calls).includes(id));
      rows[0].header.chainId = "0x" + "00".repeat(32);
      winner[0].header.chainId = rows[0].header.chainId;
      await page.click("#sync");
      await status("Sync failed");
      assert.match(await page.textContent("#notice"), /Wrong network/);
      assert.equal(await page.textContent("#height"), "3");
    } else {
      await page.keyboard.press("Escape");
      await page.fill("#block", "1");
      await page.fill("#action", "0x" + "00".repeat(48));
      await page.click("#verify");
      await page.getByText(/Sync that block/).waitFor();
      // A real RPC outage must stay distinct from the installation error.
      await context.route(url, (route) => {
        assert.equal(route.request().serviceWorker()?.url(), worker.url());
        return route.abort("connectionrefused");
      });
      await page.click("#sync");
      await status("Sync failed");
      assert.match(await page.textContent("#notice"), /Could not reach the node/);
      await page.evaluate(async () => {
        const { openStore } = await import(chrome.runtime.getURL("store.js"));
        const db = await openStore(document.getElementById("hash").title);
        await db.save(1, [{}]);
      });
      await page.reload();
      await status("Cache verification failed");
      await page.getByRole("button", { name: "Discard cached headers" }).click();
      await status("Ready to sync");
      assert.equal(await page.textContent("#height"), "0");

      // Headless Chromium cannot answer a native permission dialog.
      // Simulate both choices and serve captured public blocks over CORS.
      const paths = [];
      const now = Math.max(Date.now(), json("explorer").blocks.at(-1).timestamp_ms);
      await page.clock.setFixedTime(new Date(now));
      await page.route(EXPLORER + "**", (route) => {
        const path = route.request().url().slice(EXPLORER.length);
        paths.push(path);
        return route.fulfill({
          json: explorerReply(path, now),
          headers: { "Access-Control-Allow-Origin": "*" },
        });
      });
      await page.evaluate(() => {
        chrome.permissions.request = async ({ origins }) => {
          window.requestedHosts = origins;
          return false;
        };
      });
      await page.click("#use-public");
      assert.equal(await page.inputValue("#primary"), EXPLORER);
      await page.click("#configure button.primary");
      await page.getByText(/Host access was declined/).waitFor();
      assert.deepEqual(await page.evaluate(() => window.requestedHosts), [
        "https://hegemonprotocol.com/*",
        new URL(CHECKPOINT_URL).origin + "/*",
      ]);
      assert.equal(paths.length, 0);
      await page.evaluate(() => {
        chrome.permissions.request = async ({ origins }) => {
          window.requestedHosts = origins;
          return true;
        };
      });
      await page.uncheck("#fast");
      await page.click("#configure button.primary");
      await page.getByText(/Nodes saved/).waitFor();
      assert.deepEqual(await page.evaluate(() => window.requestedHosts), [
        "https://hegemonprotocol.com/*",
      ]);
      assert.equal(paths.length, 0);
      await page.click("#sync");
      await status("Headers checked");
      assert.deepEqual(paths, ["status", "block/1?limit=1", "block/2?limit=1", "block/2?limit=1"]);
      assert.equal(await page.textContent("#height"), "2");
      assert.equal(await page.isVisible("#lookup"), false);
      assert.equal(await page.isVisible("#need-rpc"), true);
      await page.reload();
      await status("Restored from device");
      assert.equal(await page.getAttribute("#hash", "title"), json("explorer").blocks.at(-1).hash);
      assert.equal(await page.isVisible("#need-rpc"), true);
      assert.equal(paths.length, 4);
      const bundle = await readFile("tests/fixtures/smzl/502.bin");
      const checkpoint = json("smzl/502").block;
      const child = json("smzl/503").block;
      const when = Math.max(Date.now(), child.timestamp_ms);
      await page.clock.setFixedTime(new Date(when));
      await page.unroute(EXPLORER + "**");
      const requests = [];
      const headers = { "Access-Control-Allow-Origin": "*" };
      await page.route(CHECKPOINT_URL, (route) => {
        requests.push("proof");
        return route.fulfill({ body: bundle, headers, contentType: "application/octet-stream" });
      });
      await page.route(EXPLORER + "**", (route) => {
        const path = route.request().url().slice(EXPLORER.length);
        requests.push(path);
        const json =
          path === "status"
            ? {
                ...explorerReply(path, when),
                height: child.height,
                hash: child.hash,
                block_timestamp_ms: child.timestamp_ms,
              }
            : path === "block/2?limit=1"
              ? explorerReply(path, when)
              : { block: path === "block/502?limit=1" ? checkpoint : child };
        return route.fulfill({ json, headers });
      });
      await page.evaluate(() => {
        chrome.permissions.request = async () => true;
      });
      await page.click("#settings");
      assert.equal(await page.isChecked("#fast"), false);
      await page.check("#fast");
      await page.click("#configure button.primary");
      await page.click("#sync");
      await status("Headers checked");
      assert.deepEqual(requests, [
        "status",
        "proof",
        "block/502?limit=1",
        "block/2?limit=1",
        "block/503?limit=1",
        "block/503?limit=1",
      ]);
      assert.equal(await page.getAttribute("#hash", "title"), child.hash);
      assert.match(await page.textContent("#proof-status"), /STARK verified through block 502/);
      assert.equal(await page.locator("#rows tr").count(), 2);
      await page.click("#inspect-proof");
      assert.equal(await page.textContent("#details-title"), "Block 502");
      await page.keyboard.press("Escape");
      await page.reload();
      await status("Restored from device");
      assert.equal(requests.length, 6);
      assert.equal(await page.getAttribute("#hash", "title"), child.hash);
      assert.equal(await page.isVisible("#proof-summary"), true);
      await page.screenshot({ path: output + "/checkpoint.png", fullPage: true });
      await page.evaluate(async () => {
        const { openStore } = await import("./store.js");
        const { openVerifier } = await import("./verifier.js");
        const v = await openVerifier(await (await fetch("verifier.wasm")).arrayBuffer());
        const store = await openStore(v.network.tip.hash);
        const saved = await store.load();
        saved[0].proof[4782] ^= 4;
        await store.save(0, saved);
      });
      await page.reload();
      await status("Cache verification failed");
      assert.equal(await page.isDisabled("#sync"), true);
      await page.getByText("Discard cached headers").click();
      await status("Ready to sync");
      assert.equal(await page.textContent("#height"), "0");
      assert.equal(requests.length, 6);
    }
    for (const width of [320, 390, 768, 815, 1024, 1320]) {
      await page.setViewportSize({ width, height: 880 });
      assert.equal(
        await page.evaluate(() => document.body.scrollWidth <= innerWidth),
        true,
        "overflow at " + width,
      );
    }
    assert.deepEqual(errors, []);
    console.log(
      vectors
        ? "Chromium verified native CPU blocks and local inclusion, persisted a two-node reorg and rejected a changed genesis."
        : "Standalone dashboard opened with loopback and public RPC access and matched the pinned native genesis.",
    );
  } finally {
    await context?.close();
    await rm(extension, { recursive: true });
    rpc.close();
    second?.close();
  }
}
await exerciseIncompleteInstall();
await exercise(false);
await exercise(true);
