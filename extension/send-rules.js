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

// Only the local journal can match a receipt to the scanned transaction and
// its inputs. A total cannot identify which payment changed during a reorg.
export function trackSent(records, result) {
  for (const record of records) {
    const status = result.receipts?.[record.id];
    if (status === "included") {
      if (record.status !== "included" || record.seenAt > result.height) record.seenAt = result.height;
      record.status = "included";
    } else {
      record.status = status === "pending" ? "pending" : "unresolved";
      delete record.seenAt;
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
