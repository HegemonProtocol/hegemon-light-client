import { initContacts, validAddress, shortAddress } from "./contacts.js";
import { initRPCSettings } from "./rpc-settings.js";
import { transact, checkPassphrase } from "./wallet-session.js";
import { endpoint } from "./rpc.js";
import { setupJourney } from "./journey.js";
import { showCheckCode } from "./check-code.js";
import { maxAmount, feeWarning, trackSent, changeFor } from "./send-rules.js";

const $ = (id) => document.getElementById(id);
const text = (id, value) => {
  $(id).textContent = value;
};
const unit = 100000000n;
const slowCheck =
  "Checking the passphrase took too long. Close other tabs or apps to free memory and try again.";
export function atoms(s) {
  const match = /^(0|[1-9][0-9]{0,7})(?:\.([0-9]{1,8}))?$/.exec(s);
  if (!match) throw Error("Use a nonnegative HGN amount with up to 8 decimal places.");
  const value = BigInt(match[1]) * unit + BigInt((match[2] || "").padEnd(8, "0"));
  if (value > 21000000n * unit) throw Error("Amount exceeds the HGN supply limit.");
  return value;
}
export function hgn(value) {
  const n = BigInt(value);
  return String(n / unit) + "." + String(n % unit).padStart(8, "0");
}
export const count = (n, one, many) => n + " " + (Number(n) === 1 ? one : many);
const tryAtoms = (s) => {
  try {
    return atoms(s.trim());
  } catch {
    return null;
  }
};
const when = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
});
class PassphraseError extends Error {}

