import { generateMnemonic } from "bip39";
import { supabase } from "@/integrations/supabase/client";

const DB_NAME = "pace-health-e2ee";
const STORE_NAME = "keys";
const KEY_PREFIX = "health-v";
const CURRENT_VERSION_ID = "health-current-version";
const DEVICE_PRIVATE_ID = "device-private-v1";
const DEVICE_PUBLIC_ID = "device-public-v1";
const DEVICE_ID_ID = "device-id-v1";
const DEDUPE_ROOT_KEY_ID = "health-dedupe-root-v1";
const HEALTH_DEDUPE_HKDF_SALT = new TextEncoder().encode("paceos-health-e2ee-dedupe-v1");
const HEALTH_DEDUPE_HKDF_INFO = new TextEncoder().encode("paceos/health/dedupe-hmac-sha256/v1");

export const HEALTH_E2EE_ALGORITHM = "AES-256-GCM" as const;
export const HEALTH_E2EE_KEY_WRAP_ALGORITHM = "ECDH-P256/AES-256-KW" as const;
export const HEALTH_E2EE_RECOVERY_ALGORITHM = "PBKDF2-SHA-256/AES-256-GCM" as const;
export const HEALTH_E2EE_CURRENT_KEY_VERSION = 1;
export const HEALTH_E2EE_RECOVERY_PBKDF2_ITERATIONS = 600_000;

type HealthUserId = string;

function keyId(version: number): string {
  if (!Number.isInteger(version) || version < 1) throw new Error("Invalid health key version");
  return `${KEY_PREFIX}${version}`;
}

async function requireHealthUserId(): Promise<HealthUserId> {
  const { data, error } = await supabase.auth.getSession();
  if (error) throw error;
  const userId = data.session?.user.id;
  if (!userId) throw new Error("An authenticated account is required for Health E2EE.");
  return userId;
}

async function assertCurrentHealthUser(userId: HealthUserId): Promise<void> {
  const currentUserId = await requireHealthUserId();
  if (currentUserId !== userId) {
    throw new Error("The authenticated account changed during a Health E2EE operation.");
  }
}

function scopedStoreId(id: string, userId: HealthUserId): string {
  return `${id}::account::${userId}`;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) request.result.createObjectStore(STORE_NAME);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB unavailable"));
  });
}

async function readRawStore<T>(id: string): Promise<T | null> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE_NAME, "readonly").objectStore(STORE_NAME).get(id);
    request.onsuccess = () => { db.close(); resolve((request.result as T | undefined) ?? null); };
    request.onerror = () => { db.close(); reject(request.error ?? new Error("Unable to read E2EE state")); };
  });
}

async function writeRawStore(id: string, value: unknown): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).put(value, id);
    tx.oncomplete = () => { db.close(); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error ?? new Error("Unable to store E2EE state")); };
    tx.onabort = () => { db.close(); reject(tx.error ?? new Error("Unable to store E2EE state")); };
  });
}

async function deleteRawStore(id: string): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => { db.close(); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error ?? new Error("Unable to remove E2EE state")); };
    tx.onabort = () => { db.close(); reject(tx.error ?? new Error("Unable to remove E2EE state")); };
  });
}

async function getRawStoreKeys(): Promise<IDBValidKey[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE_NAME, "readonly").objectStore(STORE_NAME).getAllKeys();
    request.onsuccess = () => { db.close(); resolve(request.result); };
    request.onerror = () => { db.close(); reject(request.error ?? new Error("Unable to enumerate E2EE state")); };
  });
}

async function readStore<T>(id: string, userId: HealthUserId): Promise<T | null> {
  await assertCurrentHealthUser(userId);
  const value = await readRawStore<T>(scopedStoreId(id, userId));
  await assertCurrentHealthUser(userId);
  return value;
}

async function writeStore(id: string, value: unknown, userId: HealthUserId): Promise<void> {
  await assertCurrentHealthUser(userId);
  await writeRawStore(scopedStoreId(id, userId), value);
  await assertCurrentHealthUser(userId);
}

