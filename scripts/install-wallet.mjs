// User-level Chrome Native Messaging registration. Each extension ID gets
// its own origin, binary and encrypted directory. Reinstall preserves wallets.
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { copyFileSync, chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

process.chdir(fileURLToPath(new URL("..", import.meta.url)));
const id = process.argv[2];
if (!/^[a-p]{32}$/.test(id || "") || process.argv.length !== 3)
  throw Error("Use npm run wallet:install -- EXTENSION_ID from chrome://extensions");
const name = "com.hegemon.light_wallet";
const origin = "chrome-extension://" + id + "/";
const windows = process.platform === "win32";
const mac = process.platform === "darwin";
if (!windows && !mac && process.platform !== "linux") throw Error("Unsupported OS");
const home = homedir();
const root = mac
  ? join(home, "Library", "Application Support")
  : windows
    ? process.env.LOCALAPPDATA
    : process.env.XDG_DATA_HOME || join(home, ".local/share");
const dir = resolve(root, "Hegemon Light Client", id);
const bin = "hegemon-wallet-host" + (windows ? ".exe" : "");
const path = join(dir, bin);
const cargo = ["--manifest-path", "wallet-host/Cargo.toml", "--locked"];
execFileSync("cargo", ["build", "--release", ...cargo], { stdio: "inherit" });
const target = JSON.parse(
  execFileSync("cargo", ["metadata", "--format-version", "1", "--no-deps", ...cargo]),
).target_directory;
mkdirSync(join(dir, "wallets"), { recursive: true, mode: 0o700 });
copyFileSync(join(target, "release", bin), path + ".new");
chmodSync(path + ".new", 0o700);
renameSync(path + ".new", path);
writeFileSync(join(dir, "origin"), origin, { mode: 0o600 });
const manifest = JSON.stringify(
  { name, description: "Hegemon local wallet", path, type: "stdio", allowed_origins: [origin] },
  null,
  2,
);
function register(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, name + ".json");
  writeFileSync(file, manifest, { mode: 0o600 });
  return file;
}
if (windows) {
  const file = register(dir);
  for (const browser of ["Google\\Chrome", "Chromium"]) {
    const key = "HKCU\\Software\\" + browser + "\\NativeMessagingHosts\\" + name;
    execFileSync("reg.exe", ["add", key, "/ve", "/t", "REG_SZ", "/d", file, "/f"]);
  }
} else {
  const base = mac ? root : process.env.XDG_CONFIG_HOME || join(home, ".config");
  const profiles = mac
    ? ["Google/Chrome", "Chromium"]
    : ["google-chrome", "chromium", "google-chrome-for-testing"];
  for (const profile of profiles) register(join(base, profile, "NativeMessagingHosts"));
}
console.log("Installed the wallet helper for", origin);
console.log("Encrypted working copies stay in", join(dir, "wallets"));
