import { build } from "esbuild";
import { resolve } from "node:path";

export async function bundleScan() {
  const webcrypto = resolve("scripts/webcrypto.js");
  const result = await build({
    entryPoints: ["extension/scan-crypto.js"],
    bundle: true,
    platform: "browser",
    format: "esm",
    target: "chrome120",
    write: false,
    alias: { crypto: webcrypto, "node:crypto": webcrypto },
  });
  return result.outputFiles[0].contents;
}
