import { initPayments } from "./payments.js";
import {
  FILE_SIZE,
  listWallets,
  loadWallet,
  saveWallet,
  confirmBackup,
  sameFile,
  WalletError,
  walletName,
  nameLength,
  nameLimit,
} from "./wallet-store.js";
import { initWalletPicker, suggestedName } from "./wallet-picker.js";
import { initScene } from "./scene.js";
import { showCheckCode } from "./check-code.js";

const $ = (id) => document.getElementById(id);
initScene(document.getElementById("scene"));
// Focus events carry no modifier state. Remember it across clicks and Tab.
let capsLock = false;
function updateCapsLock(event) {
  capsLock = event.getModifierState("CapsLock");
  if (document.activeElement?.type === "password") showCapsLock(document.activeElement);
}
function showCapsLock(field) {
  const status = field.nextElementSibling;
  const message = capsLock ? "Caps Lock is on" : "";
  if (status.textContent !== message) status.textContent = message;
}
for (const type of ["keydown", "keyup", "pointerdown"]) {
  document.addEventListener(type, updateCapsLock);
}
for (const field of document.querySelectorAll('input[type="password"]')) {
  field.addEventListener("focus", () => showCapsLock(field));
  field.addEventListener("blur", () => (field.nextElementSibling.textContent = ""));
}
window.addEventListener("blur", () => {
  capsLock = false;
});

const TIMEOUT = 5 * 60 * 1000;
const fileHint =
  "Choose an original .db backup from Chromium or a fresh v20 native wallet. Use the native wallet for newer formats or databases with history.";
const wasmError = "Wallet unavailable. Rebuild the extension and reload it with wallet.wasm included.";
const slowError = "This took too long. Close other tabs or apps to free memory and try again.";
// Title, lead, submit label and first-run step for each screen outside the tabs.
const screens = {
  create: [
    "Create a wallet",
    "Choose a long, unique passphrase to encrypt your wallet and backup.",
    "Create wallet",
    1,
  ],
  restore: [
    "Restore from backup",
    "Choose the original encrypted .db backup from Chromium or a fresh v20 native wallet.",
    "Restore wallet",
  ],
  unlock: ["Unlock wallet", "", "Unlock wallet"],
  backup: ["Save your backup", "", "", 2],
  ready: ["Wallet ready", "", "", 3],
  wallet: ["", ""],
  unavailable: [
    "Wallet unavailable",
    "Could not read local wallet storage. Reopen this tab or restore your backup in a fresh browser profile.",
  ],
};

