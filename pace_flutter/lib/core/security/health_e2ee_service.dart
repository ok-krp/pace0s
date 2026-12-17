import 'dart:convert';

import 'package:cryptography/cryptography.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:supabase_flutter/supabase_flutter.dart';
import 'package:unorm_dart/unorm_dart.dart' as unorm;

import '../platform/health_adapter.dart';
import 'health_aes_key_wrap.dart';
import 'health_e2ee_storage_keys.dart';
import 'health_p256.dart';

class HealthE2eeService {
  HealthE2eeService({required this.client, FlutterSecureStorage? secureStorage})
      : _secureStorage = secureStorage ?? const FlutterSecureStorage(),
        _ownerUserId = client.auth.currentUser?.id;

  static const _algorithm = 'AES-256-GCM';
  static const _deviceAlgorithm = 'ECDH-P256';
  static const _deviceKey = 'pace.health.e2ee.device.jwk.v1';
  static const _deviceIdKey = 'pace.health.e2ee.device.id.v1';
  static const _masterPrefix = 'pace.health.e2ee.master.v';
  static const _dedupeKey = 'pace.health.e2ee.dedupe-root.v1';
  static const _versionKey = 'pace.health.e2ee.current-version.v1';
  static const _dedupeSalt = 'paceos-health-e2ee-dedupe-v1';
  static const _dedupeInfo = 'paceos/health/dedupe-hmac-sha256/v1';

  final SupabaseClient client;
  final FlutterSecureStorage _secureStorage;
  final String? _ownerUserId;
  Future<void>? _legacyMigration;
  bool _legacyDeviceRevoked = false;
  final AesGcm _aes = AesGcm.with256bits();
  final Hmac _hmac = Hmac.sha256();

  String _userId() {
    final owner = _ownerUserId;
    if (owner == null) throw StateError('Un compte connecté est requis.');
    if (client.auth.currentUser?.id != owner) {
      throw StateError('Le compte a changé pendant une opération E2EE.');
    }
    return owner;
  }

  String _storageKey(String key) =>
      HealthE2eeStorageKeys.accountScoped(key, _userId());

  Future<void> _migrateLegacyStorageIfOwned() async {
    final pending = _legacyMigration ??= _performLegacyStorageMigration();
    try {
      await pending;
    } catch (_) {
      _legacyMigration = null;
      rethrow;
    }
  }

  Future<void> _performLegacyStorageMigration() async {
    final owner = _userId();
    // This is the one intentional legacy/global read. It is only adopted
    // after RLS confirms that the referenced device belongs to this user.
    final legacyDeviceId = await _secureStorage.read(key: _deviceIdKey);
    if (legacyDeviceId == null || legacyDeviceId.isEmpty) return;

    final legacyDevice = await client
        .from('health_e2ee_devices')
        .select('id,user_id,revoked_at')
        .eq('id', legacyDeviceId)
        .maybeSingle();
    _userId();

    if (legacyDevice == null || legacyDevice['user_id'] != owner) return;
    if (legacyDevice['revoked_at'] != null) {
      _legacyDeviceRevoked = true;
      return;
    }

    final all = await _secureStorage.readAll();
    final legacyEntries = all.entries.where((entry) {
      final key = entry.key;
      return key == _deviceIdKey ||
          key == _deviceKey ||
          key == _versionKey ||
          key == _dedupeKey ||
          key.startsWith(_masterPrefix);
    }).toList();

    for (final entry in legacyEntries) {
      final scopedKey = HealthE2eeStorageKeys.accountScoped(entry.key, owner);
      final current = await _secureStorage.read(key: scopedKey);
      if (current == null) {
        await _secureStorage.write(key: scopedKey, value: entry.value);
      }
      await _secureStorage.delete(key: entry.key);
    }
  }

