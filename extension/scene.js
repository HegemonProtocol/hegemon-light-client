// The scene: one cloud of fine particles that takes the shape of what the wallet is doing. The Hegemon
// mark while locked and at home, the mark with a fainter copy at backup, and one form per payment step.
// Particles fly from one form to the next. It reads DOM signals only, never wallet state:
//   body[data-screen], #wallet-balance[data-state][data-notes], #scene[data-step] (journey.js),
//   #scene.paused / .motion-ok and prefers-reduced-motion. The art stays cobalt on every network.
// It publishes what it drew for tests:
//   #scene[data-art]   the form on screen: mark, backup, notes, proof, chain or send
//   #art[data-dots]    particles drawn in the last frame
//   #art[data-frame]   a cheap hash of the last frame (equal frames, equal hashes)
//   #art[data-bounds]  left,top,right,bottom of the bright form in scene pixels
//   #art[data-ms]      average draw time in milliseconds

const MARK = [
  "M0 -1.2L-3.485 6.403A3.6 3.6 0 0 0 -2.93 7.592L0 1.2L2.93 7.592A3.6 3.6 0 0 0 3.485 6.403Z",
  "M-4.464 8.539L-6.279 12.5L6.279 12.5L4.464 8.539A5.4 5.4 0 0 1 3.751 9.384L4.721 11.5L-4.721 11.5L-3.751 9.384A5.4 5.4 0 0 1 -4.464 8.539Z",
  "M1.298 0.671A5 5 0 1 1 -1.298 0.671L-1.897 1.978A4 4 0 1 0 1.897 1.978Z",
];
const MARK_W = 12.558,
  MARK_H = 13.7,
  MARK_CY = 5.65; // the mark's geometry in path units, centred on y = 5.65
const IMAGES = ["notes", "proof", "chain"];
const STEP_ART = ["notes", "proof", "chain", "send"];
const MAX = 16000; // particles in a form; a pane uses a prefix of them
const DUST = 1100;
const MAX_NOTES = 24;
const HALO = 8; // particles around each of the wallet's notes
const LEVELS = 20;
const MORPH = 0.7; // seconds each particle takes to fly to the next form, after its own short delay
const SEND = 5.4; // seconds for one lap of the payment's point of light
const STATUS = {
  locked: "Locked. Every note in the pool looks the same.",
  open: "Unlocked on this device. Scan to find your notes.",
  scan: "Reading public notes with your key.",
  error: "The scan did not finish.",
  backup: "A second copy, encrypted with your passphrase.",
};
// Per mode: colour (0 drained, 1 cobalt), light, speed, scan sweep, notes.
const TARGET = {
  locked: [0, 0.9, 0.4, 0, 0],
  open: [1, 1, 1, 0, 0],
  scan: [1, 0.86, 1, 1, 0],
  notes: [1, 1, 1, 0, 1],
  error: [0, 0.74, 0.5, 0, 0],
  backup: [1, 0.96, 0.8, 0, 0],
  journey: [1, 1, 1, 0, 0],
};
const [COL, LIGHT, SPEED, SCAN, NOTES] = [0, 1, 2, 3, 4];
// Brightness to colour. Fixed values: testnet amber is for labels, never for the art.
const LIVE = [
  [0, "#3D68E0", 0.4],
  [0.32, "#5B93FF", 0.7],
  [0.6, "#B9D2FF", 0.9],
  [0.82, "#ECF3FF", 1],
  [1, "#FFFFFF", 1],
];
const DRAINED = [
  [0, "#3F485A", 0.36],
  [0.32, "#76829A", 0.58],
  [0.6, "#A3B1CC", 0.76],
  [0.82, "#D3DBEA", 0.9],
  [1, "#EEF2F8", 0.98],
];
const TAU = Math.PI * 2;
// kinds of particle in a form
const BODY = 0,
  ORBIT = 1,
  LIGHTS = 2,
  OFF = 3,
  RING = 4;

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const smooth = (a, b, v) => ((v = clamp((v - a) / (b - a), 0, 1)), v * v * (3 - 2 * v));
const hex = (s) => [1, 3, 5].map((i) => parseInt(s.slice(i, i + 2), 16));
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
function orbit(rx, ry, rot, w) {
  return { rx, ry, w, c: Math.cos(rot), s: Math.sin(rot) };
}
function blank(name, orbits = [], scale = 1) {
  const f = { name, orbits, scale, k: new Uint8Array(MAX), o: new Uint8Array(MAX) };
  for (const key of ["x", "y", "b", "z", "a"]) f[key] = new Float32Array(MAX);
  return f;
}

