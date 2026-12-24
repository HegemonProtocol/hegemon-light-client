// Real Google Chrome and a fixed, read-only mainnet Compact endpoint.
// node tests/bench-chrome-local.mjs --before /abs/old/chromium --after /abs/new/chromium \
//   --rpc http://127.0.0.1:PORT/ --runs 3
import { chromium } from "playwright-core";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { GENESIS, walletClient } from "../extension/rpc.js";

const { values } = parseArgs({
  options: Object.fromEntries(
    ["before", "after", "candidate", "combined", "chrome", "rpc", "runs"].map((key) => [
      key,
      { type: "string" },
    ]),
  ),
});
const chrome = values.chrome ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const runs = Number(values.runs ?? 3);
const builds = { before: values.before, after: values.after };
if (values.candidate || values.combined) {
  builds.candidate = values.candidate;
  builds.combined = values.combined;
}
const reads = new Set([
  "chain_getBlockHash",
  "chain_getHeader",
  "hegemon_latestBlock",
  "rpc_methods",
  "hegemon_nodeConfig",
  "hegemon_privateSpendParameters",
]);
class BenchmarkError extends Error {}
const check = (ok, message) => {
  if (!ok) throw new BenchmarkError(message);
};
check(Number.isSafeInteger(runs) && runs > 0, "Expected a positive round count");
check(
  [chrome, ...Object.values(builds)].every((path) => path && isAbsolute(path)),
  "Use absolute paths for Chrome and every extension directory",
);
check(/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(values.rpc), "Use a numeric loopback Compact root");
const root = new URL(values.rpc).href;
const node = walletClient(root);
const pass = randomBytes(32).toString("hex");
let stage = "mainnet preflight",
  version;
const backup = (buffer) => ({ name: "benchmark.db", mimeType: "application/octet-stream", buffer });
const median = (numbers) => {
  const sorted = [...numbers].sort((a, b) => a - b);
  return (sorted[Math.floor((numbers.length - 1) / 2)] + sorted[Math.floor(numbers.length / 2)]) / 2;
};
async function buildHash(path) {
  const hash = createHash("sha256");
  for (const file of (await readdir(path, { recursive: true, withFileTypes: true }))
    .filter((f) => f.isFile())
    .map((f) => relative(path, join(f.parentPath, f.name)))
    .sort()) {
    hash
      .update(file)
      .update("\0")
      .update(
        createHash("sha256")
          .update(await readFile(join(path, file)))
          .digest(),
      );
  }
  return hash.digest("hex");
}
async function verifyPin(pin) {
  // The local index briefly pauses reads during refresh. Only retry these
  // out-of-band checks. The extension's own retries stay in the timed sample.
  for (let attempt = 0; ; attempt++) {
    try {
      if (!pin) check(!(await node.capabilities()).canSubmit, "Read-only endpoint required");
      const { height, hash } = await node.tip();
      check(
        height > 0 &&
          (!pin || (height === pin.height && hash === pin.hash)) &&
          (await node.hashAt(height)) === hash,
        "Compact endpoint changed its pinned tip",
      );
      return { height, hash };
    } catch (error) {
      if (error.code !== 503 || attempt >= 6) throw error;
      await sleep(5000);
    }
  }
}

function permit(req, stats) {
  const url = req.url();
  if (!url.startsWith(root)) return false;
  if (req.method() === "GET") {
    const match = /^wallet-sync\/v1\/compact\/(\d+)\/(\d+)$/.exec(url.slice(root.length));
    if (!match) return false;
    stats.ranges++;
    if (match[1] === "1") stats.genesis = true;
    return true;
  }
  if (url !== root || req.method() !== "POST") return false;
  const requests = [req.postDataJSON()].flat();
  for (const { method, params } of requests) {
    if (!reads.has(method) || !Array.isArray(params)) return false;
    if (
      method === "chain_getHeader"
        ? params.length !== 1 || params[0] !== GENESIS
        : method === "chain_getBlockHash"
          ? params.length !== 1 || !Number.isSafeInteger(params[0])
          : params.length !== 0
    )
      return false;
  }
  stats.rpc += requests.length;
  return requests.length > 0;
}

