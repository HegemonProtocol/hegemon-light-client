// Atomic replacement of one canonical suffix. The caller serializes writers
// across extension tabs with a Web Lock. Save inputs only, never verdicts.
export function openStore(name) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("headers-" + name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("headers");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      function transaction(mode, op) {
        return new Promise((accept, fail) => {
          const tx = db.transaction("headers", mode);
          tx.onabort = () => fail(tx.error ?? new Error("Storage aborted"));
          const result = op(tx.objectStore("headers"));
          tx.oncomplete = () => accept(result?.result);
        });
      }
      resolve({
        // Last saved header is a scan hint only. A checkpoint alone has
        // key zero, so a wallet can always fall back to a full scan.
        async lastHeader() {
          const cursor = await transaction("readonly", (store) => store.openCursor(null, "prev"));
          if (!cursor?.key || !cursor.value?.hash) return null;
          return { height: cursor.key, hash: cursor.value.hash };
        },
        close: () => db.close(),
        load: () => transaction("readonly", (store) => store.getAll()),
        save: (from, inputs) =>
          transaction("readwrite", (store) => {
            store.delete(IDBKeyRange.lowerBound(from));
            inputs.forEach((input, i) => store.put(input, from + i));
          }),
      });
    };
  });
}
