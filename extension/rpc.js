// Additional host permissions are requested when the user saves node settings.
// Endpoints never receive cookies, an action ID, or a user-supplied RPC method.
const METHODS = new Set([
  "chain_getBlockHash",
  "chain_getHeader",
  "hegemon_latestBlock",
  "hegemon_blockTimestamps",
  "hegemon_blockReward",
  "chain_getBlockActionsChunk",
]);

export function endpoint(input) {
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new Error("Enter a full RPC URL");
  }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("Use HTTPS or a local HTTP node on 127.0.0.1 or localhost");
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.hostname.includes("*") ||
    url.hostname.includes(":") ||
    url.href.length > 512
  ) {
    throw new Error("Use a hostname without credentials, a query or a fragment");
  }
  return { url: url.href, permission: url.protocol + "//" + url.hostname + "/*" };
}

export async function readJson(response, limit, label = "RPC") {
  if (!response.ok || !response.body) {
    const error = new Error(label + " returned HTTP " + response.status);
    error.code = response.status;
    throw error;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    limit -= value.length;
    if (limit < 0) {
      await reader.cancel();
      throw new Error(label + " response exceeded its size limit");
    }
    text += decoder.decode(value, { stream: true });
  }
  return JSON.parse(text + decoder.decode());
}

export function rpcClient(input, signal) {
  return transport(input, signal, METHODS);
}

// Rebuild the exact public v0.12 PrivateSpend envelope. The wallet worker
// never selects the RPC method or adds fields to the public request.
export function spendEnvelope(request) {
  const body = request?.public_args;
  if (
    request?.family_id !== 1 ||
    request?.action_id !== 15 ||
    request?.binding_circuit !== 12 ||
    request?.binding_crypto !== 7 ||
    typeof body !== "string" ||
    body.length > 236844 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(body) ||
    body.length % 4 !== 0
  )
    throw new Error("Invalid local proof carrier.");
  const bytes = atob(body);
  if (
    bytes.length > 177632 ||
    !bytes.startsWith("HGPSLC02") ||
    bytes.slice(5784, 5788) !== "SMZL" ||
    btoa(bytes) !== body
  )
    throw new Error("Invalid local proof carrier.");
  return {
    binding_circuit: 12,
    binding_crypto: 7,
    family_id: 1,
    action_id: 15,
    object_refs: [],
    new_nullifiers: [],
    public_args: body,
    authorization_proof: null,
    authorization_signatures: [],
    aux_data: null,
  };
}

// Wallet-only RPC. The dashboard transport keeps its read-only allowlist.
export function walletClient(input, signal) {
  const batch = transport(
    input,
    signal,
    new Set([
      "rpc_methods",
      "hegemon_nodeConfig",
      "hegemon_privateSpendParameters",
      "hegemon_submitAction",
    ]),
  );
  return {
    async capabilities() {
      const [catalog, config, parameters] = await batch(
        ["rpc_methods"],
        ["hegemon_nodeConfig"],
        ["hegemon_privateSpendParameters"],
      );
      if (!Array.isArray(catalog?.methods) || !catalog.methods.includes("chain_getBlockActionsChunk"))
        throw new Error("This node does not serve the encrypted block data required for a wallet scan.");
      return { config, parameters, canSubmit: catalog.methods.includes("hegemon_submitAction") };
    },
    async submit(request, expected) {
      if (!/^0x[0-9a-f]{96}$/.test(expected)) throw new Error("Invalid local action ID.");
      const [ack] = await batch(["hegemon_submitAction", spendEnvelope(request)]);
      const hash = ack?.tx_hash ?? ack?.tx_id;
      if (
        ack?.success !== true ||
        typeof hash !== "string" ||
        (hash.startsWith("0x") ? hash : "0x" + hash) !== expected
      )
        throw new Error("Missing or mismatched transaction acknowledgement.");
      return expected;
    },
  };
}

function transport(input, signal, methods) {
  const { url } = endpoint(input);
  let counter = 0;
  return async function batch(...calls) {
    const requests = calls.map(([method, ...params]) => {
      if (!methods.has(method)) throw new Error("Unsupported RPC method");
      return { jsonrpc: "2.0", method, params, id: ++counter };
    });
    const single = requests.length === 1;
    const chunk = single && requests[0].method === "chain_getBlockActionsChunk";
    const timeout = AbortSignal.timeout(
      requests[0].method === "hegemon_submitAction" ? 120000 : chunk ? 30000 : 15000,
    );
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(single ? requests[0] : requests),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
    });
    const data = await readJson(response, chunk ? 2 * 1024 * 1024 + 4096 : 64 * 1024);
    const replies = single ? [data] : data;
    if (!Array.isArray(replies) || replies.length !== requests.length) {
      throw new Error("Incomplete RPC reply");
    }
    return requests.map(({ method, id }) => {
      const r = replies.find((reply) => reply?.id === id);
      if (r?.jsonrpc !== "2.0") throw new Error("Invalid response ID for " + method);
      if (Object.hasOwn(r, "error") || !Object.hasOwn(r, "result")) {
        const error = new Error(method + " failed. Check the node's RPC access and rate limits.");
        error.code = r.error?.code;
        throw error;
      }
      return r.result;
    });
  };
}

export function hash32(value) {
  if (typeof value !== "string" || !/^0x[0-9a-f]{64}$/.test(value)) {
    throw new Error("Missing or invalid block hash");
  }
  return value;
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