async function profile(extension, run) {
  const dir = await mkdtemp(join(tmpdir(), "hegemon-chrome-bench-"));
  let context;
  try {
    stage = "Google Chrome launch";
    context = await chromium.launchPersistentContext(join(dir, "profile"), {
      executablePath: chrome,
      headless: true,
      chromiumSandbox: true,
      downloadsPath: join(dir, "downloads"),
      ignoreDefaultArgs: ["--disable-extensions"],
      args: [
        "--enable-unsafe-extension-debugging",
        "--disable-background-networking",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      ],
    });
    const browser = context.browser();
    version ??= browser.version();
    check(browser.version() === version, "Chrome version changed");
    const stats = { rpc: 0, ranges: 0, genesis: false };
    let blocked = false,
      fault = false;
    context.on("weberror", () => {
      fault = true;
    });
    await context.route(/^https?:/, (route) => {
      let allowed = false;
      try {
        allowed = permit(route.request(), stats);
      } catch {
        /* Reject malformed requests. */
      }
      if (allowed) return route.continue();
      blocked = true;
      return route.abort();
    });
    stage = "Chrome Extensions.loadUnpacked";
    const cdp = await browser.newBrowserCDPSession();
    const { id } = await cdp.send("Extensions.loadUnpacked", { path: extension });
    check(/^[a-p]{32}$/.test(id), "Missing extension ID");
    stage = "opening the mainnet wallet";
    const page = await context.newPage();
    await page.goto("chrome-extension://" + id + "/wallet.html");
    await page.locator("#password").waitFor();
    check((await page.textContent("#network-name")) === "Mainnet", "Wrong network");
    const tabbed = (await page.locator("#tabs").count()) === 1;
    const result = await run(page, stats, tabbed);
    check(!blocked && !fault, "Unexpected extension request or page error");
    return result;
  } finally {
    try {
      await context?.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

// Keep older builds usable as the baseline. They open on the address and
// reach the balance through Account. New builds open directly on Home.
async function addressAndHome(page, tabbed) {
  if (!tabbed) {
    await page.locator("#account").waitFor();
    const address = await page.inputValue("#address");
    await page.click("#account");
    return address;
  }
  await page.locator("#home").waitFor();
  await page.click('.tab[data-tab="receive"]:visible');
  await page.locator("#receive-code[data-code]").waitFor();
  const address = await page.inputValue("#address");
  const code = createHash("sha256").update(address).digest("hex").slice(0, 12).toUpperCase();
  check(
    (await page.getAttribute("#receive-code", "data-code")) === code.match(/.{4}/g).join(" "),
    "Receive check code does not match the address",
  );
  await page.click('.tab[data-tab="home"]:visible');
  await page.locator("#home").waitFor();
  return address;
}

async function create(page, stats, tabbed) {
  stage = "disposable wallet generation";
  await page.fill("#confirmation", pass);
  await page.fill("#password", pass);
  await page.click("#submit");
  await page.locator("#download").waitFor();
  const saved = page.waitForEvent("download");
  await page.click("#download");
  const bytes = await readFile(await (await saved).path());
  check(bytes.length === 948 && bytes.readUInt32LE() === 20, "Expected a fresh v20 wallet");
  await page.setInputFiles("#check-file", backup(bytes));
  if (tabbed) await page.click("#open-wallet");
  const address = await addressAndHome(page, tabbed);
  check(!stats.rpc && !stats.ranges, "Wallet creation contacted the node");
  check(address.length === 2672, "Unexpected browser address");
  return { bytes, address };
}

// Start on the real click, stop on the extension's completed DOM state. Exclude
// Playwright's actionability waits, selector polling and the post-scan assertions.
async function elapsed(page, unlock, refresh) {
  const selector = unlock ? "#submit" : refresh ? "#refresh" : "#scan";
  await page.evaluate(
    ({ selector, unlock }) => {
      const bar = document.querySelector("#wallet-balance");
      const inventory = document.querySelector("#inventory, #home");
      const feedback = document.querySelector("#feedback");
      window.benchmarkDone = new Promise((resolve) => {
        document.querySelector(selector).addEventListener(
          "click",
          () => {
            const start = performance.now();
            const timer = setTimeout(() => finish(false), 1800000);
            function finish(ok) {
              observer.disconnect();
              clearTimeout(timer);
              resolve(ok ? performance.now() - start : null);
            }
            const observer = new MutationObserver(() => {
              if (bar.dataset.state === "error" || feedback.classList.contains("error")) finish(false);
              else if (bar.dataset.state === "ready" && (unlock || !inventory.hidden)) finish(true);
            });
            for (const el of [bar, inventory, feedback]) observer.observe(el, { attributes: true });
          },
          { capture: true, once: true },
        );
      });
    },
    { selector, unlock },
  );
  await page.click(selector);
  const ms = await page.evaluate(() => window.benchmarkDone);
  check(Number.isFinite(ms), "Scan failed or timed out");
  return ms;
}

async function checkHome(page, pin) {
  check(
    (await page.textContent("#at-block")) === "Updated at block " + pin.height &&
      (await page.getAttribute("#wallet-balance", "data-notes")) === "0" &&
      (await page.textContent("#available")) === "0.00000000" &&
      (await page.isHidden("#details")) &&
      (await page.isVisible("#activity-empty")),
    "Unexpected Home tip, balance or activity",
  );
  check(
    (await page.isDisabled("#send")) && /read-only/.test(await page.textContent("#hold")),
    "Expected read-only Home",
  );
  await page.click('.tab[data-tab="send"]:visible');
  check(
    (await page.isHidden("#compose")) && /read-only/.test(await page.innerText("#send-hold-text")),
    "Expected read-only Send",
  );
  await page.click("#send-home");
}

async function scan(page, stats, tabbed, fixture, pin) {
  stage = "restoring disposable backup";
  await page.click("#switch");
  await page.setInputFiles("#file", backup(fixture.bytes));
  await page.fill("#password", pass);
  await page.click("#submit");
  check((await addressAndHome(page, tabbed)) === fixture.address, "Restore changed identity");
  check(!stats.rpc && !stats.ranges, "Wallet restore contacted the node");
  await page.click("#change-node");
  await page.fill("#node-url", root);
  await page.click("#add-node button");
  check((await page.textContent("#wallet-url")) === root, "Wrong Compact root");
  const samples = {};
  for (const phase of ["first", "repeat", "unlock"]) {
    stage = phase + " scan";
    const unlock = phase === "unlock";
    if (!tabbed && phase === "repeat") await page.click("#again");
    if (unlock) {
      await page.reload();
      await page.fill("#password", pass);
    } else if (!tabbed) check(!(await page.isChecked("#compact-reset")), "Unexpected forced rescan");
    await verifyPin(pin);
    Object.assign(stats, { rpc: 0, ranges: 0, genesis: false });
    const ms = await elapsed(page, unlock, tabbed && phase === "repeat");
    if (unlock) {
      check((await addressAndHome(page, tabbed)) === fixture.address, "Reopen changed identity");
    }
    if (tabbed) await checkHome(page, pin);
    else {
      check(
        (await page.textContent("#at-block")) ===
          "Block " + pin.height + " · 0 available notes · full history",
        "Unexpected scanned tip or notes",
      );
      for (const field of ["available", "reserved", "immature"])
        check((await page.textContent("#" + field)) === "0.00000000", "Unexpected balance");
      check(
        (await page.textContent("#attempts")) === "0 pending · 0 included" &&
          (await page.isDisabled("#send")) &&
          /read-only/.test(await page.textContent("#feedback")),
        "Expected read-only empty history",
      );
    }
    check(
      stats.rpc > 0 && (phase === "first" ? stats.genesis : stats.ranges === 0),
      "Unexpected scan traffic",
    );
    await verifyPin(pin);
    samples[phase] = { ms, rpc: stats.rpc, compactPages: stats.ranges };
    console.error(phase, ms.toFixed(1) + " ms", stats.ranges + " Compact requests");
  }
  return samples;
}

async function main() {
  const pin = await verifyPin();
  const hashes = {};
  for (const key in builds) hashes[key] = await buildHash(builds[key]);
  const fixture = await profile(builds.before, create);
  const results = [];
  // Rotate through a balanced order. Each build runs once per position and
  // follows every other build once over four rounds of a four-build comparison.
  const order = builds.combined
    ? [
        ["before", "candidate", "combined", "after"],
        ["candidate", "after", "before", "combined"],
        ["after", "combined", "candidate", "before"],
        ["combined", "before", "after", "candidate"],
      ]
    : [
        ["before", "after"],
        ["after", "before"],
      ];
  try {
    for (let i = 0; i < runs; i++) {
      for (const key of order[i % order.length]) {
        console.error("Round", i + 1, key);
        const samples = await profile(builds[key], (page, stats, tabbed) =>
          scan(page, stats, tabbed, fixture, pin),
        );
        results.push({ round: i + 1, build: key, ...samples });
      }
    }
  } finally {
    fixture.bytes.fill(0);
  }
  const medianMs = {};
  for (const key in builds) {
    check(hashes[key] === (await buildHash(builds[key])), "Build changed while benchmarking");
    medianMs[key] = {};
    for (const phase of ["first", "repeat", "unlock"])
      medianMs[key][phase] = median(results.filter((r) => r.build === key).map((r) => r[phase].ms));
  }
  console.log(
    JSON.stringify(
      {
        chromeVersion: version,
        buildHashes: hashes,
        pin,
        runs,
        identicalEmptyBalances: true,
        medianMs,
        results,
      },
      null,
      2,
    ),
  );
}
process.umask(0o077);
main().catch((error) => {
  // Playwright error logs can contain typed credentials and temporary paths.
  const detail = error instanceof BenchmarkError ? " " + error.message : "";
  console.error("Benchmark stopped during " + stage + "." + detail);
  process.exitCode = 1;
});