  Future<int> currentKeyVersion() async {
    await _migrateLegacyStorageIfOwned();
    final storageKey = _storageKey(_versionKey);
    final cached = await _secureStorage.read(key: storageKey);
    _userId();
    if (cached != null) return int.parse(cached);
    final owner = _userId();
    final row = await client.from('health_e2ee_key_versions').select('current_key_version').eq('user_id', owner).maybeSingle();
    _userId();
    final version = row == null ? 1 : int.parse(row['current_key_version'].toString());
    await _secureStorage.write(key: storageKey, value: version.toString());
    return version;
  }

  Future<void> ensureInitialized({String deviceName = 'Pace Flutter'}) async {
    final version = await currentKeyVersion();
    await ensureRegisteredDevice(deviceName: deviceName);

    if (await _readMasterKey(version) != null) {
      if (await _secureStorage.read(key: _storageKey(_dedupeKey)) == null) {
        await _dedupeRootKey();
      }
      return;
    }

    await acceptPendingKeyEnvelopes();
    if (await _readMasterKey(version) != null) {
      return;
    }

    final devices = await client
        .from('health_e2ee_devices')
        .select('id')
        .eq('user_id', _userId())
        .isFilter('revoked_at', null);
    _userId();

    if (devices.length == 1) {
      await _masterKey(version);
      await _dedupeRootKey();
      return;
    }

    throw StateError(
      'Health E2EE key provisioning is required before this device can use health sync.',
    );
  }

  Future<String> ensureRegisteredDevice({String deviceName = 'Pace Flutter'}) async {
    await _migrateLegacyStorageIfOwned();
    if (_legacyDeviceRevoked) {
      throw StateError('Cet appareil a été révoqué. Utilisez un appareil actif pour le réassocier.');
    }
    final storageKey = _storageKey(_deviceIdKey);
    final existing = await _secureStorage.read(key: storageKey);
    if (existing != null && existing.isNotEmpty) {
      final registered = await client
          .from('health_e2ee_devices')
          .select('id,user_id,public_key,revoked_at')
          .eq('id', existing)
          .maybeSingle();
      _userId();
      if (registered == null || registered['user_id'] != _userId()) {
        throw StateError('L’appareil Santé enregistré ne correspond pas au compte connecté.');
      }
      if (registered['revoked_at'] != null) {
        throw StateError('Cet appareil a été révoqué. Utilisez un appareil actif pour le réassocier.');
      }
      final remoteKey = Map<String, dynamic>.from(registered['public_key'] as Map);
      final localKey = await devicePublicKey();
      if (remoteKey['kty'] != localKey['kty'] ||
          remoteKey['crv'] != localKey['crv'] ||
          remoteKey['x'] != localKey['x'] ||
          remoteKey['y'] != localKey['y']) {
        throw StateError('La clé privée E2EE locale ne correspond plus à cet appareil.');
      }
      return existing;
    }

    final owner = _userId();
    final existingDevices = await client
        .from('health_e2ee_devices')
        .select('id')
        .eq('user_id', owner)
        .isFilter('revoked_at', null);
    _userId();
    if (existingDevices.isNotEmpty) {
      throw StateError(
        'Un appareil Santé est déjà actif pour ce compte. Associez ce nouvel appareil à la clé Santé existante avant de lancer la synchronisation.',
      );
    }

    final publicKey = await devicePublicKey();
    _userId();
    final row = await client.from('health_e2ee_devices').insert({
      'user_id': owner,
      'device_name': deviceName,
      'public_key': publicKey,
      'algorithm': _deviceAlgorithm,
    }).select('id').single();
    _userId();
    final id = row['id'] as String;
    await _secureStorage.write(key: storageKey, value: id);
    return id;
  }