// Home (balance, activity) and Send (form, review, progress, receipt) for the open wallet.
// The tab shell lives in wallet.js. It calls view() when a tab shows and learns about
// manual scans and payments through busy().
export function initPayments({
  wallet,
  session,
  feedback,
  resetTimer,
  network,
  go,
  busy,
  openSettings,
}) {
  function autoKey() {
    return "local-scan:" + network + ":" + wallet().id + ":compact";
  }
  function savedScan() {
    try {
      return localStorage.getItem(autoKey());
    } catch {
      return balance?.url;
    }
  }

  const contacts = initContacts(network);
  let selectedURL;
  const nodes = initRPCSettings(network, (url) => {
    if (!selectedURL) return;
    close();
    selectedURL = url;
    display("idle");
    go("home");
  });
  const currency = network === "testnet" ? "Test HGN" : "HGN";
  const networkName = network === "testnet" ? "Testnet" : "Mainnet";
  text("amount-unit", currency);
  text("fee-unit", currency);
  const journey = setupJourney();
  const confirmLeave = (event) => {
    event.preventDefault();
    event.returnValue = true;
  };
  function finishPayment() {
    window.removeEventListener("beforeunload", confirmLeave);
    journey.finish();
  }
  // lastKnown keeps the latest scanned balance after a failed refresh, for display only.
  let operation, balance, lastKnown, payment, receipt, loadError, tab;
  let step = "compose";
  const opened = new Set();
  const signal = $("wallet-balance");
  const sent = () => session()?.sent ?? [];

  // The signal for the artwork and the tests: idle, loading, ready or error.
  function display(state) {
    signal.hidden = false;
    signal.dataset.state = state;
    signal.dataset.notes = state === "ready" ? String(balance.notes) : "";
    $("home").dataset.state = state;
    renderHome();
    if (tab === "send") renderSend();
  }

  // Only wallet activation can automatically refresh a saved scan.
  function open() {
    step = "compose";
    const config = nodes.preferences(wallet().id);
    selectedURL = config.active;
    display("idle");
    if (config.recovered) return;
    try {
      if (localStorage.getItem(autoKey()) === selectedURL) void run("auto", { url: selectedURL });
    } catch {
      // An inaccessible preference does not start a scan.
    }
  }

  // Why sending is not possible right now, in plain words.
  function holdReason(data) {
    return data.otherPending
      ? "An earlier Enhanced payment is unresolved. Finish checking it with the previous wallet version before sending again."
      : data.uncertain
        ? "Submission unconfirmed. Do not send again. Refresh to check inclusion before taking further action."
        : data.pending || data.reserved !== "0"
          ? "A payment is pending and its notes are reserved. Refresh after it is included."
          : !data.canSubmit
            ? "This node is read-only. Choose a node that accepts payments in Settings."
            : data.height === 0 || Date.now() - data.timestampMs > 3600000
              ? "The node is at genesis or more than an hour behind. Sending is disabled."
              : data.available === "0"
                ? "No available " + currency + " at this block."
                : "";
  }

  // The balance counts up to a new value, unless motion is reduced.
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  let counter;
  function showAmount(value) {
    const el = $("available");
    const target = BigInt(value);
    if (el.dataset.value === String(target)) return;
    cancelAnimationFrame(counter);
    const from = el.dataset.value === undefined ? 0n : BigInt(el.dataset.value);
    el.dataset.value = String(target);
    if (motion.matches || from === target) {
      delete el.dataset.counting;
      return void (el.textContent = hgn(target));
    }
    el.dataset.counting = "";
    const start = performance.now(),
      span = Number(target - from);
    const frame = (now) => {
      const k = Math.min(1, (now - start) / 700),
        eased = 1 - Math.pow(1 - k, 3);
      el.textContent = hgn(from + BigInt(Math.round(span * eased)));
      if (k < 1) counter = requestAnimationFrame(frame);
      else {
        el.textContent = hgn(target);
        delete el.dataset.counting;
      }
    };
    el.textContent = hgn(from);
    counter = requestAnimationFrame(frame);
  }

  function renderHome() {
    if (!wallet()) return;
    const known = balance ?? lastKnown;
    const kind = operation?.kind;
    const checking = !known && kind === "auto";
    $("balance").hidden = !known && !checking;
    $("balance").classList.toggle("loading", checking);
    $("balance").classList.toggle("stale", !balance && Boolean(lastKnown));
    text("balance-unit", currency);
    if (known) showAmount(known.available);
    else if (checking) {
      delete $("available").dataset.value;
      text("available", "Checking");
    }
    $("scan-form").hidden = Boolean(known) || checking;
    $("scan").disabled = Boolean(operation);
    text("scan", kind === "scan" && !known ? "Checking…" : "Check balance");
    text("wallet-url", selectedURL ?? "");
    $("updated").hidden = !known;
    const updating = Boolean(known) && (kind === "scan" || kind === "auto");
    $("at-block").classList.toggle("updating", updating);
    text(
      "at-block",
      !known
        ? ""
        : updating
          ? "Updating…"
          : !balance
            ? "Last known · block " + lastKnown.height
            : "Updated at block " +
              balance.height +
              (balance.behind
                ? " · " + count(balance.behind, "new block", "new blocks") + " since"
                : ""),
    );
    $("refresh").hidden = Boolean(loadError) || updating;
    $("refresh").disabled = Boolean(operation);
    // Details that exist, only when they are not zero.
    const details = known
      ? {
          "note-count": known.notes ? count(known.notes, "available note", "available notes") : "",
          immature:
            known.immature !== "0"
              ? hgn(known.immature) +
                " immature" +
                (known.maturity ? " · matures at block " + known.maturity : "")
              : "",
          reserved: known.reserved !== "0" ? hgn(known.reserved) + " reserved" : "",
          "pending-count": known.pending
            ? count(known.pending, "payment pending", "payments pending")
            : "",
          "included-count": known.included
            ? count(known.included, "payment included", "payments included")
            : "",
        }
      : {};
    let any = false;
    for (const id of ["note-count", "immature", "reserved", "pending-count", "included-count"]) {
      text(id, details[id] ?? "");
      $(id).hidden = !details[id];
      any ||= Boolean(details[id]);
    }
    $("details").hidden = !any;
    $("home-error").hidden = !loadError || Boolean(operation);
    text("home-error-text", loadError ?? "");
    $("retry").hidden = !known;
    $("retry").disabled = Boolean(operation);
    const reason = balance ? holdReason(balance) : "";
    $("hold").hidden = !reason;
    $("hold").classList.toggle("error", Boolean(balance?.uncertain));
    text("hold", reason);
    // The node that answered can hide notes. Say so wherever a balance shows.
    $("node-trust").hidden = !known;
    text(
      "node-trust",
      known
        ? "Scanned on this device. " +
            new URL(known.url).host +
            " can omit notes or spends and misreport your balance."
        : "",
    );
    $("home-actions").hidden = !known;
    $("send").disabled = !balance || Boolean(reason) || Boolean(operation);
    $("go-receive").disabled = Boolean(operation && kind !== "auto");
    renderActivity(known);
  }

  // Activity from data the wallet holds: payments sent from this tab while the wallet is
  // unlocked, and the counts in the encrypted payment journal. Received notes are not listed:
  // the engine reports only totals.
  function renderActivity(known) {
    $("activity").hidden = !known;
    if (!known) return;
    const records = sent();
    const rows = records.map(sentRow);
    const pendingHere = records.filter((r) => r.status === "pending").length;
    const includedHere = records.filter((r) => r.status === "included").length;
    const pendingElse = Number(known.pending) - pendingHere;
    const includedElse = Number(known.included) - includedHere;
    if (pendingElse > 0) rows.push(journalRow("pending", pendingElse, known));
    if (includedElse > 0) rows.push(journalRow("included", includedElse, known));
    $("activity-list").replaceChildren(...rows);
    $("activity-list").hidden = !rows.length;
    $("activity-empty").hidden = Boolean(rows.length);
    const empty = known.available === "0" && known.immature === "0" && known.reserved === "0";
    text(
      "activity-empty-text",
      empty
        ? "No activity yet. Share your address to receive " + currency + "."
        : "No payments sent yet. Received funds show in your balance.",
    );
  }
  function element(tag, className, content) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (content !== undefined) el.append(content);
    return el;
  }
  function icon(id, className) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("aria-hidden", "true");
    if (className) svg.setAttribute("class", className);
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", "#" + id);
    svg.append(use);
    return svg;
  }
  function row(key, title, time, amount, status, details) {
    const panel = "activity-" + key;
    const head = element("button", "tx-head");
    head.type = "button";
    head.setAttribute("aria-expanded", String(opened.has(key)));
    head.setAttribute("aria-controls", panel);
    head.onclick = () => {
      const open = head.getAttribute("aria-expanded") !== "true";
      head.setAttribute("aria-expanded", String(open));
      if (open) opened.add(key);
      else opened.delete(key);
    };
    const main = element("span", "tx-main", element("span", "tx-title", title));
    if (time) main.append(element("span", "tx-time", time));
    const side = element("span", "tx-side");
    if (amount) side.append(element("span", "tx-amt", amount));
    side.append(element("span", "chip " + status, STATUS[status]));
    head.append(
      element("span", "tx-icon", icon("sendIcon")),
      main,
      side,
      icon("chevronIcon", "tx-chev"),
    );
    const list = element("dl");
    for (const [label, value] of details)
      list.append(element("dt", "", label), element("dd", "", value));
    const more = element("div", "tx-more", element("div", "", list));
    more.id = panel;
    const item = element("div", "tx");
    item.dataset.status = status;
    item.append(head, more);
    return item;
  }
  const STATUS = { pending: "Pending", included: "Included", unresolved: "Check" };
  function sentRow(record) {
    const name = contacts.nameFor(record.recipient);
    const code = element("span", "check-block inline");
    void showCheckCode(code, record.recipient);
    const to = element("span", "tx-to");
    to.append(element("bdi", "", name || shortAddress(record.recipient)), code);
    const details = [
      ["Amount", hgn(record.amount) + " " + currency],
      ["Fee", hgn(record.fee) + " " + currency],
    ];
    if (record.change !== null && record.status !== "unresolved")
      details.push([
        record.status === "pending" ? "Change returning" : "Change returned",
        hgn(record.change) + " " + currency,
      ]);
    details.push(
      ["To", to],
      ["Submitted", when.format(record.submittedAt)],
      [
        "Status",
        record.status === "pending"
          ? "Waiting for a block"
          : record.status === "included"
            ? "Included by block " + record.seenAt.toLocaleString("en-US")
            : "No longer pending and not recorded as included. Check your balance before sending again.",
      ],
      ["Transaction", element("span", "long", record.id)],
    );
    const item = row(
      record.id,
      "Sent to " + (name || shortAddress(record.recipient)),
      when.format(record.submittedAt),
      "−" + hgn(record.amount),
      record.status,
      details,
    );
    item.dataset.id = record.id;
    return item;
  }
  // Payments from the journal that this tab did not send. Only their state is stored.
  function journalRow(status, n, known) {
    const pending = status === "pending";
    const details = [
      [
        "Details",
        "Amounts and recipients are kept only while the wallet stays unlocked in the tab that sent them.",
      ],
    ];
    if (pending && known.attempt) details.unshift(["Attempt", element("span", "long", known.attempt)]);
    if (pending && known.uncertain)
      details.unshift(["Status", "Submission unconfirmed. Do not send again."]);
    return row(
      "journal-" + status,
      pending
        ? count(n, "payment pending", "payments pending")
        : count(n, "earlier payment", "earlier payments"),
      "",
      "",
      status,
      details,
    );
  }

  function payError(message = "") {
    $("pay-error").textContent = message;
    $("pay-error").hidden = !message;
    $("pay-password").setAttribute("aria-invalid", String(Boolean(message)));
  }
  // An edit or a new submit attempt removes an earlier error, including when
  // the browser's own validation stops the submit.
  function clearError() {
    if ($("feedback").classList.contains("error")) feedback();
    payError();
  }
  for (const id of ["compose", "review"]) {
    $(id).addEventListener("input", clearError);
    $(id).addEventListener("invalid", clearError, true);
  }

  // The amount, fee and total as the person types, with advice that never blocks.
  function updateTotal() {
    const amount = tryAtoms($("amount").value),
      fee = tryAtoms($("fee").value);
    const both = amount !== null && fee !== null;
    $("compose-total").parentElement.hidden = !both;
    text("compose-total", both ? hgn(amount + fee) + " " + currency : "");
    const warning = fee === null ? "" : feeWarning(amount ?? 0n, fee);
    $("fee-warning").hidden = !warning;
    text("fee-warning", warning);
    const most = maxAmount(balance, 0n);
    $("max").hidden = most === null;
  }
  $("amount").addEventListener("input", updateTotal);
  $("fee").addEventListener("input", updateTotal);
  $("max").onclick = () => {
    const fee = tryAtoms($("fee").value);
    if (fee === null) {
      feedback("Enter the fee first. Max is the balance minus the fee.", true);
      return $("fee").focus();
    }
    const most = maxAmount(balance, fee);
    if (most === null) return;
    if (!most) {
      feedback("The fee is not below your available balance.", true);
      return $("fee").focus();
    }
    $("amount").value = hgn(most);
    updateTotal();
    $("amount").focus();
  };

  function setHeading(title, lead = "", eyebrow = "") {
    text("title", title);
    $("lead").replaceChildren(...(Array.isArray(lead) ? lead : [lead]));
    text("eyebrow", eyebrow);
    $("eyebrow").hidden = !eyebrow;
  }
  function named(prefix, suffix) {
    const name = document.createElement("bdi");
    name.textContent = wallet().name;
    return [prefix, name, suffix];
  }

  // Send: the form, the review, the progress (journey.js) and the receipt.
  function renderSend() {
    const reason = balance ? holdReason(balance) : "";
    const ready = balance && !reason && !(operation && operation.kind !== "pay");
    const showing =
      step === "receipt" && receipt
        ? "receipt"
        : step === "review" && payment
          ? "review"
          : ready
            ? "compose"
            : "";
    for (const id of ["compose", "review", "receipt"]) $(id).hidden = id !== showing;
    $("send-hold").hidden = Boolean(showing);
    document.body.dataset.step = showing || "hold";
    if (showing === "receipt") {
      setHeading("Payment submitted", named("Sent from ", " on " + networkName + "."), "Payment");
    } else if (showing === "review") {
      setHeading(network === "testnet" ? "Review test payment" : "Review payment");
    } else {
      setHeading("Send " + currency);
      text(
        "send-hold-text",
        operation && !balance
          ? "Checking your balance…"
          : !balance
            ? "Check your balance on Home before sending."
            : operation
              ? "Updating your balance…"
              : reason,
      );
      $("send-hold-text").classList.toggle("error", Boolean(balance?.uncertain));
    }
    if (showing === "compose") {
      text("compose-from", wallet().name);
      text("from-avail", hgn(balance.available) + " " + currency + " available");
      updateTotal();
    }
  }

  function view(next) {
    if (tab === "send" && next !== "send") leaveSend();
    tab = next;
    if (next === "home") {
      setHeading(wallet().name + " balance", "", wallet().name + " · " + networkName);
      $("title").classList.add("sr-only");
      renderHome();
    } else {
      $("title").classList.remove("sr-only");
      if (next === "send") renderSend();
    }
  }
  // Leaving Send drops the review and the passphrase. The draft fields stay.
  function leaveSend() {
    $("pay-password").value = "";
    payError();
    if (step === "review") {
      payment = undefined;
      step = "compose";
    }
    if (step === "receipt") {
      receipt = undefined;
      step = "compose";
      resetCompose();
    }
  }
  function resetCompose() {
    $("compose").reset();
    contacts.reset();
    updateTotal();
  }

  function disable(active) {
    for (const el of document.querySelectorAll(
      "#home input, #home button, #send-view input, #send-view textarea, #send-view button",
    ))
      el.disabled = active;
  }
  function close() {
    operation?.controller.abort();
    finishPayment();
    operation = balance = lastKnown = loadError = selectedURL = undefined;
    signal.hidden = true;
    delete signal.dataset.state;
    delete signal.dataset.notes;
    delete $("available").dataset.value;
    cancelAnimationFrame(counter);
    busy(false);
    hide();
  }
  function hide() {
    contacts.reset();
    payError();
    payment = receipt = undefined;
    step = "compose";
    disable(false);
    for (const id of ["scan-form", "compose", "review"]) $(id).reset();
    for (const id of ["available", "at-block", "pay-amount", "pay-fee", "total", "compose-total"])
      text(id, "");
    $("pay-to").value = "";
    $("activity-list").replaceChildren();
    opened.clear();
  }

  $("refresh").onclick = $("retry").onclick = () => void run("scan");
  $("send").onclick = () => {
    if (!$("send").disabled) go("send");
  };
  $("go-receive").onclick = $("empty-receive").onclick = () => go("receive");
  $("send-home").onclick = () => go("home");
  $("change-node").onclick = () => openSettings();
  $("edit-payment").onclick = () => {
    $("pay-password").value = "";
    payment = undefined;
    step = "compose";
    payError();
    feedback();
    renderSend();
    $("title").focus({ preventScroll: true });
  };
  $("done").onclick = () => {
    receipt = undefined;
    step = "compose";
    resetCompose();
    go("home");
  };
  $("compose").onsubmit = (event) => {
    event.preventDefault();
    if (!balance) return;
    // Move focus to the field an error is about.
    let field = $("destination");
    try {
      const recipient = $("destination").value.trim();
      if (!validAddress(recipient))
        throw Error("Select a contact or enter a valid 2,672-character lowercase shca1 address.");
      field = $("amount");
      const amount = atoms($("amount").value);
      field = $("fee");
      const fee = atoms($("fee").value);
      field = $("amount");
      if (!amount || amount + fee > BigInt(balance.available))
        throw Error("Enter a positive amount within your available balance, including the fee.");
      payment = Object.freeze({
        recipient,
        amount: String(amount),
        fee: String(fee),
        url: balance.url,
        available: balance.available,
      });
      text("pay-from", wallet().name);
      text("review-contact", contacts.nameFor(recipient));
      void showCheckCode(
        $("review-code"),
        recipient,
        "Address check code. Compare it with the recipient.",
      );
      $("pay-to").value = recipient;
      text("pay-amount", hgn(amount) + " " + currency);
      text("pay-fee", hgn(fee) + " " + currency);
      text("total", hgn(amount + fee) + " " + currency);
      step = "review";
      feedback();
      renderSend();
      $("title").focus({ preventScroll: true });
    } catch (error) {
      feedback(error.message, true);
      field.focus();
    }
  };

  async function run(kind, { url: autoURL, fresh = false } = {}) {
    if (operation) return;
    const automatic = kind === "auto";
    const sending = kind === "pay";
    if (!automatic) feedback();
    const record = wallet();
    const active = session();
    if (!active) return feedback("Unlock your wallet to continue.", true);
    let password;
    if (sending) {
      const input = $("pay-password");
      payError();
      if (!input.value.isWellFormed()) {
        payError("Invalid text in passphrase.");
        return input.focus();
      }
      password = new TextEncoder().encode(input.value);
      input.value = "";
    }
    const current = (operation = { controller: new AbortController(), kind });
    const { signal: abort } = current.controller;
    const scanning = kind === "scan";
    if (!automatic) busy(true);
    // Closing the tab loses a running scan. Ask first, as for a payment.
    if (scanning) window.addEventListener("beforeunload", confirmLeave);
    loadError = undefined;
    if (!sending) display("loading");
    let focus;
    try {
      if (sending) {
        // Check the passphrase on this device before any node call. A typing
        // mistake keeps the payment draft and the balance.
        disable(true);
        if (password.length > 1024) throw new PassphraseError("Use at most 1,024 bytes of UTF-8 text.");
        let code;
        try {
          code = await checkPassphrase(record.backup, password, network);
        } catch (error) {
          throw new PassphraseError(
            error.timeout ? slowCheck : "Could not check the passphrase. Try again.",
          );
        }
        abort.throwIfAborted();
        if (code === 2) throw new PassphraseError("Incorrect passphrase. Check it and try again.");
        if (code === 4) throw new PassphraseError("Use a valid single-line passphrase.");
        if (code) throw new PassphraseError("Could not check the passphrase. Try again.");
      }
      const { url, permission } = endpoint(autoURL ?? (sending ? payment.url : selectedURL));
      const permissions = { origins: [permission] };
      if (automatic) {
        abort.throwIfAborted();
        if (!(await chrome.permissions.contains(permissions)))
          throw Error("Allow Chromium access to this node by selecting Check balance.");
      } else {
        disable(true);
        if (!(await chrome.permissions.request(permissions)))
          throw Error("Allow access to the selected node to continue.");
      }
      abort.throwIfAborted();
      const result = await navigator.locks.request("sync", { ifAvailable: true }, async (lock) => {
        abort.throwIfAborted();
        if (!lock) throw Error("A wallet operation is already running in another tab.");
        if (sending) window.addEventListener("beforeunload", confirmLeave);
        return transact({
          network,
          url,
          walletId: record.id,
          backup: record.backup,
          fresh: scanning && fresh,
          address: active.address,
          scanner: sending ? undefined : active.worker,
          password,
          payment: sending ? payment : null,
          progress: scanning ? feedback : undefined,
          stage: journey.stage,
          signal: abort,
        });
      });
      abort.throwIfAborted();
      finishPayment();
      try {
        localStorage.setItem(autoKey(), url);
      } catch {
        // Remembering an endpoint is optional. A submission is still valid.
      }
      if (sending) {
        // Kept in this tab's memory with the open wallet, never stored.
        const amount = BigInt(payment.amount),
          fee = BigInt(payment.fee);
        receipt = {
          id: result.id,
          attempt: result.id.slice(2), // the engine names a pending attempt by the same id
          recipient: payment.recipient,
          amount,
          fee,
          change: changeFor(result, amount, fee),
          submittedAt: Date.now(),
          before: Number(result.included), // payments already included when this one was sent
          status: "pending",
        };
        active.sent = [receipt, ...(active.sent ?? [])];
        opened.clear();
        payment = undefined;
        step = "receipt";
        $("compose").reset();
        $("pay-to").value = "";
        renderReceipt();
      }
      trackSent(sent(), result);
      disable(false);
      balance = result;
      lastKnown = undefined;
      if (scanning) feedback();
      display("ready");
      if (sending) {
        renderSend();
        focus = $("title");
      }
    } catch (error) {
      if (abort.aborted) return;
      if (error instanceof PassphraseError) {
        payError(error.message);
        focus = $("pay-password");
        return;
      }
      finishPayment();
      if (sending) {
        payment = undefined;
        step = "compose";
        resetCompose();
      }
      // A failed refresh keeps showing the last scanned balance, marked as such.
      // After a failed payment the earlier balance may be wrong, so none is shown.
      lastKnown = sending ? undefined : (balance ?? lastKnown);
      balance = undefined;
      loadError =
        error.message || "Unable to complete wallet operation. Check your balance before retrying.";
      if (lastKnown)
        loadError +=
          " Last known balance: " +
          hgn(lastKnown.available) +
          " " +
          currency +
          " at block " +
          lastKnown.height +
          ".";
      if (scanning) feedback();
      display("error");
      if (sending) go("home");
      if (!automatic) focus = lastKnown ? $("retry") : $("scan");
    } finally {
      password?.fill(0);
      if (scanning) window.removeEventListener("beforeunload", confirmLeave);
      if (operation === current) {
        operation = undefined;
        disable(false);
        if (!automatic) {
          busy(false);
          resetTimer();
        }
        renderHome();
        if (tab === "send") renderSend();
      }
      focus?.focus();
    }
  }
  function renderReceipt() {
    const name = contacts.nameFor(receipt.recipient);
    const to = document.createElement("span");
    to.className = "tx-to";
    const label = document.createElement("bdi");
    label.textContent = name || shortAddress(receipt.recipient);
    const code = document.createElement("span");
    code.className = "check-block inline";
    void showCheckCode(code, receipt.recipient);
    to.append(label, code);
    $("receipt-to").replaceChildren(to);
    text("receipt-amount", hgn(receipt.amount) + " " + currency);
    text("receipt-fee", hgn(receipt.fee) + " " + currency);
    $("receipt-change").hidden = $("receipt-change-label").hidden = receipt.change === null;
    text("receipt-change", receipt.change === null ? "" : hgn(receipt.change) + " " + currency);
    text("receipt-id", receipt.id);
  }
  $("scan-form").onsubmit = (event) => {
    event.preventDefault();
    return run("scan");
  };
  $("review").onsubmit = (event) => {
    event.preventDefault();
    if (step === "review" && payment) return run("pay");
  };
  return {
    open,
    close,
    view,
    // Settings: node choice for this wallet, and a rescan when a saved scan exists.
    settings(record) {
      const drafting = tab === "send" && step !== "receipt" && Boolean(balance);
      nodes.show(record, selectedURL, drafting);
      const saved = record && savedScan();
      $("rescan").hidden = $("rescan-note").hidden = !saved || saved !== selectedURL;
      $("rescan").disabled = Boolean(operation);
      contacts.open();
    },
    closeSettings: () => contacts.close(),
    rescan() {
      if (operation) return;
      go("home");
      void run("scan", { fresh: true });
    },
    running: () => Boolean(operation && operation.kind !== "auto"),
  };
}
