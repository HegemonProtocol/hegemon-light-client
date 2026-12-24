import {
  listWallets,
  renameWallet,
  loadWallet,
  WalletError,
  nameLength,
  nameLimit,
} from "./wallet-store.js";

const $ = (id) => document.getElementById(id);

export function suggestedName(wallets) {
  const names = new Set(wallets.map((w) => w.name.toUpperCase()));
  let n = wallets.length + 1;
  while (names.has("WALLET " + n)) n++;
  return "Wallet " + n;
}

// The illustration belongs to the local wallet slot and survives renaming.
// No address, name or balance is used to generate it.
function paint(icon, id) {
  icon.dataset.planet = String((id - 1) % 6);
}

export function initWalletPicker({ network, current, isOpen, busy, choose, add, renamed, feedback }) {
  const dialog = $("wallets");
  const list = $("wallet-list");
  const trigger = $("wallet-picker");
  const input = $("rename-input");
  const label = $("current-wallet");
  let editing,
    wallets = [],
    pending = false;
  $("wallet-network").textContent = $("network-name").textContent;

  function update(record, adding) {
    trigger.hidden = !record;
    if (!record) return;
    const icon = trigger.querySelector(".planet");
    icon.hidden = adding;
    $("wallets-icon").toggleAttribute("hidden", !adding);
    paint(icon, record.id);
    label.textContent = adding ? "Wallets" : record.name;
    trigger.title = adding ? "Switch or add wallet" : record.name + " · Switch or add wallet";
    trigger.setAttribute("aria-label", trigger.title);
  }

  function error(message = "") {
    $("picker-error").hidden = !message;
    $("picker-error").textContent = message;
  }

  function edit(wallet) {
    editing = wallet;
    $("wallet-options").hidden = Boolean(wallet);
    $("rename-form").hidden = !wallet;
    $("wallets-title").textContent = wallet ? "Rename wallet" : "Your wallets";
    error();
    input.value = wallet?.name ?? "";
    if (wallet) input.select();
  }

  function refreshStatus() {
    for (const [i, label] of list.querySelectorAll("small").entries()) {
      const wallet = wallets[i];
      label.hidden = wallet.verified && !isOpen(wallet.id);
      label.classList.toggle("open", wallet.verified);
      label.textContent = wallet.verified ? "Unlocked" : "Backup needed";
    }
  }
  function render() {
    edit();
    list.replaceChildren();
    for (const wallet of wallets) {
      const row = $("wallet-item").content.firstElementChild.cloneNode(true);
      const button = row.querySelector(".choose");
      const rename = row.querySelector(".rename");
      const selected = wallet.id === current().id;
      paint(row.querySelector(".planet"), wallet.id);
      row.querySelector("bdi").textContent = wallet.name;
      button.setAttribute("aria-pressed", String(selected));
      button.onclick = async () => {
        if (pending || busy()) return;
        if (selected && $("naming").hidden) return dialog.close();
        pending = true;
        try {
          const record = await loadWallet(network, wallet.id, true);
          dialog.close();
          choose(record);
        } catch {
          error("Could not open that wallet. Check browser storage and try again.");
        } finally {
          pending = false;
        }
      };
      rename.setAttribute("aria-label", "Rename " + wallet.name);
      rename.onclick = () => edit(wallet);
      list.append(row);
    }
    refreshStatus();
  }

  // Move focus without switching until the user presses Enter or Space.
  list.onkeydown = (event) => {
    if (!event.target.matches(".choose") || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    const row = event.target.closest(".wallet-row");
    const next = event.key === "ArrowUp" ? row.previousElementSibling : row.nextElementSibling;
    next?.querySelector(".choose").focus();
  };
  trigger.onclick = $("more-wallets").onclick = async () => {
    if (pending || busy()) return;
    pending = true;
    try {
      ({ wallets } = await listWallets(network));
      if (busy()) return;
      render();
      dialog.showModal();
      list.querySelector('[aria-pressed="true"]')?.focus();
    } catch {
      feedback("Could not read your wallets. Check browser storage and try again.", true);
    } finally {
      pending = false;
    }
  };
  $("close-wallets").onclick = () => {
    if (!pending) dialog.close();
  };
  dialog.oncancel = (event) => {
    if (pending || editing) event.preventDefault();
    if (editing && !pending) $("cancel-rename").click();
  };
  $("cancel-rename").onclick = () => {
    if (pending) return;
    const index = wallets.indexOf(editing);
    edit();
    list.children[index].querySelector(".rename").focus();
  };
  // Show the length limit while typing. Nothing is cut from a long name.
  input.oninput = () => {
    const length = nameLength(input.value);
    error(length > 32 ? nameLimit + " This name has " + length + "." : "");
  };
  $("rename-form").onsubmit = async (event) => {
    event.preventDefault();
    if (!editing || pending) return;
    pending = true;
    try {
      const { id } = editing;
      const name = await renameWallet(network, id, input.value);
      editing.name = name;
      renamed(id, name);
      render();
      list.querySelector('[aria-pressed="true"]')?.focus();
    } catch (e) {
      error(e instanceof WalletError ? e.message : "Could not save this name. Try again.");
      input.focus();
    } finally {
      pending = false;
    }
  };
  for (const [button, action] of [
    ["add-wallet", "create"],
    ["restore-wallet", "restore"],
  ]) {
    $(button).onclick = () => {
      if (pending || busy()) return;
      dialog.close();
      add(action, suggestedName(wallets));
    };
  }
  return { update, refreshStatus, entries: () => wallets };
}