// Weighted random sampling of a luminance map: bright lines get many particles, dim glow a few.
// Positions are normalised so the content's larger side is 1, centred on 0.
function sampler(lum, W, box, gamma, rand, gain = 1) {
  const cdf = new Float64Array(lum.length);
  let acc = 0;
  for (let i = 0; i < lum.length; i++) cdf[i] = acc += lum[i] > 0 ? Math.pow(lum[i], gamma) : 0;
  const [x0, y0, x1, y1] = box,
    dim = Math.max(x1 - x0, y1 - y0),
    mx = (x0 + x1) / 2,
    my = (y0 + y1) / 2;
  return (f, i) => {
    const t = rand() * acc;
    let lo = 0,
      hi = cdf.length - 1;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (cdf[m] < t) lo = m + 1;
      else hi = m;
    }
    const l = lum[lo],
      spread = (1 - l) * 2.2; // dim areas scatter into dust
    f.x[i] = ((lo % W) + rand() + (rand() - 0.5) * spread - mx) / dim;
    f.y[i] = (((lo / W) | 0) + rand() + (rand() - 0.5) * spread - my) / dim;
    f.b[i] = Math.min(1, l * (0.55 + rand() * 0.75) * gain);
    f.z[i] = clamp((f.b[i] - 0.4) * 0.8 + (rand() - 0.5) * 0.9, -1, 1);
  };
}

function buildMark(copy) {
  const u = 28,
    pad = 16,
    W = Math.ceil(MARK_W * u) + pad * 2,
    H = Math.ceil(MARK_H * u) + pad * 2;
  const o = document.createElement("canvas");
  o.width = W;
  o.height = H;
  const g = o.getContext("2d", { willReadFrequently: true });
  g.setTransform(u, 0, 0, u, W / 2, H / 2 - MARK_CY * u);
  for (const d of MARK) g.fill(new Path2D(d));
  const px = g.getImageData(0, 0, W, H).data,
    cov = new Float32Array(W * H);
  for (let i = 0; i < cov.length; i++) cov[i] = px[i * 4 + 3] / 255;
  const soft = cov.slice();
  for (let pass = 0; pass < 2; pass++) (blur(soft, W, H, 4, 1, W), blur(soft, H, W, 4, W, 1));
  // bright edges like lines of light, a dim particle fill inside, a faint glow outside
  const lum = new Float32Array(W * H);
  for (let i = 0; i < lum.length; i++) {
    const c = cov[i],
      edge = 1 - smooth(0.55, 0.95, soft[i]);
    lum[i] = c > 0 ? c * (0.4 + 0.6 * edge) : 0.16 * soft[i] * soft[i];
  }
  const box = [
    W / 2 - (MARK_W / 2) * u,
    H / 2 - (MARK_H / 2) * u,
    W / 2 + (MARK_W / 2) * u,
    H / 2 + (MARK_H / 2) * u,
  ];
  const rand = seeded(copy ? 31 : 29),
    put = sampler(lum, W, box, 1.4, rand, 1.15);
  const f = blank(
    copy ? "backup" : "mark",
    copy
      ? [orbit(0.8, 0.2, -0.38, 0.045)]
      : [orbit(0.8, 0.2, -0.38, 0.045), orbit(0.64, 0.13, -1.05, -0.032)],
  );
  f.ringed = true; // its orbits shrink in the short phone band
  for (let i = 0; i < MAX; i++) {
    const r = rand();
    if (r < (copy ? 0.05 : 0.075)) {
      f.k[i] = ORBIT;
      f.o[i] = copy || rand() < 0.6 ? 0 : 1;
      f.a[i] = rand() * TAU;
      f.x[i] = (rand() - 0.5) * 0.014;
      f.b[i] = 0.14 + 0.62 * Math.pow(rand(), 4);
      continue;
    }
    put(f, i);
    if (copy && r < 0.33) {
      // the copy of the wallet: the same mark, offset behind and fainter
      f.x[i] = f.x[i] * 0.97 + 0.08;
      f.y[i] = f.y[i] * 0.97 - 0.06;
      f.b[i] *= 0.32;
      f.z[i] = -0.9 + 0.2 * rand();
    }
  }
  return f;
}

