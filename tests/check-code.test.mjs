import { test } from "node:test";
import assert from "node:assert/strict";
import { checkCode, dotGrid } from "../extension/check-code.js";

// SHA-256 over the exact address string: the first 6 bytes are the code, the next 2 bytes
// (15 bits) the dot pattern.
test("address check codes match fixed SHA-256 vectors", async () => {
  assert.deepEqual(await checkCode(""), { code: "E3B0 C442 98FC", dots: 7188 });
  assert.deepEqual(await checkCode("abc"), { code: "BA78 16BF 8F01", dots: 20458 });
  assert.deepEqual(await checkCode("shca1"), { code: "D31D 0F89 1498", dots: 5152 });
});

test("the code uses the exact string, with no trimming or case folding", async () => {
  const [plain, spaced, upper] = await Promise.all(
    ["shca1abc", " shca1abc", "SHCA1ABC"].map(async (s) => (await checkCode(s)).code),
  );
  assert.notEqual(plain, spaced);
  assert.notEqual(plain, upper);
});

test("the dot pattern is 5 by 5 and mirrored left to right", () => {
  assert.equal(dotGrid(0).length, 25);
  assert(dotGrid(0).every((on) => !on));
  assert(dotGrid(0x7fff).every(Boolean));
  const one = dotGrid(1);
  assert.deepEqual(
    one.map((on, i) => (on ? i : -1)).filter((i) => i >= 0),
    [0, 4],
  );
  for (const bits of [7188, 20458, 5152])
    for (let y = 0; y < 5; y++)
      for (let x = 0; x < 5; x++) assert.equal(dotGrid(bits)[y * 5 + x], dotGrid(bits)[y * 5 + 4 - x]);
  // Bit 14 is the centre of the last row.
  assert.deepEqual(
    dotGrid(1 << 14)
      .map((on, i) => (on ? i : -1))
      .filter((i) => i >= 0),
    [22],
  );
});
