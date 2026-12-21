// The exact same disposable backup is deliberately used on both networks.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { exactInteger, networkFor } from "../extension/rpc.js";
import { instantiateWallet } from "../extension/wallet-engine.js";
import { json } from "./node.mjs";

export function identityFor(network) {
  if (network === "mainnet") return json("wallet-identity");
  assert.equal(network, "testnet");
  const identity = json("testnet-first");
  identity.config.networkManifest = JSON.parse(
    readFileSync("wallet-browser/testnet.json", "utf8"),
    exactInteger,
  );
  return identity;
}

export function openRequest(network) {
  const { config, parameters, h } = identityFor(network);
  const { height, hash } =
    network === "mainnet" ? json("wallet-blocks").at(-1).latest : { height: 1, hash: h };
  const file = readFileSync("tests/fixtures/wallet-v20.bin");
  const password = Buffer.from("disposable test passphrase");
  const module = new WebAssembly.Module(readFileSync("dist/chromium/wallet.wasm"));
  const wasm = new WebAssembly.Instance(module, {}).exports;
  const offset = wasm.wallet_buffer();
  new Uint8Array(wasm.memory.buffer, offset).set(Buffer.concat([file, password]));
  assert.equal(wasm.wallet_run(0, password.length), 0);
  const address = Buffer.from(wasm.memory.buffer, offset + file.length, 2672).toString();
  return {
    op: "open",
    backup: file.toString("base64"),
    password: [...password],
    address,
    config,
    parameters,
    genesis: networkFor(network).tip.hash,
    height,
    hash,
  };
}

// Use a single thread in Node. The browser tests also exercise the proving pool.
export const newEngine = () =>
  instantiateWallet(readFileSync("dist/chromium/wallet-engine.wasm"), false);
