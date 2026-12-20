import { openPage } from "./tabs.js";
import { defaultRPC, backgroundRequest } from "./background-rpc.js";
import { initPayments } from "./payments.js";
import {
  FILE_SIZE,
  listWallets,
  scanMode,
  loadWallet,
  saveWallet,
  confirmBackup,
  sameFile,
  WalletError,
  walletName,
} from "./wallet-store.js";
import { initWalletPicker, suggestedName } from "./wallet-picker.js";

const $ = (id) => document.getElementById(id);
const TIMEOUT = 5 * 60 * 1000;
const fileHint =
  "Choose an original .db backup from this wallet. Use the native wallet for a database with history.";
const wasmError = "Wallet unavailable. Rebuild the extension and reload it with wallet.wasm included.";
const screens = {
  create: [
    "Create a wallet",
    "Choose a long, unique passphrase to encrypt your wallet and backup.",
    "Create wallet",
  ],
  restore: [
    "Restore from backup",
    "Choose the original encrypted .db file you saved with this wallet.",
    "Restore wallet",
  ],
  unlock: ["Unlock wallet", "", "Unlock wallet"],
  backup: ["Back up your wallet", ""],
  receive: ["Receive funds", ""],
  unavailable: [
    "Wallet unavailable",
    "Could not read local wallet storage. Reopen this tab or restore your backup in a fresh browser profile.",
  ],
};

// Snapshot the network once per tab. Never retarget an unlocked wallet or
// an active operation when another tab changes its startup preference.
const network = localStorage.getItem("walletNetwork") ?? "mainnet";
const rpc = defaultRPC(network);
const testnet = network === "testnet";
const filename = testnet ? "hegemon-testnet-" : "hegemon-";
$("network-name").textContent = testnet ? "Testnet" : "Mainnet";
$("test-warning").hidden = !testnet;
document.body.classList.toggle("testnet", testnet);
if (testnet) {
  screens.create[0] = "Create a testnet wallet";
  screens.receive[0] = "Receive test HGN";
  screens.restore[1] = "Choose your testnet backup. Keep mainnet keys separate.";
  $("send").textContent = "Send test HGN";
  $("standard-info").textContent =
    "Check private transaction proofs on this device and follow the testnet node for chain history.";
  $("enhanced-info").textContent = "Scan on this device, verify private proofs and send test HGN.";
}
let screen, record, address, worker, timer, expires;
let busy = false;
// The network is fixed for this tab. Only worker handles and public or
// already encrypted data live here. Never serialize an unlocked session.
const sessions = new Map();
const unlocked = () => screen === "backup" || screen === "receive";
let mode;
try {
  mode = await scanMode(network);
} catch {
  // No key release or automatic scanning on a malformed preference.
  mode = "standard";
}
const payments = initPayments({
  download,
  initialMode: mode,
  network,
  wallet: () => record,
  session: () => sessions.get(record.id),
  feedback,
  resetTimer,
  receive: () => render("receive"),
});
const adding = () => screen === "create" || screen === "restore";
const changes = new BroadcastChannel("wallet-names-" + network);
const picker = initWalletPicker({
  network,
  current: () => record,
  isOpen: (id) => sessions.has(id),
  busy: () => busy || payments.running(),
  choose(next) {
    leave();
    select(next);
  },
  add(action, name) {
    leave();
    show(action, name);
    $("wallet-name").select();
  },
  renamed(id, name) {
    rename(id, name);
    changes.postMessage({ id, name });
  },
  feedback,
});
// Other tabs may update labels, but never retarget this tab or its workers.
changes.onmessage = ({ data }) => rename(data.id, data.name);
function rename(id, name) {
  if (record?.id !== id) return;
  record.name = name;
  identity();
}

function identity() {
  picker.update(record, adding());
  if (!record || adding()) return;
  const name = document.createElement("bdi");
  name.textContent = record.name;
  if (screen === "unlock") $("lead").replaceChildren("Enter the passphrase for ", name, ".");
  if (screen === "backup")
    $("lead").replaceChildren(
      "Download the encrypted backup for ",
      name,
      ", then select the saved file to verify it.",
    );
  if (screen === "receive" && $("payments").hidden && $("journey").hidden)
    $("lead").replaceChildren("Use this address to receive funds in ", name, ".");
  $("pay-from").textContent = record.name;
}

