// Test the offline preview built from the packaged animation. The actual
// payment worker and the transitions it triggers are covered by thin-browser.
import "../scripts/preview.mjs";
import { chromium } from "playwright-core";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const browser = await chromium.launch({ channel: "chromium" });
try {
  const page = await browser.newPage({ reducedMotion: "reduce" });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    if (/^https?:/.test(request.url())) errors.push(request.url());
  });
  await page.clock.install();
  await page.goto(pathToFileURL(resolve("test-results/Hegemon-Scientist.html")).href);
  await page.locator("#journey").waitFor();
  assert.equal(await page.locator("form,input,textarea").count(), 0);
  const scientist = page.locator("#scene .lab");
  const hand = () => page.getAttribute("#lab-grip", "transform");
  const marks = () =>
    page
      .locator("#lab-calculation path")
      .evaluateAll((lines) => lines.map((p) => p.getAttribute("stroke-dashoffset")));
  const current = () => page.innerText('[aria-current="step"]');
  assert.equal(await current(), "Build and verify proof");
  assert(await scientist.isVisible());
  assert(await page.isHidden(".sky"));
  assert(await page.isHidden("#wave"));
  const initial = await hand();
  const start = await marks();
  await page.clock.fastForward(1000);
  assert.equal(await hand(), initial);
  assert.deepEqual(await marks(), start);
  await page.getByRole("button", { name: "Play animation" }).click();
  await page.clock.runFor(800);
  assert.notEqual(await hand(), initial);
  assert.notDeepEqual(await marks(), start);
  await page.getByRole("button", { name: "Pause animation" }).click();
  const still = await hand();
  await page.clock.fastForward(1000);
  assert.equal(await hand(), still);

  // Switching the illustration never starts, finishes or retries an operation.
  await page.click("#change-art");
  assert.equal(await scientist.count(), 0);
  assert(await page.isVisible(".sky"));
  assert.equal(await current(), "Build and verify proof");
  await page.getByRole("button", { name: "Show scientist" }).click();
  assert(await scientist.isVisible());
  for (const width of [320, 390, 760, 800, 1280]) {
    await page.setViewportSize({ width, height: 820 });
    assert(await page.evaluate(() => document.body.scrollWidth <= innerWidth));
    assert(
      await page.evaluate(() => {
        const scene = document.querySelector("#scene").getBoundingClientRect();
        return ["#lab-head", "#lab-formula", "#lab-grip"].every((id) => {
          const rect = document.querySelector(id).getBoundingClientRect();
          return (
            rect.top >= scene.top &&
            rect.bottom <= scene.bottom &&
            rect.left >= scene.left &&
            rect.right <= scene.right
          );
        });
      }),
      "Scene clipped at " + width,
    );
  }
  await page.clock.fastForward(301000);
  assert.match(await page.textContent("#elapsed"), /^05:/);
  assert.match(await page.textContent("#stage-info"), /Nothing has been submitted/);
  assert.equal(await current(), "Build and verify proof");
  assert(await scientist.isVisible());
  await page.getByRole("button", { name: "Play animation" }).click();
  for (const step of ["Check payment reference", "Submit to the network", "Refresh balance"]) {
    await page.click("#next");
    assert.equal(await current(), step);
    assert.equal(await scientist.count(), 0);
    assert(await page.isHidden("#change-art"));
    assert(await page.isVisible(".courier"));
  }
  await page.click("#wave");
  await page.waitForSelector("#scene.waving");
  await page.clock.fastForward(3000);
  assert.equal(await page.locator("#scene.waving").count(), 0);
  await page.click("#next");
  assert.equal(await scientist.count(), 1);
  assert.deepEqual(errors, []);
  console.log(
    "Proof-only chalkboard, handwriting, pause, reduced motion, long proofs and stage transitions passed.",
  );
} finally {
  await browser.close();
}
