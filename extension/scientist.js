// A small single-stroke alphabet. Each path starts where the chalk touches
// the slate. There are no transaction inputs or proof data in this scene.
const glyphs = {
  p: [18, "M4 8Q5 17 1 33", "M4 12C19-4 22 24 9 24Q5 24 4 20"],
  x: [17, "M2 10Q7 8 12 23L16 22", "M15 9Q6 22 1 24"],
  "(": [10, "M9 0Q-4 13 7 29"],
  ")": [10, "M3 0Q15 15 2 29"],
  "+": [19, "M1 15L18 14", "M10 6L9 23"],
  "=": [19, "M1 11L18 10", "M1 18L18 17"],
  "²": [11, "M1 3Q6-5 9 1Q10 4 1 10L10 9"],
  0: [16, "M9 1C-1 1-3 26 6 24C17 24 19 1 9 1"],
  1: [12, "M1 7L9 1 7 24", "M1 24L12 23"],
  2: [16, "M1 7Q6-2 12 2C22 7 4 20 1 24L15 23"],
  3: [16, "M1 4Q11-2 14 3Q16 9 6 12C19 10 15 23 7 24Q1 24 0 20"],
  4: [17, "M10 0L1 16 16 14", "M13 7L11 24"],
  5: [16, "M15 1L4 2 2 13Q9 8 13 12C19 21 5 28 0 22"],
  6: [16, "M14 1C4-2-6 29 9 24C23 18 12 4 2 16"],
  7: [16, "M2 2L16 1Q8 11 5 24", "M5 12L14 11"],
  8: [16, "M7 12C23 2 10-3 5 2S6 11 9 13C23 23 4 28 2 22Q0 17 7 12"],
  9: [16, "M14 7C12-7-5 7 4 13Q12 17 14 4Q14 15 6 25"],
};

function stroke(group, d, x = 0, y = 0, size = 1) {
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", d);
  path.setAttribute("transform", "translate(" + x + " " + y + ") scale(" + size + ")");
  group.append(path);
  const length = path.getTotalLength();
  const at = (t) => {
    const p = path.getPointAtLength(t * length);
    return [x + p.x * size, y + p.y * size];
  };
  return { path, length, at, start: at(0) };
}
function line(group, value, x, y, size) {
  const pen = [];
  for (const letter of value) {
    const [width, ...strokes] = glyphs[letter];
    for (const d of strokes) pen.push(stroke(group, d, x, y, size));
    x += (width + ("=+".includes(letter) ? 8 : 2)) * size;
  }
  return pen;
}

const ease = (t) => t * t * (3 - 2 * t);
const move = (from, to, t, lift = 0) => [
  from[0] + (to[0] - from[0]) * ease(t),
  from[1] + (to[1] - from[1]) * ease(t) - Math.sin(t * Math.PI) * lift,
];

// Program a sequence of real pen strokes interspersed with lifts and pauses.
// Each example loops independently of the payment clock.
function lesson(group, n) {
  group.replaceChildren();
  const actions = [];
  let time = 0,
    point;
  function add(duration, kind, at, extra = {}) {
    actions.push({ start: time, duration, kind, at, ...extra });
    time += duration;
    point = at(1);
  }
  function go(to, duration, kind = "lift", lift = 4) {
    const start = point;
    add(duration, kind, (t) => move(start, to, t, lift));
  }
  function write(row) {
    for (const stroke of row) {
      const distance = Math.hypot(stroke.start[0] - point[0], stroke.start[1] - point[1]);
      go(stroke.start, 55 + distance * 3);
      stroke.path.setAttribute("stroke-dasharray", stroke.length);
      stroke.path.setAttribute("stroke-dashoffset", stroke.length);
      add(55 + stroke.length * 5.8, "draw", stroke.at, { stroke });
    }
  }
  const square = n * n;
  const first = line(group, "p(" + n + ")=" + n + "²+1", 51, 181, 0.94);
  // Enter the scene partway through writing the first line.
  point = first[0].start;
  write(first);
  const opening = time * 0.62;
  go([182, 221], 400);
  write(line(group, "=" + square + "+1", 97, 237, 1.06));
  go([188, 282], 540);
  const answer = line(group, "=" + (square + 1), 110, 296, 1.14);
  for (const { path } of answer) path.setAttribute("stroke", "#ffe28c");
  write(answer);
  go([186, 328], 300);
  const ring = stroke(group, "M183 330 C123 353 73 300 125 288 S222 316 182 331 Q168 337 136 333");
  ring.path.setAttribute("stroke", "#ffcd6e");
  write([ring]);
  const tray = [102, 381];
  go([170, 357], 480, "idea");
  go([168, 358], 1300, "think", 2);
  go(tray, 520, "reach");
  go([68, 310], 410, "pickUp");
  for (let row = 0; row < 3; row++) {
    const y = 310 - 60 * row;
    if (row) go([point[0], y], 280, "wipeLift", 0);
    const start = point,
      end = [row === 1 ? 68 : 206, y];
    add(790, "wipe", (t) => move(start, end, t, 3), { row });
  }
  go(tray, 620, "putDown");
  go(first[0].start, 630, "return");
  return { actions, time, opening };
}

