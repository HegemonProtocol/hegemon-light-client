// Read operations only. Compare the exact public release and current chain
// with an independent explorer before the gateway starts listening.
import { HEGEMON_RELEASE, readJson, rpcClient, walletClient } from "../../ops/lib/rpc.js";
import { pathToFileURL } from "node:url";
const mainnet = "https://hegemonprotocol.com/mainnet-api/v1/status";
const genesis = "0x25650fe1ceeb2ce946fbab2d3a3b5d7f0c624f4d9832879fdae2e60d8f6202b3";
const manifest =
  "0x0e8fa5bcb81df5a4479e9b7004d2ee4eec5bc96c33a65436c30a28a52f48476c84315a64770e934af82f9cd9be006b99679a5e016ead8ac3227b946f0d221823";
const relation =
  "8773b7382914c59d3480369b63b9a180f9676735a23560b6b21f546c640b04d6a0386514290e5c08132fbcc28ca2dc3dfcf3ec187f2877bef83434bad95f8411";
const chain = "0x6ff3d5d269d67175f7572bda1ee0e12bd3c3e2859f6a57a8f6688e52f9a8f11c";

export async function check(url) {
  const rpc = rpcClient(url);
  const { config, parameters, canSubmit } = await walletClient(url).capabilities();
  const [h0, tip] = await rpc(["chain_getBlockHash", 0], ["hegemon_latestBlock"]);
  if (
    !canSubmit ||
    !config.redacted ||
    config.rpcMethods !== "public-submit" ||
    config.chainId !== chain ||
    config.networkManifestDigest !== manifest ||
    config.networkProfile !== "mainnet" ||
    parameters.relation_digest !== relation ||
    parameters.action_id !== 15 ||
    h0 !== genesis
  )
    throw Error("Unexpected RPC policy or mainnet identity");
  const fresh = (time, age) =>
    Number.isSafeInteger(time) && time <= Date.now() + 90000 && Date.now() - time < age;
  if (!Number.isSafeInteger(tip.height) || tip.height <= 0 || !fresh(tip.timestamp, 3600000))
    throw Error("Waiting for mainnet sync");
  const status = await readJson(
    await fetch(mainnet, { redirect: "error", signal: AbortSignal.timeout(12000) }),
    65536,
  );
  if (
    status.available !== true ||
    status.syncing !== false ||
    status.node_release !== HEGEMON_RELEASE ||
    status.genesis_hash !== genesis ||
    status.manifest_digest !== manifest ||
    status.chain_id !== chain ||
    !Number.isSafeInteger(status.height) ||
    status.height <= 0 ||
    !fresh(Date.parse(status.updated_at), 30000) ||
    !fresh(status.block_timestamp_ms, 3600000) ||
    Math.abs(tip.height - status.height) > 2
  )
    throw Error("Explorer unavailable or out of sync");
  const [hash] = await rpc(["chain_getBlockHash", status.height]);
  if (!/^0x[0-9a-f]{64}$/.test(hash) || hash !== status.hash)
    throw Error("Waiting for agreement with explorer");
  const [part] = await rpc(["chain_getBlockActionsChunk", hash, 0]);
  if (part?.block_hash !== hash || part.height !== status.height || !part.chunk_len)
    throw Error("Missing action data");
  return { height: status.height, hash };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(await check(process.argv[2] || "http://127.0.0.1:9944/"));
