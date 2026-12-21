import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { atoms, hgn, count } from "../extension/payments.js";
import { transact } from "../extension/wallet-session.js";
import { walletClient, rpcClient, spendEnvelope } from "../ops/lib/rpc.js";
import { gateway } from "../ops/public-rpc/gateway.mjs";
import { backgroundRequest, plainError } from "../extension/background-rpc.js";
import { serve, json } from "./node.mjs";

const framing = Buffer.alloc(6300, 99);
framing.write("HGPSLC02");
framing.write("SMZL", 5784);
const request = {
  family_id: 1,
  action_id: 15,
  binding_circuit: 12,
  binding_crypto: 7,
  public_args: framing.toString("base64"),
};
const id = "0x" + "ba".repeat(48);

test("retired client options never authorize sharing a scan key", async () => {
  for (const options of [
    { mode: "standard", payment: {} },
    { mode: "thin", consent: "https://old.example" },
    { mode: "enhanced" },
    { mode: "standard", journal: {} },
    { mode: "compact", journal: {} },
    { mode: "resumeStandard" },
    { mode: "unknown" },
  ]) {
    const password = Uint8Array.of(1, 2, 3);
    await assert.rejects(transact({ ...options, password }), /Confirm/);
    assert.deepEqual(password, new Uint8Array(3));
  }
});

test("A scan session worker cannot authorize a payment", async () => {
  const scanner = { postMessage: () => assert.fail("wrong worker") };
  const url = "https://rpc.example.org/";
  const password = Uint8Array.of(1, 2, 3);
  await assert.rejects(transact({ scanner, url, payment: { url }, password }), /Confirm/);
  assert.deepEqual(password, new Uint8Array(3));
});

test("background transport resumes throttled reads and never retries a submission", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls = [];
  globalThis.chrome = {
    runtime: {
      connect() {
        let receive;
        return {
          onDisconnect: { addListener() {} },
          disconnect() {},
          onMessage: {
            addListener(fn) {
              receive = fn;
            },
          },
          postMessage({ op }) {
            calls.push(op);
            receive(
              calls.length === 2
                ? { ok: "result" }
                : { error: "limit", code: calls.length === 5 ? 502 : 429 },
            );
          },
        };
      },
    },
  };
  t.after(() => {
    delete globalThis.chrome;
  });
  const pending = backgroundRequest({ op: "tip" });
  await Promise.resolve();
  assert.deepEqual(calls, ["tip"]);
  t.mock.timers.tick(61000);
  assert.equal(await pending, "result");
  await assert.rejects(backgroundRequest({ op: "submit" }), /limit/);
  const stop = new AbortController();
  const cancelled = backgroundRequest({ op: "capabilities" }, stop.signal);
  await Promise.resolve();
  stop.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  t.mock.timers.tick(180000);
  assert.deepEqual(calls, ["tip", "tip", "submit", "capabilities"]);
  // After the retries the user sees plain advice, never the transport text.
  const unavailable = assert.rejects(backgroundRequest({ op: "tip" }), (error) => {
    assert.match(error.message, /^The node is busy right now\. Wait a few minutes/);
    assert.equal(error.code, 429);
    assert.equal(error.cause.message, "limit");
    return true;
  });
  for (const delay of [2000, 61000, 61000]) {
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(delay);
  }
  await unavailable;
  assert.equal(calls.length, 8);
});

test("transport errors become plain advice without technical detail", () => {
  const cases = [
    [new TypeError("Failed to fetch"), /^Could not reach the node\. Check your internet connection/],
    [Error("Failed to fetch"), /^Could not reach the node\./],
    [Error("The node took too long to respond."), /^The node did not answer in time\./],
    [Object.assign(Error("RPC returned HTTP 429"), { code: 429 }), /^The node is busy right now\./],
    [Object.assign(Error("rate limited"), { code: -32075 }), /^The node is busy right now\./],
    [
      Object.assign(Error("RPC returned HTTP 503"), { code: 503 }),
      /^The node has a problem right now\./,
    ],
    [
      Object.assign(Error("RPC returned HTTP 500"), { code: 500 }),
      /^The node has a problem right now\./,
    ],
    [Object.assign(Error("RPC returned HTTP 404"), { code: 404 }), /^The node refused the request\./],
    [
      Object.assign(Error("hegemon_latestBlock failed. Check the node's RPC access and rate limits."), {
        code: -32058,
      }),
      /^The node refused the request\./,
    ],
  ];
  for (const [error, expected] of cases) {
    const plain = plainError(error);
    assert.match(plain.message, expected);
    assert.doesNotMatch(plain.message, /HTTP|fetch|hegemon_|RPC/);
    assert.match(plain.message, /Try again|try again/);
    assert.equal(plain.cause, error);
    assert.equal(plain.code, error.code);
  }
  // Wallet and network checks already speak plainly and pass through unchanged.
  for (const message of ["Wrong network. The node does not match the selected Hegemon genesis.", ""]) {
    const error = Error(message);
    assert.equal(plainError(error), error);
  }
});

