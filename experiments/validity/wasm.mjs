export const wasmPath = "target/validity-lab.wasm";
export function labCall(wasm, request, body = new Uint8Array()) {
  const meta = new TextEncoder().encode(JSON.stringify(request));
  const n = meta.length + body.length,
    p = wasm.reserve(n);
  if (!p) throw Error("out of bounds");
  const raw = new Uint8Array(wasm.memory.buffer, p, n);
  raw.set(meta);
  raw.set(body, meta.length);
  const ptr = wasm.verify(meta.length);
  const result = JSON.parse(
    new TextDecoder().decode(new Uint8Array(wasm.memory.buffer, ptr, wasm.result_len())),
  );
  if (result.Err) throw Error(result.Err);
  return result.Ok;
}
