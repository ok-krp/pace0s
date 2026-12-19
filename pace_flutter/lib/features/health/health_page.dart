import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:cryptography/cryptography.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

import '../../core/compliance/compliance_service.dart';
import '../../core/platform/health_adapter.dart';
import '../../core/platform/native_health_adapter.dart';
import '../../core/security/health_e2ee_service.dart';
import '../../core/security/health_e2ee_pairing.dart';
import '../../core/storage/local_store.dart';
import '../../core/sync/sync_service.dart';
import 'health_sync_projection.dart';
import 'health_metrics.dart';
import '../sleep/sleep_page.dart';

class HealthPage extends StatefulWidget {
  const HealthPage({super.key, required this.localStore, required this.sync});
  final LocalStore localStore;
  final SyncService sync;

  @override
  State<HealthPage> createState() => _HealthPageState();
}

class _HealthPageState extends State<HealthPage> {
  final NativeHealthAdapter _adapter = NativeHealthAdapter();
  bool? _available;
  bool _busy = false;
  bool _cloudPullFailed = false;
  bool _cloudPushFailed = false;
  String? _cloudSyncMessage;
  String? _devicePairingCode;
  String? _pairingSessionId;
  String? _pairingSecurityCode;
  int? _pairingKeyVersion;
  bool _pairingIsInitiator = false;
  bool _pairingBusy = false;
  final TextEditingController _targetDeviceCodeController = TextEditingController();
  String? _localSamplesUserId;
  List<PaceHealthSample> _localSamples = const [];
  List<PaceHealthSample> _samples = const [];
  Future<void> _cloudPullChain = Future<void>.value();

  RealtimeChannel? _healthRealtimeChannel;
  String? _healthRealtimeUserId;
  StreamSubscription<AuthState>? _authSubscription;
  Timer? _cloudFallbackTimer;

  @override
  void initState() {
    super.initState();
    widget.localStore.addChangeListener(_onLocalStoreChange);
    _authSubscription = widget.sync.client?.auth.onAuthStateChange.listen((_) {
      unawaited(_refreshCloudBinding());
    });
    unawaited(_refreshCloudBinding());
  }

  @override
  void dispose() {
    _targetDeviceCodeController.dispose();
    _authSubscription?.cancel();
    widget.localStore.removeChangeListener(_onLocalStoreChange);
    _detachCloudRealtime();
    super.dispose();
  }

  void _onLocalStoreChange(String key) {
    if (key == '*') unawaited(_refreshCloudBinding());
  }

  String? get _currentUserId => widget.sync.client?.auth.currentUser?.id;

  bool _isCurrentUser(String userId) =>
      _currentUserId == userId &&
      widget.localStore.currentAccountId == userId;

  String _healthCloudErrorMessage(Object error) {
    final message = error.toString().toLowerCase();
    if (message.contains('already active') ||
        message.contains('associez') ||
        message.contains('pair') ||
        message.contains('provision')) {
      return 'Ce compte possède déjà un appareil Santé actif. Associez ce nouvel appareil à la clé Santé existante avant de synchroniser l’historique.';
    }
    if (message.contains('revoked') || message.contains('révoqué')) {
      return 'Cet appareil Santé a été révoqué. Réassociez-le depuis un appareil encore autorisé.';
    }
    return 'La synchronisation chiffrée Santé est indisponible. Les mesures locales sont conservées et pourront être synchronisées après résolution du problème.';
  }

  Future<(bool, bool)> _readConsents(String userId) async {
    final client = widget.sync.client;
    if (client == null || !_isCurrentUser(userId)) return (false, false);
    final compliance = PaceComplianceService(client);
    final healthConsent = await compliance.hasConsent('health_data');
    if (!_isCurrentUser(userId) || !healthConsent) return (healthConsent, false);
    final cloudConsent = await compliance.hasConsent('health_cloud_sync');
    if (!_isCurrentUser(userId)) return (false, false);
    return (healthConsent, cloudConsent);
  }

  Future<void> _refreshCloudBinding() async {
    final userId = _currentUserId;
    if (userId == null || widget.localStore.currentAccountId != userId) {
      _localSamplesUserId = null;
      _localSamples = const [];
      _detachCloudRealtime();
      if (mounted) {
        setState(() {
          _samples = const [];
          _cloudPullFailed = false;
          _cloudPushFailed = false;
          _cloudSyncMessage = null;
        });
      }
      return;
    }

    if (_localSamplesUserId != userId) {
      _localSamplesUserId = userId;
      _localSamples = const [];
      if (mounted) {
        setState(() {
          _samples = const [];
          _cloudPullFailed = false;
        });
      }
    }

    try {
      final (healthConsent, cloudConsent) = await _readConsents(userId);
      if (!_isCurrentUser(userId)) return;
      if (!healthConsent) {
        _detachCloudRealtime();
        if (mounted) {
          setState(() {
            _localSamplesUserId = userId;
            _localSamples = const [];
            _samples = const [];
            _cloudPullFailed = false;
            _cloudPushFailed = false;
            _cloudSyncMessage = null;
          });
        }
        return;
      }
      if (!cloudConsent) {
        _detachCloudRealtime();
        if (mounted) {
          setState(() {
            _samples = List<PaceHealthSample>.from(_localSamples);
            _cloudPullFailed = false;
            _cloudPushFailed = false;
          });
        }
        return;
      }

      await _ensureCloudRealtime(userId);
      _scheduleCloudPull(userId);
    } catch (_) {
      // A consent lookup failure is not proof of consent. Fail closed and clear
      // the in-memory projection until the current account can be verified.
      _detachCloudRealtime();
      if (mounted && _isCurrentUser(userId)) {
        setState(() {
          _localSamplesUserId = userId;
          _localSamples = const [];
          _samples = const [];
          _cloudPullFailed = true;
        });
      }
    }
  }

