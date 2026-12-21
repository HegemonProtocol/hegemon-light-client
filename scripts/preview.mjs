// A self-contained, offline demo using the wallet's real markup and animation.
// Neither wallet credentials nor a network connection are needed.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
const dir = "dist/chromium/";
const read = (name) => readFileSync(dir + name, "utf8");
const inline = (name, mime) => "data:" + mime + ";base64," + readFileSync(dir + name).toString("base64");
// Each module runs in its own function scope so their private helpers never collide.
const module = (name, exports) =>
  `const { ${exports} } = (() => {\n${read(name).replace(/^export /gm, "")}\nreturn { ${exports} };\n})();\n`;
const art = Object.fromEntries(
  ["vault", "key", "notes", "proof", "chain", "send"].map((name) => [
    name,
    inline("art-" + name + ".jpg", "image/jpeg"),
  ]),
);
const css = read("wallet.css").replace(
  /url\(([^)]+)\)/g,
  (_, file) =>
    "url(" +
    inline(file.replaceAll('"', ""), file.includes("woff2") ? "font/woff2" : "image/svg+xml") +
    ")",
);
const html = read("wallet.html")
  .replace(
    /<meta\s+http-equiv="Content-Security-Policy"[\s\S]*?\/>/,
    "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'\">",
  )
  .replace(/<link rel="icon"[\s\S]*?<\/script>/, "<style>" + css + "</style>")
  .replace("mark.svg", inline("mark.svg", "image/svg+xml"))
  .replace(
    /<button\s+type="button"\s+class="network"[\s\S]*?<\/button>/,
    '<span class="network">Animation preview</span>',
  )
  .replace(/<dialog[\s\S]*?<\/dialog>/g, "")
  .replace(
    /<form id="access"[\s\S]*?<section id="journey"/,
    '<div id="payments"></div><section id="journey"',
  )
  .replace(
    /<footer>[\s\S]*?<\/footer>/,
    '<footer><button id="next">Next step</button>Demo only. No funds will move.</footer>',
  )
  .replace(
    "</body>",
    "<script type=module>" +
      module("field.js", "initField") +
      module("art.js", "initArt") +
      module("journey.js", "setupJourney") +
      `const ART = ${JSON.stringify(art)};
    const $ = (id) => document.getElementById(id);
    const scene = $("scene");
    document.body.dataset.screen = "receive";
    initField(scene);
    initArt(scene, (name) => ART[name]);
    const demo = setupJourney();
    let step = 1;
    demo.stage(0);
    demo.stage(step, 4);
    $("next").onclick = () => {
      step = (step+1)%4;
      if (!step) demo.finish();
      demo.stage(step,step === 1 ? 4 : undefined);
      $("next").textContent = step === 3 ? "Restart" : "Next step";
    };
  </script></body>`,
  );
mkdirSync("test-results", { recursive: true });
writeFileSync("test-results/Hegemon-Journey.html", html);
