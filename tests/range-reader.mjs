// Header and action pages are only decoded by the capture script and tests.
// Compact pages go directly to the wallet WASM.
import {
  MAGIC,
  MAX_BODY_BYTES,
  MAX_PAGE_BYTES,
  PAGE,
  headerFields,
  rangePath,
} from "../ops/lib/wallet-ranges.js";

export function hex(data) {
  return "0x" + Buffer.from(data).toString("hex");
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
      const bytes = Buffer.from(atob(encoded), "latin1");
      rows = decodeRange(bytes, kind, height, count);
      first = height;
    }
    return rows[height - first];
  };
}
