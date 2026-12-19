import { openVerifier } from "./verifier.js";
import { PUBLIC_RPC, backgroundReads as rpcClient } from "./background-rpc.js";
import { endpoint, inclusion } from "./rpc.js";
import { sync, restore, atHeight, rpcSource } from "./chain.js";
import { CHECKPOINT_URL, downloadProof, verifyProof } from "./proofs.js";
import { EXPLORER, explorerSource, explorerURL } from "./explorer.js";
import { openStore } from "./store.js";
import { openPage } from "./tabs.js";

const $ = (id) => document.getElementById(id);
$("wallet").onclick = () => openPage("wallet.html");
const text = (id, value) => {
  $(id).textContent = value;
};
const el = (tag, value) => {
  const item = document.createElement(tag);
  item.textContent = value;
  return item;
};
function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const use = document.createElementNS(svg.namespaceURI, "use");
  use.setAttribute("href", "#" + name);
  svg.append(use);
  return svg;
}

const defaultNode = PUBLIC_RPC;
const clip = (s, start, end) => s.slice(0, start) + "…" + s.slice(-end);
const time = (ms) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
const bits = (tip) => "0x" + tip.powBits.toString(16).padStart(8, "0");
const hint = "The ID stays on your device. Nodes see which block you request.";
const pageSize = 5;
let nodes = (JSON.parse(localStorage.getItem("nodes") || "null") || [defaultNode]).map(explorerURL);
// Upgrading an explorer-only installation cannot authorize a new network request.
let useProofs = nodes.includes(EXPLORER) && localStorage.getItem("proofs") === "true";
let corroborated;
text("proof-host", new URL(CHECKPOINT_URL).host);
const rpcNodes = () => nodes.filter((url) => url !== EXPLORER);
let verifier,
  store,
  chain,
  operation,
  offset = 0;

function status(message, mode = "") {
  text("state", message);
  $("light").className = mode;
  text("provider", !chain ? "" : nodes.length > 1 ? "2 nodes" : new URL(nodes[0]).host);
}
function notice(message = "", warning = false) {
  text("notice", message);
  $("notice").className = warning ? "error" : "";
  $("notice").hidden = !message;
}
function showResult(message = hint, mode = "") {
  text("result", message);
  $("result").className = mode;
}
function rpcError(error) {
  if (error.name === "TimeoutError") return "The node took too long to respond.";
  if (error.message === "Failed to fetch")
    return "Could not reach the node. Check its address and RPC access.";
  return error.message;
}

function details(tip) {
  text("details-title", tip.height ? "Block " + tip.height : "Pinned genesis");
  const fields = {
    "Block hash": tip.hash,
    "Chain ID": verifier.network.chainId,
    "Parent hash": tip.parentHash,
    "Block time · UTC": time(tip.timestampMs),
    "Cumulative work": BigInt(tip.work),
    "Target bits": bits(tip),
    "History root": tip.mmrRoot,
    "Action root": tip.actionRoot,
    Actions: tip.txCount,
  };
  $("attributes").replaceChildren();
  for (const [name, value] of Object.entries(fields)) {
    if (value != null) $("attributes").append(el("dt", name), el("dd", String(value)));
  }
  $("select").hidden = !tip.height || Boolean(operation) || !rpcNodes().length;
  $("select").onclick = () => {
    $("details").close();
    $("block").value = tip.height;
    showResult();
    $("action").focus();
  };
  $("details").showModal();
}

function history() {
  $("rows").replaceChildren();
  $("empty").hidden = chain.at(-1).height > 0;
  $("newer").disabled = offset === 0;
  $("older").disabled = offset + pageSize >= chain.length;
  const end = chain.length - offset;
  for (const tip of chain.slice(Math.max(0, end - pageSize), end).reverse()) {
    const row = el("tr", "");
    const open = el("button", clip(tip.hash, 7, 5));
    open.setAttribute("aria-label", "Inspect block " + tip.height);
    const hash = el("td", "");
    hash.append(open);
    const state = el("td", "");
    const label = el("span", !tip.height ? "Pinned" : tip === chain[0] ? "STARK" : "Verified");
    label.className = "status";
    label.prepend(icon(tip.height ? "check" : "pin"));
    state.append(label);
    const arrow = el("td", "");
    arrow.append(icon("next"));
    row.append(el("td", tip.height.toLocaleString("en-US")), hash, el("td", tip.txCount), state, arrow);
    row.onclick = () => details(tip);
    $("rows").append(row);
  }
}

