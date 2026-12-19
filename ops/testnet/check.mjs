// Read-only live health check using the extension's own paths. No wallet needed.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { TESTNET_RPC as url } from "../../extension/background-rpc.js";
import { TESTNET, exactInteger, walletClient } from "../../extension/rpc.js";
import { thinDestination, thinRequest } from "../../extension/thin.js";

const manifest = JSON.parse(
  readFileSync(new URL("../../wallet-browser/testnet.json", import.meta.url), "utf8"),
  exactInteger,
);
const signal = AbortSignal.timeout(45000);
const rpc = walletClient(url, signal, TESTNET);
const { config, parameters, canSubmit } = await rpc.capabilities();
assert.equal(config.networkProfile, "development");
assert.equal(config.chainId, TESTNET.chainId);
assert.deepEqual(config.networkManifest, manifest);
assert.equal(parameters.production_authorized, false);
assert.equal(canSubmit, true);
const consent = thinDestination(url);
for (let attempt = 0; ; attempt++) {
  const tip = await rpc.tip();
  try {
    const fromHeight = await thinRequest(
      { op: "thinStatus", network: "testnet", url, consent, height: tip.height, hash: tip.hash },
      signal,
    );
    assert.equal(fromHeight, true);
    console.log("Testnet RPC and scanner agree at block", tip.height, tip.hash);
    console.log("Block time", new Date(tip.timestampMs).toISOString());
    break;
  } catch (error) {
    // Allow a scan index update if we caught the node importing a block.
    if (attempt || signal.aborted) throw error;
    await sleep(3000);
  }
}
