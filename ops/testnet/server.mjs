// This service follows the co-located development node's canonical chain.
// The node verifies PoW and proofs. The index verifies body digests and roots.
import { setTimeout as sleep } from "node:timers/promises";
import { TESTNET } from "../../extension/rpc.js";
import { rpcClient } from "../lib/rpc.js";
import { gateway } from "../public-rpc/gateway.mjs";
import { indexProcess, follower, thinHandler } from "../public-rpc/thin.mjs";
import { scanPool } from "../public-rpc/scan-pool.mjs";
import { scannerIdentity } from "../public-rpc/scan-keys.mjs";

const genesis = TESTNET.tip.hash;
const index = scanPool([indexProcess(undefined, genesis)], { capacity: 8 });
const source = {
  network: TESTNET,
  step(parent, { header, hash, txCount }) {
    const height = parent.height + 1;
    if (
      header.number !== "0x" + height.toString(16) ||
      header.chainId !== TESTNET.chainId ||
      header.rulesHash !== TESTNET.rulesHash ||
      header.parentHash !== parent.hash
    )
      throw Error("Unexpected testnet header");
    return { height, hash, txCount, actionRoot: header.extrinsicsRoot };
  },
};
const node = "http://127.0.0.1:9944/";
const batch = rpcClient(node);
const sync = await follower(
  index,
  async (...requests) => {
    // Leave room under the local 6,000-method per minute ceiling on rebuilds.
    if (requests[0][0] === "chain_getBlockActionsChunk") await sleep(85);
    for (let attempt = 0; ; attempt++) {
      try {
        return await batch(...requests);
      } catch (error) {
        if (attempt >= 2 || ![429, -32075].includes(error.code)) throw error;
        await sleep(61000);
      }
    }
  },
  source,
  genesis,
);
gateway(node, thinHandler(index, await scannerIdentity(), sync.healthy, genesis)).listen(
  Number(process.env.THIN_PORT ?? 19944),
  "127.0.0.1",
);
while (!index.stopped) {
  try {
    const old = index.tip.height;
    await sync.refresh();
    if (old !== index.tip.height) console.log("Indexed testnet block", index.tip.height);
  } catch {
    console.error("Index unavailable at block", index.tip.height);
    await sleep(10000);
  }
  await sleep(1500);
}
process.exit(1);
