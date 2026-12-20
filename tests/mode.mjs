import assert from "node:assert/strict";

export async function chooseMode(page, mode, button = "#settings") {
  await page.click(button);
  await page.check("#" + mode);
  await page.waitForSelector('#scan-modes:not([aria-busy="true"])');
  assert.equal(await page.isChecked("#" + mode), true, await page.textContent("#mode-error"));
  await page.click("#dismiss");
  assert.equal((await page.isVisible("#thin-consent")) && mode !== "thin", false);
}