function pose(root) {
  const find = (id) => root.querySelector("#lab-" + id);
  const body = find("professor"),
    head = find("head"),
    grip = find("grip"),
    upper = find("upper"),
    lower = find("lower"),
    cuff = find("cuff");
  const chalk = find("writing"),
    eraser = find("erasing"),
    idea = find("idea"),
    steam = find("steam");
  const dust = find("dust"),
    held = find("block-held"),
    tray = find("block-tray");
  for (let i = 0; i < 7; i++) {
    const dot = document.createElementNS(root.namespaceURI, "circle");
    dot.setAttribute("r", 0.7 + (i % 3) * 0.4);
    dust.append(dot);
  }
  const translate = (x, y) => "translate(" + x + " " + y + ")";
  const angle = (dx, dy) => (Math.atan2(-dx, dy) * 180) / Math.PI;
  const transform = (node, value) => node.setAttribute("transform", value);
  return function ({ kind }, [x, y], t, time) {
    const isWiping = kind.startsWith("wipe") || kind === "pickUp" || kind === "putDown";
    const resting = kind === "pickUp" ? 1 - ease(t) : kind === "putDown" ? ease(t) : 0;
    tray.setAttribute("opacity", isWiping ? 0 : 1);
    transform(held, "rotate(" + 90 * resting + ") scale(" + (1 - 0.39 * resting) + " 1)");
    chalk.setAttribute("opacity", isWiping ? 0 : 1);
    eraser.setAttribute("opacity", isWiping ? 1 : 0);
    const aha =
      kind === "idea"
        ? ease(Math.min(t * 1.5, 1))
        : kind === "think"
          ? 1 - ease(Math.max(0, 4 * t - 3))
          : 0;
    const breath = Math.sin(time / 760);
    // Keep posture and steam continuous even when a new example starts.
    const lean = 4 * Math.sin(time / 1540) - 4;
    const lift = 2.1 * breath;
    const tilt = 2 * Math.sin(time / 980) + 2.8 * Math.sin(time / 2000) - 4 * aha;
    transform(body, translate(lean, lift));
    transform(head, "translate(342 286) rotate(" + tilt + ") scale(.94) translate(-342 -286)");
    transform(steam, translate(breath * 3, -3 * Math.sin(time / 631)));
    transform(grip, translate(x, y));
    const [sx, sy] = [294 + lean, 343 + lift];
    const [wx, wy] = [x + 32, y + 46];
    // Two linked sleeves, elbow on the low side of the shoulder-wrist axis.
    const dx = wx - sx,
      dy = wy - sy;
    const reach = Math.hypot(dx, dy);
    const height = Math.sqrt(Math.max(100, 115 ** 2 - reach ** 2 / 4));
    const ex = Math.min(sx - 30, (sx + wx) / 2 + (dy * height) / reach);
    const ey = Math.min(wy + 108, (sy + wy) / 2 - (dx * height) / reach);
    const joint = (a, b, u, v) =>
      translate(a, b) +
      " rotate(" +
      angle(u - a, v - b) +
      ") scale(1 " +
      Math.hypot(u - a, v - b) / 111 +
      ")";
    transform(upper, joint(sx, sy, ex, ey));
    transform(lower, joint(ex, ey, wx, wy));
    transform(
      cuff,
      translate(wx + (ex - wx) * 0.16, wy + (ey - wy) * 0.16) +
        " rotate(" +
        angle(wx - ex, wy - ey) +
        ")",
    );
    idea.setAttribute("opacity", aha);
    transform(idea, translate(243, 91 + breath * 2) + " scale(" + aha * (0.89 + 0.05 * breath) + ")");
    dust.setAttribute("opacity", kind === "draw" || isWiping ? 1 : 0);
    Array.from(dust.children).forEach((dot, i) => {
      const fall = (time / 550 + i * 0.83) % 1;
      dot.setAttribute("cx", x + Math.sin(i * 8.5) * fall * 23);
      dot.setAttribute("cy", y + fall * fall * 55);
      dot.setAttribute("opacity", (1 - fall) * 0.85);
    });
  };
}

