// HPKE's optional Node fallback must not leave dynamic imports in a MV3 worker.
export const webcrypto = globalThis.crypto;
