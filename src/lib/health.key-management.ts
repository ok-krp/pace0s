import { supabase } from "@/integrations/supabase/client";
import {
  createHealthMasterKey,
  createHealthRecoveryEnvelope,
  getCurrentHealthKeyVersion,
  getHealthDevicePublicKey,
  getHealthDedupeRootKey,
  getRegisteredHealthDeviceId,
  setCurrentHealthKeyVersion,
  setRegisteredHealthDeviceId,
  unwrapHealthMasterKeyFromDevice,
  wrapHealthKeyBundleForDevice,
  unwrapHealthKeyBundleFromDevice,
} from "@/lib/health.crypto";
import {
  createHealthE2eeEnvelope,
  listHealthE2eeDevices,
  listHealthE2eeEnvelopes,
  registerHealthE2eeDevice,
  rotateHealthE2eeKey,
  upsertHealthE2eeRecoveryEnvelope,
} from "@/lib/health.functions";

const REGISTERED_DEVICE_CACHE_TTL_MS = 30_000;
const registeredDeviceInFlight = new Map<string, Promise<{ id: string }>>();
const registeredDeviceCache = new Map<string, { id: string; validatedAt: number }>();

export async function registerCurrentHealthDevice(deviceName: string) {
  const { data: auth, error: authError } = await supabase.auth.getSession();
  if (authError || !auth.session?.user) throw new Error("Authenticated user required to register this Health device.");
  const userId = auth.session.user.id;
  const cached = registeredDeviceCache.get(userId);
  if (cached && Date.now() - cached.validatedAt < REGISTERED_DEVICE_CACHE_TTL_MS) {
    return { id: cached.id };
  }
  const existingTask = registeredDeviceInFlight.get(userId);
  if (existingTask) return existingTask;

  const task = (async () => {
    const existingId = await getRegisteredHealthDeviceId();
    const publicKey = await getHealthDevicePublicKey();
    const { devices: rawDevices } = await listHealthE2eeDevices();
    const devices = rawDevices as Array<{
      id: string;
      public_key: JsonWebKey;
      revoked_at: string | null;
    }>;

    if (existingId) {
      const registered = devices.find((device) => device.id === existingId);
      if (!registered) {
        throw new Error("This browser's registered Health device is missing from the account.");
      }
      if (registered.revoked_at !== null) {
        throw new Error("This browser's Health device was revoked. Pair or recover it before syncing.");
      }
      if (
        registered.public_key.kty !== publicKey.kty ||
        registered.public_key.crv !== publicKey.crv ||
        registered.public_key.x !== publicKey.x ||
        registered.public_key.y !== publicKey.y
      ) {
        throw new Error("The stored browser key no longer matches its registered Health device.");
      }
      return { id: existingId };
    }

    const activeDevices = devices.filter((device) => device.revoked_at === null);
    if (activeDevices.length > 0) {
      throw new Error("This browser is not paired with the existing Health device. Pairing or recovery is required before Health sync can continue.");
    }

    const device = await registerHealthE2eeDevice({
      data: { device_name: deviceName, public_key: publicKey },
    });
    await setRegisteredHealthDeviceId(device.id);
    return device;
  })();

  registeredDeviceInFlight.set(userId, task);
  try {
    const registered = await task;
    registeredDeviceCache.set(userId, { id: registered.id, validatedAt: Date.now() });
    return registered;
  } finally {
    if (registeredDeviceInFlight.get(userId) === task) {
      registeredDeviceInFlight.delete(userId);
    }
  }
}