// Snapshot the network once per tab. Never retarget an unlocked wallet or
// an active operation when another tab changes its startup preference.
const network = localStorage.getItem("walletNetwork") ?? "mainnet";
const testnet = network === "testnet";
const networkName = testnet ? "Testnet" : "Mainnet";
const filename = testnet ? "hegemon-testnet-" : "hegemon-";
$("network-name").textContent = networkName;
$("test-warning").hidden = !testnet;
document.body.classList.toggle("testnet", testnet);
if (testnet) {
  screens.create[0] = "Create a testnet wallet";
  screens.restore[1] = "Choose your testnet backup. Keep mainnet keys separate.";
}
let screen, record, address, worker, timer, expires;
let tab = "home";
let busy = false;
let working = false; // a manual scan or a payment
// The network is fixed for this tab. Only worker handles and public or
// already encrypted data live here. Never serialize an unlocked session.
// A session also holds the payments sent from this tab, in memory only.
const sessions = new Map();
// The tab each wallet showed when it was locked, to return there after unlocking.
const lastTab = new Map();
const unlocked = () => screen === "backup" || screen === "ready" || screen === "wallet";
const payments = initPayments({
  network,
  wallet: () => record,
  session: () => sessions.get(record.id),
  onScanFault(id, scanner) {
    // A late fault must never close a replacement session for the same wallet.
    if (sessions.get(id)?.worker !== scanner) return;
    forget(id);
    if (record?.id === id && unlocked()) {
      select(record);
      feedback("The scan stopped. Unlock this wallet to try again.", true);
    }
  },
  feedback,
  resetTimer,
  go,
  busy(value) {
    working = value;
    tools();
  },
  openSettings,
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
  if (screen === "wallet") go(tab, false);
}

function named(prefix, suffix) {
  const name = document.createElement("bdi");
  name.textContent = record.name;
  return [prefix, name, suffix];
}
function identity() {
  picker.update(record, adding());
  if (!record || adding()) return;
  if (screen === "unlock") $("lead").replaceChildren(...named("Enter the passphrase for ", "."));
  if (screen === "backup")
    $("lead").replaceChildren(
      ...named("Download the encrypted backup for ", ", then select the saved file to verify it."),
    );
  if (screen === "ready") $("lead").replaceChildren(...named("", " is set up on " + networkName + "."));
  $("backup-name").textContent = record.name;
}

function feedback(message = "", error = false) {
  $("feedback").classList.toggle("error", error);
  $("feedback").textContent = message;
}
// Status and errors appear inside the visible view, next to what they are about.
function placeFeedback() {
  const view = [...document.querySelectorAll(".content .view:not([hidden])")].at(-1);
  const steps = view && [...view.querySelectorAll(".step-view:not([hidden]) .feedback-slot")];
  const slot = steps?.[0] ?? view?.querySelector(":scope > .feedback-slot");
  const target = slot ?? document.querySelector(".content");
  if ($("feedback").parentElement !== target) target.append($("feedback"));
}

function show(next, name = "") {
  payments.close();
  render(next, name);
  if (next === "wallet") {
    payments.open();
    go(lastTab.get(record.id) ?? "home");
    lastTab.delete(record.id);
  }
}

function runSteps(step) {
  $("runsteps").hidden = !step;
  for (const [i, item] of [...$("runsteps").children].entries()) {
    item.classList.toggle("done", i + 1 < step);
    if (i + 1 === step) item.setAttribute("aria-current", "step");
    else item.removeAttribute("aria-current");
  }
}

// Screens outside the tabs: create, restore, unlock, backup, ready and unavailable.
function render(next, name = "") {
  screen = next;
  document.body.dataset.screen = screen;
  document.body.dataset.layout = "art";
  delete document.body.dataset.tab;
  const [title, lead, submit, step] = screens[screen];
  $("access").reset();
  $("naming").hidden = !adding();
  $("wallet-name").required = adding();
  $("wallet-name").value = name;
  $("name-error").hidden = true;
  $("more-wallets").hidden = screen !== "unlock";
  $("cancel-add").hidden = !adding() || !record;
  $("change-network").hidden = !submit;
  $("check-file").value = "";
  $("address").value = "";
  $("title").textContent = title;
  $("title").classList.remove("sr-only");
  $("lead").textContent = lead;
  $("eyebrow").hidden = true;
  runSteps(step);
  $("access").hidden = !submit;
  $("import").hidden = screen !== "restore";
  $("file").required = screen === "restore";
  $("network-check").hidden = true;
  for (const id of ["repeat", "warning", "length"]) $(id).hidden = screen !== "create";
  $("confirmation").required = screen === "create";
  $("submit").textContent = submit || "";
  $("switch").textContent = screen === "create" ? "Restore from a backup" : "Create a new wallet";
  $("switch").hidden = Boolean(record);
  $("backup").hidden = screen !== "backup";
  $("ready").hidden = screen !== "ready";
  for (const id of ["home", "send-view", "receive"]) $(id).hidden = true;
  if (screen === "ready")
    void showCheckCode($("ready-code"), address, "Your address check code. Senders can compare it.");
  else void showCheckCode($("ready-code"), "");
  tools();
  identity();
  feedback();
  placeFeedback();
  $("title").focus({ preventScroll: true });
  resetTimer();
}

// The header follows the screen: tabs, Settings and Lock appear once a wallet is open.
function tools() {
  const open = screen === "wallet";
  $("tabs").hidden = $("tabbar").hidden = !open;
  $("settings").hidden = !open;
  document.body.classList.toggle("tabbed", open);
  $("lock").hidden = !sessions.size;
  const blocked = busy || working;
  $("wallet-picker").disabled = $("settings").disabled = blocked;
  $("lock").disabled = busy || document.body.classList.contains("paying");
  for (const button of document.querySelectorAll(".tab")) {
    button.disabled = blocked;
    if (open && button.dataset.tab === tab) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
}

// Home, Send and Receive inside an open wallet.
function go(next, focus = true) {
  if (screen !== "wallet") return;
  const changed = next !== tab;
  tab = next;
  document.body.dataset.tab = tab;
  document.body.dataset.layout = tab === "home" ? "art" : "single";
  $("home").hidden = tab !== "home";
  $("send-view").hidden = tab !== "send";
  $("receive").hidden = tab !== "receive";
  if (changed) feedback();
  payments.view(tab);
  if (tab === "receive") {
    $("title").textContent = "Receive " + (testnet ? "test HGN" : "HGN");
    $("lead").replaceChildren(
      ...named("Share this address. It belongs to ", " on " + networkName + "."),
    );
    $("eyebrow").hidden = true;
    $("address").value = address;
    expandAddress(false);
    void showCheckCode($("receive-code"), address, "Compare this code with the sender.");
  } else $("address").value = "";
  tools();
  placeFeedback();
  if (focus) {
    scrollTo(0, 0);
    $("title").focus({ preventScroll: true });
  }
  resetTimer();
}
for (const button of document.querySelectorAll(".tab"))
  button.onclick = () => {
    if (!button.disabled) go(button.dataset.tab);
  };
// The receive view and the steps move feedback between views.
new MutationObserver(placeFeedback).observe(document.querySelector(".content"), {
  subtree: true,
  attributes: true,
  attributeFilter: ["hidden"],
});

function expandAddress(open) {
  $("show-all").setAttribute("aria-expanded", String(open));
  $("show-all").firstElementChild.textContent = open ? "Show less" : "Show all";
  $("address-panel").classList.toggle("expanded", open);
  $("address").style.height = "";
  if (open) $("address").style.height = $("address").scrollHeight + "px";
}
$("show-all").onclick = () => expandAddress($("show-all").getAttribute("aria-expanded") !== "true");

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
    show(record.verified ? "wallet" : "backup");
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
  if (screen === "wallet") lastTab.set(record.id, tab);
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
  for (const id of ["wallets", "networks", "contacts"]) $(id).close();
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

// Settings. While no wallet is open only the network can change, as before unlocking.
function openSettings() {
  if (busy || payments.running()) return;
  const full = screen === "wallet";
  $("settings-title").textContent = full ? "Settings" : "Network";
  for (const id of ["backup-settings", "contact-settings", "lock-settings"]) $(id).hidden = !full;
  if (full) payments.settings(record);
  else $("rpc-settings").hidden = true;
  $("networks").showModal();
  $("networks").scrollTop = 0;
}
$("settings").onclick = $("change-network").onclick = openSettings;
$("dismiss").onclick = () => $("networks").close();
$("networks").addEventListener("close", () => payments.closeSettings());
$("rescan").onclick = () => {
  $("networks").close();
  payments.rescan();
};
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
$("open-wallet").onclick = () => {
  if (screen === "ready") show("wallet");
};
$("wallet-name").onfocus = () => {
  if ($("wallet-name").value === suggestedName(picker.entries())) $("wallet-name").select();
};
// Show the length limit while typing. Nothing is cut from a long name.
$("wallet-name").oninput = () => {
  const length = nameLength($("wallet-name").value);
  $("name-error").textContent = nameLimit + " This name has " + length + ".";
  $("name-error").hidden = length <= 32;
};
function nameError(message) {
  $("name-error").textContent = message;
  $("name-error").hidden = false;
  $("wallet-name").select();
}
// An edit or a new submit attempt removes an earlier error, including when
// the browser's own validation stops the submit.
function clearError() {
  if ($("feedback").classList.contains("error")) feedback();
}
$("access").addEventListener("input", clearError);
$("access").addEventListener("invalid", clearError, true);

// A backup file does not record its network. Only the file name this wallet
// gives its downloads does, so a renamed file cannot be checked.
function backupNetwork(name) {
  if (/^hegemon-testnet-/i.test(name)) return "testnet";
  if (/^hegemon-wallet\b/i.test(name)) return "mainnet";
  return null;
}
const networkLabel = (id) => (id === "testnet" ? "Testnet" : "Mainnet");
function otherNetwork() {
  const from = screen === "restore" ? backupNetwork($("file").files[0]?.name ?? "") : null;
  return from && from !== network ? from : null;
}
$("file").onchange = () => {
  const from = otherNetwork();
  $("network-confirm").checked = false;
  $("network-check").hidden = !from;
  if (!from) return;
  $("network-note").textContent =
    "The file name says this is a " +
    networkLabel(from) +
    " backup, but you are restoring on " +
    networkLabel(network) +
    ". " +
    (testnet
      ? "Never use a wallet that holds real HGN on Testnet."
      : "Keep test wallets away from real funds.") +
    " To restore it on " +
    networkLabel(from) +
    ", switch network first.";
  $("network-confirm-label").textContent = "Restore it on " + networkLabel(network) + " anyway";
};

function setBusy(value) {
  busy = value;
  tools();
  for (const field of document.querySelectorAll(
    "#access button, #access input, #backup button, #backup input",
  ))
    field.disabled = value;
  $("access").setAttribute("aria-busy", String(value));
}

function operate(password, backup) {
  return new Promise((resolve, reject) => {
    worker = new Worker("wallet-worker.js", { type: "module" });
    const end = setTimeout(() => reject({ timeout: true }), 30000);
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
  // Report a problem and move focus to the field it is about.
  const refuse = (message, field) => {
    feedback(message, true);
    field.focus();
  };
  if (restoring && file?.size !== FILE_SIZE) return refuse(fileHint, $("file"));
  if (otherNetwork() && !$("network-confirm").checked)
    return refuse(
      "Confirm the network to restore this backup, or choose another file.",
      $("network-confirm"),
    );
  // A new passphrase is used exactly as typed, so the rules count the exact
  // value. Unlocking and restoring stay exact and unchanged.
  if (create && /^\s|\s$/u.test(input.value))
    return refuse("Your passphrase cannot start or end with a space.", input);
  if (create && !/^.{12}/su.test(input.value)) return refuse("Use at least 12 characters.", input);
  if (create && input.value !== $("confirmation").value)
    return refuse("The two passphrases do not match.", $("confirmation"));
  if (!input.value.isWellFormed()) return refuse("Invalid text in passphrase.", input);
  const password = new TextEncoder().encode(input.value);
  input.value = $("confirmation").value = "";
  if (password.length > 1024) {
    password.fill(0);
    return refuse("Use at most 1,024 bytes of UTF-8 text.", input);
  }
  setBusy(true);
  feedback(create ? "Creating your wallet on this device…" : "Checking your passphrase…");
  // setBusy disables the focused control. Return focus here after an error.
  let focus;
  try {
    let result;
    try {
      const backup = restoring
        ? new Uint8Array(await file.arrayBuffer())
        : create
          ? null
          : record.backup;
      result = await operate(password, backup);
    } catch (error) {
      focus = restoring ? $("file") : $("submit");
      return feedback(
        error?.timeout
          ? slowError
          : restoring
            ? "Could not open this file. Check your backup and installation."
            : wasmError,
        true,
      );
    }
    if (result.error) {
      const errors = {
        1: fileHint,
        2: "Incorrect passphrase or damaged backup. Check both and try again.",
        4: "Use a valid single-line passphrase.",
      };
      focus = result.error === 1 && restoring ? $("file") : errors[result.error] ? input : $("submit");
      return feedback(errors[result.error] || wasmError, true);
    }
    if (create || restoring) record = await saveWallet(network, name, result.backup, restoring);
    if (!worker) return;
    worker.onmessage = worker.onmessageerror = worker.onerror = null;
    sessions.set(record.id, { worker, address: result.address, backup: record.backup, until: Infinity });
    worker = undefined;
    select(record);
  } catch (error) {
    focus =
      error instanceof WalletError
        ? error.field === "file"
          ? $("file")
          : $("wallet-name")
        : $("submit");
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
    focus?.focus();
  }
};

$("check-file").onchange = async () => {
  const file = $("check-file").files[0];
  $("check-file").value = "";
  if (!file || busy || screen !== "backup") return;
  setBusy(true);
  let failed = true;
  try {
    if (file.size !== FILE_SIZE || !sameFile(record.backup, new Uint8Array(await file.arrayBuffer())))
      return feedback(
        "That file does not match this wallet. Select the encrypted backup you just downloaded.",
        true,
      );
    await confirmBackup(record.backup, network, record.id);
    record.verified = true;
    failed = false;
    if (screen === "backup") show("ready");
  } catch {
    feedback("Could not verify the saved file. Check the download and try again.", true);
  } finally {
    setBusy(false);
    if (failed && screen === "backup") $("check-file").focus();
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
const receiving = () => screen === "wallet" && tab === "receive";
$("save-address").onclick = () => {
  if (receiving()) download(address, "text/plain", filename + "address-" + record.id + ".txt");
};
$("copy-address").onclick = async () => {
  if (!receiving()) return;
  try {
    await navigator.clipboard.writeText(address);
    if (receiving()) feedback("Full address copied. Check the pasted address before use.");
  } catch {
    if (!receiving()) return;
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
}