async function deleteStore(id: string, userId: HealthUserId): Promise<void> {
  await assertCurrentHealthUser(userId);
  await deleteRawStore(scopedStoreId(id, userId));
  await assertCurrentHealthUser(userId);
}

const legacyMigrationInFlight = new Map<HealthUserId, Promise<void>>();
const legacyStorageCheckedUsers = new Set<HealthUserId>();
const ACTIVE_DEVICE_CACHE_TTL_MS = 30_000;
const activeRegisteredDeviceCache = new Map<HealthUserId, { deviceId: string; validatedAt: number }>();

async function migrateLegacyStoreIfOwned(userId: HealthUserId): Promise<void> {
  if (legacyStorageCheckedUsers.has(userId)) {
    await assertCurrentHealthUser(userId);
    return;
  }
  const existing = legacyMigrationInFlight.get(userId);
  if (existing) return existing;

  const migration = (async () => {
    await assertCurrentHealthUser(userId);
    // Old browser builds used installation-global IndexedDB keys. The legacy
    // device ID is the only safe ownership link; never adopt the old keys
    // unless RLS confirms that the row belongs to this authenticated user.
    const legacyDeviceId = await readRawStore<string>(DEVICE_ID_ID);
    await assertCurrentHealthUser(userId);
    if (!legacyDeviceId) {
      const rawKeys = await getRawStoreKeys();
      await assertCurrentHealthUser(userId);
      const hasUnownedLegacyKeys = rawKeys.some((key) =>
        typeof key === "string" &&
        !key.includes("::account::") &&
        (key === CURRENT_VERSION_ID ||
          key === DEVICE_PRIVATE_ID ||
          key === DEVICE_PUBLIC_ID ||
          key === DEDUPE_ROOT_KEY_ID ||
          key.startsWith(KEY_PREFIX))
      );
      if (hasUnownedLegacyKeys) {
        throw new Error(
          "Legacy Health E2EE keys exist without a verifiable device ID. Pair or recover this device before syncing; the keys were left untouched.",
        );
      }
      legacyStorageCheckedUsers.add(userId);
      return;
    }

    const { data: legacyDevice, error } = await (supabase as any)
      .from("health_e2ee_devices")
      .select("id,user_id,revoked_at")
      .eq("id", legacyDeviceId)
      .maybeSingle();
    await assertCurrentHealthUser(userId);
    if (error) throw error;
    if (!legacyDevice || legacyDevice.user_id !== userId) {
      const { data: hasConsent, error: consentError } = await (supabase as any)
        .rpc("has_current_health_e2ee_consent");
      await assertCurrentHealthUser(userId);
      if (!consentError && hasConsent === true) legacyStorageCheckedUsers.add(userId);
      return;
    }
    if (legacyDevice.revoked_at != null) {
      throw new Error("This Health device was revoked. Use an active device or the recovery key.");
    }

    const rawKeys = await getRawStoreKeys();
    await assertCurrentHealthUser(userId);
    const legacyIds = rawKeys
      .filter((key): key is string => typeof key === "string")
      .filter((key) => !key.includes("::account::"))
      .filter((key) =>
        key === CURRENT_VERSION_ID ||
        key === DEVICE_PRIVATE_ID ||
        key === DEVICE_PUBLIC_ID ||
        key === DEVICE_ID_ID ||
        key === DEDUPE_ROOT_KEY_ID ||
        key.startsWith(KEY_PREFIX)
      );

    // Copy first, then delete the old global entries. If any write fails,
    // the legacy device ID remains available and the migration can be retried.
    for (const legacyId of legacyIds) {
      const legacyValue = await readRawStore<unknown>(legacyId);
      if (legacyValue === null) continue;
      const scopedValue = await readStore<unknown>(legacyId, userId);
      if (scopedValue === null) await writeStore(legacyId, legacyValue, userId);
    }

    await assertCurrentHealthUser(userId);
    for (const legacyId of legacyIds) {
      await deleteRawStore(legacyId);
    }
    legacyStorageCheckedUsers.add(userId);
  })();

  legacyMigrationInFlight.set(userId, migration);
  try {
    await migration;
  } finally {
    if (legacyMigrationInFlight.get(userId) === migration) {
      legacyMigrationInFlight.delete(userId);
    }
  }
}

