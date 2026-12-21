// Separate transport. The normal RPC client has no method for disclosing keys.
import { endpoint, readJson, GENESIS, networkFor } from "../../extension/rpc.js";
import { keyId, maxReply, sealScan } from "./scan-crypto.js";
import { scannerPins } from "./scanner-pins.js";

export const THIN_PATH = "/wallet-sync/v1/thin";
export const THIN_SCHEMA = "hegemon.smzl.thin.v2";
export { GENESIS };

export function scannerPin(network, destination) {
  const pin = scannerPins[network]?.[destination];
  if (!pin)
    throw Error(
      "No pinned scanner key for this network and URL. No key was sent. Use the default server.",
    );
  return pin;
}

export function thinDestination(input) {
  const { url } = endpoint(input);
  const parsed = new URL(url);
  if (parsed.pathname !== "/" || parsed.href !== parsed.origin + "/")
    throw Error("Enter the root URL of a trusted wallet RPC.");
  return parsed.origin + THIN_PATH;
}

export function scanFields({ key, recipient, height, hash, fromHeight = 0 }) {
  if (
    typeof key !== "string" ||
    !/^[A-Za-z0-9+/]{4224}$/.test(key) ||
    typeof recipient !== "string" ||
    !/^0x[0-9a-f]{64}$/.test(recipient) ||
    !Number.isSafeInteger(height) ||
    height < 0 ||
    height > 0xffffffff ||
    !Number.isSafeInteger(fromHeight) ||
    fromHeight < 0 ||
    fromHeight > height ||
    typeof hash !== "string" ||
    !/^0x[0-9a-f]{64}$/.test(hash)
  )
    throw Error("Invalid thin scan fields.");
  return { key, recipient, height, hash, ...(fromHeight ? { fromHeight } : {}) };
}

async function readReply(response) {
  if (!response.ok || response.headers.get("content-type") !== "application/octet-stream") throw Error();
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxReply) {
      await reader.cancel();
      throw Error();
    }
    chunks.push(value);
  }
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

// Check support with a public GET before requesting a key from the local worker.
// No redirects, cookies, referrers, automatic retries or fallback transports.
export async function thinRequest(message, signal, authorize) {
  const dest = thinDestination(message.url);
  const name = message.network ?? "mainnet";
  const network = networkFor(name);
  if (dest !== message.consent) throw Error("Confirm the exact scan server first.");
  const pin = scannerPin(name, dest);
  const send = message.op === "thinScan";
  const fields = send && scanFields(message);
  const options = {
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
    referrerPolicy: "no-referrer",
    signal: AbortSignal.any([signal, AbortSignal.timeout(25000)]),
  };
  try {
    const publicKey = Uint8Array.from(atob(pin), (c) => c.charCodeAt(0));
    const fingerprint = await keyId(publicKey);
    const request = send && (await sealScan(publicKey, network.tip.hash, fields));
    if (request) {
      options.method = "POST";
      options.headers = { "Content-Type": "application/octet-stream" };
      options.body = request.body;
    }
    await authorize?.();
    options.signal.throwIfAborted();
    const res = await fetch(dest, options);
    const data = request
      ? await request.open(await readReply(res))
      : await readJson(res, 1024, "Scan server");
    if (
      data?.schema !== THIN_SCHEMA ||
      data.keyId !== fingerprint ||
      data.genesis !== network.tip.hash ||
      data.height !== message.height ||
      data.hash !== message.hash
    )
      throw Error();
    if (!send) return data.supportsFromHeight === true;
    if ((data.fromHeight ?? 0) !== (message.fromHeight ?? 0)) throw Error();
    if (typeof data.snapshot !== "string" || !data.snapshot.length || data.snapshot.length > 11184812)
      throw Error();
    return data.snapshot;
  } catch {
    // Never relay a server-supplied string that could contain the scan key.
    throw Error(
      send
        ? "Scan failed. Check the server and try again."
        : "Could not confirm the scanner key and latest block. No key was sent. Retry or check for a wallet update.",
    );
  }
}
