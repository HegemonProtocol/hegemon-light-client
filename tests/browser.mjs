import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { mkdir } from "node:fs/promises";
import { json, serve } from "./node.mjs";

const output = "test-results";
await mkdir(output, { recursive: true });
async function exercise(vectors) {
  // Start with the losing tip so the second node triggers a same-work reorg.
  const [rows, winner] = vectors
    ? [json("native"), json("fork")].sort((a, b) =>
        b.at(-1).latest.hash.localeCompare(a.at(-1).latest.hash),
      )
    : [[json("genesis")]];
  const rpc = await serve(rows);
  const second = winner && (await serve(winner));
  const extension = resolve(vectors ? "target/vectors" : "dist/chromium");
  let context;
  try {
    context = await chromium.launchPersistentContext("", {
      channel: "chromium",
      headless: true,
      ignoreDefaultArgs: ["--disable-extensions"],
      args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension],
    });
    context.setDefaultTimeout(10000);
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
    assert.deepEqual(permissions.origins, ["http://127.0.0.1/*"]);
    assert.deepEqual(permissions.permissions, []);
    if (!vectors) await page.screenshot({ path: output + "/extension.png", fullPage: true });

    await page.click("#settings");
    await page.fill("#primary", "http://example.org");
    await page.click("#configure button.primary");
    await page.locator("#problem").waitFor({ state: "visible" });
    const url = (!vectors && process.env.HGN_LOCAL_GENESIS_RPC) || rpc.url;
    assert.equal(new URL(url).hostname, "127.0.0.1");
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
        : "Chromium release opened with loopback-only access and matched the pinned native genesis.",
    );
  } finally {
    await context?.close();
    rpc.close();
    second?.close();
  }
}
await exercise(false);
await exercise(true);
