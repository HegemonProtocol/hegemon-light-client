import { TESTNET } from "../../extension/rpc.js";
export const source = {
  network: TESTNET,
  step(parent, { header, hash, txCount }) {
    const height = parent.height + 1;
    if (
      header.number !== "0x" + height.toString(16) ||
      header.chainId !== TESTNET.chainId ||
      header.rulesHash !== TESTNET.rulesHash ||
      header.parentHash !== parent.hash
    )
      throw Error("Unexpected testnet header");
    return { height, hash, txCount, actionRoot: header.extrinsicsRoot };
  },
};
