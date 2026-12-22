// Minimal WASI for the unmodified Rust prover. No files, environment,
// sockets, subprocesses or logging. Only clocks and Web Crypto supply data.
export async function instanceFor(module, memory, spawn = () => -1) {
  const view = () => new DataView(memory.buffer);
  const denied = () => 8; // WASI EBADF
  const wasi = {
    clock_time_get(id, _precision, out) {
      if (id !== 0 && id !== 1) return 28;
      // The subworkers have different time origins. Use a common epoch.
      const ns =
        id === 0
          ? BigInt(Date.now()) * 1000000n
          : BigInt(Math.floor((performance.timeOrigin + performance.now()) * 1000)) * 1000n;
      view().setBigUint64(out >>> 0, ns, true);
      return 0;
    },
    random_get(ptr, length) {
      const dest = new Uint8Array(memory.buffer, ptr >>> 0, length);
      for (let i = 0; i < length; i += 65536) {
        const entropy = crypto.getRandomValues(new Uint8Array(Math.min(65536, length - i)));
        dest.set(entropy, i);
        entropy.fill(0);
      }
      return 0;
    },
    environ_sizes_get(count, size) {
      view().setUint32(count, 0, true);
      view().setUint32(size, 0, true);
      return 0;
    },
    environ_get: () => 0,
    // Silence upstream progress on stdout/stderr. Rust's eprintln! panics
    // on a short write. Do not read or forward any of the actual text.
    fd_write(fd, vectors, count, written) {
      if (fd !== 1 && fd !== 2) return denied();
      const data = view();
      let total = 0;
      for (let i = 0; i < count; i++) total += data.getUint32(vectors + i * 8 + 4, true);
      data.setUint32(written, total, true);
      return 0;
    },
    sched_yield: () => 0,
    fd_close: denied,
    fd_prestat_get: denied,
    fd_prestat_dir_name: denied,
    proc_exit() {
      throw Error("Wallet stopped");
    },
  };
  return WebAssembly.instantiate(module, {
    env: { memory },
    wasi: { "thread-spawn": spawn },
    wasi_snapshot_preview1: wasi,
  });
}

// Load the computation workers before entering synchronous Rust code. They
// share only their operation's module and memory. Track even partially
// started workers so a failed startup cannot strand a scan pool.
async function startThread(module, memory, port, pool) {
  const child = new Worker(new URL("wallet-thread.js", import.meta.url), { type: "module" });
  pool.push(child);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error("Worker startup timed out")), 15000);
    child.onerror = child.onmessageerror = () => {
      clearTimeout(timer);
      reject(Error("Thread failed"));
    };
    child.onmessage = ({ data }) => {
      clearTimeout(timer);
      if (data !== true) return reject(Error("Worker startup failed"));
      resolve(child);
    };
    // The caller can be parked in an atomic wait if a pool thread traps.
    // Relay that failure directly to the tab, without any error details.
    const { port1, port2 } = new MessageChannel();
    port.postMessage({ watchThread: true }, [port1]);
    child.postMessage({ module, memory }, [port2]);
  });
}

export async function instantiateWallet(wasm, proving, scanPort = globalThis) {
  const module = await WebAssembly.compile(wasm);
  const memory = new WebAssembly.Memory({ initial: 512, maximum: 49152, shared: true });
  const port = proving ? globalThis : scanPort;
  const threads = globalThis.crossOriginIsolated
    ? Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1))
    : 1;
  let next = 0;
  const pool = [];
  const instance = await instanceFor(module, memory, (arg) => {
    if (next >= pool.length) return -1;
    const id = next + 2;
    pool[next++].postMessage({ id, arg });
    return id;
  });
  const api = instance.exports;
  api._initialize();
  function close() {
    for (const child of pool.splice(0)) child.terminate();
    new Uint8Array(memory.buffer).fill(0);
  }
  try {
    await Promise.all(
      Array.from({ length: threads - 1 }, () => startThread(module, memory, port, pool)),
    );
    if (api.init_pool(threads) !== threads) throw Error("Worker count");
  } catch (error) {
    close();
    throw error;
  }
  const encoder = new TextEncoder(),
    decoder = new TextDecoder();
  function run(message, snapshot) {
    const input = encoder.encode(JSON.stringify(message));
    try {
      const size = input.byteLength + (snapshot?.length || 0);
      const ptr = api.allocate(size) >>> 0;
      const target = new Uint8Array(memory.buffer, ptr, size);
      target.set(input);
      if (snapshot) target.set(snapshot, input.length);
      const length = api.run(input.length);
      return JSON.parse(
        decoder.decode(new Uint8Array(memory.buffer, api.reply_ptr() >>> 0, length).slice()),
      );
    } finally {
      input.fill(0);
    }
  }
  return { run, memory, threads, close };
}
