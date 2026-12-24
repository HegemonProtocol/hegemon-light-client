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
export const shortAddress = (address) => address.slice(0, 14) + "…" + address.slice(-10);
function row({ name, address }, tag = "button") {
  const item = document.createElement(tag);
  if (tag === "button") item.type = "button";
  item.className = "contact-row";
  const title = document.createElement("bdi");
  title.textContent = name;
  const preview = document.createElement("code");
  preview.textContent = shortAddress(address);
  item.append(title, preview);
  return item;
}

// Contacts are managed in Settings. Send searches them and can save a pasted address.
export function initContacts(network) {
  const key = "contacts-v1-" + network;
  const settings = $("networks"),
    saver = $("contacts"),
    form = $("contact-form"),
    field = $("destination"),
    matches = $("matches");
  const error = $("contact-error");
  let active = -1;
  $("contact-scope").textContent = $("contacts-scope").textContent =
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
  // Offer to save a complete, valid address that is not a contact yet.
  function offer() {
    const value = field.value.trim();
    $("save-contact").hidden = !validAddress(value) || Boolean(nameFor(value));
  }
  function choose(contact) {
    if (!validAddress(contact.address)) return;
    if (saver.open) saver.close();
    field.value = contact.address;
    $("chosen-contact").textContent = contact.name;
    dismiss();
    offer();
    field.dispatchEvent(new Event("change"));
    $("amount").focus();
  }
  function search() {
    dismiss();
    const value = field.value.trim();
    const name = nameFor(value);
    $("chosen-contact").textContent = name;
    offer();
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
    form.querySelector(".primary").textContent = "Save contact";
    $("cancel-edit").hidden = true;
    error.textContent = "";
  }
  $("cancel-edit").onclick = resetForm;
  // An edit or a new submit attempt removes an earlier error.
  for (const [target, message] of [
    [form, error],
    [$("save-contact-form"), $("save-contact-error")],
  ]) {
    target.addEventListener("input", () => (message.textContent = ""));
    target.addEventListener("invalid", () => (message.textContent = ""), true);
  }
  function edit(c) {
    $("contact-address").value = c.address;
    $("contact-name").value = c.name;
    editing = c;
    $("contact-address").readOnly = true;
    form.querySelector(".primary").textContent = "Rename contact";
    $("cancel-edit").hidden = false;
    error.textContent = "";
    $("contact-name").select();
  }
  function render() {
    const list = $("contact-list");
    list.replaceChildren();
    for (const c of contacts()) {
      const item = document.createElement("div");
      const entry = row(c, "div");
      const rename = document.createElement("button");
      rename.type = "button";
      rename.textContent = "Rename";
      rename.setAttribute("aria-label", "Rename " + c.name);
      rename.onclick = () => edit(c);
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "Remove";
      remove.setAttribute("aria-label", "Remove " + c.name);
      remove.onclick = () => {
        if (confirm("Remove " + c.name + " from contacts?")) void update(c, true, settings, error);
      };
      item.append(entry, rename, remove);
      list.append(item);
    }
  }
  // Saving from Send selects the new contact. Settings keeps the list open for more changes.
  async function update(contact, remove, container, message) {
    message.textContent = "";
    const composing = container === saver;
    try {
      await navigator.locks.request(key, () => {
        if (!container.open) return;
        let list = read();
        if (remove) list = list.filter((c) => c.address !== contact.address || c.name !== contact.name);
        else {
          if (editing && !composing) {
            const index = list.findIndex(
              (c) => c.address === editing.address && c.name === editing.name,
            );
            if (index === -1 || contact.address !== editing.address) {
              message.textContent = "Contact changed. Reopen Settings and try again.";
              return;
            }
            list.splice(index, 1);
          }
          if (list.some((c) => fold(c.name) === fold(contact.name) || c.address === contact.address)) {
            message.textContent = "That name or address is already saved.";
            return;
          }
          list.push(contact);
        }
        localStorage.setItem(key, JSON.stringify(list));
        if (composing) return choose(contact);
        resetForm();
        render();
        $("chosen-contact").textContent = nameFor(field.value.trim());
        offer();
      });
    } catch {
      message.textContent = "Could not save changes to contacts.";
    }
  }
  function validName(name) {
    return name && !/[\u202a-\u202e\u2066-\u2069]/u.test(name);
  }
  form.onsubmit = (e) => {
    e.preventDefault();
    const name = $("contact-name").value.trim(),
      address = $("contact-address").value.trim();
    if (!validName(name)) {
      error.textContent = "Enter a valid name.";
      $("contact-name").focus();
    } else if (!validAddress(address)) {
      error.textContent = "Check the full shca1 address and its checksum.";
      $("contact-address").focus();
    } else void update({ name, address }, false, settings, error);
  };
  $("save-contact-form").onsubmit = (e) => {
    e.preventDefault();
    const name = $("save-contact-name").value.trim(),
      address = $("save-contact-address").value;
    if (!validName(name)) {
      $("save-contact-error").textContent = "Enter a valid name.";
      $("save-contact-name").focus();
    } else if (!validAddress(address)) {
      $("save-contact-error").textContent = "Check the full shca1 address and its checksum.";
    } else void update({ name, address }, false, saver, $("save-contact-error"));
  };
  $("save-contact").onclick = () => {
    const address = field.value.trim();
    if (!validAddress(address)) return;
    $("save-contact-form").reset();
    $("save-contact-error").textContent = "";
    $("save-contact-address").value = address;
    saver.showModal();
  };
  $("contacts-close").onclick = () => saver.close();
  return {
    nameFor,
    // Settings opened: show the list and an empty form.
    open() {
      resetForm();
      render();
    },
    close() {
      resetForm();
      $("contact-list").replaceChildren();
    },
    reset() {
      saver.close();
      dismiss();
      $("save-contact").hidden = true;
      $("chosen-contact").textContent = $("review-contact").textContent = "";
    },
  };
}