  Future<Map<String, dynamic>> registerDeviceForPairing({
    String deviceName = 'Pace Flutter',
  }) async {
    await _migrateLegacyStorageIfOwned();
    if (_legacyDeviceRevoked) {
      throw StateError('Cet appareil a été révoqué. Utilisez un appareil actif pour le réassocier.');
    }

    final existingId = await registeredDeviceId();
    if (existingId != null) {
      await ensureRegisteredDevice(deviceName: deviceName);
      final owner = _userId();
      final activeDevices = await client
          .from('health_e2ee_devices')
          .select('id')
          .eq('user_id', owner)
          .isFilter('revoked_at', null);
      _userId();

      // Initialize a new key only while this is the sole active source device.
      // Receivers with multiple active devices only expose their public code.
      if (activeDevices.length == 1 && activeDevices.first['id'] == existingId) {
        await ensureInitialized(deviceName: deviceName);
      }

      return {
        'deviceId': existingId,
        'publicKey': await devicePublicKey(),
      };
    }

    final owner = _userId();
    final publicKey = await devicePublicKey();
    _userId();
    final row = await client.from('health_e2ee_devices').insert({
      'user_id': owner,
      'device_name': deviceName,
      'public_key': publicKey,
      'algorithm': _deviceAlgorithm,
    }).select('id').single();
    _userId();

    final id = row['id'] as String;
    await _secureStorage.write(key: _storageKey(_deviceIdKey), value: id);
    return {'deviceId': id, 'publicKey': publicKey};
  }

  Future<String?> registeredDeviceId() async {
    await _migrateLegacyStorageIfOwned();
    return _secureStorage.read(key: _storageKey(_deviceIdKey));
  }

  Future<Map<String, dynamic>> devicePublicKey() async {
    final data = await (await _deviceKeyPair()).extract();
    if (data is! EcKeyPairData) throw StateError('Invalid persisted P-256 device key.');
    return {'kty': 'EC', 'crv': 'P-256', 'x': _b64Url(data.x), 'y': _b64Url(data.y)};
  }

  Future<int> acceptPendingKeyEnvelopes() async {
    final deviceId = await registeredDeviceId();
    if (deviceId == null) throw StateError('Flutter health device is not registered.');

    final envelopes = await client.from('health_e2ee_key_envelopes')
        .select('device_id,sender_device_id,envelope,nonce,algorithm,key_version')
        .eq('user_id', _userId()).eq('device_id', deviceId).order('created_at', ascending: false);

    final senderIds = envelopes.map((r) => r['sender_device_id']).whereType<String>().toSet().toList();
    if (senderIds.isEmpty) return currentKeyVersion();

    final devices = await client.from('health_e2ee_devices')
        .select('id,public_key,revoked_at').eq('user_id', _userId()).inFilter('id', senderIds);
    final byId = <String, Map<String, dynamic>>{
      for (final r in devices) r['id'] as String: Map<String, dynamic>.from(r),
    };

    var highest = await currentKeyVersion();
    for (final raw in envelopes) {
      final row = Map<String, dynamic>.from(raw);
      final senderId = row['sender_device_id'] as String?;
      final sender = senderId == null ? null : byId[senderId];
      if (sender == null || sender['revoked_at'] != null || senderId == null) continue;

      final version = int.parse(row['key_version'].toString());
      final publicKey = Map<String, dynamic>.from(sender['public_key'] as Map);
      final algorithm = row['algorithm'] as String;

      if (algorithm == 'ECDH-P256/AES-256-GCM') {
        await _unwrapGcmEnvelope(
          ciphertext: row['envelope'] as String,
          nonce: row['nonce'] as String,
          senderPublicKey: publicKey,
          deviceId: deviceId,
          senderDeviceId: senderId,
          keyVersion: version,
        );
      } else if (algorithm == 'ECDH-P256/AES-256-KW') {
        final shared = await _sharedSecret(publicKey);
        final rawKey = AesKeyWrap.unwrap(await shared.extractBytes(), base64Decode(row['envelope'] as String));
        await _storeMasterKey(version, rawKey);
      } else if (algorithm == 'ECDH-P256/AES-256-KW/KEY-BUNDLE-V1') {
        final bundle = jsonDecode(row['envelope'] as String);
        if (bundle is! Map<String, dynamic>) continue;
        final shared = await _sharedSecret(publicKey);
        final kek = await shared.extractBytes();
        final masterNode = bundle['health_master_key'];
        final dedupeNode = bundle['dedupe_root_key'];
        if (masterNode is! Map || dedupeNode is! Map) continue;
        final bundleVersion = int.parse(masterNode['key_version'].toString());
        await _storeMasterKey(bundleVersion, AesKeyWrap.unwrap(kek, _b64UrlDecode(masterNode['wrapped_key'] as String)));
        await _storeDedupeRootKey(AesKeyWrap.unwrap(kek, _b64UrlDecode(dedupeNode['wrapped_key'] as String)));
        if (bundleVersion > highest) highest = bundleVersion;
      }
      if (version > highest) highest = version;
    }

    await _secureStorage.write(key: _storageKey(_versionKey), value: highest.toString());
    return highest;
  }

