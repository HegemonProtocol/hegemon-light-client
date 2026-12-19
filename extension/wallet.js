import { openStore } from "./store.js";
import { GENESIS } from "./thin.js";
import { openPage } from "./tabs.js";
import { initPayments } from "./payments.js";
import { FILE_SIZE, loadWallet, saveWallet, confirmBackup, sameFile } from "./wallet-store.js";

const $ = (id) => document.getElementById(id);
const TIMEOUT = 5 * 60 * 1000;
const fileHint =
  "Choose an original .db backup from this light client. Use the native wallet for a database with history.";
const wasmError = "Wallet unavailable. Rebuild the extension and reload it with wallet.wasm included.";
const screens = {
  create: [
    "Create a wallet",
    "Choose a long, unique passphrase to encrypt your wallet and backup.",
    "Create wallet",
  ],
  restore: [
    "Restore from backup",
    "Choose the original encrypted .db file you saved with this light client.",
    "Restore wallet",
  ],
  unlock: ["Unlock wallet", "Enter your passphrase to open the wallet on this device.", "Unlock wallet"],
  backup: [
    "Back up your wallet",
    "Download your encrypted wallet file, then select it below to check that it saved correctly.",
  ],
  receive: [
    "Receive funds",
    "Your backup has been verified. This address belongs to your local wallet.",
  ],
  unavailable: [
    "Wallet unavailable",
    "Could not read local wallet storage. Reopen this tab or restore your backup in a fresh browser profile.",
  ],
};

let screen, record, address, worker, timer, expires;
let busy = false;
const unlocked = () => screen === "backup" || screen === "receive";
const payments = initPayments({
  wallet: () => ({ backup: record.backup, address, birthday: record.birthday }),
  feedback,
  resetTimer,
  download,
  receive: () => show("receive"),
});
function feedback(message = "", error = false) {
  $("feedback").classList.toggle("error", error);
  $("feedback").textContent = message;
}

function show(next) {
  payments.close();
  screen = next;
  const [title, lead, submit] = screens[screen];
  $("access").reset();
  $("check-file").value = "";
  $("address").value = screen === "receive" ? address : "";
  $("title").textContent = title;
  $("lead").textContent = lead;
  $("access").hidden = !submit;
  $("import").hidden = screen !== "restore";
  $("file").required = screen === "restore";
  for (const id of ["repeat", "warning", "length"]) $(id).hidden = screen !== "create";
  $("confirmation").required = screen === "create";
  $("submit").textContent = submit || "";
  $("switch").textContent = screen === "create" ? "Restore from backup" : "Create a new wallet";
  $("switch").hidden = screen === "unlock";
  $("backup").hidden = screen !== "backup";
  $("receive").hidden = screen !== "receive";
  $("lock").hidden = !unlocked();
  feedback();
  $("title").focus({ preventScroll: true });
  resetTimer();
}

function lock() {
  address = undefined;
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
  if (Date.now() < expires || busy || payments.running()) return;
  if (unlocked()) lock();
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
  $("access").reset();
  if (unlocked()) lock();
});
window.addEventListener("pageshow", (event) => {
  if (event.persisted) location.reload();
});
$("overview").onclick = () => {
  if (unlocked()) lock();
  $("access").reset();
  openPage("index.html");
};
$("lock").onclick = lock;
$("switch").onclick = () => show(screen === "create" ? "restore" : "create");

function setBusy(value) {
  busy = value;
  $("overview").disabled = value;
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
    worker.postMessage({ password, backup }, [password.buffer]);
  }).finally(() => {
    worker?.terminate();
    worker = undefined;
    if (password.byteLength) password.fill(0);
  });
}

$("access").onsubmit = async (event) => {
  event.preventDefault();
  if (busy) return;
  const create = screen === "create";
  const restoring = screen === "restore";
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
      // Capture before revealing the new address. Never date a restored
      // wallet from the restore operation or contact a node during setup.
      let birthday = null;
      if (create && !restoring) {
        let headers;
        try {
          headers = await openStore(GENESIS);
          birthday = await headers.lastHeader();
        } catch {
          // Missing or unreadable history only costs scan time.
        } finally {
          headers?.close();
        }
      }
      await saveWallet(result.backup, restoring, birthday);
      record = { backup: result.backup, verified: restoring, birthday };
    }
    address = result.address;
    show(record.verified ? "receive" : "backup");
  } catch (error) {
    feedback(
      error?.name === "ConstraintError"
        ? "A wallet already exists in this profile. Reload to unlock it. No changes were made."
        : "Could not save your wallet. Check browser storage and reload before trying again.",
      true,
    );
  } finally {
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
    await confirmBackup(record.backup);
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
  if (unlocked()) download(record.backup, "application/octet-stream", "hegemon-wallet.db");
};
$("save-address").onclick = () => {
  if (screen === "receive") download(address, "text/plain", "hegemon-address.txt");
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
  record = await loadWallet();
  if (
    record !== undefined &&
    (!(record?.backup instanceof Uint8Array) ||
      record.backup.length !== FILE_SIZE ||
      typeof record.verified !== "boolean")
  )
    throw Error();
  show(record ? "unlock" : "create");
} catch {
  show("unavailable");
}