function feedback(message = "", error = false) {
  $("feedback").classList.toggle("error", error);
  $("feedback").textContent = message;
}

function show(next, name = "") {
  payments.close();
  render(next, name);
  if (next === "receive") payments.open();
}

// Returning from balance details keeps this wallet's in-memory estimate.
function render(next, name = "") {
  screen = next;
  const [title, lead, submit] = screens[screen];
  $("access").reset();
  $("naming").hidden = !adding();
  $("wallet-name").required = adding();
  $("wallet-name").value = name;
  $("name-error").hidden = true;
  $("more-wallets").hidden = screen !== "unlock";
  $("cancel-add").hidden = !adding() || !record;
  $("check-file").value = "";
  $("address").value = screen === "receive" ? address : "";
  $("title").textContent = title;
  $("lead").textContent = lead;
  $("access").hidden = !submit;
  $("import").hidden = screen !== "restore";
  $("file").required = screen === "restore";
  for (const id of ["repeat", "warning", "length", "birthday-choice"])
    $(id).hidden = screen !== "create" || (id === "birthday-choice" && mode !== "thin");
  $("confirmation").required = screen === "create";
  $("submit").textContent = submit || "";
  $("switch").textContent = screen === "create" ? "Restore from backup" : "Create a new wallet";
  $("switch").hidden = Boolean(record);
  $("backup").hidden = screen !== "backup";
  $("receive").hidden = screen !== "receive";
  $("lock").hidden = !sessions.size;
  identity();
  feedback();
  $("title").focus({ preventScroll: true });
  resetTimer();
}

function forget(id) {
  const session = sessions.get(id);
  if (!session) return;
  clearTimeout(session.timer);
  session.worker.terminate();
  sessions.delete(id);
  $("lock").hidden = !sessions.size;
  picker.refreshStatus();
}

// Each inactive wallet expires independently. Activity in another wallet
// must not extend its lifetime, even while a long payment is in progress.
function leave() {
  if (!unlocked()) return;
  const id = record.id;
  const session = sessions.get(id);
  session.until = Date.now() + TIMEOUT;
  session.timer = setTimeout(() => forget(id), TIMEOUT);
  address = undefined;
}
function select(next) {
  record = next;
  const session = sessions.get(record.id);
  if (session && Date.now() < session.until && sameFile(record.backup, session.backup)) {
    clearTimeout(session.timer);
    session.until = Infinity;
    address = session.address;
    show(record.verified ? "receive" : "backup");
  } else {
    forget(record.id);
    address = undefined;
    show("unlock");
    $("password").focus();
  }
}
function clearSessions() {
  for (const id of sessions.keys()) forget(id);
  address = undefined;
}
function lock() {
  clearSessions();
  show("unlock");
}

