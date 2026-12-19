import { instanceFor } from "./wallet-engine.js";
self.onmessage = async ({ data: { module, memory }, ports: [fault] }) => {
  let instance;
  try {
    instance = await instanceFor(module, memory);
  } catch {
    self.postMessage(false);
    return;
  }
  self.onmessage = ({ data: { id, arg } }) => {
    self.onmessage = null;
    try {
      instance.exports.wasi_thread_start(id, arg);
    } catch {
      fault.postMessage(true);
    }
  };
  self.postMessage(true);
};
