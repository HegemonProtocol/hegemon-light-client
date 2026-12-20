export const FILE_SIZE = 948;
export const DEFAULT_SCAN_MODE = "compact";

export function sameFile(a, b) {
  return (
    a instanceof Uint8Array &&
    b instanceof Uint8Array &&
    a.length === FILE_SIZE &&
    b.length === FILE_SIZE &&
    a.every((byte, index) => byte === b[index])
  );
}

export class WalletError extends Error {}

export function walletName(input, wallets = [], except) {
  const name = input.normalize("NFKC").trim().replace(/\s+/gu, " ");
  if (!name || !name.isWellFormed() || /[\p{Cc}\p{Cf}]/u.test(name) || !/[^\p{M}\p{Z}]/u.test(name))
    throw new WalletError("Enter a wallet name using visible characters.");
  if (name.length > 32) throw new WalletError("Use 32 characters or fewer.");
  if (wallets.some((w) => w.id !== except && w.name.toUpperCase() === name.toUpperCase()))
    throw new WalletError("A wallet with that name already exists on this network.");
  return name;
}

// Wallet 1 keeps the exact v0.8 keys. IDs are append-only and never depend
// on a name or on which wallet a different tab currently has selected.
function key(kind, id) {
  if (!Number.isSafeInteger(id) || id < 1) throw Error("Invalid wallet ID");
  return id === 1 ? kind : kind + ":" + id;
}

function read(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// Only await requests from this transaction inside action. Resolve writes
// on commit, including the payment reservation made before releasing a proof.
async function transaction(network, write, action) {
  if (!["mainnet", "testnet"].includes(network)) throw Error("Unknown wallet network");
  const name = network === "testnet" ? "hegemon-testnet-4a815cc3" : "hegemon-wallet";
  const request = indexedDB.open(name, 1);
  request.onupgradeneeded = () => request.result.createObjectStore("wallet");
  const db = await read(request);
  try {
    const tx = db.transaction("wallet", write ? "readwrite" : "readonly", { durability: "strict" });
    const done = new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error || Error("Wallet transaction aborted"));
    });
    const result = action(tx.objectStore("wallet")).catch((error) => {
      if (write) tx.abort();
      throw error;
    });
    const [value] = await Promise.all([result, done]);
    return value;
  } finally {
    db.close();
  }
}

// Read only wallet records, never the (potentially large) payment journals.
// Existing profiles have no ID or name until their first rename.
async function records(store) {
  const range = IDBKeyRange.bound("primary", "primary:\uffff");
  const [keys, rows] = await Promise.all([read(store.getAllKeys(range)), read(store.getAll(range))]);
  return rows
    .map((row, i) => {
      const record = { id: 1, name: "Wallet 1", ...row };
      if (keys[i] !== key("primary", record.id)) throw Error("Invalid wallet ID");
      return record;
    })
    .sort((a, b) => a.id - b.id);
}

function checked(record, id) {
  if (
    !record ||
    (record.id ?? 1) !== id ||
    !(record.backup instanceof Uint8Array) ||
    record.backup.length !== FILE_SIZE ||
    typeof record.verified !== "boolean"
  )
    throw Error("Invalid wallet record");
  return record;
}

export const loadWallet = (network = "mainnet", id = 1, select = false) =>
  transaction(network, select, async (store) => {
    const row = checked(await read(store.get(key("primary", id))), id);
    if (select) store.put(id, "selected");
    return { id, name: "Wallet 1", ...row };
  });

export const listWallets = (network) =>
  transaction(network, false, async (store) => {
    const selected = (await read(store.get("selected"))) ?? 1;
    const wallets = (await records(store)).map(({ id, name, verified }) => ({ id, name, verified }));
    return { wallets, selected };
  });

export const renameWallet = (network, id, input) =>
  transaction(network, true, async (store) => {
    const all = await records(store);
    const name = walletName(input, all, id);
    const record = checked(
      all.find((w) => w.id === id),
      id,
    );
    store.put({ ...record, name }, key("primary", id));
    return name;
  });

export function saveWallet(network, input, backup, verified, birthday) {
  // The two networks use separate databases. Serialize imports across both
  // so two tabs cannot restore the same file onto different networks.
  return navigator.locks.request("wallet-import", async () => {
    const other = network === "mainnet" ? "testnet" : "mainnet";
    if (
      verified &&
      (await transaction(other, false, async (store) =>
        (await records(store)).some((entry) => sameFile(entry.backup, backup)),
      ))
    )
      throw new WalletError("That backup belongs to your other network. Use a separate wallet.");
    return transaction(network, true, async (store) => {
      const all = await records(store);
      const duplicate = all.find((entry) => sameFile(entry.backup, backup));
      if (duplicate)
        throw new WalletError(
          "This backup is already saved as “" + duplicate.name + "”. Switch to that wallet instead.",
        );
      const name = walletName(input, all);
      const id = (all.at(-1)?.id ?? 0) + 1;
      const record = checked({ id, name, backup, verified, birthday }, id);
      store.add(record, key("primary", id));
      store.put(id, "selected");
      return record;
    });
  });
}

export function confirmBackup(backup, network, id) {
  return transaction(network, true, async (store) => {
    const k = key("primary", id);
    const record = checked(await read(store.get(k)), id);
    if (!sameFile(record.backup, backup)) throw Error("Backup mismatch");
    store.put({ ...record, verified: true }, k);
  });
}

