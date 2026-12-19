import { thinDestination } from "./thin.js";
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

export function initPayments({ wallet, feedback, resetTimer, receive, network }) {
  // Preserve the original wallet’s choice without sharing it with new wallets.
  function rpcKey() {
    const base = network === "testnet" ? "testnetRPC" : "thinRPC";
    const id = wallet().walletId;
    return id === 1 ? base : base + ":" + id;
  }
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
  let controller, balance, payment, screen;
  const screens = {
    "scan-form": ["Scan balance", "Find ordinary HGN at your primary address."],
    inventory: ["Wallet balance", ""],
    compose: ["Send " + currency, ""],
    review: [network === "testnet" ? "Review test payment" : "Review payment", ""],
  };
  function change(next) {
    screen = next;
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
    balance = data;
    change("inventory");
    text("balance-label", "Estimated " + currency);
    text("lead", "Reported by " + new URL(data.url).host + ". The server can omit notes and spends.");
    text("available", hgn(data.available));
    text(
      "at-block",
      "Block " +
        data.height +
        " · " +
        data.notes +
        " available notes" +
        (data.fromHeight ? " · from block " + data.fromHeight : " · full history") +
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
      ? "An earlier wallet payment is unresolved. Check its status before sending again."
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
    controller?.abort();
    finishPayment();
    controller = balance = payment = screen = undefined;
    disable(false);
    $("payments").hidden = true;
    approved = undefined;
    text("thin-server", "");
    text("thin-pay-server", "");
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
  let approved;
  function disclosure() {
    approved = undefined;
    $("thin-consent").checked = false;
    try {
      text("thin-server", thinDestination($("wallet-url").value.trim()));
    } catch {
      text("thin-server", "Enter the root URL of your trusted RPC.");
    }
  }
  $("wallet-url").oninput = disclosure;
  $("thin-from").oninput = disclosure;
  $("thin-consent").onchange = () => {
    approved = $("thin-consent").checked ? $("thin-server").textContent : undefined;
  };
  function scan() {
    $("thin-from").value = String(balance?.fromHeight ?? wallet().birthday?.height ?? 0);
    $("wallet-url").value = balance?.url || localStorage.getItem(rpcKey()) || rpc;
    disclosure();
    change("scan-form");
  }
  $("wallet-public").onclick = () => {
    $("wallet-url").value = rpc;
    disclosure();
  };
  $("account").onclick = $("again").onclick = scan;
  $("back").onclick = () => {
    if (screen === "review") {
      $("pay-password").value = "";
      payment = undefined;
      change("compose");
    } else if (screen === "compose") showBalance(balance);
    else receive();
  };
  $("send").onclick = () => {
    if (!balance || $("send").disabled) return;
    $("compose").reset();
    change("compose");
  };
  $("compose").onsubmit = (event) => {
    event.preventDefault();
    try {
      const recipient = $("destination").value.trim();
      if (!/^shca1[023456789acdefghjklmnpqrstuvwxyz]{2667}$/.test(recipient))
        throw Error("Enter a full 2,672-character lowercase shca1 address.");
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
      $("pay-to").value = recipient;
      text("pay-amount", hgn(amount) + " " + currency);
      text("pay-fee", hgn(fee) + " " + currency);
      text("total", hgn(amount + fee) + " " + currency);
      $("thin-pay-consent").checked = false;
      text("thin-pay-server", thinDestination(payment.url));
      change("review");
    } catch (error) {
      feedback(error.message, true);
    }
  };
  async function run(event) {
    event.preventDefault();
    if (controller) return;
    feedback();
    const sending = screen === "review";
    const input = $(sending ? "pay-password" : "scan-password");
    if (!input.value.isWellFormed()) return feedback("Invalid text in passphrase.", true);
    const password = new TextEncoder().encode(input.value);
    input.value = "";
    const current = (controller = new AbortController());
    const { signal } = current;
    $("wallet-picker").disabled = $("settings").disabled = true;
    try {
      if (password.length > 1024) throw Error("Passphrase exceeds 1,024 bytes.");
      const { url, permission } = endpoint(sending ? payment.url : $("wallet-url").value.trim());
      const consent = sending ? $("thin-pay-server").textContent : approved;
      if (!$("thin-" + (sending ? "pay-" : "") + "consent").checked || consent !== thinDestination(url))
        throw Error("Confirm the exact scan server before sharing a decryption key.");
      $("thin-pay-consent").checked = false;
      disclosure();
      disable(true);
      if (!(await chrome.permissions.request({ origins: [permission] })))
        throw Error("Allow access to the selected wallet RPC to continue.");
      signal.throwIfAborted();
      const result = await navigator.locks.request("sync", { ifAvailable: true }, async (lock) => {
        signal.throwIfAborted();
        if (!lock) throw Error("A wallet operation is already running in another tab.");
        if (sending) window.addEventListener("beforeunload", confirmLeave);
        return transact({
          network,
          url,
          consent,
          ...wallet(),
          fromHeight: sending ? balance.fromHeight : Number($("thin-from").value),
          password,
          payment: sending ? payment : null,
          progress: sending ? undefined : feedback,
          stage: journey.stage,
          signal,
        });
      });
      signal.throwIfAborted();
      finishPayment();
      try {
        localStorage.setItem(rpcKey(), url);
      } catch {
        // Remembering an endpoint is optional. A submission is still valid.
      }
      payment = undefined;
      $("compose").reset();
      $("pay-to").value = "";
      disable(false);
      showBalance(result);
    } catch (error) {
      if (signal.aborted) return;
      finishPayment();
      if (sending) {
        payment = undefined;
        scan();
      }
      feedback(error.message || "Unable to complete wallet operation. Scan before retrying.", true);
    } finally {
      $("wallet-picker").disabled = $("settings").disabled = false;
      password.fill(0);
      if (controller === current) {
        controller = undefined;
        if (screen !== "inventory") disable(false);
        resetTimer();
      }
    }
  }
  $("scan-form").onsubmit = $("review").onsubmit = run;
  return { close, running: () => Boolean(controller) };
}
