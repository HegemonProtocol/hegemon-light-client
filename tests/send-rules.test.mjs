import { test } from "node:test";
import assert from "node:assert/strict";
import { maxAmount, feeWarning, trackSent, changeFor } from "../extension/send-rules.js";

const balance = (fields) => ({
  available: "400000000",
  reserved: "0",
  notes: 1,
  pending: 0,
  included: 0,
  ...fields,
});

test("Max is the available balance minus the fee, only when every note fits in one payment", () => {
  assert.equal(maxAmount(balance(), 5000n), 399995000n);
  assert.equal(maxAmount(balance({ notes: 2 }), 0n), 400000000n);
  assert.equal(maxAmount(balance(), 400000000n), 0n);
  assert.equal(maxAmount(balance(), 500000000n), 0n);
  // Three or more notes: a payment uses at most two, and the page does not know their values.
  assert.equal(maxAmount(balance({ notes: 3 }), 0n), null);
  assert.equal(maxAmount(balance({ notes: 0, available: "0" }), 0n), null);
  // Nothing while a payment is pending or notes are reserved, or before a balance exists.
  assert.equal(maxAmount(balance({ reserved: "100" }), 0n), null);
  assert.equal(maxAmount(balance({ pending: 1 }), 0n), null);
  assert.equal(maxAmount(undefined, 0n), null);
});

test("fee advice warns about no fee and a fee above 10% of the amount", () => {
  assert.equal(feeWarning(100000000n, 0n), "Send with no fee? It may never be mined.");
  assert.equal(feeWarning(0n, 0n), "Send with no fee? It may never be mined.");
  assert.equal(feeWarning(100000000n, 10000000n), "");
  assert.equal(feeWarning(100000000n, 10000001n), "This fee is more than 10% of the amount.");
  assert.equal(feeWarning(100000000n, 5000n), "");
  assert.equal(feeWarning(0n, 5000n), "");
});

test("two receipts follow their own IDs when a reorg reverses both payments", () => {
  const a = "0x" + "ab".repeat(48);
  const b = "0x" + "cd".repeat(48);
  const records = [{ id: a, status: "pending" }];
  const scan = (height, receipts, pending, included) =>
    trackSent(records, { height, receipts, pending, included, attempt: a.slice(2) });
  scan(101, { [a]: "included" }, 0, 1);
  records.unshift({ id: b, status: "pending" });
  scan(102, { [a]: "included", [b]: "pending" }, 1, 1);
  scan(103, { [a]: "included", [b]: "included" }, 0, 2);
  assert.deepEqual(records, [
    { id: b, status: "included", seenAt: 103 },
    { id: a, status: "included", seenAt: 101 },
  ]);
  scan(100, { [a]: "pending", [b]: "pending" }, 2, 0);
  assert.deepEqual(records, [
    { id: b, status: "pending" },
    { id: a, status: "pending" },
  ]);
  scan(105, { [b]: "included", [a]: "pending" }, 1, 1);
  assert.deepEqual(records, [
    { id: b, status: "included", seenAt: 105 },
    { id: a, status: "pending" },
  ]);
  // Same total, opposite assignment. The aggregate cannot attribute inclusion.
  scan(106, { [a]: "included", [b]: "pending" }, 1, 1);
  assert.deepEqual(records, [
    { id: b, status: "pending" },
    { id: a, status: "included", seenAt: 106 },
  ]);
});

test("an unrelated inclusion never confirms a missing receipt", () => {
  const id = "0x" + "ef".repeat(48);
  const records = [{ id, status: "included", seenAt: 150 }];
  trackSent(records, { pending: 0, included: 2, height: 155, receipts: {} });
  assert.deepEqual(records, [{ id, status: "unresolved" }]);
  trackSent(records, { pending: 0, included: 3, height: 160 });
  assert.deepEqual(records, [{ id, status: "unresolved" }]);
  trackSent(records, { height: 161, receipts: { [id]: "included" } });
  assert.deepEqual(records, [{ id, status: "included", seenAt: 161 }]);
});

test("change is the reserved notes minus amount and fee for a single pending payment", () => {
  assert.equal(changeFor({ pending: 1, reserved: "400000000" }, 100000000n, 5000n), 299995000n);
  assert.equal(changeFor({ pending: 1, reserved: "100005000" }, 100000000n, 5000n), 0n);
  assert.equal(changeFor({ pending: 2, reserved: "400000000" }, 100000000n, 5000n), null);
  assert.equal(changeFor({ pending: 1, reserved: "100" }, 100000000n, 5000n), null);
});
