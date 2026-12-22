// Each step is entered by the payment flow. No time-based stage transitions.
// #scene[data-step] tells the scene which step runs; art.js and field.js draw from it.
const stages = [
  ["Checking your balance", "Checking your notes and available funds before proving."],
  [
    "Building your proof",
    "Your device is generating and checking a STARK proof for this payment. This usually takes about five minutes.",
  ],
  [
    "Checking the reference",
    "Your proof is ready. Checking that the network still accepts its reference block.",
  ],
  [
    "Submitting your payment",
    "Waiting for the network to acknowledge the transaction. Please don’t send it again.",
  ],
];
const $ = (id) => document.getElementById(id);
export function setupJourney() {
  const scene = $("scene");
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  let timer, start, proofStart;
  function pause(paused) {
    scene.classList.toggle("paused", paused);
    scene.classList.toggle("motion-ok", !paused);
    const label = paused ? "Play animation" : "Pause animation";
    $("motion").setAttribute("aria-label", label);
    $("motion").title = label;
  }
  pause(motion.matches);
  motion.onchange = () => pause(motion.matches);
  $("motion").onclick = () => pause(!scene.classList.contains("paused"));
  const update = () => {
    const seconds = Math.floor((performance.now() - start) / 1000);
    const two = (n) => String(n).padStart(2, "0");
    $("elapsed").textContent = two(Math.floor(seconds / 60)) + ":" + two(seconds % 60);
    if (proofStart !== undefined && performance.now() - proofStart >= 300000) {
      proofStart = undefined;
      $("stage-info").textContent =
        "Your device is still working on the proof. Some devices take longer than five minutes. Nothing has been submitted yet.";
    }
  };
  function stage(index, threads) {
    scene.dataset.step = index;
    proofStart = index === 1 ? performance.now() : undefined;
    if (index === 0) {
      start = performance.now();
      update();
      timer = setInterval(update, 1000);
      document.addEventListener("visibilitychange", update);
      // body.paying puts the steps beside the artwork and hides the rest of the view.
      document.body.classList.add("paying");
      $("lock").disabled = true;
      $("journey").hidden = false;
      scrollTo(0, 0); // the review form sits below the fold; the first step must not open under the header
    }
    const [title, info] = stages[index];
    $("stage-count").textContent = "Payment  ·  Step " + (index + 1) + " of " + stages.length;
    $("stage-title").textContent = title;
    $("stage-info").textContent = info;
    $("workers").textContent = threads
      ? threads + (threads === 1 ? " local thread" : " local threads")
      : "";
    document.title = title + " · Hegemon Wallet";
    Array.from($("steps").children).forEach((node, i) => {
      node.classList.toggle("done", i < index);
      node.setAttribute("aria-current", i === index ? "step" : "false");
    });
    if (index === 0) $("stage-title").focus({ preventScroll: true });
  }
  function finish() {
    if (!timer) return;
    delete scene.dataset.step;
    document.removeEventListener("visibilitychange", update);
    clearInterval(timer);
    timer = undefined;
    $("journey").hidden = true;
    document.body.classList.remove("paying");
    $("lock").disabled = false;
    document.title = "Hegemon Wallet";
  }
  return { stage, finish };
}
