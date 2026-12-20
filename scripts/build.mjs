import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  readdirSync,
  existsSync,
  renameSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { bundleModule } from "./bundle.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { zipSync } from "fflate";
import { SMZL } from "../extension/rpc.js";
import { openVerifier } from "../ops/lib/verifier.js";
import { browserWallet } from "./browser-wallet.mjs";

process.chdir(fileURLToPath(new URL("..", import.meta.url)));
const vectors = process.argv.includes("--vectors");
const target = "wasm32-unknown-unknown";
const features = vectors ? ["--features", "native-vectors"] : [];
// Rust panic locations survive symbol stripping. Use stable paths for the
// packaged module even when the checkout, Cargo cache and toolchain move.
const sysroot = execFileSync("rustc", ["--print", "sysroot"], { encoding: "utf8" }).trim();
// With rust-src installed, rustc substitutes an absolute source path for
// /rustc/<hash>. Restore the standard spelling used by minimal toolchains.
const version = execFileSync("rustc", ["-vV"], { encoding: "utf8" });
const revision = /^commit-hash: ([0-9a-f]{40})$/m.exec(version)?.[1];
assert.ok(revision, "Use the pinned Rust release toolchain");
const rustSource = join(sysroot, "lib", "rustlib", "src", "rust");
const cargoHome = resolve(process.env.CARGO_HOME || join(homedir(), ".cargo"));
const flags = [
  "--remap-path-prefix=" + process.cwd() + "=/client",
  "--remap-path-prefix=" + cargoHome + "=/cargo",
  "--remap-path-prefix=" + sysroot + "=/rust",
  "--remap-path-prefix=" + rustSource + "=/rustc/" + revision,
];
const env = {
  ...process.env,
  CARGO_NET_GIT_FETCH_WITH_CLI: "true",
  CARGO_ENCODED_RUSTFLAGS: [...flags, "-C", "link-arg=--max-memory=268435456"].join("\x1f"),
};
const cargo = (args, opts) => execFileSync("cargo", args, { env, maxBuffer: 16 * 1024 * 1024, ...opts });
cargo(
  [
    "build",
    "--workspace",
    "--target",
    target,
    "--release",
    "--locked",
    "--no-default-features",
    ...features,
  ],
  {
    stdio: "inherit",
  },
);
const meta = JSON.parse(
  cargo([
    "metadata",
    "--format-version",
    "1",
    "--locked",
    "--offline",
    "--filter-platform",
    target,
    ...features,
  ]),
);
const wasm = readFileSync(join(meta.target_directory, target, "release", "hegemon_light_client.wasm"));
const wallet = readFileSync(join(meta.target_directory, target, "release", "hegemon_wallet_wasm.wasm"));

assert.deepEqual(WebAssembly.Module.imports(new WebAssembly.Module(wallet)), []);
for (const path of [process.cwd(), cargoHome, sysroot]) {
  assert.ok(!wasm.includes(path + "/"), "The verifier contains a local build path");
  assert.ok(!wallet.includes(path + "/"), "The wallet contains a local build path");
}
const { network } = await openVerifier(wasm);
assert.equal(
  network.tip.hash,
  vectors
    ? "0x2e409dc98fa26e44f4be3bd868f707ca478556d408f9bf2a46a75d7429c80ee0"
    : "0x25650fe1ceeb2ce946fbab2d3a3b5d7f0c624f4d9832879fdae2e60d8f6202b3",
);

if (!vectors) {
  const scanner = "dist/scanner";
  mkdirSync(scanner, { recursive: true });
  writeFileSync(join(scanner, "verifier.wasm"), wasm);

  for (const key of ["chainId", "rulesHash"]) assert.equal(SMZL[key], network[key]);
  for (const key of Object.keys(SMZL.tip)) assert.equal(SMZL.tip[key], network.tip[key]);
}
// The vector bundle exercises only header verification. Keep all payment
// engines out of this test-only network, and build them once per release.
const engine = vectors ? { packages: [] } : browserWallet(meta, env, flags);
const testnet = vectors ? { packages: [] } : browserWallet(meta, env, flags, true);
if (!vectors)
  for (const path of [process.cwd(), cargoHome, sysroot])
    assert.ok(
      !engine.wasm.includes(path + "/") && !testnet.wasm.includes(path + "/"),
      "The wallet engine contains a local build path",
    );