export async function registerHealthDeviceForPairing(deviceName: string) {
  const { data: auth, error: authError } = await supabase.auth.getSession();
  if (authError || !auth.session?.user) {
    throw new Error("Connectez-vous pour préparer cet appareil Santé.");
  }
  const userId = auth.session.user.id;
  const existingId = await getRegisteredHealthDeviceId();
  const publicKey = await getHealthDevicePublicKey();
  const { data: rawDevices, error: devicesError } = await supabase
    .from("health_e2ee_devices")
    .select("id,public_key,revoked_at")
    .eq("user_id", userId)
    .order("created_at", { ascending: false });
  if (devicesError) throw new Error("Impossible de vérifier les appareils Santé du compte.");
  const devices = (rawDevices ?? []) as Array<{
    id: string;
    public_key: JsonWebKey;
    revoked_at: string | null;
  }>;

  const currentAuth = await supabase.auth.getSession();
  if (currentAuth.error || currentAuth.data.session?.user.id !== userId) {
    throw new Error("Le compte a changé pendant la préparation de cet appareil Santé.");
  }

  if (existingId) {
    const registered = devices.find((device) => device.id === existingId);
    if (!registered || registered.revoked_at !== null) {
      throw new Error("L’appareil Santé local est absent du compte ou a été révoqué. Une récupération est nécessaire.");
    }
    if (
      registered.public_key.kty !== publicKey.kty ||
      registered.public_key.crv !== publicKey.crv ||
      registered.public_key.x !== publicKey.x ||
      registered.public_key.y !== publicKey.y
    ) {
      throw new Error("La clé privée locale ne correspond plus à l’appareil Santé enregistré.");
    }
    const activeDevices = devices.filter((device) => device.revoked_at === null);
    if (activeDevices.length === 1 && activeDevices[0].id === existingId) {
      const version = await getCurrentHealthKeyVersion();
      await createHealthMasterKey(version);
      await getHealthDedupeRootKey();
    }
    return { id: existingId, publicKey };
  }

  const activeDevicesBeforeRegistration = devices.filter((device) => device.revoked_at === null);
  if (devices.length > 0 && activeDevicesBeforeRegistration.length === 0) {
    throw new Error("Les anciens appareils Santé sont révoqués. Restaurez d’abord la clé Santé avec votre clé de récupération avant d’enregistrer un nouvel appareil.");
  }
  const device = await registerHealthE2eeDevice({
    data: { device_name: deviceName, public_key: publicKey },
  });
  const afterRegister = await supabase.auth.getSession();
  if (afterRegister.error || afterRegister.data.session?.user.id !== userId) {
    throw new Error("Le compte a changé pendant l’enregistrement de cet appareil Santé.");
  }
  await setRegisteredHealthDeviceId(device.id);
  registeredDeviceCache.set(userId, { id: device.id, validatedAt: Date.now() });

  // First device on a new account initializes the account keys. A newly added
  // device on an account that already has active devices must receive the keys
  // only through the authenticated pairing envelope.
  if (devices.length === 0) {
    const version = await getCurrentHealthKeyVersion();
    await createHealthMasterKey(version);
    await getHealthDedupeRootKey();
  }

  return { id: device.id, publicKey };
}

export async function createHealthRecoveryKey(): Promise<string> {
  const version = await getCurrentHealthKeyVersion();
  const recovery = await createHealthRecoveryEnvelope(version);
  await upsertHealthE2eeRecoveryEnvelope({ data: recovery });
  return recovery.mnemonic;
}

export async function pairNewHealthDevice(targetDeviceId: string, targetPublicKey: JsonWebKey): Promise<void> {
  const sender = await registerCurrentHealthDevice("Pace Web");
  const { devices: rawDevices } = await listHealthE2eeDevices();
  const devices = rawDevices as Array<{
    id: string;
    public_key: JsonWebKey;
    revoked_at: string | null;
  }>;
  const target = devices.find((device) => device.id === targetDeviceId);
  if (!target || target.revoked_at !== null) {
    throw new Error("L’appareil Santé destinataire n’existe pas ou a été révoqué.");
  }
  if (
    target.public_key.kty !== targetPublicKey.kty ||
    target.public_key.crv !== targetPublicKey.crv ||
    target.public_key.x !== targetPublicKey.x ||
    target.public_key.y !== targetPublicKey.y
  ) {
    throw new Error("La clé publique du code ne correspond pas à celle enregistrée pour cet appareil Santé.");
  }
  const version = await getCurrentHealthKeyVersion();
  await createHealthMasterKey(version);
  await getHealthDedupeRootKey();
  const wrapped = await wrapHealthKeyBundleForDevice(targetPublicKey, version);
  await createHealthE2eeEnvelope({
    data: {
      device_id: targetDeviceId,
      sender_device_id: sender.id,
      envelope: JSON.stringify(wrapped),
      nonce: null,
      algorithm: "ECDH-P256/AES-256-KW/KEY-BUNDLE-V1",
      key_version: version,
    },
  });
}