function render() {
  const tip = chain.at(-1);
  const proved = chain[0].height
    ? chain[0]
    : corroborated && atHeight(chain, corroborated.height)?.hash === corroborated.hash
      ? corroborated
      : null;
  $("proof-summary").hidden = !proved;
  if (proved) {
    text(
      "proof-status",
      "STARK verified through block " +
        proved.height +
        (tip.height > proved.height
          ? " · " + (tip.height - proved.height).toLocaleString("en-US") + " more checked locally"
          : ""),
    );
    $("inspect-proof").onclick = () => details(proved);
  }
  $("use-public").hidden = nodes.includes(EXPLORER);
  $("lookup").hidden = !rpcNodes().length;
  $("need-rpc").hidden = !$("lookup").hidden;
  text("height", tip.height.toLocaleString("en-US"));
  $("badge").hidden = false;
  $("badge").replaceChildren(
    icon(tip.height ? "check" : "pin"),
    tip === proved ? "STARK verified" : tip.height ? "PoW verified" : "Pinned genesis",
  );
  text("hash", clip(tip.hash, 14, 10));
  $("hash").title = tip.hash;
  $("copy").disabled = false;
  const work = BigInt(tip.work).toString();
  text("work", work.length > 26 ? clip(work, 14, 7) : work);
  $("work").title = work;
  text("time", time(tip.timestampMs));
  text("bits", bits(tip));
  offset = 0;
  history();
}

$("older").onclick = () => {
  offset += pageSize;
  history();
};
$("newer").onclick = () => {
  offset -= pageSize;
  history();
};
$("copy").onclick = async () => {
  try {
    await navigator.clipboard.writeText(chain.at(-1).hash);
    $("copy").replaceChildren(icon("check"));
    setTimeout(() => $("copy").replaceChildren(icon("copyIcon")), 1400);
  } catch {
    details(chain.at(-1));
  }
};

for (const button of document.querySelectorAll(".dismiss")) {
  button.onclick = () => button.closest("dialog").close();
}
$("settings").onclick = () => {
  $("fast").checked = useProofs;
  $("reset-history").hidden = !chain[0].height;
  $("primary").value = nodes[0];
  $("secondary").value = nodes[1] || "";
  $("problem").hidden = true;
  $("sources").showModal();
};
$("public-rpc").onclick = () => {
  $("primary").value = PUBLIC_RPC;
  if ($("secondary").value === PUBLIC_RPC) $("secondary").value = "";
  $("problem").hidden = true;
};
$("public").onclick = () => {
  $("fast").checked = true;
  if ($("secondary").value === EXPLORER) $("secondary").value = "";
  $("primary").value = EXPLORER;
  $("problem").hidden = true;
};
$("use-public").onclick = () => {
  $("settings").click();
  $("public").click();
};
$("add-rpc").onclick = () => {
  $("settings").click();
  $("secondary").focus();
};
function permissions(urls, proofs) {
  if (proofs) urls = [...urls, CHECKPOINT_URL];
  return [...new Set(urls.map((url) => endpoint(url).permission))].filter(
    (p) => p !== "http://127.0.0.1/*" && p !== PUBLIC_RPC + "*",
  );
}
$("configure").onsubmit = async (event) => {
  event.preventDefault();
  try {
    const next = [$("primary").value, $("secondary").value]
      .filter(Boolean)
      .map((s) => explorerURL(endpoint(s).url));
    if (new Set(next).size !== next.length) throw new Error("Choose two different URLs.");
    const fast = next.includes(EXPLORER) && $("fast").checked;
    const origins = permissions(next, fast);
    if (origins.length && !(await chrome.permissions.request({ origins }))) {
      throw new Error("Host access was declined. Your previous settings are unchanged.");
    }
    const unused = permissions(nodes, useProofs).filter((origin) => !origins.includes(origin));
    if (unused.length) await chrome.permissions.remove({ origins: unused });
    localStorage.setItem("nodes", JSON.stringify(next));
    localStorage.setItem("proofs", String(fast));
    useProofs = fast;
    nodes = next;
    $("sources").close();
    render();
    status("Ready to sync");
    showResult();
    notice("Nodes saved. Sync headers to check the selected sources.");
  } catch (error) {
    text("problem", error.message);
    $("problem").hidden = false;
  }
};

