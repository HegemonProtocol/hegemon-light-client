// One operation per worker. Entropy goes straight into the isolated Wasm
// instance. Only the encrypted file and public address can leave this worker.
import { FILE_SIZE } from "./wallet-store.js";

self.onmessage = async ({ data: { password, backup } }) => {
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
      result = { address: first, backup: buffer().slice(0, FILE_SIZE) };
    }
  } catch {
    // Never forward exception text, Wasm buffers or user input to the page.
  } finally {
    password.fill(0);
    if (wasm) new Uint8Array(wasm.memory.buffer).fill(0);
    self.postMessage(result);
    self.close();
  }
};
