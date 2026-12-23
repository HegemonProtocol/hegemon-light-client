// Shared range transport. Chromium requests Compact pages only and passes
// them to WASM. The public cache and capture tools also use headers and actions.
export const PAGE = 256;
export const MAX_PAGE_BYTES = 4 * 1024 * 1024;
export const MAX_BODY_BYTES = 1024 * 1024;
export const PREFIX = "/wallet-sync/v1/";
export const MAGIC = { headers: "HGH1", actions: "HGA1" };
export const headerFields = [
  ["parentHash", 32],
  ["stateRoot", 32],
  ["extrinsicsRoot", 32],
  ["chainId", 32],
  ["rulesHash", 32],
  ["kernelRoot", 48],
  ["nullifierRoot", 48],
  ["daRoot", 48],
  ["messageRoot", 48],
  ["headerMmrRoot", 32],
  ["cumulativeWork", 48],
  ["nonce", 32],
];
export const HEADER_BYTES = 32 + 3 * 8 + 4 * 4 + headerFields.reduce((sum, [, n]) => sum + n, 0);
export function rangePath(kind, start, count) {
  if (
    !["headers", "actions", "compact"].includes(kind) ||
    !Number.isSafeInteger(start) ||
    start < 1 ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count > PAGE ||
    start + count - 1 > 0xffffffff
  )
    throw Error("Invalid wallet range");
  return PREFIX + kind + "/" + start + "/" + count;
}

// Runtime ports on Chromium 120 use JSON. Only encode the bounded binary
// response on this internal hop. Network traffic is raw binary.
export async function downloadRange(url, { kind, start, count }, signal) {
  const path = rangePath(kind, start, count);
  if (new URL(url).pathname !== "/") return null;
  let response;
  try {
    response = await fetch(new URL(path, url), {
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
    });
  } catch (error) {
    signal.throwIfAborted();
    // Compact has no fallback transport. Preserve timeouts before headers
    // so they get the same bounded retries as a stalled response body.
    if (kind === "compact") throw error;
    return null;
  }
  if (
    response.status !== 200 ||
    response.headers.get("Content-Type")?.split(";")[0] !== "application/octet-stream"
  ) {
    await response.body?.cancel();
    if (kind === "compact" && [408, 429, 502, 503, 504].includes(response.status))
      throw Object.assign(Error("The Compact RPC is temporarily unavailable."), {
        code: response.status,
      });
    return null;
  }
  const max = kind === "headers" ? 12 + HEADER_BYTES * count : MAX_PAGE_BYTES;
  if (Number(response.headers.get("Content-Length")) > max) {
    await response.body?.cancel();
    throw Error("Oversized wallet range");
  }
  const reader = response.body.getReader();
  let raw = "",
    size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel();
      throw Error("Oversized wallet range");
    }
    for (let i = 0; i < value.length; i += 8192)
      raw += String.fromCharCode(...value.subarray(i, i + 8192));
  }
  return btoa(raw);
}
