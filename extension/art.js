// Dot-matrix objects drawn in the scene: a vault when locked, a key at backup and one object per
// payment step. Each object is a greyscale image sampled on a fixed dot grid; the image drifts under
// the grid. It reads DOM signals only and publishes what it drew for tests:
//   #scene[data-art]   the object on screen ("" when the pool field shows on its own)
//   #art[data-dots]    object dots drawn in the last frame
//   #art[data-frame]   a cheap hash of the last frame (equal frames, equal hashes)
//   #art[data-bounds]  left,top,right,bottom of the drawn dots in scene pixels
//   #art[data-ms]      average draw time in milliseconds

const NAMES = ["vault", "key", "notes", "proof", "chain", "send"];
const STEP_ART = ["notes", "proof", "chain", "send"];
const LOCKED = new Set(["create", "restore", "unlock"]);
const LEVELS = 20;
const FADE = 0.6; // seconds for an object to dissolve in or out
const SEND_HEADING = [0.78, -0.62];
const TAU = Math.PI * 2;

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const smooth = (a, b, v) => ((v = clamp((v - a) / (b - a), 0, 1)), v * v * (3 - 2 * v));
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
const rgb = (s, fallback) => {
  const m = /^\s*#([0-9a-f]{6})\s*$/i.exec(s || "") || /#([0-9a-f]{6})/i.exec(fallback);
  const n = parseInt(m[1], 16);
  return [n >> 16, (n >> 8) & 255, n & 255];
};
const hex = (c) => "#" + c.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");

