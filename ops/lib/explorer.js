import { HEGEMON_RELEASE, hash32, readJson } from "./rpc.js";

// Hegemon's public explorer is a read-only HTTPS API. Do not send RPC
// methods, action IDs or wallet data to it. Only heights leave the device.
export const EXPLORER = "https://hegemonprotocol.com/mainnet-api/v1/";
const manifest =
  "0x0e8fa5bcb81df5a4479e9b7004d2ee4eec5bc96c33a65436c30a28a52f48476c84315a64770e934af82f9cd9be006b99679a5e016ead8ac3227b946f0d221823";
// Preimage from the pinned release node at H0. The verifier checks its
// projection and recomputes proof of work with all 48 bytes at every height.
const rawStateRoot =
  "0x2a8a72dffb6beeff14bdf83547cba1705c22dc905a78e34efdada47daebc71a643db3c869586c5512f4642735beac5c6";

export function explorerURL(url) {
  return url === EXPLORER.slice(0, -1) ? EXPLORER : url;
}

// v0.12 consensus/src/{reward,treasury}.rs. These are preimage hints
// for ordinary subsidy blocks. A fee or a different payout can make the
// public projection insufficient. We never accept a mismatching hash.
function subsidy(height) {
  const interval = 2100000n;
  const position = BigInt(height - 1);
  const remaining = 2100000000000000n >> (position / interval);
  const budget = remaining - (remaining >> 1n);
  const slot = position % interval;
  return ((slot + 1n) * budget) / interval - (slot * budget) / interval;
}

export function scheduledAmounts(height) {
  const amount = subsidy(height);
  let paid = 0n;
  if (height % 60 === 0) {
    for (let i = height - 59; i <= height; i++) paid += subsidy(i) / 5n;
  }
  return { miner: String(amount - amount / 5n), treasury: String(paid) };
}

function identify(status, network) {
  const g = network.tip;
  if (status?.available !== true || status.error || status.syncing !== false)
    throw new Error("The public explorer is offline or syncing. Try again later.");
  if (
    status.network !== "mainnet" ||
    status.node_release !== HEGEMON_RELEASE ||
    status.chain_id !== network.chainId ||
    status.genesis_hash !== g.hash ||
    status.manifest_digest !== manifest
  )
    throw new Error("Wrong network. The public explorer does not match the pinned SMZL release.");
  const ttl = status.stale_after_seconds;
  const age = Date.now() - Date.parse(status.updated_at);
  if (
    typeof status.updated_at !== "string" ||
    !Number.isFinite(age) ||
    !Number.isInteger(ttl) ||
    ttl < 1 ||
    ttl > 30 ||
    age < -5000 ||
    age >= ttl * 1000
  )
    throw new Error("Explorer status is stale or the device clock is out of sync.");
  const { height, hash, block_timestamp_ms: timestamp } = status;
  if (
    !Number.isSafeInteger(height) ||
    height < 0 ||
    height > 0xffffffff ||
    !Number.isSafeInteger(timestamp) ||
    (height === 0
      ? hash !== g.hash || timestamp !== g.timestampMs
      : hash === g.hash || timestamp <= g.timestampMs)
  )
    throw new Error("Invalid explorer tip");
  return { height, hash: hash32(hash), timestamp };
}

export function explorerSource(signal) {
  let next = 0;
  async function get(path) {
    signal.throwIfAborted();
    // Sequential requests, at most four starts per second, with no polling.
    const delay = next - performance.now();
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    signal.throwIfAborted();
    next = performance.now() + 250;
    const response = await fetch(EXPLORER + path, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    });
    if (response.status === 429)
      throw new Error("Explorer rate limit reached. Wait a minute and sync again.");
    return readJson(response, 32 * 1024, "Explorer");
  }

  async function block(height) {
    const data = await get("block/" + height + "?limit=1");
    const b = data?.block;
    const h = b?.header;
    if (
      data?.error ||
      data?.available === false ||
      !h ||
      b.height !== height ||
      b.parent_hash !== h.parentHash ||
      b.chain_id !== h.chainId ||
      b.rules_hash !== h.rulesHash ||
      b.pow_bits !== h.powBits ||
      b.cumulative_work !== h.cumulativeWork ||
      !Number.isSafeInteger(b.timestamp_ms)
    )
      throw new Error("Inconsistent explorer record at block " + height);
    hash32(b.hash);
    return b;
  }

  return {
    identify: async (network) => identify(await get("status"), network),
    hashAt: async (height) => (await block(height)).hash,
    async *candidates(height) {
      const b = await block(height);
      const base = {
        header: { messageCount: 0, headerMmrLen: height, ...b.header },
        hash: b.hash,
        timestampMs: b.timestamp_ms,
        rawStateRoot,
        ...scheduledAmounts(height),
      };
      yield base;
      // The explorer omits fees. Try common totals observed on SMZL,
      // including mixed fee-free transfers. Each input still has to
      // reproduce the exact block hash and pass the native verifier.
      for (let fee = 1000n; fee <= 32000n; fee += 1000n) {
        yield { ...base, miner: String(BigInt(base.miner) + fee) };
      }
      yield { ...base, miner: "0", treasury: "0" };
    },
  };
}
