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
  // The payment steps sit beside the artwork, as while a real payment runs.
  const paying = () =>
    page.evaluate(() => [document.body.classList.contains("paying"), document.body.dataset.layout]);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    if (/^https?:/.test(request.url())) errors.push(request.url());
  });
  await page.clock.install();
  await page.goto(pathToFileURL(resolve("test-results/Hegemon-Journey.html")).href);
  await page.locator("#journey").waitFor();
  assert.equal(await page.locator("form,input,textarea").count(), 0);
  assert.deepEqual(await paying(), [true, "art"]);
  const current = () => page.innerText('[aria-current="step"]');
  const art = () => page.getAttribute("#scene", "data-art");
  const frame = () => page.getAttribute("#art", "data-frame");
  const dots = async () => Number(await page.getAttribute("#art", "data-dots"));
  // Each payment step has its own form, drawn in fine particles. Images decode asynchronously.
  const shows = async (name) => {
    await page.waitForFunction((name) => document.querySelector("#scene").dataset.art === name, name);
    assert.equal(await art(), name);
  };

  assert.equal(await current(), "Build and verify proof");
  await shows("proof");
  assert.equal(await page.getAttribute("#scene", "aria-label"), "Wallet illustration");
  assert.equal(await page.getAttribute("#art", "aria-hidden"), "true");
  assert.equal(await page.locator("#wave, #change-art, #scene svg:not(#motion svg)").count(), 0);
  assert((await dots()) > 800, "the proof form drew too few particles");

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

  // Wide screens: the step list on the left and the form on the right, inside the page, clear of
  // the content column and the pause button. Narrow screens: the form sits dimmed behind the top
  // of the content and fades toward the text. No page overflow anywhere.
  for (const [width, height] of [
    [320, 820],
    [390, 844],
    [760, 900],
    [800, 820],
    [1024, 768],
    [1280, 820],
    [1440, 900],
  ]) {
    await page.setViewportSize({ width, height });
    const fit = await page.waitForFunction(
      () => {
        const element = document.querySelector("#scene"),
          scene = element.getBoundingClientRect();
        const canvas = document.querySelector("#art");
        const bounds = (canvas.dataset.bounds || "").split(",").map(Number);
        const width = Math.round(element.clientWidth * Math.min(2, devicePixelRatio));
        if (bounds.length !== 4 || canvas.width !== width) return false;
        const button = document.querySelector("#motion").getBoundingClientRect();
        const content = document.querySelector(".content").getBoundingClientRect();
        const [left, top, right, bottom] = bounds;
        const style = getComputedStyle(canvas);
        return {
          wide: innerWidth >= 900,
          dots: Number(canvas.dataset.dots),
          inside:
            left >= 0 && top >= 0 && right <= element.clientWidth && bottom <= element.clientHeight,
          beside: scene.left + left >= content.right,
          clear:
            bottom <= button.top - scene.top ||
            right <= button.left - scene.left ||
            top >= button.bottom - scene.top,
          overflow: document.documentElement.scrollWidth > innerWidth,
          faded: Number(style.opacity) <= 0.6 && style.maskImage !== "none",
          masked: style.maskImage !== "none",
          size: Math.max(right - left, bottom - top) / Math.min(scene.width, scene.height),
        };
      },
      null,
      { polling: 50 },
    );
    const result = await fit.jsonValue();
    assert(!result.overflow, "Page overflow at " + width);
    assert(result.dots > 300, "Too few particles at " + width + ": " + result.dots);
    assert(result.clear, "Form under the pause button at " + width);
    if (result.wide) {
      assert(result.inside, "Form outside the page at " + width);
      assert(result.beside, "Form under the step list at " + width);
      assert(result.masked, "No fade toward the step list at " + width);
      assert(result.size > 0.3, "Form too small at " + width + ": " + result.size.toFixed(2));
      assert(result.size < 0.6, "Form too large at " + width + ": " + result.size.toFixed(2));
    } else assert(result.faded, "Form behind the text without the fade at " + width);
  }

  // Testnet keeps the art cobalt: amber is for the banner and labels, never for the scene.
  const look = async () => {
    await page.getByRole("button", { name: "Play animation" }).click();
    await page.getByRole("button", { name: "Pause animation" }).click(); // a fresh still frame
    return page.evaluate(() => {
      const canvas = document.querySelector("#art");
      const data = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
      let r = 0,
        b = 0;
      for (let i = 0; i < data.length; i += 4)
        if (data[i + 3] > 40) ((r += data[i]), (b += data[i + 2]));
      const scene = document.querySelector("#scene"),
        style = getComputedStyle(scene);
      return {
        cobalt: b > r * 1.2,
        pixels: [r, b],
        ground: style.backgroundColor + style.backgroundImage,
        vignette: getComputedStyle(scene, "::after").backgroundImage,
        rule: getComputedStyle(scene.querySelector(".scene-label"), "::before").backgroundColor,
      };
    });
  };
  // The testnet banner makes the scene a little shorter, so compare the colour balance, not pixels.
  const { pixels: main, ...mainScene } = await look();
  assert(mainScene.cobalt, "mainnet art is not cobalt");
  await page.evaluate(() => document.body.classList.add("testnet"));
  const { pixels: test, ...testScene } = await look();
  assert.deepEqual(testScene, mainScene, "testnet changed the scene's colours");
  assert(Math.abs(test[1] / test[0] - main[1] / main[0]) < 0.03, "testnet changed the art's colours");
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
    await page.clock.runFor(1000); // past the morph
    assert((await dots()) > 300, name + " drew too few particles");
    const [left, top, right, bottom] = (await page.getAttribute("#art", "data-bounds"))
      .split(",")
      .map(Number);
    assert(right - left > 100 && bottom - top > 40, name + " has no bright form");
  }
  assert.deepEqual(errors, []);
  console.log(
    "Particle forms per payment step, pause, reduced motion, cobalt on testnet, sizes and long proofs passed.",
  );
} finally {
  await browser.close();
}
