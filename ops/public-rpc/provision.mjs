// Prepare cloud-init locally. Only --create can create a billable server.
// Use a project SSH key already controlled by the operator.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const name = "hegemon-wallet-rpc";
const location = "fsn1",
  type = "cx33";
const payload = execFileSync(
  "tar",
  [
    "-czf",
    "-",
    "extension/rpc.js",
    "ops/lib/rpc.js",
    "ops/lib/chain.js",
    "ops/lib/wallet-ranges.js",
    ...[
      "install.sh",
      "install-cache.sh",
      "wallet-sync.nginx",
      "wallet-limits.nginx",
      "ranges.mjs",
      "hegemon-wallet-cache.service",
      "check.mjs",
      "gateway.mjs",
      "site.nginx",
      "hegemon-rpc-node.service",
      "hegemon-rpc-gateway.service",
    ].map((file) => "ops/public-rpc/" + file),
  ],
  {
    cwd: fileURLToPath(new URL("../../", import.meta.url)),
    env: { PATH: process.env.PATH },
  },
).toString("base64");
const userData = [
  "#!/bin/bash",
  "set -euo pipefail",
  "umask 077",
  "dir=$(mktemp -d /root/hegemon-init.XXXXXX)",
  "printf '%s' '" + payload + '\' | base64 -d | tar -xzf - -C "$dir"',
  "umask 022",
  'bash "$dir/ops/public-rpc/install.sh" --install-new-server',
  "",
].join("\n");
if (Buffer.byteLength(userData) > 32768) throw Error("Cloud-init exceeds Hetzner limit");
if (args.length === 1 && args[0] === "--cloud-init") {
  process.stdout.write(userData);
  process.exit(0);
}
if (
  args.length !== 2 ||
  !["--plan", "--create"].includes(args[0]) ||
  !/^[1-9]\d*$/.test(args[1]) ||
  !Number.isSafeInteger(Number(args[1]))
)
  throw Error("Use --cloud-init or --plan SSH_KEY_ID or --create SSH_KEY_ID");
const token = process.env.HCLOUD_TOKEN;
if (!token) throw Error("HCLOUD_TOKEN is missing");
async function api(path, body) {
  const res = await fetch("https://api.hetzner.cloud/v1/" + path, {
    method: body ? "POST" : "GET",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    redirect: "error",
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok)
    throw Error("Hetzner request failed (" + res.status + "). Check project state before retrying.");
  return res.json();
}
const existing = await api("servers?name=" + name);
if (existing.servers.length) throw Error("Server already exists. Inspect its status before proceeding.");
const key = (await api("ssh_keys/" + args[1])).ssh_key;
const product = (await api("server_types?name=" + type)).server_types.find((s) => s.name === type);
const cost = product?.prices.find((p) => p.location === location);
const pricing = (await api("pricing")).pricing;
const ipv4 = pricing.primary_ips
  .find((item) => item.type === "ipv4")
  ?.prices.find((p) => p.location === location);
if (!key?.id || !cost || !ipv4 || product.architecture !== "x86")
  throw Error("Cannot confirm region, price or SSH key");
const monthly = Number(cost.price_monthly.gross) + Number(ipv4.price_monthly.gross);
if (!Number.isFinite(monthly) || monthly <= 0) throw Error("Price unavailable");
console.log({
  name,
  location,
  type,
  sshKey: key.name,
  monthlyGross: monthly.toFixed(2),
  currency: pricing.currency,
});
if (args[0] === "--create") {
  const { server } = await api("servers", {
    name,
    location,
    server_type: type,
    image: "ubuntu-24.04",
    ssh_keys: [key.id],
    public_net: { enable_ipv4: true, enable_ipv6: false },
    user_data: userData,
    labels: { service: "hegemon-wallet-rpc" },
  });
  console.log("Created", server.id, "Check sync and TLS after cloud-init with");
  console.log("node ops/public-rpc/check.mjs https://" + server.public_net.ipv4.ip + "/");
}
