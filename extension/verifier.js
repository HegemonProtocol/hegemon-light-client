// The Wasm instance has no host imports. Only this module touches linear memory.
export async function openVerifier(bytes) {
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const wasm = instance.exports;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8", { fatal: true });

  function call(message, body = new Uint8Array()) {
    const metadata = encoder.encode(JSON.stringify(message));
    const size = metadata.length + body.length;
    const ptr = wasm.reserve(size);
    if (!ptr) throw new Error("Verification request too large");
    const view = new Uint8Array(wasm.memory.buffer, ptr, size);
    view.set(metadata);
    view.set(body, metadata.length);
    const out = wasm.verify(metadata.length);
    const result = JSON.parse(
      decoder.decode(new Uint8Array(wasm.memory.buffer, out, wasm.result_len())),
    );
    if (Object.hasOwn(result, "Err")) throw new Error(result.Err);
    return result.Ok;
  }
  return {
    network: call({ op: "genesis" }),
    checkpoint: (body, now = Date.now()) => call({ op: "checkpoint", now }, body),
    step: (parent, input, now = Date.now()) => call({ op: "step", parent, input, now }),
    inclusion: (tip, id, digest, body) =>
      call(
        {
          op: "inclusion",
          root: tip.actionRoot,
          count: tip.txCount,
          id,
          digest,
        },
        body,
      ),
  };
}
