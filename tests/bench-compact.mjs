// Replay a fixed public mainnet capture over loopback using a disposable wallet.
import { chromium } from "playwright-core";
import { cp, mkdtemp, open, readFile, rm } from "node:fs/promises";
import { resolve, join } from "node:path";
import assert from "node:assert/strict";
import { json, load, replayRpc, serve } from "./node.mjs";
import { follower } from "../ops/public-rpc/index.mjs";
import { compactIndex, compactHandler } from "../ops/public-rpc/compact.mjs";

const [capture] = process.argv.slice(2);
if (!capture) throw Error("Provide a path to a mainnet JSON or JSONL capture.");
const rows = [json("genesis")];
if (capture.endsWith(".jsonl")) {
  const file = await open(capture);
  for await (const line of file.readLines()) rows.push(JSON.parse(line));
} else rows.push(...JSON.parse(await readFile(capture)));
for (const row of rows) row.latest.state_root = rows[0].latest.state_root;
console.log("Replay", rows.length - 1, rows.at(-1).latest.hash);
const { config, parameters } = json("wallet-identity");
const extra = {
  rpc_methods: { methods: ["chain_getBlockActionsChunk", "hegemon_submitAction"] },
  hegemon_nodeConfig: config,
  hegemon_privateSpendParameters: parameters,
};
const root = await mkdtemp(resolve("test-results/bench-"));
const extension = join(root, "extension");
let context, index, rpc;
try {
  await cp(resolve("dist/chromium"), extension, { recursive: true });
  index = compactIndex();
  const sync = await follower(index, replayRpc(rows), await load());
  assert(await sync.refresh());
  assert.equal(index.tip.hash, rows.at(-1).latest.hash);
  rpc = await serve(rows, extra, { wallet: compactHandler(index) });
  context = await chromium.launchPersistentContext(join(root, "browser"), {
    channel: "chromium",
    headless: true,
    ignoreDefaultArgs: ["--disable-extensions"],
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension],
  });
  await context.route(/^https?:/, (r) =>
    r.request().url().startsWith(rpc.url) ? r.continue() : r.abort(),
  );
  const service = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  const page = await context.newPage();
  page.on("pageerror", (e) => console.error(e.message));
  await page.goto(new URL("wallet.html", service.url()).href);
  await page.click("#switch");
  await page.setInputFiles("#file", {
    name: "fixture.db",
    mimeType: "application/octet-stream",
    buffer: await readFile("tests/fixtures/wallet-v20.bin"),
  });
  await page.fill("#password", "disposable test passphrase");
  await page.click("#submit");
  await page.click("#account");
  await page.click("#change-node");
  await page.fill("#node-url", rpc.url);
  await page.click("#add-node button");
  assert.equal(await page.textContent("#wallet-url"), rpc.url);
  for (const run of ["cold", "repeat"]) {
    const { requests, bytes } = rpc.metrics;
    const start = performance.now();
    const report = setInterval(
      () =>
        page
          .textContent("#feedback")
          .then((text) => console.log(text, rpc.metrics.bytes))
          .catch(() => {}),
      60000,
    );
    try {
      await page.click("#scan");
      await page.waitForFunction(
        () =>
          !document.getElementById("inventory").hidden ||
          document.getElementById("feedback").classList.contains("error"),
        undefined,
        { timeout: 3600000 },
      );
      const elapsedMs = Math.round(performance.now() - start);
      assert(await page.isVisible("#inventory"), await page.textContent("#feedback"));
      const block = await page.textContent("#at-block");
      assert(block.startsWith("Block " + (rows.length - 1) + " "), block);
      assert.equal(await page.textContent("#available"), "0.00000000");
      console.log(
        JSON.stringify({
          run,
          elapsedMs,
          requests: rpc.metrics.requests - requests,
          responseBytes: rpc.metrics.bytes - bytes,
          block,
        }),
      );
      if (run === "cold") await page.click("#again");
    } finally {
      clearInterval(report);
    }
  }
} finally {
  await context?.close();
  index?.stop();
  rpc?.close();
  await rm(root, { recursive: true, force: true });
}
