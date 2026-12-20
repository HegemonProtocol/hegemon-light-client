// Public data only. This worker never receives an address, spending key,
// password, balance, note, backup or private payment instructions.
import { openVerifier } from "./verifier.js";
import { openStore } from "./store.js";
import { TESTNET } from "./rpc.js";
import { chunk, restore, rpcSource, sync } from "./chain.js";
import { verifyProof } from "./proofs.js";
import { hex, paged, PAGE } from "./wallet-ranges.js";

let chain, source, verifier, snapshot, signal;
const limit = 1024 * 1024;

// Dedicated workers do not have the extension runtime API. Ask the wallet
// tab to relay read calls to the background service worker on a one-shot port.
function request(message) {
  return new Promise((resolve, reject) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = ({ data }) => {
      port1.close();
      if (data.error) reject(Object.assign(Error(data.error), { code: data.code }));
      else resolve(data.ok);
    };
    self.postMessage(message, [port2]);
  });
}
const batch = (...calls) => request({ calls });
const range = (query) => request({ range: query });
const publicHeader = paged("headers", range);
const publicBody = paged("actions", range);
async function start(network) {
  if (source) throw Error("Already connected");
  signal = new AbortController().signal;
  const rpc = rpcSource(batch, signal);
  // Testnet is a single development node. Pin the network and check
  // each body against its header, without using mainnet PoW or checkpoints.
  if (network === "testnet") {
    source = rpc;
    const { height, hash, timestamp } = await source.identify(TESTNET);
    if (timestamp <= 0 || timestamp > Date.now() + 90000) throw Error("Invalid testnet tip timestamp.");
    snapshot = { height, hash, timestampMs: timestamp };
    return { ...snapshot, genesis: TESTNET.tip.hash };
  }
  if (network !== "mainnet") throw Error("Unknown wallet network.");
  source = {
    ...rpc,
    async *candidates(height, latest, network) {
      const row = await publicHeader(height, latest.height);
      if (!row) {
        source.saveInterval = 8;
        yield* rpc.candidates(height, latest, network);
        return;
      }
      source.saveInterval = PAGE;
      yield { ...row, rawStateRoot: latest.state_root };
    },
  };
  const file = await fetch(new URL("verifier.wasm", import.meta.url));
  verifier = await openVerifier(await file.arrayBuffer());
  const genesis = verifier.network.tip.hash;
  const dashboard = await openStore(genesis);
  const saved = await dashboard.load();
  const known = await restore(verifier, saved, verifyProof, signal);
  // STARK checkpoints skip the prefix for header-only sync. A private scan
  // must still visit every earlier output. Rebuild that prefix independently.
  const cache = await openStore("wallet-" + genesis);
  chain = await restore(verifier, await cache.load(), verifyProof, signal);
  if (chain[0].height !== 0) throw Error("Wallet history must begin at genesis.");
  if (chain.length === 1 && known[0].height === 0 && known.length > 1) {
    await cache.save(1, saved);
    chain = [...known];
  }
  let result;
  for (let pass = 0; pass < 8; pass++) {
    const before = chain.at(-1).height;
    result = await sync({
      source,
      verifier,
      chain,
      signal,
      save: cache.save,
      progress: (height, total) =>
        self.postMessage({ progress: "Verifying headers · " + height + " of " + total }),
    });
    if (!result.partial || chain.at(-1).height <= before) break;
  }
  if (result.partial) throw Error("Saved verified headers. Scan again to continue.");
  if (!result.selected || chain.at(-1).height !== result.height)
    throw Error("Wallet RPC is behind the verified chain.");
  for (const tip of [known[0], known.at(-1)]) {
    if (chain[tip.height]?.hash !== tip.hash)
      throw Error("Wallet RPC disagrees with the dashboard. Sync headers and check your sources.");
  }
  snapshot = chain.at(-1);
  const { height, hash, timestampMs } = snapshot;
  return {
    genesis,
    height,
    hash,
    timestampMs,
    checkpoint: known[0].height,
  };
}

async function part(height, index) {
  let tip = chain?.[height];
  if (!chain) {
    if (!height || height > snapshot.height) throw Error("Missing testnet block.");
    const hash = await source.hashAt(height);
    const [header] = await batch(["chain_getHeader", hash]);
    if (
      header?.number !== "0x" + height.toString(16) ||
      header.chainId !== TESTNET.chainId ||
      header.rulesHash !== TESTNET.rulesHash
    )
      throw Error("Unexpected testnet header.");
    tip = { hash, parentHash: header.parentHash, actionRoot: header.extrinsicsRoot };
  }
  if (!tip || !height) throw Error("Missing verified wallet header.");
  if (chain && index === 0) {
    const row = await publicBody(height, snapshot.height);
    if (row && row.hash !== tip.hash) throw Error("Wallet range changed branches. Scan again.");
    if (row?.body.length) {
      return {
        header: {
          height,
          hash: tip.hash,
          parent: tip.parentHash,
          root: tip.actionRoot,
          count: tip.txCount,
          size: row.body.length,
          digest: row.digest,
        },
        index,
        data: hex(row.body),
        last: true,
      };
    }
  }
  const c = await chunk(batch, tip.hash, height, index, signal);
  if (
    c.parent_hash !== tip.parentHash ||
    c.extrinsics_root !== tip.actionRoot ||
    (chain && c.tx_count !== tip.txCount)
  )
    throw Error("Wallet body disagrees with the verified header.");
  return {
    header: {
      height,
      hash: tip.hash,
      parent: tip.parentHash,
      root: tip.actionRoot,
      count: c.tx_count,
      size: c.action_body_len,
      digest: c.action_body_hash,
    },
    index,
    data: c.chunk,
    last: (index + 1) * limit >= c.action_body_len,
  };
}

async function checkTip(sending) {
  const tip = await source.identify(verifier?.network ?? TESTNET);
  if (tip.height < snapshot.height || (await source.hashAt(snapshot.height)) !== snapshot.hash)
    throw Error("The selected chain changed. Scan again.");
  if (sending && (tip.height - snapshot.height > 12 || Date.now() - snapshot.timestampMs > 3600000))
    throw Error("The payment reference is too old. Scan again.");
  return { behind: tip.height - snapshot.height };
}

async function handle(message) {
  switch (message.op) {
    case "start":
      return start(message.network);
    case "matches":
      if (!chain)
        return (
          message.height <= snapshot.height && (await source.hashAt(message.height)) === message.hash
        );
      return chain[message.height]?.hash === message.hash;
    case "chunk":
      return part(message.height, message.index);
    case "check":
      return checkTip(message.sending);
    default:
      throw Error("Unsupported operation.");
  }
}

self.onmessage = async ({ data }) => {
  try {
    self.postMessage({ ok: await handle(data) });
  } catch (error) {
    self.postMessage({
      error:
        error.message === "Failed to fetch"
          ? "Could not reach the wallet RPC. Check the endpoint and extension permissions."
          : error.message,
    });
  }
};
