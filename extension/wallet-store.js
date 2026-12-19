// Separate from the header cache. Keep the original encrypted backup
// immutable. The encrypted working copy includes the submission journal.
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

function transaction(write, action) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("hegemon-wallet", 1);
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

export const loadWallet = () => transaction(false, (store) => store.get("primary"));

// add() enforces the one-wallet limit even if two tabs race. Never replace
// the user's wallet on initialization or on failure to read an existing one.
export const saveWallet = (backup, verified, birthday = null) =>
  transaction(true, (store) => store.add({ backup, verified, birthday }, "primary"));

export function confirmBackup(backup) {
  return transaction(true, (store, tx) => {
    const current = store.get("primary");
    current.onsuccess = () => {
      if (!sameFile(current.result?.backup, backup)) return tx.abort();
      store.put({ ...current.result, verified: true }, "primary");
    };
    return current;
  });
}

// Never silently start over if a previously committed journal is missing.
// Recheck the revision at commit even though the tab holds the sync lock.
export function workingCopy(backup, expected, snapshot) {
  const write = snapshot !== undefined;
  return transaction(write, (store, tx) => {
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
      if (!write) return;
      if (
        version !== expected ||
        !(snapshot instanceof Uint8Array) ||
        !snapshot.length ||
        snapshot.byteLength !== snapshot.buffer.byteLength
      )
        return tx.abort();
      store.put({ ...record, revision: version + 1 }, "primary");
      store.put({ bytes: snapshot, revision: version + 1 }, "working");
      // The observer must pick up new reservations, receipts and reorgs.
      store.delete("observer");
    };
    return copy;
  });
}

// Called under the same sync lock, after workingCopy checks the journal.
// The observer is disposable and never advances the journal revision.
export function observerCopy(backup, revision, snapshot) {
  return transaction(snapshot !== undefined, (store, tx) => {
    const primary = store.get("primary");
    const copy = store.get("observer");
    copy.onsuccess = () => {
      const record = primary.result;
      if (
        !record?.verified ||
        !sameFile(record.backup, backup) ||
        (record.revision ?? 0) !== revision ||
        (copy.result !== undefined && copy.result?.revision !== revision)
      )
        return tx.abort();
      if (snapshot !== undefined) {
        if (
          !(snapshot instanceof Uint8Array) ||
          !snapshot.length ||
          snapshot.byteLength !== snapshot.buffer.byteLength
        )
          return tx.abort();
        store.put({ bytes: snapshot, revision }, "observer");
      }
    };
    return copy;
  });
}

// Separate AEAD-encrypted reservations for the trusted server mode. Never
// overwrite the v20 journal or treat a server response as verified chain state.
export function thinCopy(backup, expected, ledger) {
  return transaction(ledger !== undefined, (store, tx) => {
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
