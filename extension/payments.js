import { initContacts, validAddress } from "./contacts.js";
import { defaultRPC } from "./background-rpc.js";
import { transact } from "./wallet-session.js";
import { endpoint } from "./rpc.js";
import { setupJourney } from "./journey.js";

const $ = (id) => document.getElementById(id);
const text = (id, value) => {
  $(id).textContent = value;
};
const unit = 100000000n;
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

export function initPayments({ wallet, session, feedback, resetTimer, receive, network }) {
  function autoKey() {
    return "local-scan:" + network + ":" + wallet().id + ":compact";
  }

  function rpcKey() {
    return "compactRPC:" + network + ":" + wallet().id;
  }
  const contacts = initContacts(network);
  const rpc = defaultRPC(network);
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
  let operation, balance, payment, screen, loadError;
  const bar = $("wallet-balance");
  function display(state) {
    bar.hidden = false;
    bar.dataset.state = state;
    text("balance-caption", state === "idle" ? "Wallet balance" : "Estimated available");
    if (state === "ready") {
      text("balance-amount", hgn(balance.available) + " " + currency);
      bar.title = "View balance at block " + balance.height;
    } else {
      const labels = { idle: "Scan balance", loading: "Checking…", error: "Unavailable" };
      text("balance-amount", labels[state]);
      bar.title = state === "error" ? "Review scan settings" : "Balance & send";
    }
  }
  function preferredServer() {
    const saved = localStorage.getItem(rpcKey());
    if (network === "testnet" && saved === "https://static.77.36.222.5.clients.your-server.de/")
      return rpc;
    return saved || rpc;
  }
  // Only wallet activation can automatically refresh a saved scan.
  function open() {
    display("idle");
    try {
      const url = preferredServer();
      if (localStorage.getItem(autoKey()) === url) void run(url);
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
  function change(next) {
    screen = next;
    bar.disabled = true;
    feedback();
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
        data.notes +
        " available notes" +
        " · full history" +
        (data.behind ? " · " + data.behind + " new blocks since scan" : ""),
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
    operation = balance = loadError = undefined;
    bar.hidden = true;
    bar.removeAttribute("title");
    delete bar.dataset.state;
    text("balance-amount", "");
    $("wallet-picker").disabled = $("settings").disabled = false;
    hide();
  }
  function hide() {
    contacts.reset();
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
  function editServer() {
    feedback();
    // Offer a rebuild only after a successful scan on this RPC.
    let saved;
    try {
      saved = localStorage.getItem(autoKey());
    } catch {
      saved = balance?.url;
    }
    const value = $("wallet-url").value.trim();
    $("compact-options").hidden = !saved || (saved !== value && saved !== value + "/");
    if ($("compact-options").hidden) $("compact-reset").checked = false;
  }
  $("wallet-url").oninput = editServer;
  function scan() {
    $("compact-reset").checked = false;
    $("wallet-url").value = balance?.url || operation?.autoURL || preferredServer();
    change("scan-form");
    editServer();
  }

  $("wallet-public").onclick = () => {
    $("wallet-url").value = rpc;
    editServer();
  };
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
    try {
      const recipient = $("destination").value.trim();
      if (!validAddress(recipient))
        throw Error("Select a contact or enter a valid 2,672-character lowercase shca1 address.");
      const amount = atoms($("amount").value);
      const fee = atoms($("fee").value);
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
      if (!input.value.isWellFormed()) return feedback("Invalid text in passphrase.", true);
      password = new TextEncoder().encode(input.value);
      input.value = "";
    }
    const current = (operation = { controller: new AbortController(), autoURL });
    const { signal } = current.controller;
    if (!automatic) $("wallet-picker").disabled = $("settings").disabled = true;
    loadError = undefined;
    if (!sending) display("loading");
    try {
      if (password?.length > 1024) throw Error("Passphrase exceeds 1,024 bytes.");
      const { url, permission } = endpoint(
        autoURL ?? (sending ? payment.url : $("wallet-url").value.trim()),
      );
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
        if (!automatic) localStorage.setItem(rpcKey(), url);
        localStorage.setItem(autoKey(), url);
      } catch {
        // Remembering an endpoint is optional. A submission is still valid.
      }
      payment = undefined;
      $("compose").reset();
      $("pay-to").value = "";
      disable(false);
      balance = result;
      display("ready");
      if (!automatic || screen === "scan-form") showBalance(result);
    } catch (error) {
      if (signal.aborted) return;
      finishPayment();
      if (sending) {
        payment = undefined;
        scan();
      }
      balance = undefined;
      display("error");
      loadError = error.message || "Unable to complete wallet operation. Scan before retrying.";
      if (!automatic || screen === "scan-form") feedback(loadError, true);
    } finally {
      password?.fill(0);
      if (operation === current) {
        operation = undefined;
        if (screen !== "inventory") disable(false);
        if (!automatic) {
          $("wallet-picker").disabled = $("settings").disabled = false;
          resetTimer();
        }
      }
    }
  }
  $("scan-form").onsubmit = $("review").onsubmit = (event) => {
    event.preventDefault();
    return run();
  };
  return { open, close, running: () => Boolean(operation && !operation.autoURL) };
}
