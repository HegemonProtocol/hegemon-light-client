import { initContacts, validAddress } from "./contacts.js";
import { initRPCSettings } from "./rpc-settings.js";
import { transact, checkPassphrase } from "./wallet-session.js";
import { endpoint } from "./rpc.js";
import { setupJourney } from "./journey.js";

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
class PassphraseError extends Error {}

export function initPayments({ wallet, session, feedback, resetTimer, receive, network }) {
  function autoKey() {
    return "local-scan:" + network + ":" + wallet().id + ":compact";
  }

  const contacts = initContacts(network);
  let selectedURL;
  const nodes = initRPCSettings(network, (url) => {
    if (!selectedURL) return;
    close();
    selectedURL = url;
    display("idle");
    scan();
  });
  function settings(record) {
    nodes.show(record, selectedURL, screen === "compose" || screen === "review");
  }
  const currency = network === "testnet" ? "Test HGN" : "HGN";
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
  let operation, balance, lastKnown, payment, screen, loadError;
  const bar = $("wallet-balance");
  function display(state) {
    bar.hidden = false;
    bar.dataset.state = state;
    bar.dataset.notes = state === "ready" ? String(balance.notes) : "";
    text("balance-caption", state === "idle" ? "Wallet balance" : "Estimated available");
    if (state === "ready") {
      text("balance-amount", hgn(balance.available) + " " + currency);
      bar.title = "View balance at block " + balance.height;
    } else if (state === "error" && lastKnown) {
      text("balance-caption", "Last known · block " + lastKnown.height);
      text("balance-amount", hgn(lastKnown.available) + " " + currency);
      bar.title = "Refresh failed. Review scan settings";
    } else {
      const labels = { idle: "Scan balance", loading: "Checking…", error: "Unavailable" };
      text("balance-amount", labels[state]);
      bar.title = state === "error" ? "Review scan settings" : "Balance & send";
    }
  }
  // Only wallet activation can automatically refresh a saved scan.
  function open() {
    display("idle");
    const config = nodes.preferences(wallet().id);
    selectedURL = config.active;
    if (config.recovered) return;
    try {
      if (localStorage.getItem(autoKey()) === selectedURL) void run(selectedURL);
    } catch {
      // An inaccessible preference does not start a scan.
    }
  }
  const screens = {
    "scan-form": ["Scan balance", "Find ordinary HGN at your primary address."],
    inventory: ["Wallet balance", ""],
    compose: ["Send " + currency, ""],
    review: [network === "testnet" ? "Review test payment" : "Review payment", ""],
  };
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
  function change(next) {
    screen = next;
    bar.disabled = true;
    feedback();
    payError();
    $("receive").hidden = true;
    $("payments").hidden = false;
    for (const id of Object.keys(screens)) $(id).hidden = id !== next;
    text("title", screens[next][0]);
    text(
      "lead",
      next === "compose"
        ? hgn(balance.available) + " " + currency + " available"
        : next === "review"
          ? "Verify the amount, fee and recipient before sending."
          : screens[next][1],
    );
    text(
      "back",
      next === "review" ? "Edit payment" : next === "compose" ? "Back to balance" : "Back to receive",
    );
    $("setup").hidden = next !== "scan-form";
    $("title").focus({ preventScroll: true });
  }
  function showBalance(data) {
    change("inventory");
    text("balance-label", "Estimated " + currency);
    text(
      "lead",
      "Scanned on this device. " +
        new URL(data.url).host +
        " can omit notes or spends and misreport your balance.",
    );
    text("available", hgn(data.available));
    text(
      "at-block",
      "Block " +
        data.height +
        " · " +
        count(data.notes, "available note", "available notes") +
        " · full history" +
        (data.behind ? " · " + count(data.behind, "new block", "new blocks") + " since scan" : ""),
    );
    text("immature", hgn(data.immature) + (data.maturity ? " · next at #" + data.maturity : ""));
    text("reserved", hgn(data.reserved));
    text("attempts", data.pending + " pending · " + data.included + " included");
    text(
      "sent",
      data.id
        ? "Accepted by RPC. Awaiting inclusion. " + data.id
        : data.attempt
          ? "Pending attempt " + data.attempt
          : "",
    );
    const reason = data.otherPending
      ? "An earlier Enhanced payment is unresolved. Finish checking it with the previous wallet version before sending again."
      : data.uncertain
        ? "Submission unconfirmed. Do not send again. Scan for inclusion before taking further action."
        : data.pending || data.reserved !== "0"
          ? "Inputs are reserved. Scan again after inclusion."
          : !data.canSubmit
            ? "This RPC is read-only. Select a public-submit node to send."
            : data.height === 0 || Date.now() - data.timestampMs > 3600000
              ? "The node is at genesis or more than an hour behind. Sending is disabled."
              : data.available === "0"
                ? "No available ordinary HGN at this block."
                : "";
    $("send").disabled = Boolean(reason);
    if (reason) feedback(reason, Boolean(data.uncertain));
  }
  function disable(active) {
    for (const el of $("payments").querySelectorAll("input,textarea,button")) el.disabled = active;
  }
  function close() {
    operation?.controller.abort();
    finishPayment();
    operation = balance = lastKnown = loadError = selectedURL = undefined;
    bar.hidden = true;
    bar.removeAttribute("title");
    delete bar.dataset.state;
    delete bar.dataset.notes;
    text("balance-amount", "");
    $("wallet-picker").disabled = $("settings").disabled = false;
    hide();
  }
  function hide() {
    contacts.reset();
    payError();
    payment = screen = undefined;
    bar.disabled = false;
    disable(false);
    $("payments").hidden = true;
    $("setup").open = false;
    for (const id of ["scan-form", "compose", "review"]) $(id).reset();
    for (const id of [
      "available",
      "at-block",
      "immature",
      "reserved",
      "attempts",
      "sent",
      "pay-amount",
      "pay-fee",
      "total",
    ])
      text(id, "");
    $("pay-to").value = "";
  }
  function scan() {
    $("compact-reset").checked = false;
    text("wallet-url", selectedURL);
    change("scan-form");
    let saved;
    try {
      saved = localStorage.getItem(autoKey());
    } catch {
      saved = balance?.url;
    }
    $("compact-options").hidden = !saved || saved !== selectedURL;
  }

  $("again").onclick = scan;
  $("account").onclick = bar.onclick = () => {
    if (balance) return showBalance(balance);
    scan();
    if (operation?.autoURL) {
      // Follow the existing scan instead of sending a second request.
      disable(true);
      $("back").disabled = false;
      feedback("Checking your balance…");
    } else if (loadError) feedback(loadError, true);
  };
  $("back").onclick = () => {
    if (screen === "review") {
      $("pay-password").value = "";
      payment = undefined;
      change("compose");
    } else if (screen === "compose") showBalance(balance);
    else {
      hide();
      receive();
    }
  };
  $("send").onclick = () => {
    if (!balance || $("send").disabled) return;
    $("compose").reset();
    contacts.reset();
    change("compose");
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
      text("review-contact", contacts.nameFor(recipient));
      $("pay-to").value = recipient;
      text("pay-amount", hgn(amount) + " " + currency);
      text("pay-fee", hgn(fee) + " " + currency);
      text("total", hgn(amount + fee) + " " + currency);
      change("review");
    } catch (error) {
      feedback(error.message, true);
      field.focus();
    }
  };
  async function run(autoURL) {
    if (operation) return;
    const automatic = autoURL !== undefined;
    if (!automatic) feedback();
    const sending = !automatic && screen === "review";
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
    const current = (operation = { controller: new AbortController(), autoURL });
    const { signal } = current.controller;
    const scanning = !automatic && !sending;
    if (!automatic) $("wallet-picker").disabled = $("settings").disabled = true;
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
        signal.throwIfAborted();
        if (code === 2) throw new PassphraseError("Incorrect passphrase. Check it and try again.");
        if (code === 4) throw new PassphraseError("Use a valid single-line passphrase.");
        if (code) throw new PassphraseError("Could not check the passphrase. Try again.");
      }
      const { url, permission } = endpoint(autoURL ?? (sending ? payment.url : selectedURL));
      const permissions = { origins: [permission] };
      if (automatic) {
        signal.throwIfAborted();
        if (!(await chrome.permissions.contains(permissions)))
          throw Error("Allow Chromium access to this server by selecting Scan balance.");
      } else {
        disable(true);
        if (!(await chrome.permissions.request(permissions)))
          throw Error("Allow access to the selected wallet RPC to continue.");
      }
      signal.throwIfAborted();
      const result = await navigator.locks.request("sync", { ifAvailable: true }, async (lock) => {
        signal.throwIfAborted();
        if (!lock) throw Error("A wallet operation is already running in another tab.");
        if (sending) window.addEventListener("beforeunload", confirmLeave);
        return transact({
          network,
          url,
          walletId: record.id,
          backup: record.backup,
          fresh: !sending && !automatic && $("compact-reset").checked,
          address: active.address,
          scanner: sending ? undefined : active.worker,
          password,
          payment: sending ? payment : null,
          progress: sending || automatic ? undefined : feedback,
          stage: journey.stage,
          signal,
        });
      });
      signal.throwIfAborted();
      finishPayment();
      try {
        localStorage.setItem(autoKey(), url);
      } catch {
        // Remembering an endpoint is optional. A submission is still valid.
      }
      payment = undefined;
      $("compose").reset();
      $("pay-to").value = "";
      disable(false);
      balance = result;
      lastKnown = undefined;
      display("ready");
      if (!automatic || screen === "scan-form") showBalance(result);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof PassphraseError) {
        payError(error.message);
        focus = $("pay-password");
        return;
      }
      finishPayment();
      if (sending) {
        payment = undefined;
        scan();
      }
      // A failed refresh keeps showing the last scanned balance, marked as such.
      // After a failed payment the earlier balance may be wrong, so none is shown.
      lastKnown = sending ? undefined : (balance ?? lastKnown);
      balance = undefined;
      display("error");
      loadError = error.message || "Unable to complete wallet operation. Scan before retrying.";
      if (lastKnown)
        loadError +=
          " Last known balance: " +
          hgn(lastKnown.available) +
          " " +
          currency +
          " at block " +
          lastKnown.height +
          ".";
      if (!automatic || screen === "scan-form") feedback(loadError, true);
      if (!automatic && screen === "scan-form") focus = $("scan");
    } finally {
      password?.fill(0);
      if (scanning) window.removeEventListener("beforeunload", confirmLeave);
      if (operation === current) {
        operation = undefined;
        if (screen !== "inventory") disable(false);
        if (!automatic) {
          $("wallet-picker").disabled = $("settings").disabled = false;
          resetTimer();
        }
      }
      focus?.focus();
    }
  }
  $("scan-form").onsubmit = $("review").onsubmit = (event) => {
    event.preventDefault();
    return run();
  };
  return { open, close, settings, running: () => Boolean(operation && !operation.autoURL) };
}
