import { startScientist } from "./scientist.js";

// Each step is entered by the payment flow. No time-based stage transitions.
const stages = [
  ["Checking your balance", "Refreshing your notes with the scan server before proving."],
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
  let wave, timer, start, proofStart, scientist;
  function illustration(proving, useBoard = proving) {
    scientist?.stop();
    scientist = undefined;
    $("change-art").hidden = !proving;
    $("wave").hidden = proving;
    if (useBoard) scientist = startScientist(scene, scene.classList.contains("paused"));
    scene.setAttribute(
      "aria-label",
      useBoard ? "Scientist writing equations on a chalkboard" : "Space courier",
    );
    $("change-art").textContent = useBoard ? "Show courier" : "Show scientist";
  }
  $("change-art").onclick = () => {
    if (!$("change-art").hidden) illustration(true, !scientist);
  };
  function pause(paused) {
    scene.classList.toggle("paused", paused);
    scene.classList.toggle("motion-ok", !paused);
    const label = paused ? "Play animation" : "Pause animation";
    $("motion").setAttribute("aria-label", label);
    $("motion").title = label;
    $("wave").disabled = paused;
    scientist?.pause(paused);
  }
  pause(motion.matches);
  motion.onchange = () => pause(motion.matches);
  $("motion").onclick = () => pause(!scene.classList.contains("paused"));
  $("wave").onclick = () => {
    clearTimeout(wave);
    scene.classList.add("waving");
    wave = setTimeout(() => scene.classList.remove("waving"), 2450);
  };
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
    illustration(index === 1);
    proofStart = index === 1 ? performance.now() : undefined;
    if (index === 0) {
      start = performance.now();
      update();
      timer = setInterval(update, 1000);
      document.addEventListener("visibilitychange", update);
      $("title").hidden = $("lead").hidden = $("payments").hidden = $("lock").disabled = true;
      $("journey").hidden = false;
      $("scene").classList.add("flight");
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
    illustration(false);
    document.removeEventListener("visibilitychange", update);
    clearInterval(timer);
    timer = undefined;
    $("journey").hidden = true;
    $("title").hidden = $("lead").hidden = $("payments").hidden = $("lock").disabled = false;
    scene.classList.remove("flight");
    document.title = "Hegemon Wallet";
  }
  return { stage, finish };
}