test("counts use the singular for one", () => {
  assert.equal(count(1, "available note", "available notes"), "1 available note");
  assert.equal(count("1", "new block", "new blocks"), "1 new block");
  assert.equal(count(0, "available note", "available notes"), "0 available notes");
  assert.equal(count(2, "new block", "new blocks"), "2 new blocks");
});

test("HGN amounts and fees use eight exact decimal places", () => {
  assert.equal(atoms("0.00000001"), 1n);
  assert.equal(hgn(atoms("0.01") + atoms("3.00000001")), "3.01000001");
  assert.equal(atoms("21000000"), 2100000000000000n);
  for (const invalid of ["", " 1", "-1", "0x10", "1e4", "01", "0.000000001", "21000000.00000001", "1."])
    assert.throws(() => atoms(invalid));
});

test("public wallet gateway limits reads and forwards only standalone v0.12 payment envelopes", async (t) => {
  const { config, parameters } = json("wallet-identity");
  const ack = { success: true, tx_hash: id };
  const catalog = {
    methods: ["chain_getBlockActionsChunk", "hegemon_submitAction", "rpc_methods", "system_peers"],
  };
  const rpc = await serve([json("genesis")], {
    rpc_methods: catalog,
    hegemon_nodeConfig: config,
    hegemon_privateSpendParameters: parameters,
    hegemon_submitAction: ack,
  });
  const server = gateway(rpc.url).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.close();
    await rpc.close();
  });
  const url = "http://127.0.0.1:" + server.address().port + "/";
  const client = walletClient(url);
  const batch = rpcClient(url);
  assert.deepEqual(await client.capabilities(), { config, parameters, canSubmit: true });
  assert.deepEqual(await batch(["chain_getBlockHash", 0]), [json("genesis").latest.hash]);
  const calls = rpc.calls.length;
  const q = (method, ...params) => ({ jsonrpc: "2.0", id: 1, method, params });
  const post = (data, origin = "chrome-extension://" + "a".repeat(32)) =>
    fetch(url, {
      method: "POST",
      body: JSON.stringify(data),
      headers: { "Content-Type": "application/json", Origin: origin },
    });
  const payload = spendEnvelope(request);
  const submit = q("hegemon_submitAction", payload);
  for (const data of [
    q("system_peers"),
    q("hegemon_walletNotes"),
    q("hegemon_blockTimestamps", 0, 10),
    q("chain_getBlockActionsChunk", id, 0),
    [submit],
    [q("rpc_methods"), q("rpc_methods")],
    q("hegemon_submitAction", { ...payload, action_id: 12 }),
    q("hegemon_submitAction", { ...payload, other: "not forwarded" }),
    q("hegemon_submitAction", { ...payload, public_args: "AA==" }),
  ])
    assert.equal((await post(data)).status, 400);
  assert.equal((await post(q("rpc_methods"), "https://example.com")).status, 403);
  assert.equal((await post("a".repeat(262145))).status, 413);
  await assert.rejects(batch(["hegemon_submitAction", request]), /Unsupported/);
  await assert.rejects(client.submit({ ...request, binding_crypto: 1 }, id), /carrier/);
  assert.equal(rpc.calls.length, calls);
  assert.deepEqual(
    (await (await post(q("rpc_methods"))).json()).result.methods,
    catalog.methods.slice(0, 3),
  );
  assert.equal(await client.submit({ ...request, private: "do not forward" }, id), id);
  assert.deepEqual(rpc.calls.at(-1).params, [payload]);
  ack.tx_hash = "0x" + "00".repeat(48);
  await assert.rejects(client.submit(request, id), /mismatched/);
  ack.success = false;
  ack.tx_hash = id;
  await assert.rejects(client.submit(request, id), /mismatched/);
  assert.equal((await post(submit)).status, 429);
  assert.equal(rpc.calls.filter((c) => c.method === "hegemon_submitAction").length, 3);
  catalog.methods = ["chain_getBlockActionsChunk"];
  assert.equal((await client.capabilities()).canSubmit, false);
  catalog.methods = [];
  assert.equal((await client.capabilities()).canSubmit, false);
  catalog.methods = ["hegemon_submitAction"];
  assert.equal((await client.capabilities()).canSubmit, true);
});