async function prepareHealthE2eeAccount(userId: HealthUserId): Promise<void> {
  await migrateLegacyStoreIfOwned(userId);
  await assertCurrentHealthUser(userId);
}

async function getCurrentHealthKeyVersionForUser(userId: HealthUserId): Promise<number> {
  await prepareHealthE2eeAccount(userId);
  const version = await readStore<number>(CURRENT_VERSION_ID, userId);
  await assertCurrentHealthUser(userId);
  return version ?? HEALTH_E2EE_CURRENT_KEY_VERSION;
}

async function setCurrentHealthKeyVersionForUser(version: number, userId: HealthUserId): Promise<void> {
  if (!Number.isInteger(version) || version < 1) throw new Error("Invalid health key version");
  await prepareHealthE2eeAccount(userId);
  await writeStore(CURRENT_VERSION_ID, version, userId);
}

async function getStoredKey(version: number, userId: HealthUserId): Promise<CryptoKey | null> {
  return readStore<CryptoKey>(keyId(version), userId);
}

async function storeKey(version: number, key: CryptoKey, userId: HealthUserId): Promise<void> {
  await writeStore(keyId(version), key, userId);
}

const masterKeyCreationInFlight = new Map<string, Promise<CryptoKey>>();

async function requireSingleActiveDevice(userId: HealthUserId): Promise<void> {
  await prepareHealthE2eeAccount(userId);
  const deviceId = await readStore<string>(DEVICE_ID_ID, userId);
  if (!deviceId) throw new Error("Register this browser as a Health device before encrypting samples.");

  const { data: devices, error } = await (supabase as any)
    .from("health_e2ee_devices")
    .select("id")
    .eq("user_id", userId)
    .is("revoked_at", null);
  await assertCurrentHealthUser(userId);
  if (error) throw error;
  if (!Array.isArray(devices) || devices.length !== 1 || devices[0]?.id !== deviceId) {
    throw new Error("Health E2EE key provisioning is required. Pair this device with an existing device before uploading.");
  }
}

async function requireRegisteredActiveDevice(userId: HealthUserId): Promise<void> {
  await prepareHealthE2eeAccount(userId);
  const deviceId = await readStore<string>(DEVICE_ID_ID, userId);
  if (!deviceId) throw new Error("This browser is not registered as a Health E2EE device.");
  const cachedDevice = activeRegisteredDeviceCache.get(userId);
  if (
    cachedDevice?.deviceId === deviceId &&
    Date.now() - cachedDevice.validatedAt < ACTIVE_DEVICE_CACHE_TTL_MS
  ) return;

  const { data: device, error } = await (supabase as any)
    .from("health_e2ee_devices")
    .select("id,revoked_at")
    .eq("id", deviceId)
    .maybeSingle();
  await assertCurrentHealthUser(userId);
  if (error) throw error;
  if (!device || device.id !== deviceId || device.revoked_at != null) {
    throw new Error("The registered Health device is missing or revoked.");
  }
  activeRegisteredDeviceCache.set(userId, { deviceId, validatedAt: Date.now() });
}

async function createHealthMasterKeyForUser(
  version: number,
  userId: HealthUserId,
  requireSingleDevice: boolean,
): Promise<CryptoKey> {
  const cacheKey = `${userId}::v${version}`;
  const existingPromise = masterKeyCreationInFlight.get(cacheKey);
  if (existingPromise) return existingPromise;

  const task = (async () => {
    await prepareHealthE2eeAccount(userId);
    const existing = await getStoredKey(version, userId);
    if (existing) return existing;
    const currentVersion = await getCurrentHealthKeyVersionForUser(userId);
    if (requireSingleDevice || version <= currentVersion) {
      await requireSingleActiveDevice(userId);
    }

    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
    await assertCurrentHealthUser(userId);
    await storeKey(version, key, userId);
    return key;
  })();

  masterKeyCreationInFlight.set(cacheKey, task);
  try {
    return await task;
  } finally {
    if (masterKeyCreationInFlight.get(cacheKey) === task) {
      masterKeyCreationInFlight.delete(cacheKey);
    }
  }
}