function buildImage(img, name) {
  const G = 420,
    W = G,
    H = Math.round((G * img.naturalHeight) / img.naturalWidth);
  const o = document.createElement("canvas");
  o.width = W;
  o.height = H;
  const g = o.getContext("2d", { willReadFrequently: true });
  g.drawImage(img, 0, 0, W, H);
  const d = g.getImageData(0, 0, W, H).data,
    lum = new Float32Array(W * H),
    floor = 0.06;
  let x0 = W,
    y0 = H,
    x1 = -1,
    y1 = -1;
  for (let i = 0; i < lum.length; i++) {
    const l = Math.max(0, (0.25 * d[i * 4] + 0.5 * d[i * 4 + 1] + 0.25 * d[i * 4 + 2]) / 255 - floor);
    lum[i] = l / (1 - floor);
    if (lum[i] > 0.05) {
      const x = i % W,
        y = (i / W) | 0;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  if (x1 < 0) throw new Error("empty");
  const rand = seeded(name.length * 131 + name.charCodeAt(0)),
    put = sampler(lum, W, [x0, y0, x1 + 1, y1 + 1], 1.6, rand, 1.3);
  const f = blank(name, [], name === "chain" ? 1.12 : 1);
  for (let i = 0; i < MAX; i++) {
    put(f, i);
    // proof: when this particle arrives while the lattice assembles, centre first
    if (name === "proof") f.a[i] = 0.25 * rand() + 1.15 * Math.min(1, Math.hypot(f.x[i], f.y[i]) / 0.62);
  }
  return f;
}

// The payment leaving: three thin orbits around a faint core, and one point of light with a trail.
function buildSend() {
  const rand = seeded(53),
    f = blank(
      "send",
      [orbit(0.5, 0.16, -0.38, 0.05), orbit(0.4, 0.3, 0.92, -0.032), orbit(0.54, 0.075, -1.18, 0.024)],
      1.08,
    );
  for (let i = 0; i < MAX; i++) {
    const r = rand();
    if (r < 0.2) {
      f.k[i] = RING;
      f.o[i] = r < 0.1 ? 0 : r < 0.15 ? 1 : 2;
      f.a[i] = rand() * TAU;
      f.x[i] = (rand() - 0.5) * 0.014;
      f.b[i] = (f.o[i] ? 0.16 : 0.3) + 0.62 * Math.pow(rand(), 3);
    } else if (r < 0.26) {
      f.k[i] = LIGHTS;
      const q = rand(),
        ang = rand() * TAU;
      let rad, tau, b;
      if (q < 0.12) ((tau = 0), (rad = rand() * 1.4), (b = 1));
      else if (q < 0.34) ((tau = 0), (rad = 1.5 + rand() * 6), (b = 0.36));
      else {
        tau = 0.03 + 0.85 * Math.pow(rand(), 1.3);
        rad = rand() * (0.6 + tau * 8);
        b = 0.9 * Math.pow(1 - tau / 0.9, 1.5);
      }
      f.a[i] = tau;
      f.x[i] = Math.cos(ang) * rad; // pixels around the point
      f.y[i] = Math.sin(ang) * rad;
      f.b[i] = b;
      f.z[i] = 0.6;
    } else if (r < 0.4) {
      // the pool the payment leaves: a faint core of points
      const ang = rand() * TAU,
        rad = 0.2 * Math.pow(rand(), 0.9);
      f.x[i] = Math.cos(ang) * rad;
      f.y[i] = Math.sin(ang) * rad * 0.94;
      f.b[i] = (0.1 + 0.6 * Math.pow(rand(), 4)) * (1 - rad / 0.24);
      f.z[i] = (rand() - 0.5) * 1.4;
    } else {
      f.k[i] = OFF; // not part of this form: they fade out where they land
      const ang = rand() * TAU,
        rad = 0.55 * Math.sqrt(rand());
      f.x[i] = Math.cos(ang) * rad;
      f.y[i] = Math.sin(ang) * rad;
    }
  }
  return f;
}

export function initScene(scene, source = (name) => "art-" + name + ".jpg") {
  const canvas = scene && scene.querySelector("#art");
  const ctx = canvas && canvas.getContext("2d");
  if (!ctx) return;
  const caption = scene.querySelector(".scene-caption");
  const label = scene.querySelector(".scene-label");
  const status = scene.querySelector("#scene-status");
  const button = document.getElementById("motion"); // the pause button, on the page
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  const forms = {};
  const images = {}; // name -> undefined (not asked), null (loading), true (ready), false (failed)
  const P = Float32Array.from(TARGET.locked); // eased mode parameters
  const T = Float32Array.from(TARGET.locked); // their targets
  const ptr = { x: 0, y: 0, tx: 0, ty: 0, on: 0, in: false, lx: 0, ly: 0 };
  const arrive = new Float64Array(MAX_NOTES).fill(Infinity);
  const pal = new Array(LEVELS);
  const live = LIVE.map(([at, c, a]) => [at, hex(c), a]),
    drained = DRAINED.map(([at, c, a]) => [at, hex(c), a]);

  // per particle constants: size, shimmer phase and speed, morph delay, two spare randoms
  const rand = seeded(11);
  const SZ = new Float32Array(MAX),
    PH = new Float32Array(MAX),
    FQ = new Float32Array(MAX),
    DL = new Float32Array(MAX),
    GR = new Float32Array(MAX),
    JT = new Float32Array(MAX);
  for (let i = 0; i < MAX; i++) {
    SZ[i] = 0.55 + 0.7 * rand();
    PH[i] = rand() * TAU;
    FQ[i] = 1.2 + 3.2 * rand();
    DL[i] = 0.22 * rand();
    GR[i] = rand();
    JT[i] = rand();
  }
  const DX = new Float32Array(DUST),
    DY = new Float32Array(DUST),
    DVX = new Float32Array(DUST),
    DVY = new Float32Array(DUST),
    DB = new Float32Array(DUST),
    DZ = new Float32Array(DUST);
  for (let i = 0; i < DUST; i++) {
    DX[i] = rand();
    DY[i] = rand();
    DVX[i] = (rand() - 0.5) * 0.004;
    DVY[i] = (rand() - 0.5) * 0.003 - 0.0015;
    DB[i] = 0.05 + 0.2 * Math.pow(rand(), 2);
    DZ[i] = rand() * 2 - 1;
  }
  const HX = new Float32Array(MAX_NOTES * HALO),
    HY = new Float32Array(MAX_NOTES * HALO);
  for (let i = 0; i < HX.length; i++) {
    const ang = rand() * TAU,
      rad = 1.3 + rand() * 3.4;
    HX[i] = Math.cos(ang) * rad;
    HY[i] = Math.sin(ang) * rad;
  }
  // live state: last position and light of each particle, where a morph started, the draw lists
  const CX = new Float32Array(MAX),
    CY = new Float32Array(MAX),
    CB = new Float32Array(MAX);
  const FX = new Float32Array(MAX),
    FY = new Float32Array(MAX),
    FB = new Float32Array(MAX);
  const CAP = MAX + DUST + MAX_NOTES * (HALO + 1);
  const OX = new Float32Array(CAP),
    OY = new Float32Array(CAP),
    OS = new Float32Array(CAP),
    OL = new Uint8Array(CAP),
    order = new Uint32Array(CAP),
    counts = new Uint32Array(LEVELS + 1);

  let L = null,
    shown = "",
    mode = "",
    key = "",
    noteCount = 0,
    morphAt = -Infinity,
    formStart = 0,
    pulse = -1,
    palCol = -1,
    visible = true,
    raf = 0,
    last = 0,
    clock = 0,
    frames = 0,
    cost = 0;

  function form(name) {
    if (forms[name]) return forms[name];
    if (name === "mark" || name === "backup") return (forms[name] = buildMark(name === "backup"));
    if (name === "send") return (forms[name] = buildSend());
    return null;
  }
  function load(name) {
    if (name in images) return;
    images[name] = null;
    const img = new Image();
    img.decoding = "async";
    img.src = source(name);
    img
      .decode()
      .then(() => {
        forms[name] = buildImage(img, name);
        images[name] = true;
      })
      .catch(() => (images[name] = false)) // no image: the mark stays
      .then(sync);
  }
  const ready = (name) => (IMAGES.includes(name) ? images[name] === true : true);

  function palette(c) {
    palCol = c;
    for (let l = 0; l < LEVELS; l++) {
      const t = (l + 0.5) / LEVELS,
        out = [0, 0, 0, 0];
      for (const [stops, k] of [
        [drained, 1 - c],
        [live, c],
      ]) {
        let j = 1;
        while (j < stops.length - 1 && t > stops[j][0]) j++;
        const [a, ca, aa] = stops[j - 1],
          [b, cb, ab] = stops[j],
          u = (t - a) / (b - a);
        for (let q = 0; q < 3; q++) out[q] += (ca[q] + (cb[q] - ca[q]) * u) * k;
        out[3] += (aa + (ab - aa) * u) * k;
      }
      pal[l] = `rgba(${out.slice(0, 3).map(Math.round).join(",")},${out[3].toFixed(3)})`;
    }
  }

  // Where things go: the form's size and centre, clear of the caption and the pause button.
  function layout() {
    const w = scene.clientWidth,
      h = scene.clientHeight;
    if (!w || !h) return void (L = null);
    const dpr = Math.min(2, devicePixelRatio || 1);
    if (canvas.width !== Math.round(w * dpr)) canvas.width = Math.round(w * dpr);
    if (canvas.height !== Math.round(h * dpr)) canvas.height = Math.round(h * dpr);
    const box = scene.getBoundingClientRect(),
      journey = scene.dataset.step !== undefined;
    let cap = null;
    if (caption && !journey)
      for (const el of caption.children) {
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) continue; // hidden, or kept only for screen readers
        const rect = [r.left - box.left, r.top - box.top, r.right - box.left, r.bottom - box.top];
        cap = cap
          ? [
              Math.min(cap[0], rect[0]),
              Math.min(cap[1], rect[1]),
              Math.max(cap[2], rect[2]),
              Math.max(cap[3], rect[3]),
            ]
          : rect;
      }
    const b = button && button.getBoundingClientRect(),
      tool =
        b && b.width
          ? [b.left - box.left, b.top - box.top, b.right - box.left, b.bottom - box.top]
          : null;
    const band = h < 280; // the short phone band: the caption keeps the left, the form sits right
    // The page may place the form: --art-x and --art-y (fractions of the layer), --art-size (a
    // fraction of its shorter side) and --art-clear (the right edge of the content column, which
    // the form keeps clear of). Without them the form sits centred, as in a pane of its own.
    const css = getComputedStyle(scene),
      v = (name, fallback) => {
        const n = parseFloat(css.getPropertyValue(name));
        return Number.isFinite(n) ? n : fallback;
      };
    const ax = v("--art-x", 0.5),
      ay = v("--art-y", 0.46),
      size = v("--art-size", 0.6),
      clear = v("--art-clear", 0);
    let S, cx, cy;
    if (band) {
      const left = cap ? cap[2] + 14 : w * 0.45,
        right = w - 14;
      S = Math.max(56, Math.min(h - 44, right - left, w * 0.56));
      cx = Math.max(left + S * 0.48, (left + right) / 2);
      cy = h / 2;
    } else {
      const top = cap ? cap[3] + 18 : 22,
        bottom = (tool ? tool[1] : h) - 10;
      S = Math.max(60, Math.min(Math.min(w, h) * size, bottom - top));
      cx = w * ax;
      if (clear > 0) {
        // beside the content column: shrink to the room on its right, then keep inside it
        S = Math.max(60, Math.min(S, w - clear - 48));
        cx = clamp(cx, clear + 24 + S / 2, w - 24 - S / 2);
      } else if (ax === 0.5) S = Math.min(S, w - 56);
      cy = clamp(h * ay, top + S / 2, bottom - S / 2);
    }
    // lines of light scale with the form's size, so the count follows it almost linearly
    const n = Math.round(clamp(14000 * Math.pow(S / 350, 1.1), 3200, MAX));
    const pad = 10;
    const keep = Float32Array.from(
      [cap, tool].filter(Boolean).flatMap(([a, b, c, d]) => [a - pad, b - pad, c + pad, d + pad]),
    );
    const old = L ? L.n : 0;
    if (L && (L.S !== S || L.cx !== cx || L.cy !== cy)) {
      // a morph in flight keeps its place relative to the form
      const k = S / L.S;
      for (let i = 0; i < old; i++) {
        FX[i] = cx + (FX[i] - L.cx) * k;
        FY[i] = cy + (FY[i] - L.cy) * k;
        CX[i] = cx + (CX[i] - L.cx) * k;
        CY[i] = cy + (CY[i] - L.cy) * k;
      }
    }
    L = { w, h, dpr, band, S, cx, cy, n, keep, ow: band ? 0.72 : 1, nd: Math.round(n * 0.065) };
    for (let i = old; i < n; i++) ((CX[i] = cx), (CY[i] = cy), (CB[i] = 0)); // new particles fade in
    L.notes = placeNotes();
    delete canvas.dataset.bounds; // the next frame reports the new layout
    frames = 0;
    paint(true);
  }
  // the caption and the pause button keep their ground: particles fade where they pass under them
  function kept(x, y) {
    const k = L.keep;
    let f = 1;
    for (let j = 0; j < k.length; j += 4)
      if (x > k[j] && x < k[j + 2] && y > k[j + 1] && y < k[j + 3]) {
        const e = Math.min(x - k[j], k[j + 2] - x, y - k[j + 1], k[j + 3] - y);
        f = Math.min(f, 1 - 0.9 * smooth(0, 22, e));
      }
    return f;
  }
  function placeNotes() {
    // a fixed seed: the same places for every wallet, never derived from an address or a name
    const { w, h, S, cx, cy, band } = L,
      rand = seeded(1729),
      out = [];
    for (let tries = 0; out.length < MAX_NOTES && tries < 1200; tries++) {
      const ang = rand() * TAU,
        rad = S * (band ? 0.5 + 0.35 * rand() : 0.6 + 0.42 * rand());
      const x = cx + Math.cos(ang) * rad * (band ? 1.25 : 1.1),
        y = cy + Math.sin(ang) * rad * (band ? 0.7 : 1);
      if (x < 14 || x > w - 14 || y < 14 || y > h - 14 || kept(x, y) < 1) continue;
      if (out.some((q) => Math.hypot(q[0] - x, q[1] - y) < (band ? 16 : 26))) continue;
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
    if (screen === "backup") m = "backup";
    else if (screen !== "wallet" && screen !== "ready") m = "locked";
    if (step !== undefined) m = "journey";
    const want =
      step !== undefined ? STEP_ART[Number(step)] || "mark" : m === "backup" ? "backup" : "mark";
    return { m, want, journey: step !== undefined, count: (bal && Number(bal.dataset.notes)) || 0 };
  }
  let journeyLaid = null,
    placed = "";
  function sync() {
    const css = getComputedStyle(scene),
      place = ["--art-x", "--art-y", "--art-size", "--art-clear"]
        .map((name) => css.getPropertyValue(name))
        .join();
    if (place !== placed) ((placed = place), layout()); // a view moved or resized the form
    const s = signals(),
      now = performance.now() / 1000;
    if (s.journey) IMAGES.forEach(load);
    else if (IMAGES.includes(s.want)) load(s.want);
    const art = ready(s.want) ? s.want : "mark";
    const next = [s.m, s.count, art, still()].join();
    if (next === key) return;
    key = next;
    if (art !== shown) {
      form(art);
      if (shown && !still()) {
        morphAt = now;
        if (L) (FX.set(CX), FY.set(CY), FB.set(CB));
      }
      shown = art;
      formStart = clock;
    }
    if (scene.dataset.art !== art) scene.dataset.art = art;
    const lit = s.m !== "locked" && s.m !== "error";
    if ((mode === "locked" || mode === "error") && lit) pulse = now; // colour floods in behind a ring
    if (!lit) pulse = -1;
    const nn = s.m === "notes" ? Math.min(MAX_NOTES, s.count) : 0;
    for (let i = 0; i < MAX_NOTES; i++)
      if (i >= nn) arrive[i] = Infinity;
      else if (arrive[i] === Infinity) arrive[i] = now + 0.2 + (i - Math.min(i, noteCount)) * 0.06;
    noteCount = nn;
    mode = s.m;
    T.set(TARGET[mode]);
    if (!s.journey) {
      let text = STATUS[mode] || "";
      if (mode === "notes")
        text = s.count
          ? `${s.count} ${s.count === 1 ? "note is" : "notes are"} yours.`
          : "No notes for this wallet yet.";
      const name = mode === "backup" ? "Backup" : "Shielded pool";
      if (label && label.textContent !== name) label.textContent = name;
      if (status && status.textContent !== text) status.textContent = text;
    }
    if (s.journey !== journeyLaid)
      ((journeyLaid = s.journey), layout()); // the caption came or went
    else paint(true);
  }

  // the pause button wins over the system setting once journey.js has set it up (paused / motion-ok)
  const still = () =>
    scene.classList.contains("paused") || (motion.matches && !scene.classList.contains("motion-ok"));
  function paint(changed) {
    if (!L || !shown) return stop();
    if (still() || !visible || document.hidden) {
      stop();
      if (changed || still()) (P.set(T), (morphAt = -Infinity), draw(true, 0));
    } else if (!raf) ((last = performance.now()), (raf = requestAnimationFrame(tick)));
  }
  function stop() {
    cancelAnimationFrame(raf);
    raf = 0;
  }
  // Keep the particle sweep near 20 fps while Compact workers are busy.
  // Allow 1 ms of jitter so three frames at 60 Hz still make one scan frame.
  const scanFrameMs = 1000 / 20;
  function tick(t) {
    if (mode === "scan" && t - last < scanFrameMs - 1) {
      raf = requestAnimationFrame(tick);
      return;
    }
    const dt = Math.min(0.05, (t - last) / 1000),
      k = 1 - Math.exp(-dt * 3.4);
    last = t;
    for (let i = 0; i < P.length; i++) P[i] += (T[i] - P[i]) * k;
    clock += dt * P[SPEED];
    const lag = 1 - Math.exp(-dt * 6);
    ptr.x += (ptr.tx - ptr.x) * lag;
    ptr.y += (ptr.ty - ptr.y) * lag;
    ptr.on += ((ptr.in ? 1 : 0) - ptr.on) * (1 - Math.exp(-dt * 4));
    draw(false, dt);
    raf = requestAnimationFrame(tick);
  }

  // the payment's point of light at form time c: along the orbit, then away toward the upper right
  let sx = 0,
    sy = 0,
    sa = 0;
  function sendAt(c, o) {
    const s = (((c % SEND) + SEND) % SEND) / SEND;
    let th = Math.PI / 2,
      out = 0;
    if (s < 0.7) th += 1.5 * Math.PI * (1 - s / 0.7);
    else out = (s - 0.7) / 0.3;
    const ex = o.rx * Math.cos(th),
      ey = o.ry * Math.sin(th);
    sx = ex * o.c - ey * o.s + 0.79 * out * out * 0.62;
    sy = ex * o.s + ey * o.c - 0.61 * out * out * 0.62;
    sa = s < 0.7 ? smooth(0, 0.07, s) : 1 - smooth(0.35, 1, out);
  }

  function draw(frozen, dt) {
    const t0 = performance.now(),
      now = t0 / 1000;
    const F = forms[shown];
    if (!F || !L) return;
    const { w, h, S, cx, cy, n, nd } = L;
    const t = frozen ? 0 : clock;
    if (P[COL] !== palCol && (frozen || Math.abs(P[COL] - palCol) > 0.004)) palette(P[COL]);
    // life: the cloud breathes, sways in depth and leans away from the pointer
    const on = frozen ? 0 : ptr.on,
      half = S / 2;
    const lx = -clamp((ptr.x - cx) / half, -1, 1) * 7 * on,
      ly = -clamp((ptr.y - cy) / half, -1, 1) * 7 * on;
    const ease = frozen ? 1 : 1 - Math.exp(-dt * 5);
    ptr.lx += (lx - ptr.lx) * ease;
    ptr.ly += (ly - ptr.ly) * ease;
    const sc = S * F.scale * (frozen ? 1 : 1 + 0.012 * Math.sin((t / 6) * TAU));
    const px = ptr.lx + (frozen ? 0 : Math.sin((t / 9) * TAU) * 2.6),
      py = ptr.ly + (frozen ? 0 : Math.sin((t / 7) * TAU) * 1.5);
    const light = P[LIGHT],
      m = frozen ? Infinity : now - morphAt,
      morphing = m < MORPH + 0.25;
    // per form motion
    const fc = t - formStart;
    const proof = shown === "proof",
      chain = shown === "chain" && !frozen ? ((fc % 3.8) / 2.8) * 1.3 - 0.15 : -9;
    const ow = F.ringed ? L.ow : 1,
      orbits = F.orbits.map((o) => ({ ...o, rx: o.rx * ow, ry: o.ry * ow }));
    const sendC = frozen ? SEND * 0.42 : fc;
    // scene lights: the scan sweep, the unlock ring, the pointer
    const scan = P[SCAN] > 0.01 && !frozen,
      scanX = ((t % 2.6) / 2.6) * w * 1.4 - w * 0.2,
      scanK = 1 / (w * 0.07);
    const maxD = Math.hypot(Math.max(cx, w - cx), Math.max(cy, h - cy)) + 60,
      ring = pulse < 0 || frozen ? -1 : (now - pulse) * (maxD / 1.4);
    if (ring > maxD) pulse = -1;
    const pointer = on > 0.01;
    let d = 0,
      hash = 0x811c9dc5,
      bx0 = Infinity,
      by0 = Infinity,
      bx1 = -Infinity,
      by1 = -Infinity;
    counts.fill(0);
    const push = (x, y, b, s) => {
      const lev = b >= 1 ? LEVELS - 1 : (b * LEVELS) | 0;
      OX[d] = x;
      OY[d] = y;
      OS[d] = s;
      OL[d] = lev;
      counts[lev + 1]++;
      hash = Math.imul(hash ^ (((x * 2) | 0) + ((y * 2) | 0) * 8192 + lev * 67108864), 16777619);
      d++;
    };
    const { k: K, x: NX, y: NY, b: NB, z: NZ, a: NA, o: NO } = F;
    for (let i = 0; i < n; i++) {
      const kind = K[i];
      let X = NX[i],
        Y = NY[i],
        B = NB[i],
        Z = NZ[i],
        jx = 0,
        jy = 0;
      if (kind === BODY) {
        if (proof) {
          // the lattice assembles from the edges, holds, loosens softly and starts again
          const c = ((frozen ? 4 : fc + 2.8) + JT[i] * 1.2) % 8,
            come = smooth(0, 1.2, c - NA[i]),
            go = smooth(6.2, 8, c);
          const r = Math.hypot(X, Y) || 1e-3,
            far = (1 - come) * (0.8 + 0.35 * GR[i]) + go * 0.05;
          X += (X / r) * far;
          Y += (Y / r) * far;
          B *= come * Math.sqrt(come) * (1 - go);
        } else if (chain > -1) {
          const e = (X + 0.5 - chain) / 0.07;
          B += Math.exp(-e * e) * 0.5 * (0.3 + B);
        }
      } else if (kind === ORBIT || kind === RING) {
        const o = orbits[NO[i]],
          th = NA[i] + o.w * t,
          sn = Math.sin(th),
          ex = o.rx * Math.cos(th) * (1 + X),
          ey = o.ry * sn * (1 + X);
        X = ex * o.c - ey * o.s;
        Y = ex * o.s + ey * o.c;
        Z = sn;
        B *= 0.55 + 0.45 * sn;
      } else if (kind === LIGHTS) {
        sendAt(sendC - NA[i], orbits[0]);
        jx = X;
        jy = Y;
        X = sx;
        Y = sy;
        B *= sa;
      } else B = 0;
      let x = cx + X * sc + jx + px * Z,
        y = cy + Y * sc + jy + py * Z;
      B *= light;
      let flying = false;
      if (morphing) {
        const u = clamp((m - DL[i]) / MORPH, 0, 1);
        if (u < 1) {
          flying = true;
          const e = u < 0.5 ? 4 * u * u * u : 1 - Math.pow(2 - 2 * u, 3) / 2,
            ax = FX[i],
            ay = FY[i],
            vx = x - ax,
            vy = y - ay,
            curl = (GR[i] - 0.5) * 0.5 * Math.sin(Math.PI * e);
          x = ax + vx * e - vy * curl;
          y = ay + vy * e + vx * curl;
          B = FB[i] + (B - FB[i]) * e;
        }
      }
      CX[i] = x;
      CY[i] = y;
      CB[i] = B;
      if (B < 0.012) continue;
      // every particle shimmers and wobbles a little
      const sh = Math.sin(t * FQ[i] + PH[i]);
      B *= 0.8 + 0.2 * sh;
      if (!frozen) {
        x += sh * 0.3;
        y += Math.sin(t * FQ[i] * 0.7 + PH[i] * 1.7) * 0.3;
      }
      let add = 0;
      if (scan) {
        const e = (x - scanX) * scanK;
        add += Math.exp(-e * e) * P[SCAN] * 0.45;
      }
      if (ring >= 0) {
        const e = (Math.hypot(x - cx, y - cy) - ring) / 40;
        add += Math.exp(-e * e) * 0.6 * (1 - ring / maxD);
      }
      if (pointer) {
        const dx = x - ptr.x,
          dy = y - ptr.y,
          d2 = (dx * dx + dy * dy) / 8100;
        if (d2 < 1) add += (1 - d2) * (1 - d2) * on * 0.38;
      }
      B += add * (0.3 + B);
      if ((kind === BODY || kind === RING) && B > 0.3 && !flying) {
        if (x < bx0) bx0 = x;
        if (x > bx1) bx1 = x;
        if (y < by0) by0 = y;
        if (y > by1) by1 = y;
      }
      B *= kept(x, y);
      if (B < 0.012) continue;
      // a few particles are larger sparks, as in the site's mark
      push(x, y, B, Math.min(2.4, SZ[i] + Math.min(B, 1) * 0.6 + (JT[i] > 0.985 ? 0.9 : 0)));
    }
    // dust drifting through the pane
    for (let i = 0; i < nd; i++) {
      let x = (DX[i] + DVX[i] * t) % 1,
        y = (DY[i] + DVY[i] * t) % 1;
      x = (x < 0 ? x + 1 : x) * w + px * DZ[i] * 0.6;
      y = (y < 0 ? y + 1 : y) * h + py * DZ[i] * 0.6;
      const B =
        DB[i] * (0.7 + 0.3 * Math.sin(t * FQ[i] * 0.6 + PH[i])) * (0.6 + 0.4 * light) * kept(x, y);
      if (B > 0.012) push(x, y, B, SZ[i] * 0.9);
    }
    // the wallet's own notes: bright ice white points with a small halo
    if (P[NOTES] > 0.01 && noteCount)
      for (let j = 0; j < noteCount && j < L.notes.length; j++) {
        const [x, y, speed, phase] = L.notes[j],
          age = now - arrive[j];
        const a = (frozen ? 1 : smooth(0, 0.5, age)) * P[NOTES];
        if (a <= 0) continue;
        const tw = frozen ? 0.85 : 0.75 + 0.25 * Math.sin(now * speed + phase),
          flash = frozen ? 0 : Math.max(0, 1 - age / 0.8) * a;
        push(x, y, Math.min(1, a * (0.7 + 0.3 * tw) + flash), 1.5 + flash * 0.6);
        for (let q = j * HALO; q < (j + 1) * HALO; q++)
          push(x + HX[q] * (1 + flash), y + HY[q] * (1 + flash), a * (0.22 + 0.2 * tw), 0.7);
      }
    // counting sort by colour, then one path and one fill per colour, added like light
    for (let b = 1; b <= LEVELS; b++) counts[b] += counts[b - 1];
    for (let i = 0; i < d; i++) order[counts[OL[i]]++] = i;
    ctx.setTransform(L.dpr, 0, 0, L.dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.globalCompositeOperation = "lighter";
    for (let b = 0, j = 0; b < LEVELS; b++) {
      const end = counts[b];
      if (end === j) continue;
      ctx.fillStyle = pal[b];
      ctx.beginPath();
      for (; j < end; j++) {
        const i = order[j],
          s = OS[i];
        ctx.rect(OX[i] - s / 2, OY[i] - s / 2, s, s);
      }
      ctx.fill();
    }
    ctx.globalCompositeOperation = "source-over";
    const ms = performance.now() - t0;
    cost = cost ? cost * 0.95 + ms * 0.05 : ms;
    if (frozen || frames++ % 6 === 0) {
      canvas.dataset.dots = d;
      canvas.dataset.frame = (hash >>> 0).toString(16);
      canvas.dataset.ms = cost.toFixed(2);
      canvas.dataset.bounds = bx1 >= bx0 ? [bx0, by0, bx1, by1].map(Math.round).join() : "";
    }
  }

  palette(0);
  new MutationObserver(sync).observe(document.body || document.documentElement, {
    subtree: true,
    attributes: true,
    attributeFilter: [
      "class",
      "data-screen",
      "data-tab",
      "data-layout",
      "hidden",
      "data-state",
      "data-notes",
      "data-step",
    ],
  });
  const resize = new ResizeObserver(() => layout());
  resize.observe(scene);
  if (caption) resize.observe(caption);
  new IntersectionObserver(([e]) => ((visible = e.isIntersecting), paint(false))).observe(scene);
  document.addEventListener("visibilitychange", () => paint(false));
  motion.addEventListener("change", () => ((key = ""), sync()));
  // The layer sits behind the page and takes no pointer events, so follow the pointer on the page.
  window.addEventListener(
    "pointermove",
    (e) => {
      if (e.pointerType === "touch") return;
      const r = scene.getBoundingClientRect();
      ptr.tx = e.clientX - r.left;
      ptr.ty = e.clientY - r.top;
      if (!ptr.in) ((ptr.x = ptr.tx), (ptr.y = ptr.ty));
      ptr.in = true;
    },
    { passive: true },
  );
  document.documentElement.addEventListener("pointerleave", () => (ptr.in = false), { passive: true });
  sync();
  setTimeout(() => IMAGES.forEach(load), 400); // decode the payment forms ahead, once
}
