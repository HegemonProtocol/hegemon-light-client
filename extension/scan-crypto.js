// HPKE base mode. The key comes from the installed extension, never from HTTP.
// Each scan has a fresh encapsulation and a separate exporter-derived reply key.
import { Aes256Gcm, CipherSuite, HkdfSha512 } from "@hpke/core";
import { MlKem1024 } from "@hpke/ml-kem";

export const scanSuite = new CipherSuite({
  kem: new MlKem1024(),
  kdf: new HkdfSha512(),
  aead: new Aes256Gcm(),
});
const encSize = 1568;
const plainSize = 4608;
export const scanSize = encSize + plainSize + 16;
export const maxReply = 12 << 20;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const replyLabel = encoder.encode("hegemon.smzl.thin.v2/reply/aes-256-gcm");
const context = (genesis) => encoder.encode("hegemon.smzl.thin.v2/request/" + genesis);

export async function keyId(bytes) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, (v) => v.toString(16).padStart(2, "0")).join("");
}

async function replyKey(hpke, usage) {
  const raw = new Uint8Array(await hpke.export(replyLabel, 32));
  try {
    return await crypto.subtle.importKey("raw", raw, "AES-GCM", false, [usage]);
  } finally {
    raw.fill(0);
  }
}

function decode(buffer) {
  const plain = new Uint8Array(buffer);
  try {
    return JSON.parse(decoder.decode(plain));
  } finally {
    plain.fill(0);
  }
}

export async function sealScan(publicKey, genesis, query) {
  const info = context(genesis);
  const recipientPublicKey = await scanSuite.kem.deserializePublicKey(publicKey);
  const sender = await scanSuite.createSenderContext({ recipientPublicKey, info });
  const plain = new Uint8Array(plainSize).fill(0x20);
  const body = new Uint8Array(scanSize);
  try {
    const text = JSON.stringify(query);
    if (encoder.encodeInto(text, plain).read !== text.length) throw Error("Scan request too large");
    body.set(new Uint8Array(sender.enc));
    body.set(new Uint8Array(await sender.seal(plain)), encSize);
  } finally {
    plain.fill(0);
  }
  const key = await replyKey(sender, "decrypt");
  return {
    body,
    async open(bytes) {
      if (bytes.length < 28 || bytes.length > maxReply) throw Error("Invalid scanner reply");
      const params = { name: "AES-GCM", iv: bytes.subarray(0, 12), additionalData: info };
      return decode(await crypto.subtle.decrypt(params, key, bytes.subarray(12)));
    },
  };
}

export async function openScan(recipientKey, genesis, bytes) {
  if (bytes.length !== scanSize) throw Error("Invalid scan size");
  const info = context(genesis);
  const recipient = await scanSuite.createRecipientContext({
    recipientKey,
    enc: bytes.subarray(0, encSize),
    info,
  });
  const query = decode(await recipient.open(bytes.subarray(encSize)));
  const key = await replyKey(recipient, "encrypt");
  return {
    query,
    async seal(value) {
      const plain = encoder.encode(JSON.stringify(value));
      try {
        if (plain.length + 28 > maxReply) throw Error("Scan reply too large");
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const params = { name: "AES-GCM", iv, additionalData: info };
        const ciphertext = await crypto.subtle.encrypt(params, key, plain);
        const body = new Uint8Array(iv.length + ciphertext.byteLength);
        body.set(iv);
        body.set(new Uint8Array(ciphertext), iv.length);
        return body;
      } finally {
        plain.fill(0);
      }
    },
  };
}
