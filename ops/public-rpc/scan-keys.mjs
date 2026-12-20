// Provision once on the scanner. Only the public pin goes into the wallet.
import { readFile, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { keyId, scanSuite } from "../../extension/scan-crypto.js";

export async function scannerIdentity(path) {
  const seed = await readFile(path ?? join(process.env.CREDENTIALS_DIRECTORY, "scan-kem"));
  if (seed.length !== 64) throw Error("Invalid scanner credential");
  // deriveKeyPair can retain its input as the private key.
  const keys = await scanSuite.kem.deriveKeyPair(Uint8Array.from(seed));
  seed.fill(0);
  const pin = await scanSuite.kem.serializePublicKey(keys.publicKey);
  return { keys, pin, keyId: await keyId(pin) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , action, path] = process.argv;
  if (!path || !["init", "public"].includes(action))
    throw Error("Usage: node scan-keys.mjs init|public <path>");
  if (action === "init") {
    const seed = randomBytes(64);
    try {
      await writeFile(path, seed, { flag: "wx", mode: 0o600 });
    } finally {
      seed.fill(0);
    }
  }
  const { pin, keyId: fingerprint } = await scannerIdentity(path);
  console.error("ML-KEM-1024 SHA-256", fingerprint);
  console.log(Buffer.from(pin).toString("base64"));
}