async function requireHealthEncryptionKeyForUser(version: number | undefined, userId: HealthUserId): Promise<CryptoKey> {
  await prepareHealthE2eeAccount(userId);
  const resolvedVersion = version ?? await getCurrentHealthKeyVersionForUser(userId);
  const key = await getStoredKey(resolvedVersion, userId);
  await assertCurrentHealthUser(userId);
  if (!key) throw new Error(`Health encryption key v${resolvedVersion} is unavailable on this device`);
  return key;
}

async function getHealthDedupeRootKeyForUser(userId: HealthUserId): Promise<CryptoKey> {
  await prepareHealthE2eeAccount(userId);
  const existing = await readStore<CryptoKey>(DEDUPE_ROOT_KEY_ID, userId);
  if (existing) return existing;

  // Preserve v1 blind-index compatibility across all future key rotations.
  const masterKey = await requireHealthEncryptionKeyForUser(1, userId);
  const rawMasterKey = await crypto.subtle.exportKey("raw", masterKey);
  await assertCurrentHealthUser(userId);
  const hkdfKey = await crypto.subtle.importKey("raw", rawMasterKey, "HKDF", false, ["deriveKey"]);
  const rootKey = await crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: HEALTH_DEDUPE_HKDF_SALT,
      info: HEALTH_DEDUPE_HKDF_INFO,
    },
    hkdfKey,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    true,
    ["sign"],
  );
  await writeStore(DEDUPE_ROOT_KEY_ID, rootKey, userId);
  return rootKey;
}

async function importHealthDedupeRootKeyForUser(rawKey: ArrayBuffer, userId: HealthUserId): Promise<CryptoKey> {
  await prepareHealthE2eeAccount(userId);
  const key = await crypto.subtle.importKey("raw", rawKey, { name: "HMAC", hash: "SHA-256" }, true, ["sign"]);
  await writeStore(DEDUPE_ROOT_KEY_ID, key, userId);
  return key;
}

async function getDeviceKeyPairForUser(userId: HealthUserId): Promise<CryptoKeyPair> {
  await prepareHealthE2eeAccount(userId);
  const [privateKey, publicKey] = await Promise.all([
    readStore<CryptoKey>(DEVICE_PRIVATE_ID, userId),
    readStore<CryptoKey>(DEVICE_PUBLIC_ID, userId),
  ]);
  await assertCurrentHealthUser(userId);
  if (privateKey && publicKey) return { privateKey, publicKey };

  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveKey"]);
  const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const persistedPrivateKey = await crypto.subtle.importKey(
    "jwk", privateJwk, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveKey"],
  );
  await assertCurrentHealthUser(userId);
  await Promise.all([
    writeStore(DEVICE_PRIVATE_ID, persistedPrivateKey, userId),
    writeStore(DEVICE_PUBLIC_ID, pair.publicKey, userId),
  ]);
  return { privateKey: persistedPrivateKey, publicKey: pair.publicKey };
}

async function deriveDeviceWrappingKey(peerPublicKey: JsonWebKey, userId: HealthUserId): Promise<CryptoKey> {
  const pair = await getDeviceKeyPairForUser(userId);
  const publicKey = await importDevicePublicKey(peerPublicKey);
  await assertCurrentHealthUser(userId);
  return crypto.subtle.deriveKey(
    { name: "ECDH", public: publicKey },
    pair.privateKey,
    { name: "AES-KW", length: 256 },
    false,
    ["wrapKey", "unwrapKey"],
  );
}

async function importDevicePublicKey(publicKey: JsonWebKey): Promise<CryptoKey> {
  if (publicKey.kty !== "EC" || publicKey.crv !== "P-256" || !publicKey.x || !publicKey.y) {
    throw new Error("Invalid ECDH-P256 public key");
  }
  return crypto.subtle.importKey("jwk", publicKey, { name: "ECDH", namedCurve: "P-256" }, false, []);
}

export type HealthKeyBundleEnvelope = {
  version: 1;
  health_master_key: {
    wrapped_key: string;
    key_version: number;
  };
  dedupe_root_key: {
    wrapped_key: string;
  };
};