// A saved RPC preference or a grant for another wallet must never authorize
// disclosure. Read the latest record, preserving renames and journal revisions.
export function scannerApprovals(network, { id, backup }, change) {
  return transaction(network, Boolean(change), async (store) => {
    const k = key("primary", id);
    const record = checked(await read(store.get(k)), id);
    if (!record.verified || !sameFile(record.backup, backup)) throw Error("Backup mismatch");
    const scanners = new Set(record.scanners ?? []);
    if (change) {
      if (change.allow) scanners.add(change.destination);
      else scanners.delete(change.destination);
      store.put({ ...record, scanners: [...scanners] }, k);
    }
    return [...scanners];
  });
}

// A missing or inconsistent journal must never release reserved inputs.
async function journal(store, backup, id, thin) {
  const record = checked(await read(store.get(key("primary", id))), id);
  const version = (thin ? record.thinRevision : record.revision) ?? 0;
  const copy = await read(store.get(key(thin ? "thin" : "working", id)));
  if (
    !record.verified ||
    !sameFile(record.backup, backup) ||
    !Number.isSafeInteger(version) ||
    version < 0 ||
    (version === 0
      ? copy !== undefined
      : copy?.revision !== version ||
        (thin ? !validLedger(copy.ledger) : !(copy.bytes instanceof Uint8Array) || !copy.bytes.length))
  )
    throw Error("Wallet journal mismatch");
  return { record, version, copy };
}

function validateSnapshot(bytes) {
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.byteLength !== bytes.buffer.byteLength)
    throw Error("Invalid wallet snapshot");
}

export function workingCopy(backup, expected, snapshot, network = "mainnet", id = 1) {
  return transaction(network, snapshot !== undefined, async (store) => {
    const { record, version, copy } = await journal(store, backup, id, false);
    if (snapshot === undefined) return copy;
    if (version !== expected) throw Error("Invalid wallet revision");
    validateSnapshot(snapshot);
    store.put({ ...record, revision: version + 1 }, key("primary", id));
    store.put({ bytes: snapshot, revision: version + 1 }, key("working", id));
    store.delete(key("observer", id));
  });
}

// A Standard balance cache can follow an Enhanced journal, never replace it.
export function observerCopy(backup, revision, snapshot, network = "mainnet", id = 1) {
  return transaction(network, snapshot !== undefined, async (store) => {
    const record = checked(await read(store.get(key("primary", id))), id);
    const name = key("observer", id);
    const copy = await read(store.get(name));
    if (
      !record.verified ||
      !sameFile(record.backup, backup) ||
      (record.revision ?? 0) !== revision ||
      (copy !== undefined && copy.revision !== revision)
    )
      throw Error("Invalid cache revision");
    if (snapshot === undefined) return copy;
    validateSnapshot(snapshot);
    store.put({ bytes: snapshot, revision }, name);
  });
}

const maxCompactBytes = 45 << 20;
// Never use a Compact cursor across networks, wallet files or RPC sources.
// It carries no payment reservations. A fresh scan may always replace it.
export function compactCopy(backup, network, id, url, cache) {
  return transaction(network, cache !== undefined, async (store) => {
    const record = checked(await read(store.get(key("primary", id))), id);
    if (!record.verified || !sameFile(record.backup, backup)) throw Error("Invalid wallet");
    const name = key("compact", id);
    if (cache === undefined) {
      const previous = await read(store.get(name));
      return previous?.url === url &&
        typeof previous.cache === "string" &&
        previous.cache.length <= maxCompactBytes
        ? previous.cache
        : null;
    }
    if (typeof cache !== "string" || !cache.length || cache.length > maxCompactBytes)
      throw Error("Invalid compact cache");
    store.put({ url, cache }, name);
  });
}

async function modeFor(store) {
  const mode = await read(store.get("scanMode"));
  if (mode === undefined) return DEFAULT_SCAN_MODE;
  if (!["thin", "compact", "standard", "enhanced"].includes(mode))
    throw Error("Choose a valid scanning mode.");
  return mode;
}

export function scanMode(network, mode) {
  return transaction(network, mode !== undefined, async (store) => {
    if (mode !== undefined) store.put(mode, "scanMode");
    return modeFor(store);
  });
}

// Final service-worker check immediately before contacting the scanner.
// A default selection or an RPC permission never counts as user consent.
export function requireScanner(network, id, destination, op) {
  return transaction(network, false, async (store) => {
    const record = checked(await read(store.get(key("primary", id))), id);
    if (
      (await modeFor(store)) !== "thin" ||
      !record.verified ||
      (op !== "thinStatus" && !record.scanners?.includes(destination))
    )
      throw Error("Scanner access is disabled for this wallet.");
  });
}

function validLedger(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 2 * 1024 * 1024;
}

export function thinCopy(backup, network, id, expected, ledger) {
  return transaction(network, ledger !== undefined, async (store) => {
    const { record, version, copy } = await journal(store, backup, id, true);
    if (ledger === undefined) return copy;
    if (version !== expected || !validLedger(ledger)) throw Error("Invalid wallet revision");
    store.put({ ...record, thinRevision: version + 1 }, key("primary", id));
    store.put({ ledger, revision: version + 1 }, key("thin", id));
  });
}
