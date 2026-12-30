import { defaultRPC } from "./background-rpc.js";
import { endpoint } from "./rpc.js";

const $ = (id) => document.getElementById(id);
const previousDefault = {
  mainnet: "https://static.176.218.29.2.clients.your-server.de/",
  testnet: "https://static.77.36.222.5.clients.your-server.de/",
};

export function initRPCSettings(network, onSelect) {
  const standard = defaultRPC(network);
  const key = (id) => "rpcNodes:" + network + ":" + id;
  const form = $("add-node");
  let walletId, selected;

  function load(id) {
    const stored = localStorage.getItem(key(id));
    if (stored) {
      const config = JSON.parse(stored);
      const active = endpoint(config.active).url;
      const custom = config.custom.map((node) => endpoint(node).url);
      // Keep an explicitly added alternate endpoint selectable.
      return {
        active: active === previousDefault[network] && !custom.includes(active) ? standard : active,
        custom,
      };
    }
    const legacy = localStorage.getItem("compactRPC:" + network + ":" + id);
    const active = legacy === previousDefault[network] ? standard : legacy || standard;
    return { active: endpoint(active).url, custom: active === standard ? [] : [active] };
  }

  // A corrupt preference must leave Settings usable and require a manual scan.
  function preferences(id) {
    try {
      return load(id);
    } catch {
      return { active: standard, custom: [], recovered: true };
    }
  }

  function error(message = "") {
    $("node-error").hidden = !message;
    $("node-error").textContent = message;
  }

  function update(url, remove = false) {
    try {
      const config = preferences(walletId);
      if (remove) {
        config.custom = config.custom.filter((node) => node !== url);
        if (config.active === url) config.active = selected;
      } else {
        config.active = url;
        if (url !== standard && !config.custom.includes(url)) config.custom.push(url);
      }
      localStorage.setItem(
        key(walletId),
        JSON.stringify({ active: config.active, custom: config.custom }),
      );
    } catch {
      error("Could not save nodes. Check your browser storage.");
      return;
    }
    if (remove) {
      render();
      return;
    }
    $("networks").close();
    if (selected !== url) onSelect(url);
  }

  function render() {
    error();
    const list = $("node-list");
    list.replaceChildren();
    const config = preferences(walletId);
    if (config.recovered)
      error("Could not read saved nodes. Select a node to save your settings again.");
    const nodes = new Set([standard, ...config.custom, selected]);
    for (const url of nodes) {
      const row = document.createElement("div");
      const choose = document.createElement("button");
      choose.type = "button";
      choose.setAttribute("aria-pressed", String(selected === url));
      const name = document.createElement("span");
      name.textContent = url === standard ? "Default node" : new URL(url).host;
      const address = document.createElement("small");
      address.textContent = url;
      name.append(address);
      choose.append(name);
      choose.onclick = () => update(url);
      row.append(choose);
      if (url !== standard && url !== selected) {
        const remove = document.createElement("button");
        remove.type = "button";
        remove.textContent = "Remove";
        remove.setAttribute("aria-label", "Remove " + url);
        remove.onclick = () => update(url, true);
        row.append(remove);
      }
      list.append(row);
    }
  }

  form.onsubmit = (event) => {
    event.preventDefault();
    try {
      const { url } = endpoint($("node-url").value.trim());
      if (new URL(url).pathname !== "/")
        throw Error("Enter the root URL of a Compact node without a path.");
      update(url);
    } catch (e) {
      error(e.message);
    }
  };

  function show(wallet, current, drafting) {
    $("rpc-settings").hidden = !wallet;
    if (!wallet) return;
    walletId = wallet.id;
    $("node-wallet").textContent = wallet.name;
    $("node-controls").hidden = drafting;
    $("node-draft").hidden = !drafting;
    if (drafting) return;
    selected = current ?? preferences(walletId).active;
    form.reset();
    render();
  }
  return { show, preferences };
}
