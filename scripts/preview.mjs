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
  ["notes", "proof", "chain"].map((name) => [name, inline("art-" + name + ".jpg", "image/jpeg")]),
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
    /<span class="network" id="network-badge">[\s\S]*?<\/span><\/span>/,
    '<span class="network" id="network-badge">Animation preview</span>',
  )
  .replace(/<dialog[\s\S]*?<\/dialog>/g, "")
  // Only the payment steps stay, beside the artwork, as while a real payment runs.
  .replace(
    /<ol class="runsteps"[\s\S]*?<section id="journey"/,
    '<section id="send-view"><section id="journey"',
  )
  .replace(
    /<\/section>\s*<section id="receipt"[\s\S]*?<p id="feedback"[^>]*><\/p>/,
    '<p class="fine"><button id="next">Next step</button>Demo only. No funds will move.</p></section></section>',
  )
  .replace(/<nav class="tabbar"[\s\S]*?<\/nav>/, "")
  .replace(
    "</body>",
    "<script type=module>" +
      module("scene.js", "initScene") +
      module("journey.js", "setupJourney") +
      `const ART = ${JSON.stringify(art)};
    const $ = (id) => document.getElementById(id);
    const scene = $("scene");
    document.body.dataset.screen = "wallet";
    initScene(scene, (name) => ART[name]);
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