  Future<List<Map<String, dynamic>>> pullAndDecryptSamples({int limit = 10000}) async {
    await ensureInitialized();
    await acceptPendingKeyEnvelopes();

    final rows = await client.from('health_samples_e2ee')
        .select('id,ciphertext,nonce,algorithm,key_version,created_at,dedupe_hash')
        .eq('user_id', _userId()).order('created_at', ascending: false).limit(limit);
    _userId();

    final result = <Map<String, dynamic>>[];
    for (final raw in rows) {
      final row = Map<String, dynamic>.from(raw);
      if (row['algorithm'] != _algorithm) continue;
      final key = await _readMasterKey(int.parse(row['key_version'].toString()));
      if (key == null) continue;
      final packed = base64Decode(row['ciphertext'] as String);
      if (packed.length < 16) continue;
      final box = SecretBox(
        packed.sublist(0, packed.length - 16),
        nonce: base64Decode(row['nonce'] as String),
        mac: Mac(packed.sublist(packed.length - 16)),
      );
      final plaintext = await _aes.decrypt(box, secretKey: SecretKeyData(key));
      final value = jsonDecode(utf8.decode(plaintext));
      if (value is Map<String, dynamic>) result.add({'id': row['id'], ...value, 'created_at': row['created_at']});
    }
    return result;
  }

  Future<int> uploadSamples(List<PaceHealthSample> samples) async {
    if (samples.isEmpty) return 0;
    await ensureInitialized();
    await acceptPendingKeyEnvelopes();

    final version = await currentKeyVersion();
    final master = await _masterKey(version);
    final dedupeRoot = await _dedupeRootKey();
    final records = <Map<String, dynamic>>[];

    for (final sample in samples) {
      if (!sample.value.isFinite) throw ArgumentError('Health sample value must be finite.');
      final timestamp = sample.timestamp.toUtc().toIso8601String();
      final source = sample.source ?? 'manual';
      final externalId = '$source|${sample.type}|${sample.timestamp.toUtc().microsecondsSinceEpoch}|${sample.value}|${sample.unit ?? ''}';

      final canonical = jsonEncode([
        unorm.nfc(sample.type),
        DateTime.parse(timestamp).toUtc().toIso8601String(),
        unorm.nfc(source),
        unorm.nfc(externalId),
      ]);
      final mac = await _hmac.calculateMac(utf8.encode(canonical), secretKey: SecretKeyData(dedupeRoot));
      final box = await _aes.encrypt(
        utf8.encode(jsonEncode({
          'ts': timestamp,
          'type': sample.type,
          'value': sample.value,
          'source': source,
          'external_id': externalId,
          'metadata': {if (sample.unit != null) 'unit': sample.unit},
        })),
        secretKey: SecretKeyData(master),
      );

      records.add({
        'user_id': _userId(),
        'ciphertext': base64Encode([...box.cipherText, ...box.mac.bytes]),
        'nonce': base64Encode(box.nonce),
        'algorithm': _algorithm,
        'key_version': version,
        'dedupe_hash': _hex(mac.bytes),
      });
    }

    _userId();
    await client.from('health_samples_e2ee').upsert(records, onConflict: 'user_id,dedupe_hash');
    _userId();
    return records.length;
  }

