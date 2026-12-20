import { chooseMode } from "./mode.mjs";
// Real scan, proof, journal, submission and acknowledgement. Replace only
// header/body acquisition with synthetic history, and use loopback for RPC.
import { chromium } from "playwright-core";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { resolve, join } from "node:path";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { json } from "./node.mjs";
import { gateway } from "../ops/public-rpc/gateway.mjs";

const pass = "disposable test passphrase";
const { config, parameters } = json("wallet-identity");
await mkdir("test-results", { recursive: true });
const root = await mkdtemp(resolve("test-results/benchmark-"));
const extension = resolve("dist/chromium");
async function fixture() {
  execFileSync(
    "cargo",
    [
      "test",
      "--manifest-path",
      "wallet-reference/Cargo.toml",
      "--locked",
      "--release",
      "tests::browser_fixture",
      "--",
      "--exact",
      "--ignored",
    ],
    { env: { ...process.env, HGN_TEST_DIR: root } },
  );
  return JSON.parse(await readFile(join(root, "inputs.json")));
}
const { blocks, recipient } = await fixture();
assert.equal(blocks.length, 121);
const responses = {
  rpc_methods: { methods: ["chain_getBlockActionsChunk", "hegemon_submitAction"] },
  hegemon_nodeConfig: config,
  hegemon_privateSpendParameters: parameters,
};
let count = 0,
  receipt,
  included;
