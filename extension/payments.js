import { thinDestination } from "./thin.js";
import { PUBLIC_RPC } from "./background-rpc.js";
import { transact } from "./wallet-session.js";
import { endpoint } from "./rpc.js";
import { EXPLORER, explorerURL } from "./explorer.js";
import { loadWallet, workingCopy } from "./wallet-store.js";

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

export function initPayments({ wallet, feedback, resetTimer, receive, download }) {
  let controller, balance, payment, screen;
  const screens = {
    "scan-form": [
      "Scan balance",
      "Enhanced and Standard scan locally. Thin shares a decryption key with your chosen server.",
    ],
    inventory: [
      "Wallet balance",
      "Ordinary HGN at the scanned block. This wallet does not validate full consensus.",
    ],
    compose: ["Send HGN", ""],
    review: ["Review payment", ""],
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
        ? hgn(balance.available) + " HGN available"
        : next === "review"
          ? "Submit to " + payment.url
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
    const standard = data.mode === "standard";
    const thin = data.mode === "thin";
    text(
      "balance-label",
      thin ? "Estimated HGN · Thin" : standard ? "Estimated HGN · Standard" : "Available HGN · Enhanced",
    );
    if (standard)
      text(
        "lead",
        "View only. Full nodes check PrivateSpend proofs. Switch to Enhanced to verify them locally before sending.",
      );
    if (thin)
      text(
        "lead",
        "Server-reported history from " +
          new URL(data.url).host +
          ". The server can omit notes and spends. Primary address only.",
      );
    $("verify-balance").hidden = !standard && !thin;
    $("send").hidden = standard;
    $("save-journal").hidden = standard || thin;
    text("available", hgn(data.available));
    text(
      "at-block",
      "Block " +
        data.height +
        " · " +
        data.notes +
        " available notes" +
        (thin ? (data.fromHeight ? " · from block " + data.fromHeight : " · full history") : "") +
        (data.checkpoint ? " · STARK checkpoint " + data.checkpoint : "") +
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
      ? "A payment in another mode is unresolved. Check its status before sending again."
      : data.uncertain
        ? "Submission unconfirmed. Do not send again. Scan for inclusion before taking further action."
        : data.pending || data.reserved !== "0"
          ? "Inputs are reserved. Scan again after inclusion."
          : standard
            ? ""
            : !data.canSubmit
              ? "This RPC is read-only. Select a public-submit node to send."
              : data.height === 0 || Date.now() - data.timestampMs > 3600000
                ? "The node is at genesis or more than an hour behind. Sending is disabled."
                : data.available === "0"
                  ? "No available ordinary HGN at this block."
                  : "";
    $("send").disabled = standard || Boolean(reason);
    if (reason) feedback(reason, Boolean(data.uncertain));
  }
  function disable(active) {
    for (const el of $("payments").querySelectorAll("input,textarea,button")) el.disabled = active;
    $("overview").disabled = active;
  }
  function close() {
    controller?.abort();
    controller = balance = payment = screen = undefined;
    disable(false);
    $("payments").hidden = true;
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
    const thin = $("thin").checked;
    $("thin-warning").hidden = !thin;
    if (!thin) $("thin-from").value = "0";
    $("thin-consent").required = thin;
    $("connection").hidden = thin;
    if (thin) {
      try {
        text("thin-server", thinDestination($("wallet-url").value.trim()));
      } catch {
        text("thin-server", "Enter the root URL of your trusted RPC.");
      }
    }
  }
  function selectServer() {
    $("thin-from").value = String(
      balance?.mode === "thin" ? balance.fromHeight : (wallet().birthday?.height ?? 0),
    );
    $("wallet-url").value = $("thin").checked
      ? localStorage.getItem("thinRPC") || ""
      : localStorage.getItem("scanRPC") || localStorage.getItem("walletRPC") || PUBLIC_RPC;
    disclosure();
  }
  $("scan-modes").onchange = () => {
    if ($("thin").checked || !$("thin-warning").hidden) selectServer();
    else disclosure();
  };
  $("wallet-url").oninput = disclosure;
  $("thin-from").oninput = disclosure;
  $("thin-consent").onchange = () => {
    approved = $("thin-consent").checked ? $("thin-server").textContent : undefined;
  };
  async function scan() {
    const saved = localStorage.getItem("walletRPC");
    selectServer();
    $("journal").value = "";
    $("settled").checked = false;
    $("previous").hidden = true;
    change("scan-form");
    $("scan").disabled = true;
    try {
      const record = await loadWallet();
      if (screen !== "scan-form") return;
      $("previous").hidden = Boolean(record?.revision);
      $("previous").open = Boolean(saved) && !record?.revision;
      $("legacy").hidden = !saved;
      $("scan").disabled = false;
    } catch {
      feedback("Unable to read the encrypted working copy.", true);
    }
  }
  $("save-journal").onclick = async () => {
    if (balance?.mode !== "enhanced") return;
    try {
      const { bytes } = await workingCopy(wallet().backup);
      if (screen === "inventory") download(bytes, "application/octet-stream", "hegemon-working.db");
    } catch {
      if (screen === "inventory") feedback("Unable to read the encrypted working copy.", true);
    }
  };
  $("wallet-public").onclick = () => {
    $("wallet-url").value = PUBLIC_RPC;
    disclosure();
  };
  $("account").onclick = $("again").onclick = scan;
  $("verify-balance").onclick = () => {
    $("enhanced").checked = true;
    scan();
  };
  $("back").onclick = () => {
    if (screen === "review") {
      $("pay-password").value = "";
      payment = undefined;
      change("compose");
    } else if (screen === "compose") showBalance(balance);
    else receive();
  };
  $("send").onclick = () => {
    if (!["enhanced", "thin"].includes(balance?.mode) || $("send").disabled) return;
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
      text("pay-amount", hgn(amount) + " HGN");
      text("pay-fee", hgn(fee) + " HGN");
      text("total", hgn(amount + fee) + " HGN");
      const thin = balance.mode === "thin";
      $("thin-review").hidden = !thin;
      $("thin-pay-consent").required = thin;
      $("thin-pay-consent").checked = false;
      text("thin-pay-server", thin ? thinDestination(payment.url) : "");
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
    const mode = sending ? balance.mode : $("scan-form").elements.mode.value;
    const journal = sending || $("previous").hidden ? null : $("journal").files[0];
    if (mode !== "enhanced" && journal)
      return feedback("Select Enhanced to import a working copy.", true);
    if (!sending && !$("previous").hidden && !$("legacy").hidden && !journal && !$("settled").checked) {
      $("previous").open = true;
      return feedback(
        "Import your previous working copy or confirm that no payments are pending.",
        true,
      );
    }
    const input = $(sending ? "pay-password" : "scan-password");
    if (!input.value.isWellFormed()) return feedback("Invalid text in passphrase.", true);
    const password = new TextEncoder().encode(input.value);
    input.value = "";
    const current = (controller = new AbortController());
    const { signal } = current;
    try {
      if (password.length > 1024) throw Error("Passphrase exceeds 1,024 bytes.");
      const { url, permission } = endpoint(sending ? payment.url : $("wallet-url").value.trim());
      let consent;
      if (mode === "thin") {
        consent = sending ? $("thin-pay-server").textContent : approved;
        if (
          !$("thin-" + (sending ? "pay-" : "") + "consent").checked ||
          consent !== thinDestination(url)
        )
          throw Error("Confirm the exact scan server before sharing a decryption key.");
        $("thin-pay-consent").checked = false;
        disclosure();
      }
      if (explorerURL(url) === EXPLORER)
        throw Error("The explorer does not serve encrypted wallet data. Use a wallet RPC.");
      disable(true);
      if (!(await chrome.permissions.request({ origins: [permission] })))
        throw Error("Allow access to the selected wallet RPC to continue.");
      signal.throwIfAborted();
      const result = await navigator.locks.request("sync", { ifAvailable: true }, async (lock) => {
        signal.throwIfAborted();
        if (!lock) throw Error("A sync or wallet operation is already running in another tab.");
        return transact({
          url,
          mode,
          consent,
          ...wallet(),
          fromHeight:
            mode === "thin" ? (sending ? balance.fromHeight : Number($("thin-from").value)) : 0,
          password,
          journal,
          payment: sending ? payment : null,
          progress: (msg) => feedback(msg),
          signal,
        });
      });
      signal.throwIfAborted();
      localStorage.setItem(mode === "thin" ? "thinRPC" : "scanRPC", url);
      if (mode === "enhanced") localStorage.setItem("walletRPC", url);
      $("journal").value = "";
      payment = undefined;
      $("compose").reset();
      $("pay-to").value = "";
      disable(false);
      showBalance(result);
    } catch (error) {
      if (signal.aborted) return;
      if (sending) {
        payment = undefined;
        await scan();
      }
      feedback(error.message || "Unable to complete wallet operation. Scan before retrying.", true);
    } finally {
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