export function initArt(scene, source = (name) => "art-" + name + ".jpg") {
  const canvas = scene && scene.querySelector("#art");
  const ctx = canvas && canvas.getContext("2d");
  if (!ctx) return;
  const caption = scene.querySelector(".scene-caption");
  const tools = scene.querySelector(".scene-tools");
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  const images = {}; // name -> { img, box, lo, hi } once decoded, false if it failed
  const maps = {}; // name -> luminance map for the current layout
  const layers = []; // objects on screen: { name, k (presence), on }
  const ptr = { x: 0, y: 0, tx: 0, ty: 0, on: 0, in: false, lx: 0, ly: 0 };
  const pal = new Array(LEVELS);
  let L = null;
  let target = "",
    testnet = null,
    visible = true,
    raf = 0,
    last = 0,
    clock = 0,
    frames = 0,
    cost = 0;
  let X = new Float32Array(0),
    Y = X,
    R = X,
    B = new Uint8Array(0),
    order = new Uint32Array(0);
  const counts = new Uint32Array(LEVELS + 1);

  function readColours() {
    const cs = getComputedStyle(scene);
    const v = (name, fallback) => rgb(cs.getPropertyValue(name), fallback);
    const lo = v("--acc-lo", "#2447B8"),
      acc = v("--acc", "#5B93FF"),
      hi = v("--acc-hi", "#B9D2FF"),
      ink = v("--ink", "#05060A");
    // dark planes fade toward the ground, mid tones sit on the accent, only the brightest reach ice
    const stops = [
      [0, mix(lo, ink, 0.55)],
      [0.16, lo],
      [0.46, acc],
      [0.8, hi],
      [1, mix(hi, [255, 255, 255], 0.8)],
    ];
    for (let i = 0; i < LEVELS; i++) {
      const t = i / (LEVELS - 1);
      let j = 1;
      while (j < stops.length - 1 && t > stops[j][0]) j++;
      const [a, ca] = stops[j - 1],
        [b, cb] = stops[j];
      pal[i] = hex(mix(ca, cb, (t - a) / (b - a)));
    }
  }

  function load(name) {
    if (name in images) return;
    images[name] = null; // loading
    const img = new Image();
    img.decoding = "async";
    img.src = source(name);
    img
      .decode()
      .then(() => {
        const n = img.naturalWidth,
          m = img.naturalHeight,
          o = document.createElement("canvas");
        o.width = n;
        o.height = m;
        const g = o.getContext("2d", { willReadFrequently: true });
        g.drawImage(img, 0, 0);
        const d = g.getImageData(0, 0, n, m).data,
          hist = new Uint32Array(256);
        let x0 = n,
          y0 = m,
          x1 = 0,
          y1 = 0,
          count = 0;
        for (let y = 0, i = 1; y < m; y++)
          for (let x = 0; x < n; x++, i += 4) {
            const v = d[i];
            if (v <= 12) continue;
            hist[v]++;
            count++;
            if (x < x0) x0 = x;
            if (x > x1) x1 = x;
            if (y < y0) y0 = y;
            if (y > y1) y1 = y;
          }
        if (!count) throw new Error("empty");
        let lo = 13,
          hi = 255;
        for (let v = 13, acc = 0; v < 256; v++) {
          acc += hist[v];
          if (acc < count * 0.02) lo = v;
          if (acc < count * 0.995) hi = v;
        }
        images[name] = { img, box: [x0, y0, x1 + 1, y1 + 1], lo, hi };
        sync();
      })
      .catch(() => {
        images[name] = false; // no art for this one: the plain field stays
        sync();
      });
  }

  function wanted() {
    const step = scene.dataset.step;
    if (step !== undefined) return STEP_ART[Number(step)] || "";
    const screen = document.body && document.body.dataset.screen;
    if (LOCKED.has(screen)) return "vault";
    if (screen === "backup") return "key";
    return "";
  }

  function layout() {
    const w = scene.clientWidth,
      h = scene.clientHeight;
    if (!w || !h) return (L = null);
    const dpr = Math.min(2, devicePixelRatio || 1);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const box = scene.getBoundingClientRect();
    const band = h < 280; // the short phone band: the caption keeps the left, the object sits right
    const journey = scene.dataset.step !== undefined; // the caption is hidden while paying
    const cap = caption && !journey ? caption.getBoundingClientRect() : null;
    const foot = tools ? tools.offsetHeight : 64;
    let size, boxW, cx, cy, p;
    if (band) {
      const left = cap ? cap.right - box.left + 12 : w * 0.4;
      size = boxW = Math.max(60, Math.min(h - 28, w - left - 14, w * 0.56));
      cx = Math.max(left + size / 2, w - 16 - size / 2 - (w - left - 14 - size) * 0.35);
      cy = h / 2;
      p = 4;
    } else {
      const top = cap ? cap.bottom - box.top + 20 : 20,
        bottom = h - foot + 4;
      size = Math.max(80, Math.min(Math.min(w, h) * 0.7, w - 48, bottom - top));
      cx = w / 2;
      cy = clamp((top + bottom) / 2 - h * 0.015, top + size / 2, bottom - size / 2);
      p = size < 360 ? 5 : 6;
      boxW = Math.min(size * 1.06, w - 96); // wide objects (the chain, the dart) get a little more width
    }
    const row = p * 0.866,
      cols = Math.ceil(w / p) + 1,
      rows = Math.ceil(h / row) + 1;
    const H = new Float32Array(cols * rows);
    let seed = 0x2f6b;
    for (let i = 0; i < H.length; i++) {
      seed = (Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) | 0;
      H[i] = ((seed ^ (seed >>> 13)) >>> 0) / 4294967296;
    }
    L = { w, h, dpr, band, size, boxW, cx, cy, p, row, cols, rows, H };
    L.key = [w, h, size, boxW, cx, cy, p].join();
    for (const name in maps) if (maps[name].key !== L.key) delete maps[name];
    paint(true);
  }

  // The object's luminance at the dot pitch: crop to the object, fit the box, soften by a third of a
  // dot so edges anti-alias, then a light level stretch (the sources are already stretched).
  function map(name) {
    const src = images[name];
    if (!L || !src) return null;
    if (maps[name]) return maps[name];
    const { size, p } = L,
      [x0, y0, x1, y1] = src.box,
      s = Math.min(L.boxW / (x1 - x0), size / (y1 - y0)),
      pad = Math.ceil(p);
    const mw = Math.ceil((x1 - x0) * s) + pad * 2,
      mh = Math.ceil((y1 - y0) * s) + pad * 2;
    const o = document.createElement("canvas");
    o.width = mw;
    o.height = mh;
    const g = o.getContext("2d", { willReadFrequently: true });
    g.filter = "blur(" + (p * 0.3).toFixed(2) + "px)";
    g.drawImage(src.img, x0, y0, x1 - x0, y1 - y0, pad, pad, (x1 - x0) * s, (y1 - y0) * s);
    const d = g.getImageData(0, 0, mw, mh).data,
      lum = new Float32Array(mw * mh),
      lo = src.lo * 0.6,
      span = src.hi - lo;
    for (let i = 0; i < lum.length; i++) {
      const v = d[i * 4 + 1];
      lum[i] = v <= 12 ? 0 : clamp((v - lo) / span, 0.05, 1);
    }
    return (maps[name] = { key: L.key, lum, mw, mh, x0: L.cx - mw / 2, y0: L.cy - mh / 2 });
  }

  function sync() {
    if (testnet !== document.body.classList.contains("testnet")) {
      testnet = document.body.classList.contains("testnet");
      readColours();
    }
    const want = wanted();
    if (want) load(want);
    if (scene.dataset.step !== undefined) STEP_ART.forEach(load); // decode the next steps ahead
    const ready = want && images[want] ? want : "";
    if (scene.dataset.art !== ready) scene.dataset.art = ready;
    if (ready !== target) {
      target = ready;
      for (const l of layers) l.on = l.name === target;
      if (target && !layers.some((l) => l.name === target))
        layers.push({ name: target, k: 0, on: true });
      layout(); // the caption may have come or gone; layout() repaints
    } else paint(true);
  }

  const still = () =>
    scene.classList.contains("paused") || (motion.matches && !scene.classList.contains("motion-ok"));
  function paint(changed) {
    if (!L) return stop();
    if (still() || !visible || document.hidden) {
      stop();
      if (changed || still()) {
        for (let i = layers.length - 1; i >= 0; i--)
          if (layers[i].on) layers[i].k = 1;
          else layers.splice(i, 1);
        draw(true);
      }
    } else if (!raf && layers.length) ((last = performance.now()), (raf = requestAnimationFrame(tick)));
  }
  function stop() {
    cancelAnimationFrame(raf);
    raf = 0;
  }
  function tick(t) {
    const dt = Math.min(0.05, (t - last) / 1000);
    last = t;
    clock += dt;
    for (let i = layers.length - 1; i >= 0; i--) {
      const l = layers[i];
      l.k = clamp(l.k + (l.on ? dt : -dt) / FADE, 0, 1);
      if (!l.on && l.k <= 0) layers.splice(i, 1);
    }
    const lag = 1 - Math.exp(-dt * 7);
    ptr.x += (ptr.tx - ptr.x) * lag;
    ptr.y += (ptr.ty - ptr.y) * lag;
    ptr.on += ((ptr.in ? 1 : 0) - ptr.on) * (1 - Math.exp(-dt * 4));
    draw(false, dt);
    raf = layers.length ? requestAnimationFrame(tick) : 0;
  }

  function grow(n) {
    if (X.length >= n) return;
    n = Math.ceil(n * 1.25);
    ((X = new Float32Array(n)), (Y = new Float32Array(n)), (R = new Float32Array(n)));
    ((B = new Uint8Array(n)), (order = new Uint32Array(n)));
  }

  function draw(frozen, dt = 0) {
    const t0 = performance.now();
    ctx.setTransform(L.dpr, 0, 0, L.dpr, 0, 0);
    ctx.clearRect(0, 0, L.w, L.h);
    const { p, row, cols, rows, H, size, cx, cy } = L;
    const t = frozen ? 0 : clock;
    // the pointer: the object leans a few px away, dots near it swell and brighten
    const half = size / 2,
      on = frozen ? 0 : ptr.on;
    const lx = -clamp((ptr.x - cx) / half, -1, 1) * 5 * on,
      ly = -clamp((ptr.y - cy) / half, -1, 1) * 5 * on;
    ptr.lx += (lx - ptr.lx) * (frozen ? 1 : 1 - Math.exp(-dt * 5));
    ptr.ly += (ly - ptr.ly) * (frozen ? 1 : 1 - Math.exp(-dt * 5));
    // idle life: a slow bob and a light band that sweeps across every few seconds
    const bobX = Math.sin((t / 11) * TAU) * 1.4,
      bobY = Math.sin((t / 7) * TAU) * 3.2;
    const sweepT = t % 6.5,
      sweep = frozen || sweepT > 2 ? -9 : -0.3 + (sweepT / 2) * 1.9;
    let n = 0,
      hash = 0x811c9dc5,
      bx0 = Infinity,
      by0 = Infinity,
      bx1 = -Infinity,
      by1 = -Infinity;
    counts.fill(0);
    for (const layer of layers) {
      const m = map(layer.name);
      if (!m) continue;
      const k = layer.k,
        name = layer.name;
      // per object accents
      let ox = bobX + ptr.lx,
        oy = bobY + ptr.ly,
        front = 2,
        fade = 1,
        pulse = -9;
      if (name === "send" && !frozen) {
        const c = t % 6.4,
          e = c < 2.6 ? smooth(0, 2.6, c) : 1 - smooth(2.6, 6.4, c);
        ox += SEND_HEADING[0] * 16 * e;
        oy += SEND_HEADING[1] * 16 * e;
      }
      if (name === "proof" && !frozen) {
        const c = t % 9;
        front = c < 3.4 ? -0.15 + smooth(0, 3.4, c) * 1.3 : 2;
        fade = c < 7.8 ? 1 : 1 - smooth(7.8, 9, c);
      }
      if (name === "chain" && !frozen) {
        const c = t % 4.2;
        pulse = c < 2.6 ? -0.15 + (c / 2.6) * 1.3 : -9;
      }
      const { lum, mw, mh } = m,
        ax = m.x0 + ox,
        ay = m.y0 + oy;
      const r0 = Math.max(0, Math.floor((ay - p) / row)),
        r1 = Math.min(rows - 1, Math.ceil((ay + mh + p) / row));
      const c0 = Math.max(0, Math.floor((ax - p) / p) - 1),
        c1 = Math.min(cols - 1, Math.ceil((ax + mw + p) / p));
      grow(n + (r1 - r0 + 1) * (c1 - c0 + 1));
      const inv = 1 / size;
      for (let r = r0; r <= r1; r++) {
        const y = p / 2 + r * row,
          sy = y - ay;
        if (sy < 0 || sy >= mh - 1) continue;
        const iy = sy | 0,
          fy = sy - iy,
          ny = sy / mh,
          shift = r & 1 ? p / 2 : 0;
        for (let c = c0; c <= c1; c++) {
          const x = p / 2 + c * p + shift,
            sx = x - ax;
          if (sx < 0 || sx >= mw - 1) continue;
          const ix = sx | 0,
            j = iy * mw + ix;
          const a = lum[j],
            b = lum[j + 1],
            top = a + (b - a) * (sx - ix);
          const l = top + (lum[j + mw] + (lum[j + mw + 1] - lum[j + mw]) * (sx - ix) - top) * fy;
          if (l < 0.03) continue;
          const hs = H[r * cols + c];
          // scattered dissolve: every dot has its own moment to appear and to leave
          let vis = k >= 1 ? 1 : smooth(hs * 0.6, hs * 0.6 + 0.4, k);
          if (vis <= 0.02) continue;
          let light = 0,
            swell = 0,
            dim = 1;
          if (sweep > -1) {
            const u = (x - (cx - half)) * inv + (y - (cy - half)) * inv * 0.45 - sweep,
              f = Math.exp(-u * u * 90);
            light += f * 0.26;
            swell += f * 0.07;
          }
          if (on > 0.01) {
            const dx = x - ptr.x,
              dy = y - ptr.y,
              d2 = (dx * dx + dy * dy) / 9000;
            if (d2 < 1) {
              const f = (1 - d2) * (1 - d2) * on;
              light += f * 0.3;
              swell += f * 0.09;
            }
          }
          if (front < 2 || fade < 1) {
            // proof: the crystal builds from the bottom up, holds, then softly starts again
            const up = 1 - ny,
              built = smooth(0, 0.1, front - up - hs * 0.06) * smooth(hs * 0.5, hs * 0.5 + 0.5, fade);
            const e = (up - front) / 0.05;
            light += Math.exp(-e * e) * 0.32 * (front < 2 ? 1 : 0);
            dim = 0.3 + 0.7 * built;
          }
          if (pulse > -1) {
            // chain: a pulse runs along the row of blocks
            const e = (sx / mw - pulse) / 0.08;
            const f = Math.exp(-e * e);
            light += f * 0.36;
            swell += f * 0.08;
          }
          const lv = clamp(l * (0.35 + 0.65 * dim) + light, 0, 1);
          const rad = Math.min(p * 0.56, p * (0.14 + 0.36 * Math.pow(l, 0.8) + swell) * vis * dim);
          if (rad < 0.25) continue;
          if (x - rad < bx0) bx0 = x - rad;
          if (x + rad > bx1) bx1 = x + rad;
          if (y - rad < by0) by0 = y - rad;
          if (y + rad > by1) by1 = y + rad;
          X[n] = x;
          Y[n] = y;
          R[n] = rad;
          const lev = Math.min(LEVELS - 1, (lv * LEVELS) | 0);
          B[n] = lev;
          counts[lev + 1]++;
          hash = Math.imul(hash ^ (((rad * 16) | 0) + lev * 4096 + c * 65536 + r), 16777619);
          n++;
        }
      }
    }
    for (let b = 1; b <= LEVELS; b++) counts[b] += counts[b - 1];
    for (let i = 0; i < n; i++) order[counts[B[i]]++] = i;
    for (let b = 0, j = 0; b < LEVELS; b++) {
      const end = counts[b];
      if (end === j) continue;
      ctx.fillStyle = pal[b];
      ctx.beginPath();
      for (; j < end; j++) {
        const i = order[j],
          r = R[i];
        ctx.moveTo(X[i] + r, Y[i]);
        ctx.arc(X[i], Y[i], r, 0, TAU);
      }
      ctx.fill();
    }
    const ms = performance.now() - t0;
    cost = cost ? cost * 0.95 + ms * 0.05 : ms;
    if (frozen || frames++ % 6 === 0) {
      canvas.dataset.dots = n;
      canvas.dataset.frame = (hash >>> 0).toString(16);
      canvas.dataset.ms = cost.toFixed(2);
      canvas.dataset.bounds = n ? [bx0, by0, bx1, by1].map(Math.round).join() : "";
    }
  }

  readColours();
  new MutationObserver(sync).observe(document.body || document.documentElement, {
    subtree: true,
    attributes: true,
    attributeFilter: ["class", "data-screen", "data-step"],
  });
  const resize = new ResizeObserver(() => layout());
  resize.observe(scene);
  if (caption) resize.observe(caption);
  new IntersectionObserver(([e]) => ((visible = e.isIntersecting), paint(false))).observe(scene);
  document.addEventListener("visibilitychange", () => paint(false));
  motion.addEventListener("change", () => paint(true));
  scene.addEventListener(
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
  scene.addEventListener("pointerleave", () => (ptr.in = false), { passive: true });
  for (const name of NAMES) if (name === wanted()) load(name);
  sync();
}