export function startScientist(scene, paused) {
  const root = document.getElementById("scientist").content.firstElementChild.cloneNode(true);
  scene.prepend(root);
  scene.classList.add("studying");
  const updatePose = pose(root);
  const mask = root.querySelector("#lab-remaining");
  const group = root.querySelector("#lab-calculation");
  const fullBoard = "M45 150H255V350H45Z";
  line(root.querySelector("#lab-formula"), "p(x)=x²+1", 30, 93, 1.19);
  let example = 5;
  let page = lesson(group, example);
  let elapsed = page.opening,
    motionTime = elapsed,
    last,
    frame;
  let current = 0;
  function render() {
    if (elapsed >= page.time) {
      elapsed %= page.time;
      // Vary the substitution on each pass, cycling through 2 to 9.
      example = 2 + ((example - 2 + 3) % 8);
      page = lesson(group, example);
      current = 0;
      mask.setAttribute("d", fullBoard);
    }
    const { actions } = page;
    while (current + 1 < actions.length && elapsed >= actions[current + 1].start) {
      actions[current].stroke?.path.setAttribute("stroke-dashoffset", 0);
      current++;
    }
    const action = actions[current];
    const { stroke, kind, row } = action;
    const t = (elapsed - action.start) / action.duration;
    const pos = action.at(t);
    if (stroke) stroke.path.setAttribute("stroke-dashoffset", stroke.length * (1 - t));
    if (kind === "wipe") {
      const bottom = 280 - row * 60;
      const edge = pos[0] + (row === 1 ? -24 : 24);
      mask.setAttribute(
        "d",
        `M45 150H255V${bottom}H45Z M${edge} ${bottom}H${row === 1 ? 45 : 255}v67H${edge}Z`,
      );
    } else if (kind === "putDown" || kind === "return") mask.setAttribute("d", "");
    updatePose(action, pos, t, motionTime);
  }
  // Cap rendering at 30 fps. Neither a paused/background tab nor a
  // long proving frame should advance the drawing by a sudden jump.
  function tick(now) {
    if (last === undefined) last = now;
    const delta = now - last;
    if (delta >= 1000 / 30 - 1) {
      last = now;
      const step = Math.min(delta, 100);
      elapsed += step;
      motionTime += step;
      render();
    }
    frame = requestAnimationFrame(tick);
  }
  function sync() {
    cancelAnimationFrame(frame);
    last = undefined;
    if (!paused && !document.hidden) frame = requestAnimationFrame(tick);
  }
  mask.setAttribute("d", fullBoard);
  render();
  document.addEventListener("visibilitychange", sync);
  sync();
  return {
    pause(value) {
      paused = value;
      sync();
    },
    stop() {
      document.removeEventListener("visibilitychange", sync);
      cancelAnimationFrame(frame);
      root.remove();
      scene.classList.remove("studying");
    },
  };
}