  Future<Map<String, dynamic>> createKeyBundleForDevice({
    required String targetDeviceId,
    required Map<String, dynamic> targetPublicKey,
  }) async {
    final senderDeviceId = await ensureRegisteredDevice();
    // Never mint a new master key after a second device has been enrolled.
    // The existing source device must already possess the account key or have
    // initialized it while it was the sole active Health device.
    await ensureInitialized();

    final owner = _userId();
    final deviceRows = await client
        .from('health_e2ee_devices')
        .select('id,user_id,public_key,revoked_at')
        .eq('user_id', owner)
        .inFilter('id', [senderDeviceId, targetDeviceId])
        .isFilter('revoked_at', null);
    _userId();
    if (deviceRows.length != 2) {
      throw StateError('Les deux appareils doivent appartenir au même compte et être actifs.');
    }

    final targetRow = Map<String, dynamic>.from(
      deviceRows.firstWhere((row) => row['id'] == targetDeviceId),
    );
    final registeredPublicKey = Map<String, dynamic>.from(targetRow['public_key'] as Map);
    if (registeredPublicKey['kty'] != targetPublicKey['kty'] ||
        registeredPublicKey['crv'] != targetPublicKey['crv'] ||
        registeredPublicKey['x'] != targetPublicKey['x'] ||
        registeredPublicKey['y'] != targetPublicKey['y']) {
      throw StateError('La clé publique du code ne correspond pas à celle enregistrée pour cet appareil Santé.');
    }

    final version = await currentKeyVersion();
    final shared = await _sharedSecret(targetPublicKey);
    final kek = await shared.extractBytes();
    final bundle = {
      'version': 1,
      'health_master_key': {
        'wrapped_key': _b64Url(AesKeyWrap.wrap(kek, await _masterKey(version))),
        'key_version': version,
      },
      'dedupe_root_key': {
        'wrapped_key': _b64Url(AesKeyWrap.wrap(kek, await _dedupeRootKey())),
      },
    };

    _userId();
    await client.from('health_e2ee_key_envelopes').insert({
      'user_id': owner,
      'device_id': targetDeviceId,
      'sender_device_id': senderDeviceId,
      'envelope': jsonEncode(bundle),
      'nonce': null,
      'algorithm': 'ECDH-P256/AES-256-KW/KEY-BUNDLE-V1',
      'key_version': version,
    });
    _userId();
    return bundle;
  }

  Future<KeyPair> _deviceKeyPair() async {
    final encoded = await _secureStorage.read(key: _storageKey(_deviceKey));
    _userId();
    if (encoded != null) {
      final value = jsonDecode(encoded) as Map<String, dynamic>;
      return EcKeyPairData(
        d: _b64UrlDecode(value['d'] as String),
        x: _b64UrlDecode(value['x'] as String),
        y: _b64UrlDecode(value['y'] as String),
        type: KeyPairType.p256,
        debugLabel: 'Pace health E2EE device key',
      );
    }

    final pair = await HealthP256.generateKeyPair(
      debugLabel: 'Pace health E2EE device key',
    );
    final data = await pair.extract();
    await _secureStorage.write(
      key: _storageKey(_deviceKey),
      value: jsonEncode({'kty': 'EC', 'crv': 'P-256', 'd': _b64Url(data.d), 'x': _b64Url(data.x), 'y': _b64Url(data.y)}),
      aOptions: const AndroidOptions(encryptedSharedPreferences: true),
    );
    return pair;
  }

  Future<SecretKey> _sharedSecret(Map<String, dynamic> publicKey) async {
    final localPair = await _deviceKeyPair();
    final localData = await localPair.extract();
    if (localData is! EcKeyPairData) {
      throw StateError('La clé privée Santé locale est invalide.');
    }

    final shared = HealthP256.sharedSecret(
      localKeyPair: localData,
      remoteX: _b64UrlDecode(publicKey['x'] as String),
      remoteY: _b64UrlDecode(publicKey['y'] as String),
    );
    return SecretKeyData(shared);
  }