export async function getCurrentHealthKeyVersion(): Promise<number> {
  const userId = await requireHealthUserId();
  return getCurrentHealthKeyVersionForUser(userId);
}

export async function setCurrentHealthKeyVersion(version: number): Promise<void> {
  const userId = await requireHealthUserId();
  await setCurrentHealthKeyVersionForUser(version, userId);
}

export async function createHealthMasterKey(version: number): Promise<CryptoKey> {
  const userId = await requireHealthUserId();
  return createHealthMasterKeyForUser(version, userId, false);
}

export async function getHealthEncryptionKey(version?: number): Promise<CryptoKey> {
  const userId = await requireHealthUserId();
  return requireHealthEncryptionKeyForUser(version, userId);
}

export async function importHealthMasterKey(version: number, rawKey: ArrayBuffer): Promise<CryptoKey> {
  if (!Number.isInteger(version) || version < 1) throw new Error("Invalid health key version");
  const userId = await requireHealthUserId();
  await prepareHealthE2eeAccount(userId);
  const key = await crypto.subtle.importKey(
    "raw", rawKey, { name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"],
  );
  await assertCurrentHealthUser(userId);
  await storeKey(version, key, userId);
  return key;
}

export async function getHealthDedupeRootKey(): Promise<CryptoKey> {
  const userId = await requireHealthUserId();
  return getHealthDedupeRootKeyForUser(userId);
}

export async function importHealthDedupeRootKey(rawKey: ArrayBuffer): Promise<CryptoKey> {
  const userId = await requireHealthUserId();
  return importHealthDedupeRootKeyForUser(rawKey, userId);
}

export async function exportHealthDedupeRootKey(): Promise<ArrayBuffer> {
  const userId = await requireHealthUserId();
  const key = await getHealthDedupeRootKeyForUser(userId);
  await assertCurrentHealthUser(userId);
  return crypto.subtle.exportKey("raw", key);
}

function toBase64(bytes: Uint8Array): string {
  let value = "";
  for (const byte of bytes) value += String.fromCharCode(byte);
  return btoa(value);
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  const raw = atob(value);
  return Uint8Array.from(raw, (char) => char.charCodeAt(0));
}

export async function encryptHealthPayload(payload: unknown, keyVersion?: number) {
  const userId = await requireHealthUserId();
  await requireRegisteredActiveDevice(userId);
  const resolvedVersion = keyVersion ?? await getCurrentHealthKeyVersionForUser(userId);
  const key = await createHealthMasterKeyForUser(resolvedVersion, userId, true);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(payload));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, plaintext);
  await assertCurrentHealthUser(userId);
  return {
    ciphertext: toBase64(new Uint8Array(ciphertext)),
    nonce: toBase64(nonce),
    algorithm: HEALTH_E2EE_ALGORITHM,
    key_version: resolvedVersion,
  };
}

export async function decryptHealthPayload(ciphertext: string, nonce: string, keyVersion?: number): Promise<unknown> {
  const userId = await requireHealthUserId();
  const resolvedVersion = keyVersion ?? await getCurrentHealthKeyVersionForUser(userId);
  const key = await requireHealthEncryptionKeyForUser(resolvedVersion, userId);
  const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(nonce) }, key, fromBase64(ciphertext));
  await assertCurrentHealthUser(userId);
  return JSON.parse(new TextDecoder().decode(plaintext));
}

export async function wrapHealthKeyBundleForDevice(
  peerPublicKey: JsonWebKey,
  keyVersion?: number,
): Promise<HealthKeyBundleEnvelope> {
  const userId = await requireHealthUserId();
  const resolvedVersion = keyVersion ?? await getCurrentHealthKeyVersionForUser(userId);
  const masterKey = await requireHealthEncryptionKeyForUser(resolvedVersion, userId);
  const dedupeRootKey = await getHealthDedupeRootKeyForUser(userId);
  const wrappingKey = await deriveDeviceWrappingKey(peerPublicKey, userId);
  const [wrappedMaster, wrappedDedupe] = await Promise.all([
    crypto.subtle.wrapKey("raw", masterKey, wrappingKey, "AES-KW"),
    crypto.subtle.wrapKey("raw", dedupeRootKey, wrappingKey, "AES-KW"),
  ]);
  await assertCurrentHealthUser(userId);
  return {
    version: 1,
    health_master_key: {
      wrapped_key: toBase64(new Uint8Array(wrappedMaster)),
      key_version: resolvedVersion,
    },
    dedupe_root_key: {
      wrapped_key: toBase64(new Uint8Array(wrappedDedupe)),
    },
  };
}