// Cargo crates can share license text. Collect each unique notice once.
const files = {
  "chain.js": await bundleModule("chain.js"),
  "verifier.wasm": wasm,
  "scan-crypto.js": await bundleModule("scan-crypto.js"),
  "contacts.js": await bundleModule("contacts.js"),
  "wallet.wasm": wallet,
  ...(!vectors && { "wallet-engine.wasm": engine.wasm, "testnet-engine.wasm": testnet.wasm }),
};
const notices = new Map();
for (const name of ["@hpke/common", "@hpke/core", "@hpke/ml-kem", "mlkem", "bech32"]) {
  const dir = join("node_modules", name);
  const license = readFileSync(join(dir, "LICENSE"), "utf8").trim();
  const { version } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  if (!notices.has(license)) notices.set(license, []);
  notices.get(license).push(name + " " + version);
}
const dependencies = new Map(
  [...meta.packages, ...engine.packages, ...testnet.packages].map((pkg) => [pkg.id, pkg]),
);
for (const pkg of dependencies.values()) {
  if (!pkg.source) continue;
  let dir = dirname(pkg.manifest_path);
  if (pkg.source.startsWith("git+")) {
    while (!existsSync(join(dir, "LICENSE")) && dir !== dirname(dir)) dir = dirname(dir);
  }
  const licenses = readdirSync(dir).filter((name) => /^(license|copying|notice)/i.test(name));
  if (!licenses.length)
    files["crates.txt"] =
      (files["crates.txt"] || "") + pkg.name + " " + pkg.version + " " + pkg.license + "\n";
  for (const name of licenses.sort()) {
    const license = readFileSync(join(dir, name), "utf8").trim();
    if (!notices.has(license)) notices.set(license, []);
    notices.get(license).push(pkg.name + " " + pkg.version);
  }
}
files["notices.txt"] = [...notices]
  .map(([license, packages]) => packages.sort().join(", ") + "\n\n" + license)
  .join("\n\n---\n\n");
for (const font of ["jetbrains-mono", "space-grotesk"]) {
  const base = "node_modules/@fontsource-variable/" + font;
  files[font + ".woff2"] = readFileSync(base + "/files/" + font + "-latin-wght-normal.woff2");
  files[font + ".txt"] = readFileSync(base + "/LICENSE");
}
for (const name of [
  "app.js",
  "index.html",
  "style.css",
  "store.js",
  "ledger.svg",
  "proof-worker.js",
  "wallet-network.js",
  "manifest.json",
  "worker.js",
  "background-rpc.js",
  "tabs.js",
  "wallet.html",
  "wallet.css",
  "wallet.js",
  "wallet-picker.js",
  "wallet-worker.js",
  "wallet-store.js",
  "wallet-engine.js",
  "wallet-local.js",
  "wallet-thread.js",
  "wallet-session.js",
  "thin.js",
  "scanner-pins.js",
  "payments.js",
  "rpc.js",
  "journey.js",
  "scientist.js",
  "check.svg",
  "mark.svg",
  "icon16.png",
  "icon32.png",
  "icon48.png",
  "icon128.png",
])
  files[name] = readFileSync(join("extension", name));
files["wallet.html"] = files["wallet.html"]
  .toString()
  .replace("<!-- courier.svg -->", readFileSync("extension/courier.svg", "utf8"))
  .replace("<!-- scientist.svg -->", readFileSync("extension/scientist.svg", "utf8"));
for (const name of ["proofs.js", "wallet-ranges.js", "verifier.js"])
  files[name] = readFileSync(join("ops/lib", name));
if (vectors) {
  files["index.html"] = files["index.html"].toString().replace("SMZL · v0.12.0", "TEST VECTORS ONLY");
  const manifest = JSON.parse(files["manifest.json"]);
  manifest.name = "TEST ONLY · Hegemon CPU vectors";
  files["manifest.json"] = JSON.stringify(manifest);
}
const out = vectors ? "target/vectors" : "dist/chromium";
const dir = dirname(out);
mkdirSync(dir, { recursive: true });
const tmp = mkdtempSync(join(dir, ".build-"));
for (const [name, bytes] of Object.entries(files)) {
  files[name] = Buffer.from(bytes);
  writeFileSync(join(tmp, name), files[name]);
}
if (existsSync(out)) rmSync(out, { recursive: true });
renameSync(tmp, out);
if (!vectors) {
  const file = "hegemon-light-client.zip";
  const data = zipSync(files, { level: 9, mtime: new Date(2025, 0, 1) });
  const digest = createHash("sha256").update(data).digest("hex");
  writeFileSync(join(dir, file), data);
  writeFileSync(join(dir, file + ".sha256"), digest + "  " + file + "\n");
  console.log(out, file, data.length + " bytes", digest);
}
