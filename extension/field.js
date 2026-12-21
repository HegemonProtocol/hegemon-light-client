// The shielded pool: a halftone dot field behind the wallet. Every note in the pool is a dot that looks
// the same to everyone; your key lights yours up. It reads a few DOM signals, never wallet state.
// While art.js shows an object (#scene[data-art]), the mark dissolves and the field goes quiet.

const MARK = [
  "M0 -1.2L-3.485 6.403A3.6 3.6 0 0 0 -2.93 7.592L0 1.2L2.93 7.592A3.6 3.6 0 0 0 3.485 6.403Z",
  "M-4.464 8.539L-6.279 12.5L6.279 12.5L4.464 8.539A5.4 5.4 0 0 1 3.751 9.384L4.721 11.5L-4.721 11.5L-3.751 9.384A5.4 5.4 0 0 1 -4.464 8.539Z",
  "M1.298 0.671A5 5 0 1 1 -1.298 0.671L-1.897 1.978A4 4 0 1 0 1.897 1.978Z",
];
const MARK_H = 13.7; // height of the mark's geometry in path units, centred on y = 5.65
const NET = ["#3F485A", "#76829A", "#AFB8C8"]; // the network view: the accent drained to grey blue
const LEVELS = 12;
const MAX_NOTES = 24;
const STATUS = {
  locked: "Locked. Every note in the pool looks the same.",
  open: "Unlocked on this device. Scan to find your notes.",
  scan: "Reading public notes with your key.",
  error: "The scan did not finish.",
};
// Per mode: mark size, mark light, colour, scan sweep, send wave, notes, dissolve, speed, breath.
const TARGET = {
  locked: [0.85, 0.6, 0, 0, 0, 0, 0, 0.35, 0.4],
  open: [1, 1, 1, 0, 0, 0, 0, 1, 1],
  scan: [0.92, 0.55, 1, 1, 0, 0, 0, 1, 0.5],
  notes: [1, 0.9, 1, 0, 0, 1, 0, 1, 1],
  error: [0.85, 0.6, 0, 0, 0, 0, 0, 0.5, 0.4],
  send: [1, 1, 1, 0, 1, 0, 1, 1, 0],
};
const [MR, MB, COL, SCAN, WAVE, NOTES, DIS, SPEED, BREATH] = TARGET.locked.map((_, i) => i);
const TAU = Math.PI * 2;

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const smooth = (a, b, v) => ((v = clamp((v - a) / (b - a), 0, 1)), v * v * (3 - 2 * v));
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
const rgb = (s, fallback) => {
  const m = /^\s*#([0-9a-f]{6})\s*$/i.exec(s || "") || /#([0-9a-f]{6})/i.exec(fallback);
  const n = parseInt(m[1], 16);
  return [n >> 16, (n >> 8) & 255, n & 255];
};
const css = (c, a = 1) => `rgba(${c.map(Math.round).join(",")},${a.toFixed(3)})`;
function seeded(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function blur(a, len, lines, k, step, stride) {
  const tmp = new Float32Array(len);
  for (let l = 0; l < lines; l++) {
    for (let i = 0; i < len; i++) {
      let s = 0;
      for (let j = -k; j <= k; j++) s += a[l * stride + clamp(i + j, 0, len - 1) * step];
      tmp[i] = s / (2 * k + 1);
    }
    for (let i = 0; i < len; i++) a[l * stride + i * step] = tmp[i];
  }
}

export function initField(scene) {
  if (!scene) return;
  const canvas = scene.querySelector("#field");
  const ctx = canvas && canvas.getContext("2d");
  const status = scene.querySelector("#scene-status");
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  const P = Float32Array.from(TARGET.locked); // eased mode parameters
  const T = Float32Array.from(TARGET.locked); // their targets
  const ptr = { x: 0, y: 0, tx: 0, ty: 0, on: 0, in: false };
  const arrive = new Float64Array(MAX_NOTES).fill(Infinity);
  const counts = new Uint16Array(LEVELS * 2 + 1);
  const net = NET.map((s) => rgb(s));
  const pal = [[], []];
  let L = null; // layout: grid, coverage maps, note places; rebuilt on resize only
  let acc = net,
    fg = [232, 238, 248],
    sprite = null,
    bloom = null;
  let mode = "",
    receded = false,
    key = "",
    noteCount = 0,
    testnet = null;
  let visible = true,
    raf = 0,
    last = 0,
    clock = 0,
    pulse = -1;

  function readColours() {
    const cs = getComputedStyle(scene);
    const v = (name, fallback) => rgb(cs.getPropertyValue(name), fallback);
    acc = [v("--acc-lo", "#2447B8"), v("--acc", "#5B93FF"), v("--acc-hi", "#B9D2FF")];
    fg = v("--fg", "#E8EEF8");
    sprite = bloom = null;
  }
  function ramp(stops, i) {
    const t = (i + 0.5) / LEVELS;
    const c = t < 0.55 ? mix(stops[0], stops[1], t / 0.55) : mix(stops[1], stops[2], (t - 0.55) / 0.45);
    return css(c, 0.56 + 0.44 * smooth(0, 0.55, t));
  }
  function palettes(c) {
    const stops = acc.map((a, i) => mix(net[i], a, c));
    for (let i = 0; i < LEVELS; i++) ((pal[0][i] = ramp(stops, i)), (pal[1][i] = ramp(net, i)));
  }

  function layout(w, h) {
    const dpr = Math.min(2, devicePixelRatio || 1);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const band = h < 280; // the short mobile band: the mark sits right, the caption keeps the left half
    const size = band ? h * 0.78 : Math.min(w, h) * 0.6;
    const unit = size / MARK_H,
      p = clamp(size / 29, 7, 14),
      row = p * 0.866;
    const cx = band ? w * 0.74 : w * 0.5,
      cy = band ? h * 0.5 : h * 0.47;
    const cols = Math.ceil(w / p) + 2,
      rows = Math.ceil(h / row) + 2,
      n = cols * rows;
    const ox = (w - (cols - 1.5) * p) / 2,
      oy = (h - (rows - 1) * row) / 2;
    // zones kept to ground dots: the caption top left and the tool buttons along the bottom
    const capW = band ? w * 0.5 : Math.min(w * 0.62, 360),
      capH = band ? h : 150,
      foot = band ? 0 : 110;
    L = { w, h, dpr, band, unit, p, row, cx, cy, cols, rows, n, ox, oy, capW, capH, foot };
    for (const k of ["X", "Y", "H", "V", "Z", "R"]) L[k] = new Float32Array(n);
    L.B = new Uint8Array(n);
    L.order = new Uint16Array(n);
    L.fy = new Float32Array(rows * 5); // fog terms per row, refreshed each frame
    const rand = seeded(7);
    for (let r = 0, i = 0; r < rows; r++)
      for (let c = 0; c < cols; c++, i++) {
        const x = (L.X[i] = ox + c * p + (r & 1 ? p / 2 : 0)),
          y = (L.Y[i] = oy + r * row);
        const ex = (x - w / 2) / (w * 0.62),
          ey = (y - h * 0.48) / (h * 0.66);
        const cap = Math.max(smooth(capW - 40, capW + 20, x), smooth(capH - 30, capH + 20, y));
        L.V[i] = clamp(1.15 - (ex * ex + ey * ey), 0.3, 1) * (0.55 + 0.45 * cap);
        L.Z[i] = cap * (1 - smooth(h - foot - 20, h - foot + 10, y));
        L.H[i] = rand();
      }
    // mark coverage: rasterise the paths, then box blurs: a soft stroke map and a wide glow map
    const cell = Math.max(1, p / 5),
      pad = Math.ceil((p * 3.4) / cell) + 2;
    const cw = Math.ceil((13 * unit) / cell) + pad * 2,
      ch = Math.ceil((MARK_H * unit) / cell) + pad * 2;
    const off = document.createElement("canvas");
    off.width = cw;
    off.height = ch;
    const o = off.getContext("2d", { willReadFrequently: true });
    o.setTransform(unit / cell, 0, 0, unit / cell, cw / 2, ch / 2 - (5.65 * unit) / cell);
    for (const d of MARK) o.fill(new Path2D(d));
    const px = o.getImageData(0, 0, cw, ch).data,
      cov = new Float32Array(cw * ch);
    for (let i = 0; i < cov.length; i++) cov[i] = px[i * 4 + 3] / 255;
    const glow = cov.slice(),
      k = Math.round((p * 0.85) / cell),
      kg = Math.round((p * 1.6) / cell);
    for (const [a, r] of [
      [cov, k],
      [glow, kg],
      [glow, kg],
    ])
      (blur(a, cw, ch, r, 1, cw), blur(a, ch, cw, r, cw, 1));
    Object.assign(L, { cov, glow, cw, ch, cell, cx0: cx - (cw * cell) / 2, cy0: cy - (ch * cell) / 2 });
    L.notes = placeNotes();
    sprite = bloom = null;
    paint(true);
  }
  function sample(map, x, y) {
    const { cw, ch, cell } = L;
    const gx = (x - L.cx0) / cell - 0.5,
      gy = (y - L.cy0) / cell - 0.5;
    if (gx < 0 || gy < 0 || gx >= cw - 1 || gy >= ch - 1) return 0;
    const ix = gx | 0,
      iy = gy | 0,
      fx = gx - ix,
      j = iy * cw + ix;
    const top = map[j] + (map[j + 1] - map[j]) * fx;
    return top + (map[j + cw] + (map[j + cw + 1] - map[j + cw]) * fx - top) * (gy - iy);
  }
  function placeNotes() {
    // a fixed seed: the same places for every wallet, never derived from an address or a name
    const { w, h, p, row, ox, oy, unit, capW, capH, foot, band } = L,
      rand = seeded(1729),
      out = [];
    for (let tries = 0; out.length < MAX_NOTES && tries < 900; tries++) {
      const r = Math.round((h * (0.05 + 0.9 * rand()) - oy) / row),
        y = oy + r * row;
      const x = ox + Math.round((w * (0.05 + 0.9 * rand()) - ox) / p) * p + (r & 1 ? p / 2 : 0);
      if (sample(L.glow, x, y) > 0.02 || Math.hypot(x - L.cx, y - L.cy) < unit * (band ? 5.4 : 7.4))
        continue;
      if ((x < capW + 10 && y < capH + 10) || y > h - foot - 14 || y < 12 || y > h - 12) continue;
      if (
        x < 12 ||
        x > w - 12 ||
        out.some((q) => Math.hypot(q[0] - x, q[1] - y) < p * (band ? 2.8 : 3.4))
      )
        continue;
      out.push([x, y, 0.7 + rand() * 1.5, rand() * TAU]);
    }
    return out;
  }

  function signals() {
    const body = document.body,
      bal = document.getElementById("wallet-balance"),
      step = scene.dataset.step; // set by journey.js while a payment runs
    const screen = body && body.dataset.screen,
      state = !bal || bal.hidden ? "" : bal.dataset.state;
    let m = { loading: "scan", ready: "notes", error: "error" }[state] || "open";
    if (screen !== "backup" && screen !== "receive") m = "locked";
    if (step !== undefined) m = Number(step) >= 2 ? "send" : "scan";
    const count = (bal && Number(bal.dataset.notes)) || 0;
    return {
      m,
      count,
      art: !!scene.dataset.art,
      testnet: !!body && body.classList.contains("testnet"),
    };
  }
  function sync() {
    const s = signals(),
      now = performance.now() / 1000;
    const next = [s.m, s.count, s.art, s.testnet, still()].join();
    if (next === key) return;
    key = next;
    if (s.testnet !== testnet) ((testnet = s.testnet), readColours());
    const lit = s.m === "open" || s.m === "scan" || s.m === "notes";
    if (mode === "locked" && lit) ((pulse = now), (P[COL] = 1)); // colour floods in behind the ring
    if (!lit) pulse = -1;
    const nn = s.m === "notes" ? Math.min(MAX_NOTES, s.count) : 0;
    for (let i = 0; i < MAX_NOTES; i++)
      if (i >= nn) arrive[i] = Infinity;
      else if (arrive[i] === Infinity) arrive[i] = now + 0.2 + (i - Math.min(i, noteCount)) * 0.06;
    noteCount = nn;
    mode = s.m;
    receded = s.art;
    T.set(TARGET[mode]);
    // an object is drawn where the mark was: dissolve the mark, keep the sweeps and notes quiet
    if (receded) ((T[DIS] = 1), (T[SCAN] = 0), (T[WAVE] = 0), (T[NOTES] = 0));
    let text = STATUS[mode] || "";
    if (mode === "notes") text = `${s.count} ${s.count === 1 ? "note is" : "notes are"} yours.`;
    if (mode === "notes" && !s.count) text = "No notes for this wallet yet.";
    if (status && status.textContent !== text) status.textContent = text;
    paint(true);
  }

  // the pause button wins over the system setting once journey.js has set it up (paused / motion-ok)
  const still = () =>
    scene.classList.contains("paused") || (motion.matches && !scene.classList.contains("motion-ok"));
  function paint(changed) {
    if (!ctx || !L) return stop();
    if (still() || !visible || document.hidden) {
      stop();
      P.set(T);
      if (changed) draw(performance.now() / 1000, 0, true);
    } else if (!raf) ((last = performance.now()), (raf = requestAnimationFrame(tick)));
  }
  function stop() {
    cancelAnimationFrame(raf);
    raf = 0;
  }
  function tick(t) {
    const dt = Math.min(0.05, (t - last) / 1000),
      k = 1 - Math.exp(-dt * 3.4); // about 0.9s to settle
    last = t;
    let settled = true;
    for (let i = 0; i < P.length; i++) {
      P[i] += (T[i] - P[i]) * k;
      if (Math.abs(T[i] - P[i]) > 0.004) settled = false;
    }
    draw(t / 1000, dt, false);
    // behind an object the faint field needs no frames of its own: leave the CPU to the art and the prover
    raf = receded && settled ? 0 : requestAnimationFrame(tick);
  }

  function draw(now, dt, frozen) {
    const { w, h, p, cx, cy, cols, rows, n, X, Y, H, V, Z, R, B, order, oy, row, fy, cov, glow } = L;
    const ft = (clock += dt * P[SPEED]),
      breath = Math.sin((ft / 6) * TAU) * P[BREATH];
    const lo = -0.06 * breath,
      rMin = 0.85,
      keep = 1.3 * (1 - P[DIS]);
    const lag = frozen ? 1 : 1 - Math.exp(-dt * 7);
    ptr.x += (ptr.tx - ptr.x) * lag;
    ptr.y += (ptr.ty - ptr.y) * lag;
    ptr.on = frozen ? 0 : ptr.on + ((ptr.in ? 1 : 0) - ptr.on) * (1 - Math.exp(-dt * 4));
    const mx = ptr.on * clamp((ptr.x - cx) / w, -0.5, 0.5) * 12,
      my = ptr.on * clamp((ptr.y - cy) / h, -0.5, 0.5) * 12;
    const scanX = ((now % 2.6) / 2.6) * w * 1.4 - w * 0.2,
      scanK = 1 / (w * 0.08);
    const waveK = (TAU / (L.unit * 8)) * Math.SQRT1_2,
      waveT = now * 4.4;
    const maxD = Math.hypot(Math.max(cx, w - cx), Math.max(cy, h - cy)) + 60;
    const ring = pulse < 0 || frozen ? -1 : (now - pulse) * (maxD / 1.6);
    if (ring > maxD) pulse = -1;
    const ringFade = ring < 0 ? 0 : 1 - (0.6 * ring) / maxD;
    // the fog is three sine fields; their y halves are computed once per row (angle sum identities)
    for (let r = 0; r < rows; r++) {
      const y = oy + r * row;
      fy[r * 5] = Math.sin(y * 0.0085 - ft * 0.23);
      fy[r * 5 + 1] = Math.cos(y * 0.0062 + ft * 0.17);
      fy[r * 5 + 2] = Math.sin(y * 0.0062 + ft * 0.17);
      fy[r * 5 + 3] = Math.cos(ft * 0.41 - y * 0.016);
      fy[r * 5 + 4] = Math.sin(ft * 0.41 - y * 0.016);
    }
    palettes(P[COL]);
    counts.fill(0);
    for (let i = 0; i < n; i++) {
      const x = X[i],
        y = Y[i],
        hs = H[i],
        o = ((i / cols) | 0) * 5;
      let g =
        0.5 +
        0.28 * Math.sin(x * 0.0105 + ft * 0.31) * fy[o] +
        0.14 * (Math.sin(x * 0.0062) * fy[o + 1] + Math.cos(x * 0.0062) * fy[o + 2]) +
        0.08 * (Math.sin(x * 0.021) * fy[o + 3] + Math.cos(x * 0.021) * fy[o + 4]);
      g = g * g * V[i] * (0.8 + 0.4 * hs);
      // mark: a soft stroke map gives tone, a wide one the glow rows around the strokes
      let m = 0,
        halo = 0;
      if (keep > 0.01 && Z[i] > 0 && x > L.cx0 && y > L.cy0) {
        const fade = smooth(hs, hs + 0.3, keep) * Z[i];
        m = clamp((sample(cov, x - mx, y - my) - 0.04 + lo) / 0.92, 0, 1) * fade;
        halo = sample(glow, x - mx, y - my) * fade;
      }
      const rad = Math.max(g * 1.35, (m * 0.46 * p - rMin) * P[MR], (halo * 0.42 * p - rMin) * P[MR]);
      const top = m * m * m * m;
      const lum = Math.max(
        g * 0.32,
        (0.7 * m + 0.28 * top * top) * P[MB] * (0.96 + 0.04 * breath),
        halo * 0.6 * P[MB],
      );
      let swell = 0,
        light = 0,
        set = 0;
      if (P[SCAN] > 0.01) {
        const d = (x - scanX) * scanK,
          f = Math.exp(-d * d) * P[SCAN] * (0.6 + 0.4 * V[i]);
        swell += f * 0.3;
        light += f * 0.55;
      }
      if (P[WAVE] > 0.01) {
        let f = 0.5 + 0.5 * Math.cos((x - y) * waveK - waveT);
        f *= f;
        f *= f * f * P[WAVE];
        swell += f * 0.26;
        light += f * 0.6;
      }
      if (ring >= 0) {
        const d = Math.hypot(x - cx, y - cy),
          e = (d - ring) / 42,
          f = Math.exp(-e * e) * ringFade;
        swell += f * 0.24;
        light += f * 0.8;
        if (d > ring - 18) set = 1; // still drained beyond the ring
      }
      if (ptr.on > 0.01) {
        const dx = x - ptr.x,
          dy = y - ptr.y,
          d2 = (dx * dx + dy * dy) / 16900;
        if (d2 < 1) {
          const f = (1 - d2) * (1 - d2) * ptr.on;
          swell += f * 0.2;
          light += f * 0.45;
        }
      }
      const calm = 0.3 + 0.7 * Z[i]; // sweeps stay quiet under the caption and the tools
      R[i] = Math.min(p * 0.56, rMin + Math.max(0, rad) + swell * calm * p * 0.5);
      B[i] = set * LEVELS + Math.min(LEVELS - 1, (clamp(lum + light * calm, 0, 1) * LEVELS) | 0);
      counts[B[i] + 1]++;
    }
    // counting sort by colour, then one path and one fill per colour
    for (let b = 1; b < counts.length; b++) counts[b] += counts[b - 1];
    for (let i = 0; i < n; i++) order[counts[B[i]]++] = i;
    ctx.setTransform(L.dpr, 0, 0, L.dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const shine = P[COL] * P[MB] * (1 - P[DIS]);
    if (shine > 0.01) {
      if (!bloom) {
        bloom = ctx.createRadialGradient(cx, cy, 0, cx, cy, L.unit * 9);
        bloom.addColorStop(0, css(acc[1], 0.11));
        bloom.addColorStop(1, css(acc[1], 0));
      }
      ctx.globalAlpha = shine;
      ctx.fillStyle = bloom;
      ctx.fillRect(0, 0, w, h);
      ctx.globalAlpha = 1;
    }
    for (let b = 0, j = 0; b < LEVELS * 2; b++) {
      const end = counts[b];
      if (end === j) continue;
      ctx.fillStyle = pal[b < LEVELS ? 0 : 1][b % LEVELS];
      ctx.beginPath();
      for (; j < end; j++) {
        const i = order[j],
          r = R[i];
        ctx.moveTo(X[i] + r, Y[i]);
        ctx.arc(X[i], Y[i], r, 0, TAU);
      }
      ctx.fill();
    }
    drawNotes(now, frozen);
  }

  function drawNotes(now, frozen) {
    if (P[NOTES] < 0.01 || !noteCount) return;
    const { p, dpr, notes } = L,
      hr = Math.round(p * 2.4);
    if (!sprite) {
      sprite = document.createElement("canvas");
      sprite.width = sprite.height = hr * 2 * dpr;
      const c = sprite.getContext("2d"),
        m = hr * dpr,
        g = c.createRadialGradient(m, m, 0, m, m, m);
      g.addColorStop(0, css(fg, 0.55));
      g.addColorStop(0.3, css(fg, 0.14));
      g.addColorStop(1, css(fg, 0));
      c.fillStyle = g;
      c.fillRect(0, 0, m * 2, m * 2);
    }
    ctx.fillStyle = css(fg);
    for (let i = 0; i < noteCount && i < notes.length; i++) {
      const [x, y, speed, phase] = notes[i],
        age = now - arrive[i];
      const a = frozen ? 1 : smooth(0, 0.5, age),
        k = a * P[NOTES];
      if (k <= 0) continue;
      const twinkle = frozen ? 0.85 : 0.75 + 0.25 * Math.sin(now * speed + phase);
      const flash = frozen ? 0 : Math.max(0, 1 - age / 0.8) * a,
        s = hr * (1 + flash * 0.6);
      ctx.globalAlpha = k * Math.min(1, twinkle + flash * 0.5);
      ctx.drawImage(sprite, x - s, y - s, s * 2, s * 2);
      ctx.globalAlpha = k;
      ctx.beginPath();
      ctx.arc(x, y, p * (0.32 + 0.05 * twinkle) * (0.5 + 0.5 * a), 0, TAU);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  readColours();
  new MutationObserver(sync).observe(document.body || document.documentElement, {
    subtree: true,
    attributes: true,
    attributeFilter: [
      "class",
      "data-screen",
      "hidden",
      "data-state",
      "data-notes",
      "data-art",
      "data-step",
    ],
  });
  if (ctx) {
    new ResizeObserver(([e]) => {
      const { width, height } = e.contentRect;
      if (width > 0 && height > 0) layout(width, height);
    }).observe(scene);
    new IntersectionObserver(([e]) => ((visible = e.isIntersecting), paint(false))).observe(scene);
  }
  document.addEventListener("visibilitychange", () => paint(false));
  motion.addEventListener("change", () => ((key = ""), sync()));
  const move = (e) => {
    if (e.pointerType === "touch") return;
    const r = scene.getBoundingClientRect();
    ptr.tx = e.clientX - r.left;
    ptr.ty = e.clientY - r.top;
    if (!ptr.in) ((ptr.x = ptr.tx), (ptr.y = ptr.ty));
    ptr.in = true;
  };
  scene.addEventListener("pointermove", move, { passive: true });
  scene.addEventListener("pointerleave", () => (ptr.in = false), { passive: true });
  sync();
}