$("reset-history").onclick = async () => {
  if (
    !confirm(
      "Discard the cached checkpoint and headers, turn off STARK downloads and restart at genesis?",
    )
  )
    return;
  try {
    await navigator.locks.request("sync", { ifAvailable: true }, async (lock) => {
      if (!lock) throw new Error("A sync is running in another tab.");
      localStorage.setItem("proofs", "false");
      const unused = permissions(nodes, useProofs).filter(
        (origin) => !permissions(nodes, false).includes(origin),
      );
      if (unused.length) await chrome.permissions.remove({ origins: unused });
      const walletHeaders = await openStore("wallet-" + verifier.network.tip.hash);
      await walletHeaders.save(0, []);
      await store.save(0, []);
    });
    location.reload();
  } catch (error) {
    text("problem", error.message);
    $("problem").hidden = false;
  }
};

function busy(active) {
  $("settings").disabled = active;
  $("use-public").disabled = active;
  $("add-rpc").disabled = active;
  $("verify").disabled = active || !chain;
  $("block").disabled = active;
  $("action").disabled = active;
  $("sync").disabled = !chain;
  $("sync").replaceChildren(icon(active ? "close" : "refresh"), active ? "Cancel" : "Sync headers");
  if (!active) {
    $("progress").hidden = true;
    operation = undefined;
  }
}

async function synchronize(signal) {
  status("Checking nodes");
  notice();
  showResult();
  const reports = [];
  let successes = 0,
    partial = false,
    warning = false;
  for (const url of nodes) {
    signal.throwIfAborted();
    const name = new URL(url).host;
    try {
      const report = await sync({
        source:
          url === EXPLORER
            ? explorerSource(signal)
            : rpcSource(
                rpcClient(url, signal, (msg) => notice(msg)),
                signal,
              ),
        checkpoint:
          url === EXPLORER && useProofs
            ? {
                download(signal) {
                  status("Downloading STARK checkpoint");
                  return downloadProof(signal);
                },
                verify(proof, signal) {
                  status("Verifying STARK proof");
                  return verifyProof(proof, signal);
                },
                skipped(error) {
                  warning = true;
                  const reason =
                    error.message === "Failed to fetch"
                      ? "Could not reach the proof archive"
                      : error.message;
                  reports.push(
                    "STARK checkpoint skipped. " + reason + ". Continuing with local header checks.",
                  );
                  notice(reports.join("\n"), true);
                },
              }
            : undefined,
        verifier,
        chain,
        save: store.save,
        signal,
        progress(height, total) {
          if (height % 8 === 1 || height === chain[0].height + 1) render();
          status("Checking block " + height + " of " + total);
          $("progress").hidden = false;
          $("progress").max = total;
          $("progress").value = height - 1;
        },
      });
      successes++;
      if (report.matched) corroborated = report.matched;
      partial ||= report.partial;
      warning ||= !report.selected || report.replaced;
      if (report.replaced) {
        reports.push(name + " — switched to a preferred fork. Recheck previous inclusion results.");
      }
      reports.push(
        name +
          " — " +
          (report.partial
            ? "more headers available. Sync again to continue."
            : report.selected
              ? "checked through height " + report.height
              : "lower-ranked branch at height " + report.height + ". Kept the stronger chain."),
      );
    } catch (error) {
      signal.throwIfAborted();
      warning = true;
      const problem =
        url === EXPLORER && error.message === "Failed to fetch"
          ? "Could not reach the public explorer. Check host access and your connection."
          : rpcError(error);
      reports.push(name + " — " + problem);
    }
    render();
  }
  if (!successes) status("Sync failed", "warn");
  else if (warning) status("Check node reports", "warn");
  else if (partial) status("Partial sync");
  else status(chain.at(-1).height === 0 ? "Genesis matched" : "Headers checked", "on");
  if (!warning && !partial && nodes.length === 1) {
    notice("Only one node was checked. It can withhold newer headers. Add another source in RPC nodes.");
  } else notice(reports.join("\n"), warning);
}