function resetTimer() {
  clearTimeout(timer);
  if (unlocked() || !$("access").hidden) {
    expires = Date.now() + TIMEOUT;
    timer = setTimeout(expire, TIMEOUT);
  }
}
function expire() {
  for (const [id, session] of sessions) if (Date.now() >= session.until) forget(id);
  if (Date.now() < expires || busy || payments.running()) return;
  $("wallets").close();
  $("networks").close();
  if (sessions.size) lock();
  else if (adding()) show(screen, $("wallet-name").value);
  else $("access").reset();
}
for (const event of ["keydown", "pointerdown", "input"]) {
  document.addEventListener(
    event,
    () => {
      expire();
      resetTimer();
    },
    true,
  );
}
document.addEventListener("visibilitychange", expire);
window.addEventListener("pagehide", () => {
  worker?.terminate();
  worker = undefined;
  clearSessions();
  $("access").reset();
  if (unlocked()) show("unlock");
});
window.addEventListener("pageshow", (event) => {
  if (event.persisted) location.reload();
});
$("lock").onclick = lock;
const modes = new BroadcastChannel("wallet-mode-" + network);
$("mode-network").textContent = $("network-name").textContent;
$(mode).checked = true;
function applyMode(next) {
  $(next).checked = true;
  if (next === mode) return;
  const scanning = screen === "receive" && !$("payments").hidden;
  payments.close();
  mode = next;
  payments.setMode(mode);
  $("birthday-choice").hidden = screen !== "create" || mode !== "thin";
  if (screen === "receive") {
    render("receive");
    if (scanning) payments.scan();
    // Navigating the radio group must not start scans or reuse a Thin approval.
    else payments.open({ autoScan: false });
  }
}
const scanModes = $("scan-modes");
modes.onmessage = async () => {
  const saved = await scanMode(network);
  if (scanModes.ariaBusy !== "true") applyMode(saved);
};
scanModes.onchange = async () => {
  // Keep native arrow navigation responsive during a slow IndexedDB write.
  // The writer picks up the latest selection before releasing the scan lock.
  if (scanModes.ariaBusy === "true") return;
  scanModes.ariaBusy = "true";
  $("mode-error").hidden = true;
  let saved = mode;
  try {
    await navigator.locks.request("sync", { ifAvailable: true }, async (lock) => {
      if (!lock) throw Error("Wait for the current scan or payment to finish, then try again.");
      do {
        saved = await scanMode(network, scanModes.querySelector(":checked").value);
      } while (!$(saved).checked);
    });
  } catch (error) {
    $("mode-error").textContent = error.message || "Could not save your choice. Try again.";
    $("mode-error").hidden = false;
  } finally {
    const changed = saved !== mode;
    applyMode(saved);
    if (changed) modes.postMessage(saved);
    scanModes.ariaBusy = "false";
  }
};
$("dashboard").onclick = () => openPage("index.html");
function openSettings() {
  if (busy || payments.running()) return;
  $("networks").showModal();
  $("networks").scrollTop = 0;
}
for (const button of document.querySelectorAll(".mode-link, #settings, #verify-balance")) {
  button.onclick = openSettings;
}
$("dismiss").onclick = () => $("networks").close();
for (const option of document.querySelectorAll("[data-network]")) {
  const next = option.dataset.network;
  option.setAttribute("aria-pressed", String(next === network));
  option.onclick = () => {
    if (busy || payments.running()) return;
    $("networks").close();
    if (network === next) return;
    localStorage.setItem("walletNetwork", next);
    payments.close();
    clearSessions();
    location.reload();
  };
}
$("switch").onclick = () => show(screen === "create" ? "restore" : "create", $("wallet-name").value);
$("cancel-add").onclick = () => select(record);
$("wallet-name").onfocus = () => {
  if ($("wallet-name").value === suggestedName(picker.entries())) $("wallet-name").select();
};
$("wallet-name").oninput = () => {
  $("name-error").hidden = true;
};
function nameError(message) {
  $("name-error").textContent = message;
  $("name-error").hidden = false;
  $("wallet-name").select();
}

function setBusy(value) {
  busy = value;
  $("wallet-picker").disabled = $("settings").disabled = $("lock").disabled = value;

  for (const field of document.querySelectorAll(".content button, .content input"))
    field.disabled = value;
  $("access").setAttribute("aria-busy", String(value));
}

function operate(password, backup) {
  return new Promise((resolve, reject) => {
    worker = new Worker("wallet-worker.js", { type: "module" });
    const end = setTimeout(reject, 30000);
    worker.onerror = worker.onmessageerror = () => {
      clearTimeout(end);
      reject();
    };
    worker.onmessage = ({ data }) => {
      clearTimeout(end);
      resolve(data);
    };
    worker.postMessage({ password, backup, network }, [password.buffer]);
  });
}

