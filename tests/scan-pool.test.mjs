import { test } from "node:test";
import assert from "node:assert/strict";
import { scanPool } from "../ops/public-rpc/scan-pool.mjs";
import { setImmediate as tick } from "node:timers/promises";

function setup(options) {
  const requests = [],
    workers = [0, 1].map((id) => ({
      tip: { height: 1, hash: "a" },
      async append(header) {
        this.tip = header;
      },
      stop() {
        this.stopped = true;
      },
      scan(input) {
        assert(!this.running);
        this.running = true;
        return new Promise((resolve) =>
          requests.push({
            id,
            key: input.key,
            complete: () => {
              this.running = false;
              resolve(input.key);
            },
          }),
        );
      },
    }));
  const pool = scanPool(workers, options);
  const send = (key, signal) => pool.scan({ height: 1, hash: "a", key }, signal);
  return { workers, pool, send, requests };
}
test("Two workers isolate responses and dispatch FIFO with bounded admission", async () => {
  const { send, requests } = setup({ capacity: 2 });
  const results = ["a", "b", "c", "d"].map((k) => send(k));
  await assert.rejects(send("overflow"), { status: 429 });
  assert.deepEqual(
    requests.map((r) => r.id),
    [0, 1],
  );
  requests[1].complete();
  await tick();
  assert.equal(requests[2].key, "c");
  requests[0].complete();
  await tick();
  assert.equal(requests[3].key, "d");
  requests[3].complete();
  requests[2].complete();
  assert.deepEqual(await Promise.all(results), ["a", "b", "c", "d"]);
});
test("Disconnects and timeouts remove queued work without dispatch", async () => {
  const { send, requests } = setup({ capacity: 1, timeout: 30 });
  const running = [send("a"), send("b")];
  const c = new AbortController();
  const cancelled = send("cancelled", c.signal);
  c.abort();
  await assert.rejects(cancelled, { status: 503 });
  await assert.rejects(send("late"), { status: 503 });
  for (const job of requests) job.complete();
  await Promise.all(running);
  assert.equal(requests.length, 2);
});
test("Public updates wait for running jobs, invalidate stale jobs and reach both workers", async () => {
  const { send, workers, pool, requests } = setup();
  const running = [send("a"), send("b")];
  const stale = assert.rejects(send("stale"), { status: 409 });
  const head = { height: 2, hash: "b" };
  const write = pool.append(head);
  assert(pool.busy);
  requests[0].complete();
  await tick();
  assert.equal(pool.tip.height, 1);
  requests[1].complete();
  await Promise.all([...running, write, stale]);
  assert(workers.every((w) => w.tip === head));
  assert.equal(requests.length, 2);
  assert(!pool.busy);
});
test("A failed replica update shuts down the pool", async () => {
  const { workers, pool, send } = setup();
  workers[1].append = async () => {
    throw Error();
  };
  await assert.rejects(pool.append({ height: 2, hash: "b" }), { status: 503 });
  assert(pool.stopped);
  assert(workers.every((w) => w.stopped));
  await assert.rejects(send("a"), { status: 503 });
});