  Future<void> _ensureCloudRealtime(String userId) async {
    final client = widget.sync.client;
    if (client == null || !_isCurrentUser(userId)) return;
    if (_healthRealtimeUserId == userId && _healthRealtimeChannel != null) {
      return;
    }

    _detachCloudRealtime();
    final channel = client.channel('health-e2ee-user:$userId')
      ..onPostgresChanges(
        event: PostgresChangeEvent.insert,
        schema: 'public',
        table: 'health_samples_e2ee',
        filter: PostgresChangeFilter(
          type: PostgresChangeFilterType.eq,
          column: 'user_id',
          value: userId,
        ),
        callback: (_) => _scheduleCloudPull(userId),
      )
      ..onPostgresChanges(
        event: PostgresChangeEvent.update,
        schema: 'public',
        table: 'health_samples_e2ee',
        filter: PostgresChangeFilter(
          type: PostgresChangeFilterType.eq,
          column: 'user_id',
          value: userId,
        ),
        callback: (_) => _scheduleCloudPull(userId),
      );

    _healthRealtimeChannel = channel;
    _healthRealtimeUserId = userId;
    try {
      channel.subscribe((status, _) {
        if (!_isCurrentUser(userId)) return;
        if (status == RealtimeSubscribeStatus.subscribed) {
          _scheduleCloudPull(userId);
        } else if (status == RealtimeSubscribeStatus.channelError ||
            status == RealtimeSubscribeStatus.timedOut ||
            status == RealtimeSubscribeStatus.closed) {
          if (identical(_healthRealtimeChannel, channel)) {
            _healthRealtimeChannel = null;
            _healthRealtimeUserId = null;
          }
        }
      });
    } catch (_) {
      _healthRealtimeChannel = null;
      _healthRealtimeUserId = null;
    }

    // DELETE changes are intentionally not subscribed to: Supabase Postgres
    // Changes cannot scope DELETE payloads by user_id. This bounded pull
    // reconciles removals without exposing unscoped primary keys.
    _cloudFallbackTimer = Timer.periodic(const Duration(minutes: 1), (_) {
      if (WidgetsBinding.instance.lifecycleState == AppLifecycleState.resumed &&
          _isCurrentUser(userId)) {
        _scheduleCloudPull(userId);
      }
    });
  }

  void _detachCloudRealtime() {
    _cloudFallbackTimer?.cancel();
    _cloudFallbackTimer = null;
    final channel = _healthRealtimeChannel;
    _healthRealtimeChannel = null;
    _healthRealtimeUserId = null;
    final client = widget.sync.client;
    if (channel != null && client != null) {
      unawaited(client.removeChannel(channel).then((_) {}));
    }
  }

  void _scheduleCloudPull(String userId) {
    if (!_isCurrentUser(userId)) return;
    // Serialize account-scoped reads. A pending pull for a previous account
    // completes (and fails its account guard) before the new account is read.
    _cloudPullChain = _cloudPullChain.then((_) => _pullCloudSamples(userId));
  }

  Future<void> _pullCloudSamples(String userId) async {
    if (!_isCurrentUser(userId)) return;
    var consentsVerified = false;
    try {
      final (healthConsent, cloudConsent) = await _readConsents(userId);
      consentsVerified = true;
      if (!_isCurrentUser(userId)) return;
      if (!healthConsent || !cloudConsent) {
        if (!healthConsent) {
          _detachCloudRealtime();
          if (mounted) {
            setState(() {
              _localSamples = const [];
              _samples = const [];
            });
          }
        } else {
          _detachCloudRealtime();
          if (mounted) {
            setState(() {
            _samples = List<PaceHealthSample>.from(_localSamples);
            _cloudPushFailed = false;
          });
          }
        }
        return;
      }

      final client = widget.sync.client;
      if (client == null) return;
      final e2ee = HealthE2eeService(client: client);
      if (_cloudPushFailed && _localSamples.isNotEmpty) {
        try {
          await e2ee.uploadSamples(_localSamples);
          if (!_isCurrentUser(userId)) return;
          _cloudPushFailed = false;
        } catch (error) {
          // Keep the failure visible and retry on the next bounded refresh.
          _cloudSyncMessage = _healthCloudErrorMessage(error);
        }
      }
      final encryptedSamples = await e2ee.pullAndDecryptSamples();
      if (!_isCurrentUser(userId)) return;

      final merged = mergeHealthSampleSources(
        localSamples: _localSamples,
        encryptedSamples: encryptedSamples,
      );
      if (mounted) {
        setState(() {
          _samples = merged;
          _cloudPullFailed = false;
          _cloudSyncMessage = null;
        });
      }
    } catch (error) {
      // Never discard local HealthKit/Health Connect data because the cloud
      // key is not paired yet or the encrypted endpoint is temporarily offline.
      if (mounted && _isCurrentUser(userId)) {
        setState(() {
          if (!consentsVerified) {
            _localSamplesUserId = userId;
            _localSamples = const [];
            _samples = const [];
            _cloudSyncMessage = 'Impossible de vérifier les autorisations Santé. La synchronisation cloud reste désactivée.';
          } else {
            _samples = List<PaceHealthSample>.from(_localSamples);
            _cloudSyncMessage = _healthCloudErrorMessage(error);
          }
          _cloudPullFailed = true;
        });
      }
    }
  }