$("sync").onclick = async () => {
  if (operation) return operation.abort();
  operation = new AbortController();
  const { signal } = operation;
  busy(true);
  try {
    await navigator.locks.request("sync", { ifAvailable: true }, async (lock) => {
      if (!lock) throw new Error("A sync is running in another tab.");
      corroborated = undefined;
      chain = await restore(verifier, await store.load(), verifyProof, signal);
      render();
      await synchronize(signal);
    });
  } catch (error) {
    status(signal.aborted ? "Sync cancelled" : "Sync stopped", "warn");
    notice(signal.aborted ? "Kept the last verified headers." : error.message, !signal.aborted);
    render();
  } finally {
    busy(false);
  }
};

$("lookup").oninput = () => showResult();
$("lookup").onsubmit = async (event) => {
  event.preventDefault();
  if (operation) return;
  const height = Number($("block").value);
  if (height < chain[0].height)
    return showResult(
      "This height predates the checkpoint. Use Resync from genesis in RPC nodes to check older blocks.",
      "error",
    );
  const tip = atHeight(chain, height);
  const id = $("action").value.trim().toLowerCase();
  if (!tip?.height) return showResult("Sync that block before checking its actions.", "error");
  if (!/^0x[0-9a-f]{96}$/.test(id))
    return showResult("Enter 0x followed by 96 hex characters.", "error");
  operation = new AbortController();
  const { signal } = operation;
  busy(true);
  showResult("Checking the block against its verified header…");
  try {
    for (const url of rpcNodes()) {
      try {
        const index = await inclusion(
          rpcClient(url, signal, (msg) => showResult(msg)),
          verifier,
          tip,
          id,
          signal,
        );
        const block = "block " + height + " (" + clip(tip.hash, 8, 5) + ")";
        showResult(
          index == null
            ? "ID absent from " + block + "."
            : "Included in " + block + " at position " + (index + 1) + ". Spend validity is unchecked.",
          index == null ? "" : "success",
        );
        return;
      } catch (error) {
        showResult(
          signal.aborted ? "Check cancelled." : "Could not verify inclusion. " + rpcError(error),
          "error",
        );
        if (signal.aborted) return;
      }
    }
  } finally {
    busy(false);
  }
};

function installationError(message) {
  status("Check installation", "warn");
  notice(
    message +
      "\nExtract hegemon-light-client.zip. In chrome://extensions, select Load unpacked and choose the folder containing both manifest.json and verifier.wasm. If building from source, use dist/chromium.",
    true,
  );
  const help = el("a", "Installation instructions");
  help.href = "https://github.com/willpiam/hegemon-light-client#try-it";
  help.target = "_blank";
  help.rel = "noopener noreferrer";
  $("notice").append(" ", help);
}

// Startup is entirely local. A missing extension file cannot be fixed by
// changing the RPC endpoint or deleting a previously verified chain.
async function start() {
  if (!globalThis.chrome?.runtime?.id) {
    return installationError("Open Hegemon from the Chromium extensions menu.");
  }
  let bytes;
  try {
    const response = await fetch(chrome.runtime.getURL("verifier.wasm"));
    if (!response.ok) throw new Error("Unreadable verifier");
    bytes = await response.arrayBuffer();
  } catch {
    return installationError("The bundled verifier.wasm file is missing or unreadable.");
  }
  try {
    verifier = await openVerifier(bytes);
  } catch {
    return installationError(
      "Could not start verifier.wasm. Check that WebAssembly is allowed in this browser.",
    );
  }
  let inputs;
  try {
    store = await openStore(verifier.network.tip.hash);
    inputs = await store.load();
  } catch (error) {
    status("Storage unavailable", "warn");
    notice("Could not open the local header cache. " + error.message, true);
    return;
  }
  try {
    if (inputs[0]?.proof) status("Rechecking saved STARK");
    chain = await restore(verifier, inputs, verifyProof);
  } catch (error) {
    status("Cache verification failed", "warn");
    notice("Could not verify the saved headers. " + error.message, true);
    const clear = el("button", "Discard cached headers");
    clear.onclick = async () => {
      await navigator.locks.request("sync", () => store.save(0, []));
      location.reload();
    };
    $("notice").append(" ", clear);
    return;
  }
  render();
  status(chain.at(-1).height ? "Restored from device" : "Ready to sync");
  busy(false);
}

await start();
