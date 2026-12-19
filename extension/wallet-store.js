// Separate from the header cache. Only a single authenticated encrypted
// wallet file and its backup-check flag are stored in this database.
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
export const saveWallet = (backup, verified) =>
  transaction(true, (store) => store.add({ backup, verified }, "primary"));

export function confirmBackup(backup) {
  return transaction(true, (store, tx) => {
    const current = store.get("primary");
    current.onsuccess = () => {
      if (!sameFile(current.result?.backup, backup)) return tx.abort();
      store.put({ backup, verified: true }, "primary");
    };
    return current;
  });
}
