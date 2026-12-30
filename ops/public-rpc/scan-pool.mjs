// A single follower supplies every replica. Only public appends are broadcast.
// A private scan is dispatched once, to the next idle worker.
export class ScanError extends Error {
  constructor(status) {
    super("Scan unavailable");
    this.status = status;
  }
}

export function scanPool(workers, { capacity = 64, timeout = 15000 } = {}) {
  if (
    !workers.length ||
    workers.length > 8 ||
    !Number.isInteger(capacity) ||
    capacity < 0 ||
    capacity > 128
  )
    throw Error("Invalid scan pool size");
  const idle = [...workers],
    queue = [];
  let writing = false,
    drain,
    closed = false;
  const stopped = () => closed || workers.some((w) => w.stopped);
  function remove(job) {
    const i = queue.indexOf(job);
    if (i < 0) return false;
    queue.splice(i, 1);
    clearTimeout(job.timer);
    job.signal?.removeEventListener("abort", job.cancel);
    return true;
  }
  function pump() {
    while (!writing && idle.length && queue.length) {
      const job = queue[0];
      remove(job);
      const worker = idle[0];
      if (stopped()) {
        job.reject(new ScanError(503));
        continue;
      }
      if (job.input.height !== worker.tip.height || job.input.hash !== worker.tip.hash) {
        job.reject(new ScanError(409));
        continue;
      }
      idle.shift();
      void execute(worker, job);
    }
  }
  async function execute(worker, job) {
    try {
      const result = await worker.scan(job.input);
      if (stopped()) throw new ScanError(503);
      job.resolve(result);
    } catch (error) {
      job.reject(stopped() ? new ScanError(503) : error);
    } finally {
      idle.push(worker);
      if (idle.length === workers.length) drain?.();
      pump();
    }
  }
  async function write(method, args, targets = workers) {
    if (writing || stopped()) throw new ScanError(503);
    writing = true;
    try {
      if (idle.length !== workers.length)
        await new Promise((resolve) => {
          drain = resolve;
        });
      const results = await Promise.allSettled(targets.map((w) => w[method](...args)));
      if (results.some((r) => r.status === "rejected")) {
        // A failed export does not mutate any worker. A failed initial
        // restore is reset across every replica by the offline follower.
        if (method === "append" || method === "reset") stop();
        throw new ScanError(503);
      }
      return results[0].value;
    } finally {
      drain = undefined;
      writing = false;
      pump();
    }
  }
  function stop() {
    closed = true;
    for (const job of [...queue]) job.cancel();
    for (const worker of workers) worker.stop();
  }
  return {
    get stopped() {
      return stopped();
    },
    get busy() {
      return writing;
    },
    get tip() {
      return workers[0].tip;
    },
    stop,
    kind: "thin",
    binary: workers[0].binary,
    checkpoint: () => write("checkpoint", [], [workers[0]]),
    restore: (...args) => write("restore", args),
    append: (...args) => write("append", args),
    reset: () => write("reset", []),
    scan(input, signal) {
      return new Promise((resolve, reject) => {
        if (stopped() || signal?.aborted) return reject(new ScanError(503));
        if ((writing || !idle.length) && queue.length >= capacity) return reject(new ScanError(429));
        const job = { input, signal, resolve, reject };
        job.cancel = () => {
          if (remove(job)) reject(new ScanError(503));
        };
        job.timer = setTimeout(job.cancel, timeout);
        signal?.addEventListener("abort", job.cancel, { once: true });
        queue.push(job);
        pump();
      });
    },
  };
}