  Future<void> _unwrapGcmEnvelope({
    required String ciphertext,
    required String nonce,
    required Map<String, dynamic> senderPublicKey,
    required String deviceId,
    required String senderDeviceId,
    required int keyVersion,
  }) async {
    final shared = await _sharedSecret(senderPublicKey);
    final packed = base64Decode(ciphertext);
    if (packed.length < 16) throw StateError('Invalid health E2EE envelope.');
    final box = SecretBox(
      packed.sublist(0, packed.length - 16),
      nonce: base64Decode(nonce),
      mac: Mac(packed.sublist(packed.length - 16)),
    );
    final aad = utf8.encode(
      'pace-health-e2ee|device=$deviceId|sender=$senderDeviceId|v=$keyVersion',
    );
    await _storeMasterKey(keyVersion, await _aes.decrypt(box, secretKey: shared, aad: aad));
  }

  Future<List<int>> _masterKey(int version) async {
    final existing = await _readMasterKey(version);
    if (existing != null) return existing;
    final generated = await _aes.newSecretKey();
    final bytes = await generated.extractBytes();
    await _storeMasterKey(version, bytes);
    return bytes;
  }

  Future<List<int>> _dedupeRootKey() async {
    final existing = await _secureStorage.read(key: _storageKey(_dedupeKey));
    if (existing != null) return base64Decode(existing);
    final master = await _masterKey(1);
    final root = await Hkdf(hmac: Hmac.sha256(), outputLength: 32).deriveKey(
      secretKey: SecretKeyData(master),
      nonce: utf8.encode(_dedupeSalt),
      info: utf8.encode(_dedupeInfo),
    );
    final bytes = await root.extractBytes();
    await _storeDedupeRootKey(bytes);
    return bytes;
  }

  Future<List<int>> readMasterKeyForPairing(int version) async {
    final key = await _readMasterKey(version);
    if (key == null) {
      throw StateError('Health Master Key version $version is not available on this device.');
    }
    return key;
  }

  Future<List<int>> readDedupeRootKeyForPairing() async {
    final encoded = await _secureStorage.read(key: _storageKey(_dedupeKey));
    if (encoded == null) {
      throw StateError('Dedupe Root Key is not available on this device.');
    }
    return base64Decode(encoded);
  }

  Future<void> importPairingKeys({
    required int masterVersion,
    required List<int> masterKey,
    required List<int> dedupeRootKey,
  }) async {
    await _storeMasterKey(masterVersion, masterKey);
    await _storeDedupeRootKey(dedupeRootKey);
    final current = await currentKeyVersion();
    if (masterVersion > current) {
      await _secureStorage.write(key: _storageKey(_versionKey), value: masterVersion.toString());
    }
  }

  Future<List<int>?> _readMasterKey(int version) async {
    final value = await _secureStorage.read(key: _storageKey(_masterPrefix + version.toString()));
    return value == null ? null : base64Decode(value);
  }

  Future<void> _storeMasterKey(int version, List<int> bytes) async {
    if (bytes.length != 32) throw StateError('Health Master Key must be 256 bits.');
    await _secureStorage.write(
      key: _storageKey(_masterPrefix + version.toString()),
      value: base64Encode(bytes),
      aOptions: const AndroidOptions(encryptedSharedPreferences: true),
    );
  }

  Future<void> _storeDedupeRootKey(List<int> bytes) async {
    if (bytes.length != 32) throw StateError('Dedupe Root Key must be 256 bits.');
    await _secureStorage.write(key: _storageKey(_dedupeKey), value: base64Encode(bytes));
  }

  static String _hex(List<int> bytes) =>
      bytes.map((b) => b.toRadixString(16).padLeft(2, '0')).join();
  static String _b64Url(List<int> bytes) {
    return base64Url.encode(bytes).replaceAll('=', '');
  }
  static List<int> _b64UrlDecode(String value) {
    final normalized = value.replaceAll('-', '+').replaceAll('_', '/');
    return base64Decode(normalized.padRight((normalized.length + 3) ~/ 4 * 4, '='));
  }
}
