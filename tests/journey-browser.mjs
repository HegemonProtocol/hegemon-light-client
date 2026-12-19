// Exercise the offline demo from the packaged wallet. No test hooks are
// installed in the extension. The slow proof path runs in thin-browser.mjs.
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
  await page.goto(pathToFileURL(resolve("test-results/Hegemon-Courier.html")).href);
  await page.locator("#journey").waitFor();
  assert.equal(await page.locator("form,input,textarea").count(), 0);
  const animationState = () =>
    page.locator(".courier").evaluate((node) => getComputedStyle(node).animationPlayState);
  assert.equal(await animationState(), "paused");
  assert(await page.isDisabled("#wave"));
  await page.getByRole("button", { name: "Play animation" }).click();
  assert.equal(await animationState(), "running");
  await page.click("#wave");
  await page.waitForSelector("#scene.waving");
  await page.clock.fastForward(3000);
  assert.equal(await page.locator("#scene.waving").count(), 0);
  await page.getByRole("button", { name: "Pause animation" }).click();
  assert.equal(await animationState(), "paused");
  for (const width of [320, 390, 760, 800, 1280]) {
    await page.setViewportSize({ width, height: 820 });
    assert(await page.evaluate(() => document.body.scrollWidth <= innerWidth));
  }
  await page.clock.fastForward(301000);
  assert.match(await page.textContent("#elapsed"), /^05:/);
  assert.match(await page.textContent("#stage-info"), /Nothing has been submitted/);
  assert.equal(await page.innerText('[aria-current="step"]'), "Build and verify proof");
  for (const step of ["Check payment reference", "Submit to the network", "Refresh balance"]) {
    await page.click("#next");
    assert.equal(await page.innerText('[aria-current="step"]'), step);
  }
  assert.deepEqual(errors, []);
  console.log("Offline animation, long proof timing, step transitions and reduced motion passed.");
} finally {
  await browser.close();
}
