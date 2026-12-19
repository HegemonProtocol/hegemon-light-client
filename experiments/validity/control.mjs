// The receipt publisher never gets to supply the control range or its roots.
// Reconstruct the PoW inputs from a separate, archived explorer capture.
import { scheduledAmounts } from "../../extension/explorer.js";
import { json } from "../../tests/node.mjs";

export const inputs = json("explorer").blocks.map((b) => ({
  header: { messageCount: 0, headerMmrLen: b.height, ...b.header },
  hash: b.hash,
  timestampMs: b.timestamp_ms,
  rawStateRoot: json("genesis").latest.state_root,
  ...scheduledAmounts(b.height),
}));

export function replay(call, inputs) {
  const tips = [call({ op: "genesis" }).tip];
  for (const input of inputs) {
    const parent = tips.at(-1);
    tips.push(call({ op: "step", parent, input, now: input.timestampMs + 1 }));
  }
  return [1, inputs.length, tips];
}
