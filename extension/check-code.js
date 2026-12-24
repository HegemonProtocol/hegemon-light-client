// A short address check code for people to compare, read aloud or at a glance. Display only: it is
// derived in the page from the exact address string and never sent, stored or used to pay.
//   code  the first 6 bytes of SHA-256(address) as 12 hex digits in three groups of four
//   dots  15 bits from the next 2 bytes of the same hash, drawn as a 5 by 5 pattern mirrored
//         left to right (bit row * 3 + column, columns 0 to 2, column 3 mirrors 1 and 4 mirrors 0)
export async function checkCode(address) {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(address))),
  );
  const hex = Array.from(digest.subarray(0, 6), (b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
  return { code: hex.replace(/(.{4})(?=.)/g, "$1 "), dots: ((digest[6] << 8) | digest[7]) & 0x7fff };
}

// The 25 cells of the pattern, row by row: true for a lit dot.
export function dotGrid(bits) {
  const cells = [];
  for (let y = 0; y < 5; y++)
    for (let x = 0; x < 5; x++) cells.push(Boolean((bits >> (y * 3 + (x < 3 ? x : 4 - x))) & 1));
  return cells;
}

const SVG = "http://www.w3.org/2000/svg";
// The dot pattern as an inline SVG. Colours come from the stylesheet.
export function dotPattern(bits) {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 50 50");
  svg.setAttribute("class", "check-dots");
  svg.setAttribute("aria-hidden", "true");
  dotGrid(bits).forEach((on, i) => {
    const dot = document.createElementNS(SVG, "circle");
    dot.setAttribute("cx", String(5 + (i % 5) * 10));
    dot.setAttribute("cy", String(5 + Math.floor(i / 5) * 10));
    dot.setAttribute("r", on ? "3.4" : "2.2");
    if (on) dot.setAttribute("class", "on");
    svg.append(dot);
  });
  return svg;
}

// Fill an element with the pattern and the code. A later call for another address wins.
export async function showCheckCode(target, address, note) {
  const ticket = (target.dataset.for = String(Math.random()));
  if (!address) {
    delete target.dataset.code;
    return void target.replaceChildren();
  }
  const { code, dots } = await checkCode(address);
  if (target.dataset.for !== ticket) return;
  const text = document.createElement("span");
  text.className = "check-text";
  const value = document.createElement("span");
  value.className = "check-code";
  value.textContent = code;
  text.append(value);
  if (note) {
    const line = document.createElement("span");
    line.className = "check-note";
    line.textContent = note;
    text.append(line);
  }
  target.replaceChildren(dotPattern(dots), text);
  target.dataset.code = code;
}
