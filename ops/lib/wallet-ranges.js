// Hegemon wallet range v1. All integers are unsigned little endian. The
// caller checks every reconstructed header and body with the release WASM.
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
const hexTable = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
export function hex(data) {
  let value = "0x";
  for (let i = 0; i < data.length; i += 8192) {
    const part = [];
    for (let j = i; j < Math.min(i + 8192, data.length); j++) part.push(hexTable[data[j]]);
    value += part.join("");
  }
  return value;
}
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
  } catch {
    signal.throwIfAborted();
    return null;
  }
  if (
    response.status !== 200 ||
    response.headers.get("Content-Type")?.split(";")[0] !== "application/octet-stream"
  ) {
    await response.body?.cancel();
    if (kind === "compact" && [429, 502, 503, 504].includes(response.status))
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

export function decodeRange(bytes, kind, start, count) {
  rangePath(kind, start, count);
  const invalid = () => {
    throw Error("Invalid binary wallet range");
  };
  if (bytes.length < 12 || bytes.length > MAX_PAGE_BYTES) invalid();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  let offset = 0;
  function take(n) {
    if (offset + n > bytes.length) invalid();
    offset += n;
    return bytes.subarray(offset - n, offset);
  }
  function u32() {
    take(4);
    return view.getUint32(offset - 4, true);
  }
  function u64() {
    take(8);
    return view.getBigUint64(offset - 8, true);
  }
  if (String.fromCharCode(...take(4)) !== MAGIC[kind] || u32() !== start) invalid();
  const n = u32();
  if (!n || n > count) invalid();
  const rows = [];
  for (let i = 0; i < n; i++) {
    const height = start + i,
      hash = hex(take(32));
    if (kind === "headers") {
      const timestampMs = Number(u64()),
        miner = String(u64()),
        treasury = String(u64()),
        txCount = u32();
      if (!Number.isSafeInteger(timestampMs) || txCount > 10000) invalid();
      const header = {
        number: "0x" + height.toString(16),
        headerMmrLen: height,
        messageCount: u32(),
        powBits: u32(),
        miningVersion: u32(),
      };
      for (const [key, size] of headerFields) header[key] = hex(take(size));
      rows.push({ hash, header, timestampMs, miner, treasury, txCount });
    } else {
      const digest = hex(take(48)),
        size = u32();
      if (size > MAX_BODY_BYTES) invalid();
      // A zero length selects the standard chunked transport for a large block.
      rows.push({ hash, digest, body: take(size) });
    }
  }
  if (offset !== bytes.length) invalid();
  return rows;
}

// Keep at most one page of each kind. A cache miss disables this optional
// transport for the remainder of that pass. Malformed binary data aborts.
export function paged(kind, request) {
  let first = 0,
    rows = [],
    missing = false;
  return async (height, end) => {
    if (missing) return null;
    if (height < first || height >= first + rows.length) {
      const count = Math.min(PAGE, end - height + 1);
      const encoded = await request({ kind, start: height, count });
      if (encoded === null) {
        missing = true;
        return null;
      }
      const raw = atob(encoded),
        bytes = new Uint8Array(raw.length);
      for (let i = 0; i < bytes.length; i++) bytes[i] = raw.charCodeAt(i);
      rows = decodeRange(bytes, kind, height, count);
      first = height;
    }
    return rows[height - first];
  };
}
