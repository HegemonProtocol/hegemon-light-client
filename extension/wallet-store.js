export const FILE_SIZE = 948;

export function sameFile(a, b) {
  return (
    a instanceof Uint8Array &&
    b instanceof Uint8Array &&
    a.length === FILE_SIZE &&
    b.length === FILE_SIZE &&
    a.every((byte, index) => byte === b[index])
  );
}

// The original database belongs to mainnet. A worker never follows a
// changing preference while it has a payment or reservation in flight.
function transaction(network, write, action) {
  if (!["mainnet", "testnet"].includes(network)) throw Error("Unknown wallet network");
  const name = network === "testnet" ? "hegemon-testnet-4a815cc3" : "hegemon-wallet";
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("wallet");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction("wallet", write ? "readwrite" : "readonly", { durability: "strict" });
      const result = action(tx.objectStore("wallet"), tx);
      tx.oncomplete = () => resolve(result.result);
      tx.onabort = () => reject(tx.error);
      db.close();
    };
  });
}

export const loadWallet = (network = "mainnet") =>
  transaction(network, false, (store) => store.get("primary"));

// add() enforces the one-wallet limit even if two tabs race. Never replace
// the user's wallet on initialization or on failure to read an existing one.
export const saveWallet = (backup, verified, birthday = null, network = "mainnet") =>
  transaction(network, true, (store) => store.add({ backup, verified, birthday }, "primary"));

export function confirmBackup(backup, network = "mainnet") {
  return transaction(network, true, (store, tx) => {
    const current = store.get("primary");
    current.onsuccess = () => {
      if (!sameFile(current.result?.backup, backup)) return tx.abort();
      store.put({ ...current.result, verified: true }, "primary");
    };
    return current;
  });
}

// Read a pre-upgrade working copy solely to detect outstanding payments.
// Missing or inconsistent versions must never release reserved inputs.
export function legacyCopy(backup, network = "mainnet") {
  return transaction(network, false, (store, tx) => {
    const primary = store.get("primary");
    const copy = store.get("working");
    copy.onsuccess = () => {
      const record = primary.result;
      const version = record?.revision ?? 0;
      if (
        !record?.verified ||
        !sameFile(record.backup, backup) ||
        !Number.isSafeInteger(version) ||
        version < 0 ||
        (version === 0
          ? copy.result !== undefined
          : copy.result?.revision !== version ||
            !(copy.result.bytes instanceof Uint8Array) ||
            !copy.result.bytes.length)
      )
        return tx.abort();
    };
    return copy;
  });
}

// Separate AEAD-encrypted reservations for the trusted server mode. Never
// overwrite the v20 journal or treat a server response as verified chain state.
export function thinCopy(backup, network, expected, ledger) {
  return transaction(network, ledger !== undefined, (store, tx) => {
    const wallet = store.get("primary");
    const copy = store.get("thin");
    copy.onsuccess = () => {
      const record = wallet.result;
      const version = record?.thinRevision ?? 0;
      if (
        !record?.verified ||
        !sameFile(record.backup, backup) ||
        !Number.isSafeInteger(version) ||
        version < 0 ||
        (version === 0
          ? copy.result !== undefined
          : copy.result?.revision !== version ||
            typeof copy.result.ledger !== "string" ||
            !copy.result.ledger ||
            copy.result.ledger.length > 2 << 20)
      )
        return tx.abort();
      if (ledger === undefined) return;
      if (version !== expected || typeof ledger !== "string" || !ledger || ledger.length > 2 << 20)
        return tx.abort();
      store.put({ ...record, thinRevision: version + 1 }, "primary");
      store.put({ ledger, revision: version + 1 }, "thin");
    };
    return copy;
  });
}
