// Authenticated, service-local pages of the public index only. This module
// receives neither the HTTP request nor the result of a wallet-specific scan.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile, realpath, rename, unlink } from "node:fs/promises";
import { isAbsolute, join, sep } from "node:path";
import { TESTNET } from "../../extension/rpc.js";

const BLOCKS = 64; // wallet-reference/src/bin/thin-index/pages.rs
export const PAGE_BYTES = 16 << 20;
const TIP_BYTES = 8192;
const TAG = 48;

export function cacheOptions(verifierPath) {
  const { HGN_INDEX_DIR: directory, HGN_INDEX_KEY: keyPath } = process.env;
  if (directory || keyPath) return { directory, keyPath, verifierPath };
}

// Check the opened object before allocating or reading, including on a bad
// local cache. Systemd credentials can be read-only.
async function read(path, limit) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.mode & 0o077 || stat.size > limit) throw Error("Invalid index file");
    const bytes = Buffer.alloc(stat.size);
    if ((await file.read(bytes)).bytesRead !== bytes.length) throw Error("Short index file");
    return bytes;
  } finally {
    await file.close();
  }
}

async function publish(directory, path, bytes) {
  const tmp = path + "." + randomBytes(12).toString("hex") + ".tmp";
  const file = await open(tmp, "wx", 0o600);
  try {
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
  const dir = await open(directory, constants.O_DIRECTORY | constants.O_RDONLY);
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

export async function indexCache(index, network, { directory, keyPath, verifierPath }) {
  if (!directory || !keyPath || !isAbsolute(directory) || !isAbsolute(keyPath))
    throw Error("Set absolute HGN_INDEX_DIR and HGN_INDEX_KEY paths");
  // DynamicUser services may receive a symlink to a private cache directory.
  directory = await realpath(directory);
  if ((await realpath(keyPath)).startsWith(directory + sep))
    throw Error("Keep the index key outside the cache directory");
  const dir = await lstat(directory);
  if (!dir.isDirectory() || dir.mode & 0o077 || dir.uid !== process.getuid())
    throw Error("Use a private index directory owned by the service");
  const key = await read(keyPath, TAG);
  if (key.length !== TAG) throw Error("Expected a 48-byte index authentication key");

  const verifier =
    network.tip.hash === TESTNET.tip.hash
      ? new URL("../testnet/source.mjs", import.meta.url)
      : (verifierPath ?? new URL("../../dist/scanner/verifier.wasm", import.meta.url));
  const digest = async (file) =>
    createHash("sha384")
      .update(await readFile(file))
      .digest("hex");
  const scope = JSON.stringify([
    "Hegemon/public-index/v1",
    index.kind,
    BLOCKS,
    network.chainId,
    network.rulesHash,
    network.tip.hash,
    await digest(index.binary),
    await digest(verifier),
  ]);
  // Each page authenticates its predecessor. Rewrite only the final
  // partial page, including when new blocks extend it across a restart.
  let anchor = network.tip;
  const path = () => join(directory, index.kind + "-" + (anchor.height + 1) + ".hgi");
  const tag = (body) =>
    createHmac("sha384", key)
      .update(scope)
      .update(JSON.stringify([anchor.height, anchor.hash]))
      .update(body)
      .digest();
  return {
    reset() {
      anchor = network.tip;
    },
    async restore(latest) {
      anchor = network.tip;
      while (anchor.height < latest.height) {
        let tip, page;
        try {
          const raw = await read(path(), TAG + 4 + TIP_BYTES + PAGE_BYTES);
          const body = raw.subarray(TAG);
          if (!timingSafeEqual(tag(body), raw.subarray(0, TAG))) break;
          const n = body.readUInt32LE(0);
          if (n > TIP_BYTES || body.length - 4 - n > PAGE_BYTES) break;
          tip = JSON.parse(body.subarray(4, 4 + n));
          page = body.subarray(4 + n);
          if (
            !Number.isSafeInteger(tip.height) ||
            tip.height <= anchor.height ||
            tip.height > anchor.height + BLOCKS ||
            tip.height > latest.height ||
            !/^0x[0-9a-f]{64}$/.test(tip.hash)
          )
            break;
        } catch {
          break; // missing or damaged suffix, keep the last complete page
        }
        try {
          await index.restore(tip, page);
        } catch {
          await index.reset();
          anchor = network.tip;
          break;
        }
        if (tip.height % BLOCKS) return tip;
        anchor = tip;
      }
      return anchor;
    },
    boundary: (height) => height % BLOCKS === 0,
    async save(tip) {
      if (tip.height <= anchor.height || tip.height > anchor.height + BLOCKS) return;
      const page = await index.checkpoint(anchor.height);
      const header = Buffer.from(JSON.stringify(tip));
      if (header.length > TIP_BYTES || page.length > PAGE_BYTES) throw Error("Index page too large");
      const size = Buffer.alloc(4);
      size.writeUInt32LE(header.length);
      const body = Buffer.concat([size, header, page]);
      await publish(directory, path(), Buffer.concat([tag(body), body]));
      if (tip.height % BLOCKS === 0) anchor = tip;
    },
  };
}