export async function unwrapHealthKeyBundleFromDevice(
  envelope: HealthKeyBundleEnvelope,
  senderPublicKey: JsonWebKey,
): Promise<CryptoKey> {
  if (
    envelope.version !== 1 ||
    envelope.health_master_key.key_version < 1 ||
    !envelope.health_master_key.wrapped_key ||
    !envelope.dedupe_root_key.wrapped_key
  ) {
    throw new Error("Invalid health key bundle envelope");
  }

  const userId = await requireHealthUserId();
  const wrappingKey = await deriveDeviceWrappingKey(senderPublicKey, userId);
  const [masterKey, dedupeRootKey] = await Promise.all([
    crypto.subtle.unwrapKey(
      "raw",
      fromBase64(envelope.health_master_key.wrapped_key),
      wrappingKey,
      "AES-KW",
      { name: "AES-GCM", length: 256 },
      true,
      ["encrypt", "decrypt"],
    ),
    crypto.subtle.unwrapKey(
      "raw",
      fromBase64(envelope.dedupe_root_key.wrapped_key),
      wrappingKey,
      "AES-KW",
      { name: "HMAC", hash: "SHA-256" },
      true,
      ["sign"],
    ),
  ]);
  await assertCurrentHealthUser(userId);
  await storeKey(envelope.health_master_key.key_version, masterKey, userId);
  await writeStore(DEDUPE_ROOT_KEY_ID, dedupeRootKey, userId);
  await setCurrentHealthKeyVersionForUser(
    Math.max(
      await getCurrentHealthKeyVersionForUser(userId),
      envelope.health_master_key.key_version,
    ),
    userId,
  );
  return masterKey;
}

export async function wrapHealthMasterKeyForDevice(peerPublicKey: JsonWebKey, keyVersion?: number) {
  const userId = await requireHealthUserId();
  const resolvedVersion = keyVersion ?? await getCurrentHealthKeyVersionForUser(userId);
  const masterKey = await requireHealthEncryptionKeyForUser(resolvedVersion, userId);
  const wrappingKey = await deriveDeviceWrappingKey(peerPublicKey, userId);
  const wrapped = await crypto.subtle.wrapKey("raw", masterKey, wrappingKey, "AES-KW");
  await assertCurrentHealthUser(userId);
  return {
    envelope: toBase64(new Uint8Array(wrapped)),
    key_version: resolvedVersion,
    algorithm: HEALTH_E2EE_KEY_WRAP_ALGORITHM,
  };
}

export async function unwrapHealthMasterKeyFromDevice(
  envelope: string,
  senderPublicKey: JsonWebKey,
  keyVersion: number,
): Promise<CryptoKey> {
  const userId = await requireHealthUserId();
  const wrappingKey = await deriveDeviceWrappingKey(senderPublicKey, userId);
  const masterKey = await crypto.subtle.unwrapKey(
    "raw", fromBase64(envelope), wrappingKey, "AES-KW",
    { name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"],
  );
  await assertCurrentHealthUser(userId);
  await storeKey(keyVersion, masterKey, userId);
  await setCurrentHealthKeyVersionForUser(
    Math.max(await getCurrentHealthKeyVersionForUser(userId), keyVersion),
    userId,
  );
  return masterKey;
}

export async function getHealthDeviceKeyPair(): Promise<CryptoKeyPair> {
  const userId = await requireHealthUserId();
  return getDeviceKeyPairForUser(userId);
}

export async function getHealthDevicePublicKey(): Promise<JsonWebKey> {
  const userId = await requireHealthUserId();
  const pair = await getDeviceKeyPairForUser(userId);
  const publicKey = await crypto.subtle.exportKey("jwk", pair.publicKey);
  await assertCurrentHealthUser(userId);
  return publicKey;
}

export async function getRegisteredHealthDeviceId(): Promise<string | null> {
  const userId = await requireHealthUserId();
  await prepareHealthE2eeAccount(userId);
  const deviceId = await readStore<string>(DEVICE_ID_ID, userId);
  await assertCurrentHealthUser(userId);
  return deviceId;
}

export async function setRegisteredHealthDeviceId(deviceId: string): Promise<void> {
  if (!/^[0-9a-f-]{36}$/i.test(deviceId)) throw new Error("Invalid device id");
  const userId = await requireHealthUserId();
  await prepareHealthE2eeAccount(userId);
  await writeStore(DEVICE_ID_ID, deviceId, userId);
}

async function deriveRecoveryKey(mnemonic: string, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(mnemonic.normalize("NFKD")), "PBKDF2", false, ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: HEALTH_E2EE_RECOVERY_PBKDF2_ITERATIONS, hash: "SHA-256" },
    baseKey, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"],
  );
}