  Future<void> _checkAndRead({bool request = false}) async {
    final userId = _currentUserId;
    if (userId == null || !_isCurrentUser(userId)) {
      _localSamplesUserId = null;
      _localSamples = const [];
      if (mounted) {
        setState(() {
          _busy = false;
          _available = false;
          _cloudPullFailed = false;
          _cloudPushFailed = false;
          _samples = const [];
        });
      }
      return;
    }
    if (_localSamplesUserId != userId) {
      _localSamplesUserId = userId;
      _localSamples = const [];
      if (mounted) setState(() => _samples = const []);
    }
    setState(() => _busy = true);

    try {
      final (healthConsent, cloudConsent) = await _readConsents(userId);
      if (!_isCurrentUser(userId)) return;
      if (!healthConsent) {
        if (request && mounted) {
          ScaffoldMessenger.of(context).showSnackBar(
            const SnackBar(
              content: Text('Activez d’abord le consentement « Accès aux données de santé » dans Paramètres.'),
            ),
          );
        }
        _detachCloudRealtime();
        if (mounted) {
          setState(() {
            _busy = false;
            _available = false;
            _localSamplesUserId = userId;
            _localSamples = const [];
            _samples = const [];
          });
        }
        return;
      }

      final available = await _adapter.isAvailable();
      if (!_isCurrentUser(userId)) return;
      var permitted = available;
      if (available && request) {
        permitted = await _adapter.requestPermissions();
      }
      if (!_isCurrentUser(userId)) return;

      final localSamples = permitted
          ? await _adapter.readRecent()
          : const <PaceHealthSample>[];
      if (!_isCurrentUser(userId)) return;

      _localSamplesUserId = userId;
      _localSamples = List<PaceHealthSample>.from(localSamples);
      var mergedSamples = List<PaceHealthSample>.from(localSamples);
      var cloudPullFailed = false;

      if (cloudConsent) {
        final client = widget.sync.client;
        if (client != null) {
          final e2ee = HealthE2eeService(client: client);
          if (permitted && localSamples.isNotEmpty) {
            try {
              await e2ee.uploadSamples(localSamples);
              if (!_isCurrentUser(userId)) return;
              _cloudPushFailed = false;
            } catch (_) {
              // Keep local samples visible and retry their idempotent upload
              // during the next consented cloud reconciliation.
              _cloudPushFailed = true;
            }
            if (!_isCurrentUser(userId)) return;
          }
          try {
            final encryptedSamples = await e2ee.pullAndDecryptSamples();
            if (!_isCurrentUser(userId)) return;
            mergedSamples = mergeHealthSampleSources(
              localSamples: localSamples,
              encryptedSamples: encryptedSamples,
            );
          } catch (error) {
            cloudPullFailed = true;
            _cloudSyncMessage = _healthCloudErrorMessage(error);
          }
        } else {
          cloudPullFailed = true;
        }
      }

      if (!_isCurrentUser(userId)) return;
      if (cloudConsent) {
        await _ensureCloudRealtime(userId);
      } else {
        _detachCloudRealtime();
      }
      if (!mounted) return;
      setState(() {
        _available = available && permitted;
        _samples = mergedSamples;
        _cloudPullFailed = cloudPullFailed;
        if (!cloudPullFailed && !_cloudPushFailed) _cloudSyncMessage = null;
        _busy = false;
      });

      if (permitted && localSamples.isNotEmpty && !cloudConsent && mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(
            content: Text('Données lues localement. Activez la synchronisation santé cloud pour les partager entre appareils.'),
          ),
        );
      } else if ((cloudPullFailed || _cloudPushFailed) && mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(
            content: Text('Les mesures locales restent disponibles ; la lecture Santé chiffrée du cloud est indisponible pour le moment.'),
          ),
        );
      }
    } catch (error) {
      if (mounted && _isCurrentUser(userId)) {
        setState(() {
          _cloudSyncMessage = _healthCloudErrorMessage(error);
          _busy = false;
          _available = false;
          _localSamplesUserId = userId;
          _localSamples = const [];
          _samples = const [];
        });
      }
    }
  }

  Future<bool> _requirePairingConsent(String userId) async {
    final (healthConsent, cloudConsent) = await _readConsents(userId);
    if (!mounted || !_isCurrentUser(userId)) return false;
    if (!healthConsent || !cloudConsent) {
      throw StateError('Les consentements « Accès aux données de santé » et « Synchronisation santé cloud » sont requis.');
    }
    return true;
  }

  Map<String, dynamic> _pairingMap(Map<String, dynamic> session, String field) {
    final value = session[field];
    if (value is! Map) throw StateError('Session Santé invalide : $field manquant.');
    return Map<String, dynamic>.from(value);
  }

  HealthPairingContext _pairingContext(
    Map<String, dynamic> session, {
    required int keyVersion,
  }) {
    if (session['protocol_version'] != HealthE2eePairing.protocolVersion) {
      throw StateError('Cette session Santé utilise une version de couplage non prise en charge. Créez un nouveau ticket.');
    }
    final sessionId = session['id'];
    final challenge = session['challenge'];
    final senderDeviceId = session['initiator_device_id'];
    final recipientDeviceId = session['recipient_device_id'];
    if (sessionId is! String ||
        challenge is! String ||
        senderDeviceId is! String ||
        recipientDeviceId is! String) {
      throw StateError('La session de couplage Santé est incomplète.');
    }
    return HealthPairingContext(
      sessionId: sessionId,
      challenge: challenge,
      senderDeviceId: senderDeviceId,
      recipientDeviceId: recipientDeviceId,
      keyVersion: keyVersion,
      senderEphemeralPublicKey:
          _pairingMap(session, 'initiator_ephemeral_public_key'),
      recipientEphemeralPublicKey:
          _pairingMap(session, 'recipient_ephemeral_public_key'),
    );
  }

  Future<void> _prepareDeviceForPairing() async {
    final userId = _currentUserId;
    if (userId == null || _pairingBusy) return;
    setState(() => _pairingBusy = true);
    try {
      if (!await _requirePairingConsent(userId)) return;
      final client = widget.sync.client;
      if (client == null) throw StateError('Session Supabase indisponible.');

      final health = HealthE2eeService(client: client);
      await health.ensureInitialized(deviceName: 'Pace Flutter');
      if (!_isCurrentUser(userId)) return;
      final deviceId = await health.registeredDeviceId();
      if (deviceId == null) throw StateError('Appareil Santé non enregistré.');

      final pairing = HealthE2eePairing(client: client, healthE2ee: health);
      final material = await pairing.createSessionMaterial();
      final ephemeral = await pairing.generateEphemeralKeyPair();
      final publicKey = await pairing.exportPublicKey(ephemeral);
      final keyVersion = await health.currentKeyVersion();
      if (!_isCurrentUser(userId)) return;

      final sessionId = await pairing.createSession(
        initiatorDeviceId: deviceId,
        secretHash: material.secretHash,
        challenge: material.challenge,
        ephemeralPublicKey: publicKey,
        expiresInSeconds: 300,
      );
      await pairing.persistEphemeralKeyPair(sessionId, ephemeral);
      await pairing.persistSecret(sessionId, material.secret);
      if (!mounted || !_isCurrentUser(userId)) return;

      final ticket = {
        'version': 2,
        'protocol': HealthE2eePairing.protocolVersion,
        'sessionId': sessionId,
        'secret': material.secret,
        'challenge': material.challenge,
        'keyVersion': keyVersion,
        'initiatorDeviceId': deviceId,
        'initiatorEphemeralPublicKey': publicKey,
      };
      setState(() {
        _devicePairingCode = jsonEncode(ticket);
        _pairingSessionId = sessionId;
        _pairingKeyVersion = keyVersion;
        _pairingSecurityCode = null;
        _pairingIsInitiator = true;
        _cloudSyncMessage = null;
      });
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text('Session de couplage créée. Transférez le ticket par un canal privé.'),
        ),
      );
    } catch (error) {
      if (mounted && _isCurrentUser(userId)) {
        setState(() => _cloudSyncMessage = _healthCloudErrorMessage(error));
      }
    } finally {
      if (mounted) setState(() => _pairingBusy = false);
    }
  }

  Future<void> _copyDevicePairingCode() async {
    final code = _devicePairingCode;
    if (code == null) return;
    await Clipboard.setData(ClipboardData(text: code));
    if (mounted) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('Ticket de couplage Santé copié.')),
      );
    }
  }

  Future<void> _sendHealthPairingKey() async {
    final userId = _currentUserId;
    if (userId == null || _pairingBusy) return;
    setState(() => _pairingBusy = true);
    try {
      if (!await _requirePairingConsent(userId)) return;
      final decoded = jsonDecode(_targetDeviceCodeController.text);
      if (decoded is! Map<String, dynamic> ||
          decoded['version'] != 2 ||
          decoded['protocol'] != HealthE2eePairing.protocolVersion ||
          decoded['sessionId'] is! String ||
          decoded['secret'] is! String ||
          decoded['challenge'] is! String ||
          decoded['keyVersion'] is! num ||
          decoded['initiatorDeviceId'] is! String ||
          decoded['initiatorEphemeralPublicKey'] is! Map) {
        throw const FormatException('Le ticket de couplage Santé est invalide.');
      }

      final sessionId = decoded['sessionId'] as String;
      final secret = decoded['secret'] as String;
      final keyVersion = (decoded['keyVersion'] as num).toInt();
      final initiatorDeviceId = decoded['initiatorDeviceId'] as String;
      final initiatorPublicKey =
          Map<String, dynamic>.from(decoded['initiatorEphemeralPublicKey'] as Map);
      if (!RegExp(r'^[0-9a-fA-F-]{36}$').hasMatch(sessionId) ||
          !RegExp(r'^[0-9a-fA-F-]{36}$').hasMatch(initiatorDeviceId) ||
          secret.length < 32 ||
          keyVersion < 1 ||
          initiatorPublicKey['kty'] != 'EC' ||
          initiatorPublicKey['crv'] != 'P-256' ||
          initiatorPublicKey['x'] is! String ||
          initiatorPublicKey['y'] is! String) {
        throw const FormatException('Les paramètres cryptographiques du ticket sont invalides.');
      }

      final client = widget.sync.client;
      if (client == null) throw StateError('Session Supabase indisponible.');
      final health = HealthE2eeService(client: client);
      final device = await health.registerDeviceForPairing();
      if (!_isCurrentUser(userId)) return;
      final pairing = HealthE2eePairing(client: client, healthE2ee: health);

      var session = await pairing.getSession(sessionId);
      if (session == null) {
        throw StateError('Cette session a expiré ou a déjà été terminée. Demandez un nouveau ticket.');
      }

      KeyPair? ephemeral;
      final status = session['status'];
      if (status == 'pending') {
        ephemeral = await pairing.generateEphemeralKeyPair();
        final recipientPublicKey = await pairing.exportPublicKey(ephemeral);
        await pairing.joinSession(
          sessionId: sessionId,
          secret: secret,
          recipientDeviceId: device['deviceId'] as String,
          ephemeralPublicKey: recipientPublicKey,
        );
        await pairing.persistEphemeralKeyPair(sessionId, ephemeral);
        session = await pairing.getSession(sessionId);
      } else if (status == 'joined' || status == 'confirmed') {
        if (session['recipient_device_id'] != device['deviceId']) {
          throw StateError('Ce ticket a déjà été rejoint depuis un autre appareil.');
        }
        ephemeral = await pairing.readEphemeralKeyPair(sessionId);
      } else {
        throw StateError('La session de couplage n’est plus disponible.');
      }

      if (session == null || ephemeral == null) {
        throw StateError('Impossible de reprendre le matériel cryptographique de cette session.');
      }
      final pairingContext = _pairingContext(session, keyVersion: keyVersion);
      if (pairingContext.senderDeviceId != initiatorDeviceId ||
          pairingContext.challenge != decoded['challenge']) {
        throw StateError('Le ticket ne correspond pas à la session enregistrée.');
      }
      final securityCode = await pairing.derivePairingSas(
        localPrivateKey: ephemeral,
        peerPublicKey: pairingContext.senderEphemeralPublicKey,
        context: pairingContext,
      );
      if (!mounted || !_isCurrentUser(userId)) return;
      setState(() {
        _pairingSessionId = sessionId;
        _pairingKeyVersion = keyVersion;
        _pairingSecurityCode = securityCode;
        _pairingIsInitiator = false;
        _cloudSyncMessage = 'Comparez ce code avec celui affiché sur l’appareil source. Ne récupérez la clé que si les deux codes sont identiques.';
        _targetDeviceCodeController.clear();
      });
    } catch (error) {
      if (mounted && _isCurrentUser(userId)) {
        setState(() => _cloudSyncMessage = _healthCloudErrorMessage(error));
      }
    } finally {
      if (mounted) setState(() => _pairingBusy = false);
    }
  }

  Future<void> _reviewPairingSecurityCode() async {
    final userId = _currentUserId;
    final sessionId = _pairingSessionId;
    final keyVersion = _pairingKeyVersion;
    if (userId == null || sessionId == null || keyVersion == null || _pairingBusy) return;
    setState(() => _pairingBusy = true);
    try {
      if (!await _requirePairingConsent(userId)) return;
      final client = widget.sync.client;
      if (client == null) throw StateError('Session Supabase indisponible.');
      final health = HealthE2eeService(client: client);
      final pairing = HealthE2eePairing(client: client, healthE2ee: health);
      final session = await pairing.getSession(sessionId);
      if (session == null || session['status'] != 'joined') {
        throw StateError('Le nouvel appareil n’a pas encore rejoint la session.');
      }
      final ephemeral = await pairing.readEphemeralKeyPair(sessionId);
      if (ephemeral == null) throw StateError('La clé éphémère locale est introuvable.');
      final pairingContext = _pairingContext(session, keyVersion: keyVersion);
      final securityCode = await pairing.derivePairingSas(
        localPrivateKey: ephemeral,
        peerPublicKey: pairingContext.recipientEphemeralPublicKey,
        context: pairingContext,
      );
      if (!mounted || !_isCurrentUser(userId)) return;
      setState(() {
        _pairingSecurityCode = securityCode;
        _cloudSyncMessage = 'Comparez ce code avec celui du nouvel appareil. Confirmez uniquement si les deux codes sont strictement identiques.';
      });
    } catch (error) {
      if (mounted && _isCurrentUser(userId)) {
        setState(() => _cloudSyncMessage = _healthCloudErrorMessage(error));
      }
    } finally {
      if (mounted) setState(() => _pairingBusy = false);
    }
  }

  Future<void> _confirmAndSendHealthPairingKey() async {
    final userId = _currentUserId;
    final sessionId = _pairingSessionId;
    final keyVersion = _pairingKeyVersion;
    final reviewedCode = _pairingSecurityCode;
    if (userId == null ||
        sessionId == null ||
        keyVersion == null ||
        reviewedCode == null ||
        !_pairingIsInitiator ||
        _pairingBusy) {
      return;
    }
    setState(() => _pairingBusy = true);
    try {
      if (!await _requirePairingConsent(userId)) return;
      final client = widget.sync.client;
      if (client == null) throw StateError('Session Supabase indisponible.');
      final health = HealthE2eeService(client: client);
      final pairing = HealthE2eePairing(client: client, healthE2ee: health);
      final session = await pairing.getSession(sessionId);
      if (session == null || session['status'] != 'joined') {
        throw StateError('La session n’est plus dans un état permettant la confirmation.');
      }
      final ephemeral = await pairing.readEphemeralKeyPair(sessionId);
      if (ephemeral == null) throw StateError('La clé éphémère source est introuvable.');
      final pairingContext = _pairingContext(session, keyVersion: keyVersion);
      final currentCode = await pairing.derivePairingSas(
        localPrivateKey: ephemeral,
        peerPublicKey: pairingContext.recipientEphemeralPublicKey,
        context: pairingContext,
      );
      if (currentCode != reviewedCode) {
        throw StateError('Le code de sécurité a changé. Vérifiez à nouveau les deux appareils.');
      }

      await pairing.confirmSession(
        sessionId: sessionId,
        initiatorDeviceId: pairingContext.senderDeviceId,
      );
      final envelope = await pairing.buildKeyBundle(
        localEphemeralKey: ephemeral,
        peerEphemeralPublicKey: pairingContext.recipientEphemeralPublicKey,
        context: pairingContext,
      );
      await pairing.createEnvelope(
        sessionId: sessionId,
        senderDeviceId: pairingContext.senderDeviceId,
        recipientDeviceId: pairingContext.recipientDeviceId,
        envelope: envelope,
        keyVersion: keyVersion,
      );
      await pairing.clearLocalSessionMaterial(sessionId);
      if (!mounted || !_isCurrentUser(userId)) return;
      setState(() {
        _cloudSyncMessage = 'Clé Santé chiffrée envoyée. Terminez le couplage depuis le nouvel appareil.';
      });
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('Code confirmé et enveloppe E2EE envoyée.')),
      );
    } catch (error) {
      if (mounted && _isCurrentUser(userId)) {
        setState(() => _cloudSyncMessage = _healthCloudErrorMessage(error));
      }
    } finally {
      if (mounted) setState(() => _pairingBusy = false);
    }
  }

  Future<void> _receiveHealthPairingKey() async {
    final userId = _currentUserId;
    final sessionId = _pairingSessionId;
    final keyVersion = _pairingKeyVersion;
    if (userId == null || sessionId == null || keyVersion == null || _pairingBusy) return;
    setState(() => _pairingBusy = true);
    try {
      if (!await _requirePairingConsent(userId)) return;
      final client = widget.sync.client;
      if (client == null) throw StateError('Session Supabase indisponible.');
      final health = HealthE2eeService(client: client);
      final pairing = HealthE2eePairing(client: client, healthE2ee: health);
      final session = await pairing.getSession(sessionId);
      if (session == null || session['status'] != 'confirmed') {
        throw StateError('L’appareil source n’a pas encore confirmé le code de sécurité.');
      }
      final deviceId = session['recipient_device_id'];
      if (deviceId is! String) throw StateError('Appareil destinataire introuvable.');
      final pairingContext = _pairingContext(session, keyVersion: keyVersion);
      final ephemeral = await pairing.readEphemeralKeyPair(sessionId);
      if (ephemeral == null) throw StateError('La clé éphémère destinataire est introuvable.');

      final envelopeRow = await client
          .from('health_e2ee_key_envelopes')
          .select('envelope,algorithm,key_version')
          .eq('user_id', userId)
          .eq('device_id', deviceId)
          .eq('pairing_session_id', sessionId)
          .maybeSingle();
      if (!_isCurrentUser(userId)) return;
      if (envelopeRow == null ||
          envelopeRow['algorithm'] != HealthE2eePairing.algorithm ||
          !HealthE2eePairing.isEnvelopeKeyVersionMatch(
            envelopeRow['key_version'],
            keyVersion,
          )) {
        throw StateError('L’enveloppe chiffrée de cette session est introuvable, invalide ou associée à une autre version de clé.');
      }
      final rawEnvelope = envelopeRow['envelope'];
      if (rawEnvelope is! String) {
        throw StateError('Format de l’enveloppe E2EE inattendu.');
      }
      final decodedEnvelope = jsonDecode(rawEnvelope);
      if (decodedEnvelope is! Map) throw StateError('Enveloppe E2EE mal formée.');
      await pairing.unwrapKeyBundle(
        localEphemeralKey: ephemeral,
        peerEphemeralPublicKey: pairingContext.senderEphemeralPublicKey,
        context: pairingContext,
        envelope: Map<String, dynamic>.from(decodedEnvelope),
      );
      await pairing.completeSession(
        sessionId: sessionId,
        recipientDeviceId: deviceId,
      );
      await health.ensureInitialized();
      if (!mounted || !_isCurrentUser(userId)) return;
      setState(() {
        _pairingSessionId = null;
        _pairingKeyVersion = null;
        _pairingSecurityCode = null;
        _pairingIsInitiator = false;
        _cloudSyncMessage = null;
      });
      _scheduleCloudPull(userId);
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text('Clé Santé récupérée et couplage terminé. Cet appareil peut déchiffrer l’historique partagé.'),
        ),
      );
    } catch (error) {
      if (mounted && _isCurrentUser(userId)) {
        setState(() => _cloudSyncMessage = _healthCloudErrorMessage(error));
      }
    } finally {
      if (mounted) setState(() => _pairingBusy = false);
    }
  }
  String _todayKey() {
    final now = DateTime.now();
    return '${now.year.toString().padLeft(4, '0')}-${now.month.toString().padLeft(2, '0')}-${now.day.toString().padLeft(2, '0')}';
  }

  double? _nutritionKcalToday() {
    final raw = widget.localStore.read('pace.nutrition.totals');
    if (raw is! Map) return null;
    final day = raw[_todayKey()];
    if (day is! Map) return null;
    final kcal = day['kcal'];
    return kcal is num && kcal.isFinite && kcal >= 0 ? kcal.toDouble() : null;
  }

  Future<void> _openSleepHistory() async {
    await Navigator.of(context).push<void>(
      MaterialPageRoute<void>(
        builder: (_) => SleepPage(localStore: widget.localStore),
      ),
    );
    if (mounted) setState(() {});
  }

  Widget _metricCard({
    required IconData icon,
    required String title,
    required String value,
    required String detail,
  }) {
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisAlignment: MainAxisAlignment.spaceBetween,
          children: [
            Row(
              children: [
                Icon(icon, size: 18, color: Theme.of(context).colorScheme.primary),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    title,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: Theme.of(context).textTheme.labelMedium,
                  ),
                ),
              ],
            ),
            const SizedBox(height: 10),
            Text(
              value,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: Theme.of(context).textTheme.titleLarge?.copyWith(fontWeight: FontWeight.w700),
            ),
            const SizedBox(height: 4),
            Text(
              detail,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: Theme.of(context).textTheme.bodySmall?.copyWith(color: Theme.of(context).colorScheme.onSurfaceVariant),
            ),
          ],
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final summary = calculateHealthSummary(
      samples: _samples,
      consumedKcal: _nutritionKcalToday(),
    );
    final burnedValue = summary.totalBurnedKcal != null
        ? '${summary.totalBurnedKcal!.round()} kcal'
        : summary.activeKcal != null
            ? '${summary.activeKcal!.round()} kcal'
            : '—';
    final burnedDetail = summary.totalBurnedKcal != null
        ? 'Total journalier'
        : summary.activeKcal != null
            ? 'Calories actives uniquement'
            : 'En attente de la montre';
    final sleepValue = summary.sleepMinutes == null
        ? '—'
        : '${summary.sleepMinutes! ~/ 60} h ${(summary.sleepMinutes! % 60).toString().padLeft(2, '0')}';
    final weightValue = summary.weightKg == null
        ? '—'
        : '${summary.weightKg!.toStringAsFixed(1)} kg';
    final scoreValue = summary.sleepScore == null ? '—' : '${summary.sleepScore} / 100';
    final balanceValue = summary.energyBalanceKcal == null
        ? '—'
        : '${summary.energyBalanceKcal! >= 0 ? '+' : ''}${summary.energyBalanceKcal!.round()} kcal';
    final consumedValue = summary.consumedKcal == null
        ? '—'
        : '${summary.consumedKcal!.round()} kcal';

    return Scaffold(
      appBar: AppBar(title: const Text('Santé')),
      body: ListView(
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 28),
        children: [
          Card(
            child: ListTile(
              leading: Icon(
                _available == true
                    ? Icons.check_circle
                    : Icons.health_and_safety_outlined,
              ),
              title: Text(
                _available == true
                    ? 'Source de santé disponible'
                    : 'Health Connect / HealthKit non vérifié',
              ),
              subtitle: Text(
                (_cloudPullFailed || _cloudPushFailed)
                    ? (_cloudSyncMessage ??
                        'Mesures locales affichées ; synchronisation chiffrée à réessayer.')
                    : 'Données importées depuis les applications de montres et balances compatibles.',
              ),
              trailing: _busy
                  ? const CircularProgressIndicator()
                  : IconButton(
                      onPressed: () => _checkAndRead(request: true),
                      icon: const Icon(Icons.refresh),
                    ),
            ),
          ),
          const SizedBox(height: 8),
          GridView.count(
            shrinkWrap: true,
            physics: const NeverScrollableScrollPhysics(),
            crossAxisCount: MediaQuery.of(context).size.width >= 620 ? 3 : 2,
            childAspectRatio: 1.48,
            mainAxisSpacing: 6,
            crossAxisSpacing: 6,
            children: [
              _metricCard(
                icon: Icons.restaurant,
                title: 'Calories consommées',
                value: consumedValue,
                detail: 'Nutrition · aujourd’hui',
              ),
              _metricCard(
                icon: Icons.local_fire_department,
                title: 'Calories dépensées',
                value: burnedValue,
                detail: burnedDetail,
              ),
              _metricCard(
                icon: Icons.balance,
                title: 'Écart énergétique',
                value: balanceValue,
                detail: 'Consommées moins dépensées',
              ),
              _metricCard(
                icon: Icons.monitor_weight_outlined,
                title: 'Poids',
                value: weightValue,
                detail: summary.bodyFatPercent == null
                    ? 'Dernière mesure synchronisée'
                    : 'Masse grasse ${summary.bodyFatPercent!.toStringAsFixed(1)} %',
              ),
              _metricCard(
                icon: Icons.bedtime_outlined,
                title: 'Sommeil',
                value: sleepValue,
                detail: 'Durée importée automatiquement',
              ),
              _metricCard(
                icon: Icons.hotel_outlined,
                title: 'Repère sommeil',
                value: scoreValue,
                detail: 'Estimation basée sur 8 h de durée, pas un score médical',
              ),
              _metricCard(
                icon: Icons.monitor_heart_outlined,
                title: 'Récupération',
                value: summary.recoveryLabel,
                detail: summary.recoveryDetail,
              ),
              _metricCard(
                icon: Icons.directions_walk,
                title: 'Pas aujourd’hui',
                value: summary.steps == null ? '—' : summary.steps!.toString(),
                detail: 'Activité synchronisée',
              ),
              _metricCard(
                icon: Icons.favorite_border,
                title: 'Fréquence au repos',
                value: summary.restingHeartRate == null
                    ? '—'
                    : '${summary.restingHeartRate!.round()} bpm',
                detail: summary.heartRateVariabilityMs == null
                    ? 'HRV non fournie par la source'
                    : 'HRV ${summary.heartRateVariabilityMs!.round()} ms',
              ),
            ],
          ),
          const SizedBox(height: 8),
          Card(
            child: Padding(
              padding: const EdgeInsets.all(14),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text('Montres et balances', style: Theme.of(context).textTheme.titleMedium),
                  const SizedBox(height: 6),
                  const Text(
                    'Pace récupère les mesures des applications de fabricants qui les partagent avec Google Health Connect ou Apple Santé : poids, composition corporelle, activité, fréquence cardiaque et sommeil. Une marque qui ne publie pas ses données dans ces plateformes nécessitera une intégration constructeur spécifique.',
                  ),
                  const SizedBox(height: 10),
                  OutlinedButton.icon(
                    onPressed: _openSleepHistory,
                    icon: const Icon(Icons.nights_stay_outlined),
                    label: const Text('Historique et saisie du sommeil'),
                  ),
                ],
              ),
            ),
          ),
          const SizedBox(height: 8),
          FilledButton.icon(
            onPressed: _busy ? null : () => _checkAndRead(request: true),
            icon: const Icon(Icons.security),
            label: const Text('Autoriser et synchroniser les données'),
          ),
          const SizedBox(height: 12),
          Card(
            child: Padding(
              padding: const EdgeInsets.all(16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text('Appareils Santé', style: Theme.of(context).textTheme.titleMedium),
                  const SizedBox(height: 6),
                  const Text('Sur l’appareil source : préparez une session et transmettez le ticket par un canal privé. Sur le nouvel appareil : collez le ticket et rejoignez la session. Comparez ensuite le code de sécurité affiché sur les deux appareils avant toute confirmation.'),
                  const SizedBox(height: 12),
                  FilledButton.tonalIcon(
                    onPressed: _pairingBusy ? null : _prepareDeviceForPairing,
                    icon: const Icon(Icons.key),
                    label: const Text('Créer une session de couplage'),
                  ),
                  if (_devicePairingCode != null) ...[
                    const SizedBox(height: 8),
                    SelectableText(
                      _devicePairingCode!,
                      style: Theme.of(context).textTheme.bodySmall?.copyWith(fontFamily: 'monospace'),
                    ),
                    TextButton.icon(
                      onPressed: _pairingBusy ? null : _copyDevicePairingCode,
                      icon: const Icon(Icons.copy),
                      label: const Text('Copier le ticket privé'),
                    ),
                  ],
                  if (_pairingIsInitiator && _pairingSessionId != null) ...[
                    const SizedBox(height: 8),
                    OutlinedButton.icon(
                      onPressed: _pairingBusy ? null : _reviewPairingSecurityCode,
                      icon: const Icon(Icons.verified_user_outlined),
                      label: const Text('Afficher le code à comparer'),
                    ),
                  ],
                  if (_pairingSecurityCode != null) ...[
                    const SizedBox(height: 8),
                    Text('Code de sécurité à comparer', style: Theme.of(context).textTheme.labelLarge),
                    SelectableText(
                      _pairingSecurityCode!,
                      style: Theme.of(context).textTheme.titleLarge?.copyWith(
                        fontFamily: 'monospace',
                        letterSpacing: 2,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                    if (_pairingIsInitiator)
                      FilledButton.icon(
                        onPressed: _pairingBusy ? null : _confirmAndSendHealthPairingKey,
                        icon: const Icon(Icons.lock),
                        label: const Text('Les deux codes correspondent — confirmer'),
                      ),
                  ],
                  const SizedBox(height: 8),
                  TextField(
                    controller: _targetDeviceCodeController,
                    minLines: 2,
                    maxLines: 4,
                    decoration: const InputDecoration(
                      labelText: 'Ticket de l’appareil source',
                      hintText: 'Collez ici le ticket reçu depuis l’appareil déjà autorisé',
                      border: OutlineInputBorder(),
                    ),
                  ),
                  const SizedBox(height: 8),
                  OutlinedButton.icon(
                    onPressed: _pairingBusy ? null : _sendHealthPairingKey,
                    icon: const Icon(Icons.link),
                    label: const Text('Rejoindre le couplage'),
                  ),
                  if (!_pairingIsInitiator)
                    TextButton.icon(
                      onPressed: _pairingBusy ? null : _receiveHealthPairingKey,
                      icon: const Icon(Icons.key),
                      label: const Text('Récupérer la clé sur cet appareil'),
                    ),
                  const SizedBox(height: 4),
                  Text(
                    'Le ticket contient un secret temporaire et une clé publique éphémère. Le secret n’est jamais envoyé en clair à Supabase. Vérifiez les deux codes avant de confirmer.',
                    style: Theme.of(context).textTheme.bodySmall,
                  ),
                ],
              ),
            ),
          ),
          const SizedBox(height: 16),
          if (_samples.isEmpty)
            const Card(
              child: Padding(
                padding: EdgeInsets.all(16),
                child: Text(
                  'Aucune donnée accessible sur cette période, ou les permissions n’ont pas été accordées.',
                ),
              ),
            ),
          if (_samples.isNotEmpty) ...[
            Text(
              '${_samples.length} mesure(s) accessibles',
              style: Theme.of(context).textTheme.titleMedium,
            ),
            const SizedBox(height: 8),
            for (final sample in _samples.take(100))
              Card(
                child: ListTile(
                  title: Text(sample.type),
                  subtitle: Text(
                    '${sample.value.toStringAsFixed(1)} ${sample.unit ?? ''} · ${sample.source ?? 'source inconnue'}',
                  ),
                  trailing: Text(_format(sample.timestamp)),
                ),
              ),
          ],
        ],
      ),
    );
  }

  String _format(DateTime value) =>
      '${value.day.toString().padLeft(2, '0')}/${value.month.toString().padLeft(2, '0')} ${value.hour.toString().padLeft(2, '0')}:${value.minute.toString().padLeft(2, '0')}';
}
