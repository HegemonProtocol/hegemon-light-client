import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { GENESIS } from "../../extension/rpc.js";
import { indexCache } from "./index-cache.mjs";
import { chunk } from "../lib/rpc.js";
import { rpcInput, rpcSource } from "../lib/chain.js";

const binary = fileURLToPath(
  new URL("../../wallet-reference/target/release/thin-index", import.meta.url),
);
export function startIndex(path = binary, genesis = GENESIS, scanFields) {
  const project = !scanFields;
  const child = spawn(path, project ? ["--compact"] : [], { stdio: ["pipe", "pipe", "ignore"] });
  const lines = createInterface({ input: child.stdout });
  let pending,
    stopped = false,
    tip = { height: 0, hash: genesis };
  function stop() {
    stopped = true;
    pending?.reject(Error("Index stopped"));
    pending = undefined;
    child.kill();
  }
  child.once("error", stop);
  child.once("exit", stop);
  child.stdin.on("error", stop);
  lines.on("line", (line) => {
    const call = pending;
    pending = undefined;
    if (!call) return stop();
    if (!line.startsWith("ok")) call.reject(Error("Index rejected input"));
    else call.resolve(line.slice(2));
  });
  function run(command) {
    return new Promise((resolve, reject) => {
      if (stopped || pending) return reject(Error("Index unavailable"));
      pending = { resolve, reject };
      child.stdin.write(JSON.stringify(command) + "\n");
    });
  }
  return {
    binary: path,
    kind: project ? "compact" : "thin",
    async checkpoint() {
      return Buffer.from(await run({ op: "checkpoint" }), "base64");
    },
    async restore({ height, hash }, page) {
      await run({ op: "restore", height, hash, data: page?.toString("base64") });
      tip = { height, hash };
    },
    get tip() {
      return tip;
    },
    get stopped() {
      return stopped;
    },
    get busy() {
      return Boolean(pending);
    },
    stop,
    async reset() {
      await run({ op: "reset" });
      tip = { height: 0, hash: genesis };
    },
    async append(header, bytes) {
      const { height, hash, parent, root, count, digest } = header;
      const result = await run({
        op: "append",
        height,
        hash,
        parent,
        root,
        count,
        digest,
        body: bytes.toString("base64"),
      });
      tip = { height, hash };
      if (project) return Buffer.from(result, "base64");
    },
    scan: (input) => run({ op: "scan", ...scanFields(input) }),
  };
}

// Only the background follower can trigger chain RPC reads. Rebuild the
// in-memory public index after a fork. Stop serving until caught up.
export async function follower(index, batch, verifier, genesis = GENESIS, options) {
  const network = verifier.network;
  if (network.tip.hash !== genesis || index.tip.hash !== genesis)
    throw Error("Unexpected release identity");
  const source = rpcSource(batch);
  const cache = options && (await indexCache(index, network, options));
  async function save(tip) {
    // A transient disk error must not withdraw a verified in-memory service.
    try {
      await cache.save(tip);
    } catch {
      console.error("Index checkpoint unavailable. Retaining the last complete prefix.");
    }
  }
  let parent = network.tip,
    refreshed = 0,
    changing = false,
    writing = false;
  return {
    healthy: () => !changing && Date.now() - refreshed < 30000,
    async refresh() {
      if (index.busy || writing) return false;
      writing = true;
      try {
        const latest = await source.identify(network);
        if (cache && !parent.height && latest.height) {
          refreshed = 0;
          parent = await cache.restore(latest);
        }
        changing = parent.height !== latest.height || parent.hash !== latest.hash;
        if (
          parent.height > latest.height ||
          (parent.height && (await source.hashAt(parent.height)) !== parent.hash)
        ) {
          changing = true;
          await index.reset();
          cache?.reset();
          parent = network.tip;
        }
        while (parent.height < latest.height) {
          const height = parent.height + 1;
          const input = await rpcInput(batch, height, latest, network);
          const first = await chunk(batch, input.hash, height, 0);
          const next = verifier.step(parent, { ...input, txCount: first.tx_count });
          if (first.extrinsics_root !== next.actionRoot || first.parent_hash !== parent.hash)
            throw Error();
          const pieces = [Buffer.from(first.chunk.slice(2), "hex")];
          for (let i = 1; i < first.chunk_count; i++) {
            const part = await chunk(batch, input.hash, height, i);
            if (
              part.action_body_hash !== first.action_body_hash ||
              part.chunk_count !== first.chunk_count
            )
              throw Error();
            pieces.push(Buffer.from(part.chunk.slice(2), "hex"));
          }
          const bytes = Buffer.concat(pieces);
          if (bytes.length !== first.action_body_len) throw Error();
          await index.append(
            {
              height,
              hash: next.hash,
              parent: parent.hash,
              root: next.actionRoot,
              count: next.txCount,
              digest: first.action_body_hash,
            },
            bytes,
          );
          parent = next;
          if (cache?.boundary(height) && height !== latest.height) {
            if ((await source.hashAt(height)) !== parent.hash) throw Error();
            await save(parent);
          }
        }
        if (parent.hash !== latest.hash || (await source.hashAt(parent.height)) !== parent.hash)
          throw Error();
        if (cache && changing && parent.height) await save(parent);
        refreshed = Date.now();
        return true;
      } catch {
        refreshed = 0;
        parent = network.tip;
        await index.reset();
        throw Error("Index refresh failed");
      } finally {
        changing = false;
        writing = false;
      }
    },
  };
}
