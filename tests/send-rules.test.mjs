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

test("a sent payment stays pending until the engine releases its attempt as included", () => {
  const attempt = "ab".repeat(48);
  const records = [{ attempt, status: "pending" }];
  trackSent(records, { pending: 1, attempt, included: 0, height: 120 });
  assert.deepEqual(records, [{ attempt, status: "pending" }]);
  // Another pending attempt, or a scan that counts nothing as included, changes nothing.
  trackSent(records, { pending: 1, attempt: "cd".repeat(48), included: 0, height: 121 });
  assert.equal(records[0].status, "pending");
  trackSent(records, { pending: 0, attempt: null, included: 0, height: 121 });
  assert.equal(records[0].status, "pending");
  trackSent(records, { pending: 0, attempt: null, included: 1, height: 122 });
  assert.deepEqual(records, [{ attempt, status: "included", seenAt: 122 }]);
  trackSent(records, { pending: 0, attempt: null, included: 1, height: 130 });
  assert.equal(records[0].seenAt, 122, "the first block that showed it");
  // A reorg makes it pending again.
  trackSent(records, { pending: 1, attempt, included: 0, height: 119 });
  assert.deepEqual(records, [{ attempt, status: "pending" }]);
});

test("change is the reserved notes minus amount and fee for a single pending payment", () => {
  assert.equal(changeFor({ pending: 1, reserved: "400000000" }, 100000000n, 5000n), 299995000n);
  assert.equal(changeFor({ pending: 1, reserved: "100005000" }, 100000000n, 5000n), 0n);
  assert.equal(changeFor({ pending: 2, reserved: "400000000" }, 100000000n, 5000n), null);
  assert.equal(changeFor({ pending: 1, reserved: "100" }, 100000000n, 5000n), null);
});
