import { bech32m } from "bech32";

export function validAddress(address) {
  if (!/^shca1[023456789acdefghjklmnpqrstuvwxyz]{2667}$/.test(address)) return false;
  try {
    const payload = bech32m.fromWords(bech32m.decode(address, 2672).words);
    return payload.length === 1663 && payload[0] === 5;
  } catch {
    return false;
  }
}

const $ = (id) => document.getElementById(id);
const fold = (text) => text.normalize("NFKC").toLowerCase();
function row({ name, address }) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "contact-row";
  const title = document.createElement("bdi");
  title.textContent = name;
  const preview = document.createElement("code");
  preview.textContent = address.slice(0, 14) + "…" + address.slice(-10);
  button.append(title, preview);
  return button;
}

export function initContacts(network) {
  const key = "contacts-v1-" + network;
  const dialog = $("contacts"),
    form = $("contact-form"),
    field = $("destination"),
    matches = $("matches");
  const error = $("contact-error");
  let composing = false,
    active = -1;
  $("contacts-scope").textContent =
    "Shared by " +
    (network === "testnet" ? "Testnet" : "Mainnet") +
    " wallets in this browser profile. Contacts are stored locally without encryption and excluded from wallet backups.";
  function read() {
    const list = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (
      !Array.isArray(list) ||
      !list.every((c) => typeof c?.name === "string" && typeof c.address === "string")
    )
      throw Error();
    return list;
  }
  function contacts() {
    try {
      return read().sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      error.textContent = "Could not load contacts.";
      return [];
    }
  }
  const nameFor = (address) => contacts().find((c) => c.address === address)?.name ?? "";
  function dismiss() {
    active = -1;
    matches.hidden = true;
    matches.replaceChildren();
    field.removeAttribute("aria-activedescendant");
  }
  function choose(contact) {
    if (!validAddress(contact.address)) return;
    if (dialog.open) dialog.close();
    field.value = contact.address;
    $("chosen-contact").textContent = contact.name;
    dismiss();
    $("amount").focus();
  }
  function search() {
    dismiss();
    const value = field.value.trim();
    const name = nameFor(value);
    $("chosen-contact").textContent = name;
    if (name || value.length >= 2672) return;
    const query = fold(value);
    for (const c of contacts()
      .filter((c) => fold(c.name).includes(query) || c.address.includes(query))
      .slice(0, 8)) {
      const button = row(c);
      button.id = "match-" + matches.childElementCount;
      button.tabIndex = -1;
      button.setAttribute("role", "option");
      button.onmousedown = (e) => e.preventDefault();
      button.onclick = () => choose(c);
      matches.append(button);
    }
    matches.hidden = !matches.childElementCount;
  }
  field.onfocus = field.oninput = search;
  field.onblur = () => {
    if (!matches.contains(document.activeElement)) dismiss();
  };
  field.onkeydown = (e) => {
    if (e.isComposing) return;
    if (e.key === "Escape") return dismiss();
    if (e.key === "Enter" && !matches.hidden) {
      e.preventDefault();
      if (active >= 0 || matches.childElementCount === 1) matches.children[Math.max(active, 0)].click();
      return;
    }
    if (!["ArrowUp", "ArrowDown"].includes(e.key)) return;
    if (matches.hidden) search();
    const n = matches.childElementCount;
    if (!n) return;
    e.preventDefault();
    active = e.key === "ArrowDown" ? (active + 1) % n : active <= 0 ? n - 1 : active - 1;
    for (const item of matches.children)
      item.setAttribute("aria-selected", String(item === matches.children[active]));
    const option = matches.children[active];
    field.setAttribute("aria-activedescendant", option.id);
    option.scrollIntoView({ block: "nearest" });
  };
  let editing;
  function resetForm() {
    form.reset();
    editing = undefined;
    $("contact-address").readOnly = false;
    form.querySelector(".primary").textContent = composing ? "Save and select" : "Save contact";
    $("cancel-edit").hidden = true;
    error.textContent = "";
  }
  $("cancel-edit").onclick = resetForm;
  // An edit or a new submit attempt removes an earlier error.
  form.addEventListener("input", () => (error.textContent = ""));
  form.addEventListener("invalid", () => (error.textContent = ""), true);
  function render() {
    const list = $("contact-list");
    list.replaceChildren();
    for (const c of contacts()) {
      const item = document.createElement("div");
      const entry = row(c);
      entry.onclick = () => {
        if (composing) return choose(c);
        $("contact-address").value = c.address;
        $("contact-name").value = c.name;
        editing = c;
        $("contact-address").readOnly = true;
        form.querySelector(".primary").textContent = "Rename contact";
        $("cancel-edit").hidden = false;
        error.textContent = "";
        $("contact-name").select();
      };
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "Remove";
      remove.setAttribute("aria-label", "Remove " + c.name);
      remove.onclick = () => {
        if (confirm("Remove " + c.name + " from contacts?")) void update(c, true);
      };
      item.append(entry, remove);
      list.append(item);
    }
  }
  async function update(contact, remove) {
    error.textContent = "";
    try {
      await navigator.locks.request(key, () => {
        if (!dialog.open) return;
        let list = read();
        if (remove) list = list.filter((c) => c.address !== contact.address || c.name !== contact.name);
        else {
          if (editing) {
            const index = list.findIndex(
              (c) => c.address === editing.address && c.name === editing.name,
            );
            if (index === -1 || contact.address !== editing.address) {
              error.textContent = "Contact changed. Reopen Contacts and try again.";
              return;
            }
            list.splice(index, 1);
          }
          if (list.some((c) => fold(c.name) === fold(contact.name) || c.address === contact.address)) {
            error.textContent = "That name or address is already saved.";
            return;
          }
          list.push(contact);
        }
        localStorage.setItem(key, JSON.stringify(list));
        resetForm();
        if (!remove && composing) return choose(contact);
        render();
        $("chosen-contact").textContent = nameFor(field.value.trim());
      });
    } catch {
      error.textContent = "Could not save changes to contacts.";
    }
  }
  form.onsubmit = (e) => {
    e.preventDefault();
    const name = $("contact-name").value.trim(),
      address = $("contact-address").value.trim();
    if (!name || /[\u202a-\u202e\u2066-\u2069]/u.test(name)) {
      error.textContent = "Enter a valid name.";
      $("contact-name").focus();
    } else if (!validAddress(address)) {
      error.textContent = "Check the full shca1 address and its checksum.";
      $("contact-address").focus();
    } else void update({ name, address }, false);
  };
  function open(send) {
    composing = send;
    resetForm();
    error.textContent = "";
    if (send && validAddress(field.value.trim()) && !nameFor(field.value.trim()))
      $("contact-address").value = field.value.trim();
    render();
    dialog.showModal();
  }
  $("open-contacts").onclick = () => open(false);
  $("manage-contacts").onclick = () => open(true);
  $("contacts-close").onclick = () => dialog.close();
  dialog.onclose = () => {
    form.reset();
    $("contact-list").replaceChildren();
  };
  return {
    nameFor,
    reset() {
      dialog.close();
      dismiss();
      $("chosen-contact").textContent = $("review-contact").textContent = "";
    },
  };
}
