import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";

const revision = "539c6c30def0f287e53eba093bc313dddbd3da48";

// The upstream store only has filesystem constructors. Stage its pinned
// sources outside the Cargo cache and substitute the two I/O boundaries.
// All decryption, validation, state transitions and sealing stay upstream.
function prepareWallet(meta, dir) {
  const core = meta.packages.find(
    (p) => p.name === "transaction-core" && p.source?.endsWith("#" + revision),
  );
  assert.ok(core, "Expected the pinned Hegemon source");
  const cwd = resolve(core.manifest_path, "../../..");
  const input = execFileSync(
    "git",
    ["archive", revision, "wallet/src", "config/mainnet/0.12/smzl.json"],
    {
      cwd,
      maxBuffer: 8 << 20,
    },
  );
  execFileSync("tar", ["-xf", "-", "-C", dir], { input });
  const path = dir + "/wallet/src/store.rs";
  let source = readFileSync(path, "utf8");
  function replace(pattern, replacement) {
    const next = source.replace(pattern, replacement);
    assert.notEqual(next, source, "Unexpected upstream store layout");
    source = next;
  }
  replace(
    "use fs2::FileExt;",
    `thread_local! {
      static SNAPSHOT: std::cell::RefCell<Option<Vec<u8>>> = const { std::cell::RefCell::new(None) };
  }
  pub fn take_snapshot() -> Option<Vec<u8>> {
      SNAPSHOT.take()
  }`,
  );
  replace(
    /fn lock_wallet_file\([\s\S]*?\n\}/,
    `fn lock_wallet_file(_: &Path) -> Result<(PathBuf, fs::File), WalletError> {
        Err(WalletError::InvalidState("no filesystem"))
    }`,
  );
  replace(
    /fn open_inner\([\s\S]*?let bytes = fs::read\(&path\)\?;/,
    `fn open_inner(_: &Path, _: &str, _: bool) -> Result<Self, WalletError> {
        Err(WalletError::InvalidState("no filesystem"))
    }
    fn browser_aad(salt: &[u8], observer: bool) -> Vec<u8> {
        if observer { [b"hegemon/observer/v1".as_slice(), salt].concat() } else { salt.to_vec() }
    }
    pub fn open_browser(bytes: &[u8], passphrase: &str, observer: bool, resume_observer: bool) -> Result<Self, WalletError> {
        let path = PathBuf::new();
        let file_lock = None;
        let read_only = false;
        if (resume_observer && !observer) || !bytes.starts_with(&FILE_VERSION.to_le_bytes()) {
            return Err(WalletError::InvalidState("unsupported wallet version"));
        }`,
  );
  // An observer may start from a normal journal, but can only seal observer
  // snapshots. Relabelling one as a v20 journal must fail AEAD authentication.
  replace("source_file_version: u32,", "source_file_version: u32, observer: bool,");
  replace("source_file_version: FILE_VERSION,", "source_file_version: FILE_VERSION, observer: false,");
  replace("source_file_version: file.version,", "source_file_version: file.version, observer,");
  replace("aad: &file.salt,", "aad: &Self::browser_aad(&file.salt, resume_observer),");
  replace("aad: &self.salt,", "aad: &Self::browser_aad(&self.salt, self.observer),");
  replace("write_private_file(&self.path, &bytes)?;", "SNAPSHOT.set(Some(bytes));");
  writeFileSync(path, source);
  // The launch tree has 2^32 leaves. Its capacity must be represented in
  // u64 even though the browser has 32-bit pointers. Preserve all bounds.
  const tree = dir + "/wallet/src/poseidon2_v8_sync.rs";
  const sync = readFileSync(tree, "utf8");
  const limit = /(count|commitments\.len\(\)) (>=?) \(1usize << SMALLWOOD_POSEIDON2_V8_MERKLE_DEPTH\)/g;
  assert.equal(sync.match(limit)?.length, 4);
  writeFileSync(
    tree,
    sync.replace(limit, "($1 as u64) $2 (1u64 << SMALLWOOD_POSEIDON2_V8_MERKLE_DEPTH)"),
  );
}

export function browserWallet(meta, env, flags, testnet = false) {
  // Avoid recompiling the entire port when building unchanged sources.
  mkdirSync("target", { recursive: true });
  const dir = mkdtempSync("target/wallet-");
  try {
    prepareWallet(meta, dir);
    cpSync(dir, "target/browser-wallet", {
      recursive: true,
      filter: (src, dest) =>
        statSync(src).isDirectory() ||
        !existsSync(dest) ||
        !readFileSync(src).equals(readFileSync(dest)),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const target = "wasm32-wasip1-threads";
  const common = ["--manifest-path", "wallet-browser/Cargo.toml", "--locked"];
  if (testnet) common.push("--features", "testnet");
  const opts = { env: { ...env, CARGO_ENCODED_RUSTFLAGS: flags.join("\x1f") } };
  // A cdylib has no main(). Link the toolchain's WASI reactor so the
  // initial thread and its TLS are ready before Rayon starts any workers.
  const libdir = execFileSync("rustc", ["--print", "target-libdir", "--target", target], {
    encoding: "utf8",
  }).trim();
  const reactor = resolve(libdir, "self-contained", "crt1-reactor.o");
  execFileSync(
    "cargo",
    [
      "rustc",
      ...common,
      "--release",
      "--lib",
      "--target",
      target,
      "--",
      "-C",
      "link-arg=-zstack-size=16777216",
      "-C",
      "link-arg=--max-memory=3221225472",
      "-C",
      "link-arg=" + reactor,
      "-C",
      "link-arg=--export=_initialize",
    ],
    {
      ...opts,
      stdio: "inherit",
    },
  );
  const data = JSON.parse(
    execFileSync(
      "cargo",
      ["metadata", ...common, "--format-version", "1", "--offline", "--filter-platform", target],
      { ...opts, maxBuffer: 16 << 20 },
    ),
  );
  return {
    packages: data.packages,
    wasm: readFileSync(resolve(data.target_directory, target, "release", "hegemon_wallet_browser.wasm")),
  };
}
