import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { webcrypto } from "node:crypto";
import ts from "typescript";

// Load the production Web pairing module after removing only its account-key
// storage import. Node 22 already exposes WebCrypto; define it only on runtimes
// where the global is absent (the existing Node global is getter-only).
if (!globalThis.crypto) {
  Object.defineProperty(globalThis, "crypto", {
    value: webcrypto,
    configurable: true,
  });
}

const sourcePath = path.join(process.cwd(), "src/lib/health.pairing.ts");
const source = fs.readFileSync(sourcePath, "utf8");
const withoutStorageImport = source.replace(
  /^import\s+\{[\s\S]*?\}\s+from\s+["']@\/lib\/health\.crypto["'];\s*/m,
  "",
);
assert.notEqual(withoutStorageImport, source, "the production pairing key-storage import must be isolated");

const compiled = ts.transpileModule(withoutStorageImport, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    strict: true,
  },
}).outputText;
const moduleUrl = `data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`;
const pairing = await import(moduleUrl);

// This fixed vector is also asserted by Flutter's health_e2ee_pairing_test.dart.
const sharedSecret = Uint8Array.from({ length: 32 }, (_, index) => index);
const vectorContext = {
  sessionId: "00000000-0000-0000-0000-000000000001",
  challenge: "challenge",
  senderDeviceId: "00000000-0000-0000-0000-000000000002",
  recipientDeviceId: "00000000-0000-0000-0000-000000000003",
  keyVersion: 1,
  senderEphemeralPublicKey: { kty: "EC", crv: "P-256", x: "x", y: "y" },
  recipientEphemeralPublicKey: { kty: "EC", crv: "P-256", x: "u", y: "v" },
};
const fixedSas = await pairing.generatePairingSAS(sharedSecret.buffer, vectorContext);
assert.equal(fixedSas, "285-396-110", "Web SAS must match the Flutter fixed protocol vector");

// Exercise real ECDH on both sides, then confirm both wrapping keys can
// exchange an AES-GCM master key through RFC 3394 AES-KW.
const sender = await pairing.generatePairingEphemeralKeyPair();
const recipient = await pairing.generatePairingEphemeralKeyPair();
const senderPublic = await pairing.exportPairingPublicKey(sender.publicKey);
const recipientPublic = await pairing.exportPairingPublicKey(recipient.publicKey);
const context = {
  ...vectorContext,
  sessionId: "00000000-0000-4000-8000-000000000011",
  challenge: "cross-platform-live-pairing-challenge",
  senderDeviceId: "00000000-0000-4000-8000-000000000012",
  recipientDeviceId: "00000000-0000-4000-8000-000000000013",
  senderEphemeralPublicKey: senderPublic,
  recipientEphemeralPublicKey: recipientPublic,
};

const [senderSas, recipientSas] = await Promise.all([
  pairing.derivePairingSASFromKeys(sender.privateKey, recipientPublic, context),
  pairing.derivePairingSASFromKeys(recipient.privateKey, senderPublic, context),
]);
assert.equal(senderSas, recipientSas, "both devices must calculate the same SAS");

const [senderWrappingKey, recipientWrappingKey] = await Promise.all([
  pairing.derivePairingWrappingKey(sender.privateKey, recipientPublic, context),
  pairing.derivePairingWrappingKey(recipient.privateKey, senderPublic, context),
]);
const healthMasterKey = await crypto.subtle.generateKey(
  { name: "AES-GCM", length: 256 },
  true,
  ["encrypt", "decrypt"],
);
const wrappedMasterKey = await crypto.subtle.wrapKey(
  "raw",
  healthMasterKey,
  senderWrappingKey,
  "AES-KW",
);
const importedMasterKey = await crypto.subtle.unwrapKey(
  "raw",
  wrappedMasterKey,
  recipientWrappingKey,
  "AES-KW",
  { name: "AES-GCM", length: 256 },
  true,
  ["encrypt", "decrypt"],
);
const nonce = crypto.getRandomValues(new Uint8Array(12));
const plaintext = new TextEncoder().encode("pace-health-e2ee-cross-device-roundtrip");
const ciphertext = await crypto.subtle.encrypt(
  { name: "AES-GCM", iv: nonce },
  healthMasterKey,
  plaintext,
);
const decrypted = await crypto.subtle.decrypt(
  { name: "AES-GCM", iv: nonce },
  importedMasterKey,
  ciphertext,
);
assert.deepEqual(
  Array.from(new Uint8Array(decrypted)),
  Array.from(plaintext),
  "the recipient must decrypt with the AES-KW-unwrapped Health Master Key",
);

const alteredContext = { ...context, challenge: `${context.challenge}-tampered` };
const alteredSas = await pairing.derivePairingSASFromKeys(
  sender.privateKey,
  recipientPublic,
  alteredContext,
);
assert.notEqual(alteredSas, senderSas, "changing a session-bound field must change the SAS");

console.log("health E2EE WebCrypto pairing protocol: PASS");