export async function acceptHealthDevicePairing(deviceId: string): Promise<number> {
  const { envelopes } = await listHealthE2eeEnvelopes({ data: { device_id: deviceId } });
  if (envelopes.length === 0) throw new Error("No E2EE pairing envelope available for this device.");

  const { devices: rawDevices } = await listHealthE2eeDevices();
  const devices = rawDevices as Array<{ id: string; public_key: JsonWebKey; revoked_at: string | null }>;
  const byId = new Map(devices.map((device) => [device.id, device]));
  let highestVersion = await getCurrentHealthKeyVersion();
  let accepted = false;

  for (const envelope of envelopes) {
    const sender = byId.get(envelope.sender_device_id);
    if (!sender || envelope.nonce !== null) continue;
    if (envelope.algorithm === "ECDH-P256/AES-256-KW") {
      await unwrapHealthMasterKeyFromDevice(
        envelope.envelope,
        sender.public_key as JsonWebKey,
        envelope.key_version,
      );
    } else if (envelope.algorithm === "ECDH-P256/AES-256-KW/KEY-BUNDLE-V1") {
      await unwrapHealthKeyBundleFromDevice(
        JSON.parse(envelope.envelope) as import("@/lib/health.crypto").HealthKeyBundleEnvelope,
        sender.public_key as JsonWebKey,
      );
    } else {
      continue;
    }
    highestVersion = Math.max(highestVersion, envelope.key_version);
    accepted = true;
  }

  if (!accepted) {
    throw new Error("Aucune enveloppe de clé Santé valide n’a pu être récupérée pour cet appareil.");
  }
  await setCurrentHealthKeyVersion(highestVersion);
  return highestVersion;
}

export async function rotateHealthKeyAndRevokeDevice(revokedDeviceId: string | null): Promise<number> {
  const currentVersion = await getCurrentHealthKeyVersion();
  const nextVersion = currentVersion + 1;
  await createHealthMasterKey(nextVersion);

  const { devices: rawDevices } = await listHealthE2eeDevices();
  const devices = rawDevices as Array<{ id: string; public_key: JsonWebKey; revoked_at: string | null }>;
  const activeDevices = devices.filter((device) => device.id !== revokedDeviceId && device.revoked_at === null);
  if (activeDevices.length === 0) throw new Error("Au moins un appareil actif est requis pour conserver la clé E2EE.");

  const senderDeviceId = await getRegisteredHealthDeviceId();
  if (!senderDeviceId) throw new Error("Current device is not registered for E2EE pairing.");

  for (const device of activeDevices) {
    const wrapped = await wrapHealthKeyBundleForDevice(device.public_key as JsonWebKey, nextVersion);
    await createHealthE2eeEnvelope({
      data: {
        device_id: device.id,
        sender_device_id: senderDeviceId,
        envelope: JSON.stringify(wrapped),
        nonce: null,
        algorithm: "ECDH-P256/AES-256-KW/KEY-BUNDLE-V1",
        key_version: nextVersion,
      },
    });
  }

  const recovery = await createHealthRecoveryEnvelope(nextVersion);
  await upsertHealthE2eeRecoveryEnvelope({ data: recovery });
  await rotateHealthE2eeKey({
    data: { new_key_version: nextVersion, revoked_device_id: revokedDeviceId },
  });
  await setCurrentHealthKeyVersion(nextVersion);
  return nextVersion;
}

export async function getCurrentDevicePublicKey(): Promise<JsonWebKey> {
  return getHealthDevicePublicKey();
}
