import { cacheOptions } from "./index-cache.mjs";
import { scanPool } from "./scan-pool.mjs";
import { scannerIdentity } from "./scan-keys.mjs";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { createServer } from "node:http";
import { indexProcess, follower, thinHandler } from "./thin.mjs";
import { rpcClient } from "../../ops/lib/rpc.js";
import { openVerifier } from "../../ops/lib/verifier.js";
const index = scanPool([indexProcess(), indexProcess()]);
const batch = rpcClient("http://127.0.0.1:9944/");
const sync = await follower(
  index,
  async (...queries) => {
    if (queries[0][0] === "chain_getBlockActionsChunk" && queries[0][2] === 0) {
      if (index.tip.height % 250 === 0) console.log("Indexed through", index.tip.height);
      await sleep(80);
    }
    for (let n = 0; ; n++)
      try {
        return await batch(...queries);
      } catch (e) {
        if (n >= 3) throw e;
        await sleep([429, -32075].includes(e.code) ? 61000 : 3000);
      }
  },
  await openVerifier(await readFile("dist/scanner/verifier.wasm")),
  undefined,
  cacheOptions(),
);
const server = createServer(
  { requestTimeout: 10000, headersTimeout: 5000 },
  thinHandler(index, await scannerIdentity(), sync.healthy),
);
server.maxConnections = 160;
server.listen(Number(process.env.THIN_PORT ?? 8797), "127.0.0.1");
while (!index.stopped) {
  try {
    const old = index.tip.height;
    await sync.refresh();
    if (old !== index.tip.height) console.log("Synced through", index.tip.height);
  } catch {
    console.error("Index refresh failed");
    await sleep(15000);
  }
  await sleep(1000);
}
process.exit(1);
