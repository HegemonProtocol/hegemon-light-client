import { build } from "esbuild";

export async function bundleModule(name) {
  const result = await build({
    entryPoints: [name],
    bundle: true,
    platform: "browser",
    format: "esm",
    target: "chrome120",
    write: false,
  });
  return result.outputFiles[0].contents;
}