export async function createHealthRecoveryEnvelope(keyVersion?: number) {
  const userId = await requireHealthUserId();
  const resolvedVersion = keyVersion ?? await getCurrentHealthKeyVersionForUser(userId);
  const mnemonic = generateMnemonic(128);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const recoveryKey = await deriveRecoveryKey(mnemonic, salt as Uint8Array<ArrayBuffer>);
  const masterKey = await requireHealthEncryptionKeyForUser(resolvedVersion, userId);
  const rawMasterKey = await crypto.subtle.exportKey("raw", masterKey);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const aad = new TextEncoder().encode(`pace-health-recovery-v1:${resolvedVersion}`);
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce, additionalData: new Uint8Array([...salt, ...aad]) },
    recoveryKey, rawMasterKey,
  );
  await assertCurrentHealthUser(userId);
  return {
    mnemonic,
    envelope: `${toBase64(salt)}.${toBase64(new Uint8Array(encrypted))}`,
    nonce: toBase64(nonce),
    algorithm: HEALTH_E2EE_RECOVERY_ALGORITHM,
    key_version: resolvedVersion,
  };
}

export async function unwrapHealthMasterKeyFromRecovery(
  mnemonic: string,
  envelope: string,
  nonce: string,
  keyVersion: number,
): Promise<CryptoKey> {
  const userId = await requireHealthUserId();
  const [saltB64, ciphertextB64] = envelope.split(".");
  if (!saltB64 || !ciphertextB64) throw new Error("Invalid recovery envelope");
  const salt = fromBase64(saltB64);
  const recoveryKey = await deriveRecoveryKey(mnemonic.trim(), salt as Uint8Array<ArrayBuffer>);
  const aad = new TextEncoder().encode(`pace-health-recovery-v1:${keyVersion}`);
  const rawMasterKey = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64(nonce), additionalData: new Uint8Array([...salt, ...aad]) },
    recoveryKey, fromBase64(ciphertextB64),
  );
  const masterKey = await crypto.subtle.importKey(
    "raw", rawMasterKey, { name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"],
  );
  await assertCurrentHealthUser(userId);
  await storeKey(keyVersion, masterKey, userId);
  await setCurrentHealthKeyVersionForUser(keyVersion, userId);
  return masterKey;
}

export async function clearHealthEncryptionKey(version = 1): Promise<void> {
  const userId = await requireHealthUserId();
  await prepareHealthE2eeAccount(userId);
  await deleteStore(keyId(version), userId);
}

export async function clearHealthDedupeRootKey(): Promise<void> {
  const userId = await requireHealthUserId();
  await prepareHealthE2eeAccount(userId);
  await deleteStore(DEDUPE_ROOT_KEY_ID, userId);
}

export async function clearHealthDeviceKeyPair(): Promise<void> {
  const userId = await requireHealthUserId();
  await prepareHealthE2eeAccount(userId);
  await Promise.all([
    deleteStore(DEVICE_PRIVATE_ID, userId),
    deleteStore(DEVICE_PUBLIC_ID, userId),
    deleteStore(DEVICE_ID_ID, userId),
  ]);
}