const receiver = createServer(async (req, res) => {
  try {
    let data = "";
    for await (const buf of req) data += buf;
    assert(!data.includes(pass) && !data.includes("shca1"));
    async function respond(q) {
      let result = responses[q.method];
      if (q.method === "hegemon_submitAction") {
        assert.equal(++count, 1);
        const payload = Buffer.from(q.params[0].public_args, "base64");
        assert.equal(payload.subarray(0, 8).toString(), "HGPSLC02");
        console.log("Loopback received", payload.length, "bytes of public arguments");
        await writeFile(join(root, "public-carrier.bin"), payload);
        const native = await fixture();
        receipt = native.receipt;
        included = native.blocks.at(-1);
        assert.equal(included.header.height, 122);
        result = { success: true, tx_hash: receipt };
      }
      assert(result);
      return { jsonrpc: "2.0", id: q.id, result };
    }
    const body = JSON.parse(data);
    const reply = Array.isArray(body) ? await Promise.all(body.map(respond)) : await respond(body);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(reply));
  } catch {
    res.writeHead(500);
    res.end();
  }
}).listen(0, "127.0.0.1");
await once(receiver, "listening");
const proxy = gateway("http://127.0.0.1:" + receiver.address().port + "/").listen(0, "127.0.0.1");
await once(proxy, "listening");
const url = "http://127.0.0.1:" + proxy.address().port + "/";
let context;
try {
  context = await chromium.launchPersistentContext(join(root, "profile"), {
    channel: "chromium",
    headless: true,
    ignoreDefaultArgs: ["--disable-extensions"],
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension],
  });
  // This profile must never be able to submit to a public node.
  await context.route(/^https?:/, (route) =>
    route.request().url() === url ? route.continue() : route.abort(),
  );
  const service = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  const page = await context.newPage();
  await page.goto(new URL("wallet.html", service.url()).href);
  console.log("Chromium", context.browser().version());
  await page.evaluate((rows) => {
    window.historyRows = rows;
    const RealWorker = window.Worker;
    window.Worker = class {
      constructor(name, opts) {
        if (name !== "wallet-network.js") {
          const w = new RealWorker(name, opts);
          w.addEventListener("message", ({ data }) => {
            if (data?.ok?.ready) window.measurement = data.ok;
          });
          return w;
        }
      }
      postMessage(q) {
        const rows = window.historyRows;
        const genesis = rows[0].header.parent;
        const hash = (h) => (h === 0 ? genesis : rows[h - 1]?.header.hash);
        let ok;
        if (q.op === "start")
          ok = {
            height: rows.length,
            hash: hash(rows.length),
            genesis,
            checkpoint: 0,
            timestampMs: Date.now(),
          };
        else if (q.op === "check") ok = { behind: 0 };
        else if (q.op === "matches") ok = hash(q.height) === q.hash;
        else if (q.op === "chunk") ok = { ...rows[q.height - 1], last: true };
        else throw Error("Unexpected command");
        queueMicrotask(() => this.onmessage({ data: { ok } }));
      }
      terminate() {}
    };
  }, blocks);
  await page.click("#switch");
  await page.setInputFiles("#file", {
    name: "backup.db",
    mimeType: "application/octet-stream",
    buffer: await readFile("tests/fixtures/wallet-v20.bin"),
  });
  await page.fill("#password", pass);
  await page.click("#submit");
  await page.click("#account");
  async function inventory() {
    await page.waitForFunction(
      () =>
        !document.getElementById("inventory").hidden ||
        document.getElementById("feedback").classList.contains("error"),
      undefined,
      { timeout: 45 * 60 * 1000 },
    );
    if (!(await page.isVisible("#inventory"))) throw Error(await page.textContent("#feedback"));
  }
  async function scan() {
    await page.fill("#wallet-url", url);

    await page.click("#scan");
    await inventory();
  }
  const start = performance.now();
  await chooseMode(page, "standard");
  await scan();
  assert.equal(await page.textContent("#available"), "4.00000000");
  assert(await page.isHidden("#send"));
  await chooseMode(page, "enhanced", "#verify-balance");
  await scan();
  assert.equal(await page.textContent("#available"), "4.00000000");
  console.log("121 synthetic blocks in both modes in", Math.round(performance.now() - start), "ms");
  await page.click("#send");
  await page.fill("#destination", recipient);
  await page.fill("#amount", "1");
  await page.fill("#fee", "0.00005");
  await page.click("#compose button.primary");
  await page.fill("#pay-password", pass);
  assert.equal(await page.inputValue("#wallet-url"), url);
  console.log("Proving and checking the private spend in Chromium");
  await page.click("#confirm-send");
  await inventory();
  const { proofMs, memoryBytes, threads } = await page.evaluate(() => window.measurement);
  assert(proofMs > 0 && memoryBytes > 0 && threads >= 1 && threads <= 4);
  console.log(
    "Browser proof",
    proofMs,
    "ms,",
    threads,
    "threads, WASM linear memory",
    memoryBytes,
    "bytes",
  );
  assert.equal(count, 1);
  assert.equal(await page.textContent("#reserved"), "4.00000000");
  assert.equal(await page.isDisabled("#send"), true);
  assert.ok((await page.textContent("#sent")).endsWith(receipt));
  await page.click("#again");
  await chooseMode(page, "standard");
  await scan();
  assert.equal(await page.textContent("#reserved"), "4.00000000");
  await chooseMode(page, "enhanced", "#verify-balance");
  await scan();
  assert.equal(await page.textContent("#reserved"), "4.00000000");
  await page.evaluate((row) => window.historyRows.push(row), included);
  await page.click("#again");
  await chooseMode(page, "standard");
  await scan();
  assert.equal(await page.textContent("#available"), "2.99995000");
  assert.match(await page.textContent("#attempts"), /1 included/);
  await chooseMode(page, "enhanced", "#verify-balance");
  await scan();
  assert.equal(await page.textContent("#available"), "2.99995000");
  assert.match(await page.textContent("#attempts"), /1 included/);
  await page.evaluate(() => {
    window.historyRows.pop();
  });
  await page.click("#again");
  await scan();
  assert.equal(await page.textContent("#reserved"), "4.00000000");
  assert.equal(count, 1);
  await page.click("#lock");
  console.log(
    "Native verification, exact receipt, restart, change, inclusion, rollback and no replay passed.",
  );
} finally {
  await context?.close();
  proxy.close();
  receiver.close();
  await rm(root, { recursive: true, force: true });
}
