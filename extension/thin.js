// Separate transport. The normal RPC client has no method for disclosing keys.
import { endpoint, readJson } from "./rpc.js";

export const THIN_PATH = "/wallet-sync/v1/thin";
export const THIN_SCHEMA = "hegemon.smzl.thin.v1";
export const GENESIS = "0x25650fe1ceeb2ce946fbab2d3a3b5d7f0c624f4d9832879fdae2e60d8f6202b3";

export function thinDestination(input) {
  const { url } = endpoint(input);
  const parsed = new URL(url);
  if (parsed.pathname !== "/" || parsed.href !== parsed.origin + "/")
    throw Error("Thin mode needs the root URL of a trusted wallet RPC.");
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

// Check support with a public GET before requesting a key from the local worker.
// No redirects, cookies, referrers, automatic retries or fallback transports.
export async function thinRequest(message, signal) {
  const dest = thinDestination(message.url);
  if (dest !== message.consent) throw Error("Confirm the exact scan server first.");
  const send = message.op === "thinScan";
  const options = {
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
    referrerPolicy: "no-referrer",
    signal: AbortSignal.any([signal, AbortSignal.timeout(25000)]),
  };
  if (send) {
    options.method = "POST";
    options.headers = { "Content-Type": "application/json" };
    options.body = JSON.stringify(scanFields(message));
  }
  try {
    const res = await fetch(dest, options);
    const data = await readJson(res, send ? 12 << 20 : 1024, "Scan server");
    if (
      data?.schema !== THIN_SCHEMA ||
      data.genesis !== GENESIS ||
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
        ? "Thin scan failed. Check the server and try again."
        : "No compatible thin scanner at this RPC tip. No key was sent. Choose another server or scan locally.",
    );
  }
}