$("access").onsubmit = async (event) => {
  event.preventDefault();
  if (busy) return;
  const create = screen === "create";
  const restoring = screen === "restore";
  let name;
  if (adding()) {
    try {
      name = walletName($("wallet-name").value, picker.entries());
    } catch (error) {
      return nameError(error.message);
    }
  }
  const input = $("password");
  const file = $("file").files[0];
  if (restoring && file?.size !== FILE_SIZE) return feedback(fileHint, true);
  if (create && !/^.{12}/su.test(input.value.trim()))
    return feedback("Use at least 12 characters, excluding leading and trailing spaces.", true);
  if (create && input.value !== $("confirmation").value)
    return feedback("The two passphrases do not match.", true);
  if (!input.value.isWellFormed()) return feedback("Invalid text in passphrase.", true);
  const password = new TextEncoder().encode(input.value);
  input.value = $("confirmation").value = "";
  if (password.length > 1024) {
    password.fill(0);
    return feedback("Use at most 1,024 bytes of UTF-8 text.", true);
  }
  setBusy(true);
  feedback(create ? "Creating your wallet on this device…" : "Checking your passphrase…");
  try {
    let result;
    try {
      const backup = restoring
        ? new Uint8Array(await file.arrayBuffer())
        : create
          ? null
          : record.backup;
      result = await operate(password, backup);
    } catch {
      return feedback(
        restoring ? "Could not open this file. Check your backup and installation." : wasmError,
        true,
      );
    }
    if (result.error) {
      const errors = {
        1: fileHint,
        2: "Incorrect passphrase or damaged backup. Check both and try again.",
        4: "Use a valid single-line passphrase.",
      };
      return feedback(errors[result.error] || wasmError, true);
    }
    if (create || restoring) {
      // Date only a newly generated address, before it can receive funds.
      // This opt-out lookup contains public network metadata only.
      let birthday = null;
      if (create && mode === "thin" && $("birthday").checked) {
        try {
          const { height, hash } = await backgroundRequest(
            { op: "tip", network, url: rpc },
            AbortSignal.timeout(4000),
          );
          birthday = { height, hash };
        } catch {
          // Offline or misconfigured nodes only cost scan time.
        }
      }
      record = await saveWallet(network, name, result.backup, restoring, birthday);
    }
    if (!worker) return;
    worker.onmessage = worker.onmessageerror = worker.onerror = null;
    sessions.set(record.id, { worker, address: result.address, backup: record.backup, until: Infinity });
    worker = undefined;
    select(record);
  } catch (error) {
    feedback(
      error instanceof WalletError
        ? error.message
        : "Could not save your wallet. Check browser storage and reload before trying again.",
      true,
    );
  } finally {
    worker?.terminate();
    worker = undefined;
    if (password.byteLength) password.fill(0);
    setBusy(false);
  }
};

$("check-file").onchange = async () => {
  const file = $("check-file").files[0];
  $("check-file").value = "";
  if (!file || busy || screen !== "backup") return;
  setBusy(true);
  try {
    if (file.size !== FILE_SIZE || !sameFile(record.backup, new Uint8Array(await file.arrayBuffer())))
      return feedback(
        "That file does not match this wallet. Select the encrypted backup you just downloaded.",
        true,
      );
    await confirmBackup(record.backup, network, record.id);
    record.verified = true;
    if (screen === "backup") show("receive");
  } catch {
    feedback("Could not verify the saved file. Check the download and try again.", true);
  } finally {
    setBusy(false);
  }
};

function download(data, type, name) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([data], { type }));
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}
$("download").onclick = $("export").onclick = () => {
  if (!unlocked()) return;
  const label = record.name.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "");
  const stem = "wallet-" + record.id + (label && label !== "Wallet-" + record.id ? "-" + label : "");
  download(record.backup, "application/octet-stream", filename + stem + ".db");
};
$("save-address").onclick = () => {
  if (screen === "receive") download(address, "text/plain", filename + "address-" + record.id + ".txt");
};
$("copy-address").onclick = async () => {
  if (screen !== "receive") return;
  try {
    await navigator.clipboard.writeText(address);
    if (screen === "receive") feedback("Full address copied. Check the pasted address before use.");
  } catch {
    if (screen !== "receive") return;
    $("address").select();
    feedback("Clipboard unavailable. Copy the selected address or save the text file.", true);
  }
};

try {
  const { wallets, selected } = await listWallets(network);
  if (wallets.length) {
    record = await loadWallet(network, selected);
    show("unlock");
  } else show("create", suggestedName(wallets));
} catch {
  show("unavailable");
} finally {
  $("settings").disabled = false;
}
