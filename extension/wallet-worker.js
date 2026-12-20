import { FILE_SIZE, sameFile } from "./wallet-store.js";
import { serveOperation } from "./wallet-local.js";

// Keep the unlock inside this dedicated worker. The tab gets a handle to
// request scans, never a reusable password or a key to unwrap it. Each
// unlock gets a fresh non-exportable key, used for one encryption only.
async function scanSession(password, network, file) {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  const algorithm = { name: "AES-GCM", iv: crypto.getRandomValues(new Uint8Array(12)) };
  const sealed = await crypto.subtle.encrypt(algorithm, key, password);
  return async (chain, backup) => {
    if (chain !== network || !sameFile(file, backup)) throw Error();
    return new Uint8Array(await crypto.subtle.decrypt(algorithm, key, sealed));
  };
}

self.onmessage = async (event) => {
  // A send always starts a different worker with a fresh passphrase.
  if (event.data.op === "hello" && event.data.proving === true) {
    serveOperation(self);
    return self.onmessage(event);
  }
  self.onmessage = null;
  const { password, backup, network } = event.data;
  let wasm;
  let result = { error: 3 };
  try {
    const response = await fetch(new URL("wallet.wasm", import.meta.url), {
      credentials: "omit",
      redirect: "error",
    });
    if (!response.ok) throw Error();
    const { instance } = await WebAssembly.instantiate(await response.arrayBuffer(), {});
    wasm = instance.exports;
    const offset = wasm.wallet_buffer();
    // Argon2 grows the memory, invalidating all views from before the call.
    const buffer = () => new Uint8Array(wasm.memory.buffer, offset, FILE_SIZE + 2672);
    const create = backup === null;
    if (create) crypto.getRandomValues(buffer().subarray(0, 60));
    else if (backup instanceof Uint8Array && backup.length === FILE_SIZE) buffer().set(backup);
    else throw Error();
    const run = (create) => {
      buffer().set(password, FILE_SIZE);
      return wasm.wallet_run(Number(create), password.length);
    };
    const address = () => new TextDecoder().decode(buffer().subarray(FILE_SIZE));
    const error = run(create);
    if (error) result = { error };
    else {
      const first = address();
      if (!/^shca1[a-z0-9]{2667}$/.test(first)) throw Error();
      // Reopen the actual serialized ciphertext before allowing it to be saved.
      if (create && (run(false) || first !== address())) throw Error();
      const file = buffer().slice(0, FILE_SIZE);
      const session = await scanSession(password, network, file);
      self.onmessage = ({ ports: [port] }) => {
        if (port) serveOperation(port, session);
      };
      result = { address: first, backup: file };
    }
  } catch {
    // Never forward exception text, Wasm buffers or user input to the page.
  } finally {
    password.fill(0);
    if (wasm) new Uint8Array(wasm.memory.buffer).fill(0);
    self.postMessage(result);
    if (result.error) self.close();
  }
};
