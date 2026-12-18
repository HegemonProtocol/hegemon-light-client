import { chunk, hash32 } from "./rpc.js";

// Same order as consensus::fork_choice. Work is fixed-width, big-endian hex.
export function prefers(candidate, current) {
  if (candidate.work !== current.work) return candidate.work > current.work;
  if (candidate.height !== current.height) return candidate.height > current.height;
  return candidate.hash < current.hash;
}

async function identify(batch, network) {
  const g = network.tip;
  const [genesis, header, latest] = await batch(
    ["chain_getBlockHash", 0],
    ["chain_getHeader", g.hash],
    ["hegemon_latestBlock"],
  );
  if (
    genesis !== g.hash ||
    header?.chainId !== network.chainId ||
    header.rulesHash !== network.rulesHash ||
    header.number !== "0x0" ||
    header.powBits !== g.powBits ||
    header.cumulativeWork !== g.work
  ) {
    throw new Error("Wrong network. Expected the pinned Hegemon v0.12.0 genesis.");
  }
  if (
    !Number.isSafeInteger(latest?.height) ||
    latest.height < 0 ||
    latest.height > 0xffffffff ||
    typeof latest.state_root !== "string" ||
    !/^0x[0-9a-f]{96}$/.test(latest.state_root) ||
    !Number.isSafeInteger(latest.timestamp) ||
    (latest.height === 0 && (latest.hash !== g.hash || latest.timestamp !== g.timestampMs))
  ) {
    throw new Error("Inconsistent tip metadata");
  }
  hash32(latest.hash);
  return latest;
}

async function hashAt(batch, height) {
  const [hash] = await batch(["chain_getBlockHash", height]);
  return hash32(hash);
}

// A dishonest answer can waste a request but cannot establish a checkpoint.
// Every replacement must connect to a locally verified ancestor.
async function ancestor(source, chain, latest) {
  let low = 0,
    high = Math.min(chain.length - 1, latest.height);
  if (high === 0 || chain[high].hash === (await source.hashAt(high))) return high;
  while (high - low > 1) {
    const mid = low + Math.floor((high - low) / 2);
    if (chain[mid].hash === (await source.hashAt(mid))) low = mid;
    else high = mid;
  }
  return low;
}

const FIELDS = [
  "number",
  "parentHash",
  "stateRoot",
  "extrinsicsRoot",
  "chainId",
  "rulesHash",
  "kernelRoot",
  "nullifierRoot",
  "daRoot",
  "messageRoot",
  "messageCount",
  "headerMmrRoot",
  "headerMmrLen",
  "cumulativeWork",
  "powBits",
  "miningVersion",
  "nonce",
];

async function rpcInput(batch, height, latest, network) {
  const hash = await hashAt(batch, height);
  const [h, timestamps, reward] = await batch(
    ["chain_getHeader", hash],
    ["hegemon_blockTimestamps", height, height],
    ["hegemon_blockReward", hash],
  );
  if (
    !h ||
    !Array.isArray(timestamps) ||
    timestamps.length !== 1 ||
    timestamps[0]?.height !== height ||
    reward?.block_hash !== hash ||
    reward.schema !== "hegemon.block-reward.v1" ||
    reward.height !== height ||
    reward.chain_id !== network.chainId ||
    reward.canonical !== true
  ) {
    throw new Error("Inconsistent RPC records at block " + height);
  }
  return {
    header: h,
    hash,
    timestampMs: timestamps[0].timestamp_ms,
    rawStateRoot: latest.state_root,
    miner: reward.miner_amount_atoms,
    treasury: reward.treasury_amount_atoms,
  };
}

export function rpcSource(batch, signal) {
  return {
    identify: (network) => identify(batch, network),
    hashAt: (height) => hashAt(batch, height),
    async *candidates(height, latest, network) {
      const input = await rpcInput(batch, height, latest, network);
      yield input;
      const first = await chunk(batch, input.hash, height, 0, signal);
      yield { ...input, txCount: first.tx_count };
    },
  };
}

// Sources supply candidate fields only. Both transports share the same
// verifier, cache format, branch selection and reorg checks.
async function readCandidate(source, parent, latest, verifier) {
  const height = parent.height + 1;
  for await (const candidate of source.candidates(height, latest, verifier.network)) {
    const header = Object.fromEntries(FIELDS.map((k) => [k, candidate.header[k]]));
    const input = { ...candidate, header };
    if (
      height === latest.height &&
      (input.hash !== latest.hash || input.timestampMs !== latest.timestamp)
    ) {
      throw new Error("Node changed branches during sync. Try again.");
    }
    try {
      return { input, tip: verifier.step(parent, input) };
    } catch (error) {
      if (error.message !== "NeedActionCount") throw error;
    }
  }
  throw new Error(
    "Explorer data cannot reconstruct block " + height + ". Add a full RPC node to continue.",
  );
}

export function replay(verifier, inputs) {
  const chain = [verifier.network.tip];
  for (const input of inputs) chain.push(verifier.step(chain.at(-1), input));
  return chain;
}

// Save only verified, better branches. A cancelled sync leaves the last
// successful page intact, including its MMR history. A cached input is never
// a trusted checkpoint. Replay starts at the compiled genesis on every open.
export async function sync({ source, verifier, chain, save, signal, progress }) {
  const latest = await source.identify(verifier.network);
  const common = await ancestor(source, chain, latest);
  const oldChild = chain[common + 1];
  let parent = chain[common],
    replacement = [];
  // Bound one user gesture, even if a server advertises an enormous tip.
  const end = Math.min(latest.height, common + 2048);
  if (common === latest.height && parent.hash !== latest.hash) {
    throw new Error("Node returned different hashes for its tip");
  }
  for (let height = common + 1; height <= end; height++) {
    signal.throwIfAborted();
    progress(height, latest.height);
    const row = await readCandidate(source, parent, latest, verifier);
    replacement.push(row);
    parent = row.tip;
    if ((replacement.length % 8 === 0 || height === end) && prefers(parent, chain.at(-1))) {
      if ((await source.hashAt(height)) !== parent.hash) throw new Error("Branch changed during sync");
      signal.throwIfAborted();
      const from = replacement[0].tip.height;
      await save(
        from,
        replacement.map((r) => r.input),
      );
      chain.length = from;
      for (const item of replacement) chain.push(item.tip);
      replacement = [];
    }
  }
  if (end < latest.height && replacement.length) {
    throw new Error("Fork exceeds the 2,048-header comparison window. Kept the existing chain.");
  }
  return {
    height: latest.height,
    partial: end < latest.height,
    selected: parent.hash === chain.at(-1).hash,
    replaced: Boolean(oldChild && chain[common + 1]?.hash !== oldChild.hash),
  };
}
