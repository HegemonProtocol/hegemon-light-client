import { initContacts, validAddress } from "./contacts.js";
import { scannerPin, thinDestination } from "./thin.js";
import { defaultRPC } from "./background-rpc.js";
import { transact } from "./wallet-session.js";
import { endpoint } from "./rpc.js";
import { setupJourney } from "./journey.js";
import { scannerApprovals, workingCopy, loadWallet, scanMode } from "./wallet-store.js";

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

export function initPayments({
  wallet,
  session,
  feedback,
  resetTimer,
  receive,
  network,
  download,
  initialMode,
}) {
  let mode = initialMode;
  function setMode(value) {
    mode = value;
    const thin = mode === "thin";
    const label = mode[0].toUpperCase() + mode.slice(1);
    for (const button of document.querySelectorAll(".mode-link"))
      button.textContent = label + " mode · Change";
    text("account-label", mode === "standard" ? "View balance" : "Balance & send");
    $("settings").title = "Settings · " + label + " scanning";
    text("rpc-label", thin ? "Scan server" : "Wallet RPC");
    $("wallet-url").placeholder = thin ? "Pinned scanner URL" : "HTTPS or loopback RPC URL";
    $("thin-fields").hidden = $("thin-review").hidden = $("thin-storage").hidden = !thin;
    $("thin-from").required = thin;
    $("thin-consent").required = false;
    $("local-info").hidden = thin;
    $("compact-options").hidden = true;
    text(
      "local-info",
      mode === "compact"
        ? "Your device downloads public history and finds your notes locally. Your keys stay here. The RPC sees your IP and requested block ranges. It can omit payments or spends and show the wrong balance."
        : "Your decryption key stays here. The RPC sees your IP and the public blocks you request. The first scan can take a while." +
            (network === "testnet" ? " Testnet relies on its node for the canonical chain." : ""),
    );
  }
  setMode(mode);
  function legacyServer() {
    return network === "mainnet" && wallet().id === 1 && localStorage.getItem("walletRPC");
  }
  function autoKey() {
    return "local-scan:" + network + ":" + wallet().id + ":" + mode;
  }

  // Preserve the original wallet’s choice without sharing it with new wallets.
  function rpcKey() {
    if (mode === "compact") return "compactRPC:" + network + ":" + wallet().id;
    const base =
      mode === "thin"
        ? network === "testnet"
          ? "testnetRPC"
          : "thinRPC"
        : network === "testnet"
          ? "testnetScanRPC"
          : "scanRPC";
    const id = wallet().id;
    return id === 1 ? base : base + ":" + id;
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
    return (
      localStorage.getItem(rpcKey()) ||
      (["standard", "enhanced"].includes(mode) && legacyServer()) ||
      rpc
    );
  }
  // Only wallet activation can automatically refresh a saved scan.
  function open({ autoScan = true } = {}) {
    display("idle");
    if (!autoScan) return;
    try {
      const url = preferredServer();
      if (mode === "thin" ? approved(thinDestination(url)) : localStorage.getItem(autoKey()) === url)
        void run(url);
    } catch {
      // A malformed or inaccessible preference never authorizes a fallback.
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
    $("choose-scanning").hidden = next !== "scan-form" && !(next === "inventory" && mode !== "standard");
    $("setup").hidden = next !== "scan-form";
    $("title").focus({ preventScroll: true });
  }
  function showBalance(data) {
    change("inventory");
    const standard = data.mode === "standard";
    const thin = data.mode === "thin";
    $("verify-balance").hidden = !standard;
    $("send").hidden = standard;
    $("save-journal").hidden = data.mode !== "enhanced";
    text(
      "balance-label",
      thin
        ? "Estimated " + currency
        : data.mode === "compact"
          ? "Estimated " + currency + " · Compact"
          : standard
            ? "Estimated " + currency + " · Standard"
            : "Available " + currency + " · Enhanced",
    );
    if (data.mode === "compact")
      text(
        "lead",
        "Scanned on this device. " +
          new URL(data.url).host +
          " can omit notes or spends and misreport your balance.",
      );
    else if (!thin)
      text(
        "lead",
        (standard
          ? "Local scan · View only. Switch modes to send."
          : "Local scan · Private transaction proofs verified.") +
          (network === "testnet" ? " Testnet follows the selected node." : ""),
      );
    else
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
    checkedServer = undefined;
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
  // Form consent is provisional until Scan balance. A saved RPC alone is
  // never permission to use the key. The durable grant belongs to the file.
  let checkedServer;
  const changes = new BroadcastChannel("scanner-approvals-" + network);
  function approved(destination) {
    return Boolean(destination && wallet().scanners?.includes(destination));
  }
  function disclosure() {
    checkedServer = undefined;
    $("thin-consent").checked = false;
    if (mode === "compact") {
      // Only offer a forced rebuild after a successful scan on this RPC.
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
    if (mode !== "thin") return;
    let destination;
    try {
      destination = thinDestination($("wallet-url").value.trim());
    } catch {
      // Leave invalid input unapproved.
    }
    text("thin-server", destination || "Enter the root URL of your trusted RPC.");
    const known = approved(destination);
    $("thin-consent").required = !known;
    $("scan-permission").hidden = $("scan-disclosure").hidden = known;
    $("scan-approved").hidden = !known;
  }
  async function refresh(record, change) {
    record.scanners = await scannerApprovals(network, record, change);
    if (change) changes.postMessage(record.id);
    if (wallet() === record && screen === "scan-form") disclosure();
  }
  changes.onmessage = async ({ data }) => {
    const record = wallet();
    if (record?.id !== data) return;
    try {
      await refresh(record);
    } catch {
      record.scanners = [];
      if (screen === "scan-form") disclosure();
    }
  };
  $("forget-scanner").onclick = async () => {
    const record = wallet();
    try {
      const destination = thinDestination($("wallet-url").value.trim());
      $("forget-scanner").disabled = $("scan").disabled = true;
      await refresh(record, { destination, allow: false });
      if (wallet() === record && screen === "scan-form") {
        if (balance && thinDestination(balance.url) === destination) {
          balance = undefined;
          display("idle");
        }
        feedback("Approval removed. The server may still have a copy of your decryption key.");
      }
    } catch {
      if (wallet() === record && screen === "scan-form")
        feedback("Could not remove approval. Try again.", true);
    } finally {
      if (!operation) $("forget-scanner").disabled = $("scan").disabled = false;
    }
  };
  function editServer() {
    feedback();
    disclosure();
  }
  $("wallet-url").oninput = editServer;
  $("thin-consent").onchange = () => {
    checkedServer = $("thin-consent").checked ? $("thin-server").textContent : undefined;
  };
  async function scan() {
    $("journal").value = "";
    $("compact-reset").checked = false;
    $("settled").checked = false;
    $("previous").hidden = true;
    $("thin-from").value = String(balance?.fromHeight ?? wallet().birthday?.height ?? 0);
    $("wallet-url").value = balance?.url || operation?.autoURL || preferredServer();
    disclosure();
    change("scan-form");
    if (mode !== "enhanced") return;
    const current = wallet();
    $("scan").disabled = true;
    try {
      const { revision } = await loadWallet(network, current.id);
      if (wallet() !== current || screen !== "scan-form" || mode !== "enhanced") return;
      $("previous").hidden = Boolean(revision);
      const previous = Boolean(legacyServer() || localStorage.getItem(autoKey()));
      $("previous").open = previous && !revision;
      $("legacy").hidden = !previous;
      if (!operation) $("scan").disabled = false;
    } catch {
      if (wallet() === current && screen === "scan-form")
        feedback("Could not check your payment history.", true);
    }
  }
  $("save-journal").onclick = async () => {
    if (balance?.mode !== "enhanced") return;
    try {
      const { bytes } = await workingCopy(wallet().backup, undefined, undefined, network, wallet().id);
      if (screen === "inventory")
        download(
          bytes,
          "application/octet-stream",
          "hegemon-" + network + "-" + wallet().id + "-working.db",
        );
    } catch {
      if (screen === "inventory") feedback("Unable to read the encrypted working copy.", true);
    }
  };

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
    if (!balance || mode === "standard" || $("send").disabled) return;
    $("compose").reset();
    contacts.reset();
    change("compose");
  };
  $("compose").onsubmit = (event) => {
    event.preventDefault();
    if (!balance || mode === "standard") return;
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
      if (mode === "thin") text("thin-pay-server", thinDestination(payment.url));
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
    const thin = mode === "thin";
    const journal =
      mode !== "enhanced" || automatic || sending || $("previous").hidden ? null : $("journal").files[0];
    if (
      mode === "enhanced" &&
      !automatic &&
      !sending &&
      !$("previous").hidden &&
      !$("legacy").hidden &&
      !journal &&
      !$("settled").checked
    ) {
      $("previous").open = true;
      return feedback(
        "Import your previous working copy or confirm that no payments are pending.",
        true,
      );
    }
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
      const consent = thin ? thinDestination(url) : undefined;
      if (thin) scannerPin(network, consent);
      const grant =
        thin && !automatic && !sending && $("thin-consent").checked && checkedServer === consent;
      const fromHeight = !thin
        ? 0
        : automatic
          ? (record.birthday?.height ?? 0)
          : sending
            ? balance.fromHeight
            : Number($("thin-from").value);
      const permissions = { origins: [permission] };
      if (automatic) {
        // No permission prompts, new grants or alternate servers on sign-in.
        // Recheck even if another tab missed the broadcast while suspended.
        if (thin) await refresh(record);
        if (mode === "enhanced" && !(await loadWallet(network, record.id)).revision)
          throw Error("Check your previous working copy before scanning.");
        signal.throwIfAborted();
        if (thin && !approved(consent)) {
          if (screen === "scan-form") feedback();
          return display("idle");
        }
        if (!(await chrome.permissions.contains(permissions)))
          throw Error("Allow Chromium access to this server by selecting Scan balance.");
      } else {
        const displayed = $(sending ? "thin-pay-server" : "thin-server").textContent;
        if (thin && (consent !== displayed || (!grant && !approved(consent))))
          throw Error("Confirm the exact scan server before sharing a decryption key.");
        disable(true);
        if (!(await chrome.permissions.request(permissions)))
          throw Error("Allow access to the selected wallet RPC to continue.");
      }
      signal.throwIfAborted();
      const result = await navigator.locks.request("sync", { ifAvailable: true }, async (lock) => {
        signal.throwIfAborted();
        if (!lock) throw Error("A wallet operation is already running in another tab.");
        if ((await scanMode(network)) !== mode)
          throw Error("Scanning settings changed. Open Settings and try again.");
        signal.throwIfAborted();
        if (sending) window.addEventListener("beforeunload", confirmLeave);
        return transact({
          mode,
          journal,
          network,
          url,
          consent,
          async authorize(destination) {
            await refresh(record, grant ? { destination, allow: true } : undefined);
            if (!record.scanners.includes(destination))
              throw Error("Scanner approval was removed. Approve the server to scan again.");
          },
          walletId: record.id,
          backup: record.backup,
          birthday: record.birthday,
          fresh: mode === "compact" && !sending && !automatic && $("compact-reset").checked,
          address: active.address,
          scanner: sending ? undefined : active.worker,
          fromHeight,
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
        if (!thin) localStorage.setItem(autoKey(), url);
      } catch {
        // Remembering an endpoint is optional. A submission is still valid.
      }
      payment = undefined;
      $("journal").value = "";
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
  return { open, close, scan, setMode, running: () => Boolean(operation && !operation.autoURL) };
}
