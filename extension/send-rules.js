// Small rules for the Send form and the activity list. Pure functions over amounts in atoms
// (BigInt) and the balance the wallet engine returns. Nothing here is stored.

// The most this wallet can send, or null when the page cannot know it. A payment uses at most
// two notes. The engine reports only the total and the number of available notes, so the
// answer is exact only with one or two notes: then every note can go into one payment.
export function maxAmount(balance, fee) {
  if (!balance || balance.reserved !== "0" || balance.pending) return null;
  const notes = Number(balance.notes);
  if (notes < 1 || notes > 2) return null;
  const most = BigInt(balance.available) - fee;
  return most > 0n ? most : 0n;
}

// Advice before review. Neither blocks the payment.
export function feeWarning(amount, fee) {
  if (fee === 0n) return "Send with no fee? It may never be mined.";
  if (amount > 0n && fee * 10n > amount) return "This fee is more than 10% of the amount.";
  return "";
}

// A payment sent from this tab is pending while the engine still lists it as the pending
// attempt (the full 48-byte payment id in hex). The engine releases an attempt only when its
// exact spend appears in the chain, and then counts it as included. A reorg can make it
// pending again. Returns the records with status and the block at which inclusion was seen.
export function trackSent(records, result) {
  for (const record of records) {
    if (Number(result.pending) > 0 && result.attempt === record.attempt) {
      record.status = "pending";
      delete record.seenAt;
    } else if (record.status !== "included" && Number(result.included) > 0) {
      record.status = "included";
      record.seenAt = result.height;
    }
  }
  return records;
}

// The change a payment returns. Before a payment nothing is reserved, so after it the reserved
// total is exactly the notes it spends. Null when that does not hold.
export function changeFor(result, amount, fee) {
  if (Number(result.pending) !== 1) return null;
  const change = BigInt(result.reserved) - amount - fee;
  return change >= 0n ? change : null;
}
