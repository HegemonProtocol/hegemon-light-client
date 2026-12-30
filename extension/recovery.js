// The dialog only requests a scan or confirms one full transaction ID.
// The wallet engine decides eligibility again on the confirmation scan.
export function initRecovery(check) {
  const el = (id) => document.getElementById(id);
  const dialog = el("pending-dialog");
  const action = el("pending-action");
  const refresh = el("pending-refresh");
  const dismiss = el("pending-dismiss");
  const art = el("pending-art");
  const detail = el("pending-detail");
  const status = el("pending-status");
  let reviewed;

  function render(state, title, message, label = "") {
    reviewed = undefined;
    dialog.dataset.state = state;
    el("pending-title").textContent = title;
    detail.textContent = message;
    status.textContent = label;
    status.hidden = !label;
    const waiting = state === "waiting" || state === "blocked";
    const ready = state === "expired";
    const dangerous = state === "unknown";
    art.hidden = !waiting && !ready && !dangerous;
    if (!art.hidden) art.src = ready ? "expired-hourglass.svg" : "pending-skull.svg";
    action.hidden = art.hidden;
    action.disabled = !ready && !dangerous;
    action.textContent = ready ? "Release pending inputs" : "Dangerously release pending inputs";
    refresh.hidden = !waiting && state !== "error";
    dismiss.disabled = state === "committing";
    dismiss.textContent = ready || dangerous ? "Cancel" : "Close";
    dialog.scrollTop = 0;
  }

  el("release-pending").onclick = () => {
    el("networks").close();
    dialog.showModal();
    check(null);
  };
  refresh.onclick = () => check(null);
  action.onclick = () => {
    if (reviewed && !action.disabled) check(reviewed);
  };
  dismiss.onclick = () => dialog.close();
  dialog.oncancel = (event) => {
    if (dismiss.disabled) event.preventDefault();
  };

  return {
    close() {
      dialog.close();
      reviewed = undefined;
      for (const id of ["pending-title", "pending-detail", "pending-status", "pending-source"])
        el(id).textContent = "";
    },
    start(record, url, confirming) {
      el("pending-source").textContent = record.name + " · " + new URL(url).host;
      render(
        confirming ? "committing" : "loading",
        "Checking your payment…",
        "Scanning the latest blocks with your selected node.",
      );
    },
    error(message) {
      render("error", "Couldn’t confirm payment status", message);
    },
    finish(data, currency) {
      const block = "Block " + data.height.toLocaleString("en-US");
      if (data.reclaimed) {
        render(
          "done",
          "Inputs released",
          data.dangerous
            ? "The hold is gone. The original payment could still go through. Check with the recipient before sending again."
            : "You can use these inputs again. Releasing them didn’t send a payment.",
          block,
        );
      } else if (data.blocked || data.otherPending) {
        render(
          "blocked",
          "Keep these inputs reserved",
          "The scan could not match all inputs to unspent notes, or an older wallet payment is unresolved. Check the payment before trying again.",
          block,
        );
      } else if (!data.pending) {
        const changed = dialog.dataset.state === "committing";
        render(
          "empty",
          changed ? "Payment no longer pending" : "No pending payments",
          changed
            ? "Nothing was released. Check your included payments before sending again."
            : "There are no pending inputs to release in this wallet.",
          block,
        );
      } else if (data.attempt && data.unknownExpiry === true && data.lastBlock == null) {
        const payment = data.attempt.slice(0, 8) + "…" + data.attempt.slice(-8);
        render(
          "unknown",
          "Expiry unknown",
          "Your older wallet didn’t save the reference block for " +
            payment +
            ". Releasing these inputs removes the hold. It won’t cancel the payment. If you send again, you could pay twice.",
          block + " · Payment still possible",
        );
        reviewed = { confirm: data.attempt, dangerous: true };
      } else if (Number.isSafeInteger(data.lastBlock) && data.lastBlock > 0 && data.attempt) {
        const left = data.lastBlock - data.height;
        const when = data.lastBlock.toLocaleString("en-US");
        const payment = data.attempt.slice(0, 8) + "…" + data.attempt.slice(-8);
        if (left > 0) {
          render(
            "waiting",
            "Still pending",
            "This payment can still go through. Releasing its inputs now could lead to paying twice. Check again after block " +
              when +
              " is scanned.",
            block + " · " + left + (left === 1 ? " block left" : " blocks left"),
          );
        } else {
          const amount =
            data.pending === 1 ? " (" + data.reservedAmount + "\u00a0" + currency + ")" : "";
          render(
            "expired",
            "Womp womp. Your transaction expired.",
            "Your node reports that " +
              payment +
              " wasn’t included and the inputs are unspent. You can release the hold" +
              amount +
              " and try again. This won’t resend the payment.",
            block + " · Expired at " + when,
          );
          reviewed = { confirm: data.attempt };
        }
      } else {
        render(
          "blocked",
          "Keep these inputs reserved",
          "The wallet could not establish an expiry height. Check again later.",
          block,
        );
      }
    },
  };
}
