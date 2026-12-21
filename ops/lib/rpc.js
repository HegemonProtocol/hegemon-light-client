// Read-only calls for local verification, the dashboard and the scanner.
import { transport, hash32 } from "../../extension/rpc.js";
export { hash32, readJson, walletClient, endpoint, spendEnvelope } from "../../extension/rpc.js";

export const HEGEMON_RELEASE = "0.12.3";

const METHODS = new Set([
  "chain_getBlockHash",
  "chain_getHeader",
  "hegemon_latestBlock",
  "hegemon_blockTimestamps",
  "hegemon_blockReward",
  "chain_getBlockActionsChunk",
]);

export function rpcClient(input, signal) {
  return transport(input, signal, METHODS, (method) =>
    method === "chain_getBlockActionsChunk"
      ? { timeout: 30000, limit: 2 * 1024 * 1024 + 4096 }
      : undefined,
  );
}

const CHUNK = 1024 * 1024;
const MAX_BODY = 64 * CHUNK + 10000 * 4 + 4;

export async function chunk(batch, hash, height, index, signal) {
  for (let attempt = 0; ; ++attempt) {
    try {
      const [part] = await batch(["chain_getBlockActionsChunk", hash, index]);
      if (
        part?.schema !== "hegemon.native.action-body-chunk-v1" ||
        part.height !== height ||
        part.block_hash !== hash ||
        part.chunk_index !== index ||
        !Number.isInteger(part.tx_count) ||
        part.tx_count < 0 ||
        part.tx_count > 10000 ||
        !Number.isInteger(part.action_body_len) ||
        part.action_body_len < 1 ||
        part.action_body_len > MAX_BODY ||
        part.chunk_count !== Math.ceil(part.action_body_len / CHUNK) ||
        part.chunk_len !== Math.min(CHUNK, part.action_body_len - index * CHUNK) ||
        part.chunk_len <= 0 ||
        typeof part.chunk !== "string" ||
        part.chunk.length !== 2 + 2 * part.chunk_len ||
        !/^0x[0-9a-f]+$/.test(part.chunk) ||
        !/^0x[0-9a-f]{96}$/.test(part.action_body_hash)
      ) {
        throw new Error("Invalid block chunk");
      }
      return part;
    } catch (error) {
      if (attempt >= 2 || ![-32057, -32058].includes(error.code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
      signal?.throwIfAborted();
    }
  }
}

export async function inclusion(batch, verifier, tip, id, signal) {
  if (!/^0x[0-9a-f]{96}$/.test(id)) throw new Error("Expected a 48-byte action ID");
  let body,
    digest,
    count = 1;
  for (let i = 0; i < count; ++i) {
    const part = await chunk(batch, tip.hash, tip.height, i, signal);
    if (i === 0) {
      body = new Uint8Array(part.action_body_len);
      digest = part.action_body_hash;
      count = part.chunk_count;
    }
    if (
      part.action_body_len !== body.length ||
      part.action_body_hash !== digest ||
      part.extrinsics_root !== tip.actionRoot ||
      part.tx_count !== tip.txCount ||
      part.parent_hash !== tip.parentHash
    )
      throw new Error("Block binding changed during download");
    // Validate the entire hex string above before converting it.
    const start = i * CHUNK;
    const hex = part.chunk;
    for (let j = 0; j < part.chunk_len; ++j) {
      body[start + j] = Number.parseInt(hex.slice(2 + 2 * j, 4 + 2 * j), 16);
    }
  }
  return verifier.inclusion(tip, id, digest, body).index;
}
