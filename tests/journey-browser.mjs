// Test the offline preview built from the packaged animation. The actual
// payment worker and the transitions it triggers are covered by compact-browser.
import "../scripts/preview.mjs";
import { chromium } from "playwright-core";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const browser = await chromium.launch({ channel: "chromium", args: ["--mute-audio"] });
try {
  const page = await browser.newPage({ reducedMotion: "reduce" });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    if (/^https?:/.test(request.url())) errors.push(request.url());
  });
  await page.clock.install();
  await page.goto(pathToFileURL(resolve("test-results/Hegemon-Journey.html")).href);
  await page.locator("#journey").waitFor();
  assert.equal(await page.locator("form,input,textarea").count(), 0);
  const current = () => page.innerText('[aria-current="step"]');
  const art = () => page.getAttribute("#scene", "data-art");
  const frame = () => page.getAttribute("#art", "data-frame");
  const dots = async () => Number(await page.getAttribute("#art", "data-dots"));
  // Each payment step has its own object, drawn as dots in the scene. Images decode asynchronously.
  const shows = async (name) => {
    await page.waitForFunction((name) => document.querySelector("#scene").dataset.art === name, name);
    assert.equal(await art(), name);
  };

  assert.equal(await current(), "Build and verify proof");
  await shows("proof");
  assert.equal(await page.getAttribute("#scene", "aria-label"), "Wallet illustration");
  assert.equal(await page.getAttribute("#art", "aria-hidden"), "true");
  assert.equal(await page.locator("#wave, #change-art, #scene svg:not(#motion svg)").count(), 0);
  assert((await dots()) > 800, "the proof object drew too few dots");

  // Reduced motion: one complete, still frame until the person presses play.
  const initial = await frame();
  await page.clock.fastForward(1000);
  assert.equal(await frame(), initial);
  await page.getByRole("button", { name: "Play animation" }).click();
  await page.clock.runFor(800);
  assert.notEqual(await frame(), initial);
  await page.clock.runFor(800);
  const moving = await frame();
  await page.clock.runFor(400);
  assert.notEqual(await frame(), moving);
  await page.getByRole("button", { name: "Pause animation" }).click();
  const still = await frame();
  assert.equal(still, initial, "a paused frame is the same complete frame");
  await page.clock.fastForward(1000);
  assert.equal(await frame(), still);

  // The object stays inside the scene, clear of the pause button, with no page overflow.
  for (const width of [320, 390, 760, 800, 1280]) {
    await page.setViewportSize({ width, height: 820 });
    const fit = await page.waitForFunction(
      () => {
        const element = document.querySelector("#scene"),
          scene = element.getBoundingClientRect();
        const canvas = document.querySelector("#art");
        const bounds = (canvas.dataset.bounds || "").split(",").map(Number);
        const width = Math.round(element.clientWidth * Math.min(2, devicePixelRatio));
        if (bounds.length !== 4 || canvas.width !== width) return false;
        const button = document.querySelector("#motion").getBoundingClientRect();
        const [left, top, right, bottom] = bounds;
        return {
          dots: Number(canvas.dataset.dots),
          inside:
            left >= 0 && top >= 0 && right <= element.clientWidth && bottom <= element.clientHeight,
          clear: bottom <= button.top - scene.top || right <= button.left - scene.left,
          overflow: document.body.scrollWidth > innerWidth,
          size: Math.max(right - left, bottom - top) / Math.min(scene.width, scene.height),
        };
      },
      null,
      { polling: 50 },
    );
    const result = await fit.jsonValue();
    assert(result.inside, "Object outside the scene at " + width);
    assert(result.clear, "Object under the pause button at " + width);
    assert(!result.overflow, "Page overflow at " + width);
    assert(result.dots > 300, "Too few dots at " + width + ": " + result.dots);
    assert(result.size > 0.45, "Object too small at " + width + ": " + result.size.toFixed(2));
  }

  // Testnet draws the same object in the amber ramp; mainnet stays cobalt.
  const tint = () =>
    page.evaluate(() => {
      const canvas = document.querySelector("#art");
      const data = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
      let r = 0,
        b = 0;
      for (let i = 0; i < data.length; i += 4)
        if (data[i + 3] > 200) ((r += data[i]), (b += data[i + 2]));
      return r - b;
    });
  assert((await tint()) < 0, "mainnet art is not cobalt");
  await page.evaluate(() => document.body.classList.add("testnet"));
  assert((await tint()) > 0, "testnet art is not amber");
  await page.evaluate(() => document.body.classList.remove("testnet"));

  await page.clock.fastForward(301000);
  assert.match(await page.textContent("#elapsed"), /^05:/);
  assert.match(await page.textContent("#stage-info"), /Nothing has been submitted/);
  assert.equal(await current(), "Build and verify proof");
  await shows("proof");
  await page.getByRole("button", { name: "Play animation" }).click();
  for (const [step, name] of [
    ["Check payment reference", "chain"],
    ["Submit to the network", "send"],
    ["Refresh balance", "notes"],
    ["Build and verify proof", "proof"],
  ]) {
    await page.click("#next");
    assert.equal(await current(), step);
    await shows(name);
    await page.clock.runFor(700); // past the dissolve
    assert((await dots()) > 300, name + " drew too few dots");
  }
  assert.deepEqual(errors, []);
  console.log(
    "Dot objects per payment step, pause, reduced motion, testnet colours, sizes and long proofs passed.",
  );
} finally {
  await browser.close();
}
