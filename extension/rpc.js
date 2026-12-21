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

export async function readJson(response, limit, label = "RPC", reviver) {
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
  return JSON.parse(text + decoder.decode(), reviver);
}

// Rebuild the exact public v0.12 PrivateSpend envelope. The wallet worker
// never selects the RPC method or adds fields to the public request.
export function spendEnvelope(request, network) {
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
  // HGPSLC02 encodes the public chain ID at bytes 72..104. The two wallet
  // boundaries know the selected network. The generic gateway checks framing only.
  if (network !== undefined) {
    const chainId = Array.from(bytes.slice(72, 104), (c) =>
      c.charCodeAt(0).toString(16).padStart(2, "0"),
    ).join("");
    if ("0x" + chainId !== network.chainId) throw Error("Payment belongs to a different network.");
  }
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

// Only public network identity and freshness checks, and our own payment.
export const GENESIS = "0x25650fe1ceeb2ce946fbab2d3a3b5d7f0c624f4d9832879fdae2e60d8f6202b3";
export const SMZL = {
  chainId: "0x6ff3d5d269d67175f7572bda1ee0e12bd3c3e2859f6a57a8f6688e52f9a8f11c",
  rulesHash: "0xa08fc9ec383eec2bff554c64085bed809160241b89cee84cf2c8f27170a7e41f",
  tip: { hash: GENESIS, powBits: 419631887, work: "0x" + "0".repeat(96), timestampMs: 1797606000000 },
};

export const TESTNET = {
  chainId: "0xc76f13d908fd004f83314f759ac46ac5cb8ecb66a558fdc8d4d2f013e87bfe86",
  rulesHash: SMZL.rulesHash,
  tip: {
    height: 0,
    hash: "0x4a815cc3651a6c042e6b088b7aaeba73eb9328792cd8bb242a909e1eab99c279",
    powBits: 545259519,
    work: SMZL.tip.work,
    timestampMs: 1797720495000,
  },
};

export function networkFor(id) {
  if (id === "mainnet") return SMZL;
  if (id === "testnet") return TESTNET;
  throw Error("Unknown wallet network.");
}

// Chromium's extension messages use JSON. Carry exact large integers to
// Wasm as strings so the manifest can be checked without rounding any limbs.
export function exactInteger(_key, value, context) {
  if (!Number.isInteger(value) || Number.isSafeInteger(value)) return value;
  if (!/^[0-9]+$/.test(context?.source)) throw Error("Invalid manifest integer");
  return context.source;
}

export function walletClient(input, signal, network = SMZL) {
  const batch = transport(
    input,
    signal,
    new Set([
      "chain_getBlockHash",
      "chain_getHeader",
      "hegemon_latestBlock",
      "rpc_methods",
      "hegemon_nodeConfig",
      "hegemon_privateSpendParameters",
      "hegemon_submitAction",
    ]),
  );
  return {
    async tip() {
      const latest = await identify(batch, network);
      if (latest.timestamp <= 0 || latest.timestamp > Date.now() + 90000)
        throw Error("Invalid server tip timestamp.");
      return { height: latest.height, hash: latest.hash, timestampMs: latest.timestamp };
    },
    async hashAt(height) {
      if (!Number.isSafeInteger(height) || height < 0 || height > 0xffffffff)
        throw Error("Invalid block height.");
      return hashAt(batch, height);
    },
    async capabilities() {
      const [catalog, config, parameters] = await batch(
        ["rpc_methods"],
        ["hegemon_nodeConfig"],
        ["hegemon_privateSpendParameters"],
      );
      if (!Array.isArray(catalog?.methods)) throw Error("Invalid RPC method list.");
      return { config, parameters, canSubmit: catalog.methods.includes("hegemon_submitAction") };
    },
    async submit(request, expected) {
      if (!/^0x[0-9a-f]{96}$/.test(expected)) throw new Error("Invalid local action ID.");
      const [ack] = await batch(["hegemon_submitAction", spendEnvelope(request, network)]);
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

export function transport(input, signal, methods, limits) {
  const { url } = endpoint(input);
  let counter = 0;
  return async function batch(...calls) {
    const requests = calls.map(([method, ...params]) => {
      if (!methods.has(method)) throw new Error("Unsupported RPC method");
      return { jsonrpc: "2.0", method, params, id: ++counter };
    });
    const single = requests.length === 1;
    const method = requests[0].method;
    const options = single ? limits?.(method) : null;
    const timeout = AbortSignal.timeout(
      method === "hegemon_submitAction" ? 120000 : (options?.timeout ?? 15000),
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
    const data = await readJson(
      response,
      options?.limit ?? 64 * 1024,
      "RPC",
      requests.some((r) => r.method === "hegemon_nodeConfig") ? exactInteger : undefined,
    );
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

export async function identify(batch, network) {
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
    throw new Error("Wrong network. The node does not match the selected Hegemon genesis.");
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

export async function hashAt(batch, height) {
  const [hash] = await batch(["chain_getBlockHash", height]);
  return hash32(hash);
}
