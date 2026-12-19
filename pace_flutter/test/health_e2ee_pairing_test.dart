import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

import 'package:pace/core/security/health_e2ee_pairing.dart';
import 'package:pace/core/security/health_e2ee_service.dart';

void main() {
  test('SQL void response from join_pairing_session is treated as success', () {
    expect(HealthE2eePairing.isJoinRpcSuccess(null), isTrue);
    expect(HealthE2eePairing.isJoinRpcSuccess(true), isTrue);
    expect(HealthE2eePairing.isJoinRpcSuccess(false), isFalse);
  });

  test('pairing envelope writes require a persisted envelope UUID', () {
    expect(
      HealthE2eePairing.isEnvelopeRpcSuccess(
        '00000000-0000-4000-8000-000000000001',
      ),
      isTrue,
    );
    expect(HealthE2eePairing.isEnvelopeRpcSuccess(null), isFalse);
    expect(HealthE2eePairing.isEnvelopeRpcSuccess(''), isFalse);
    expect(HealthE2eePairing.isEnvelopeRpcSuccess(true), isFalse);
  });

  test('received key bundle and row must match the session key version', () {
    expect(HealthE2eePairing.isEnvelopeKeyVersionMatch(7, 7), isTrue);
    expect(HealthE2eePairing.isEnvelopeKeyVersionMatch('7', 7), isTrue);
    expect(HealthE2eePairing.isEnvelopeKeyVersionMatch(8, 7), isFalse);
    expect(HealthE2eePairing.isEnvelopeKeyVersionMatch(null, 7), isFalse);
    expect(HealthE2eePairing.isEnvelopeKeyVersionMatch(0, 7), isFalse);
    expect(HealthE2eePairing.isEnvelopeKeyVersionMatch(7, 0), isFalse);
  });

  test('two ephemeral devices derive the same SAS for an identical session context', () async {
    final client = SupabaseClient('https://example.invalid', 'anon');
    final service = HealthE2eeService(client: client);
    final pairing = HealthE2eePairing(client: client, healthE2ee: service);
    final senderPair = await pairing.generateEphemeralKeyPair();
    final recipientPair = await pairing.generateEphemeralKeyPair();
    final senderPublic = await pairing.exportPublicKey(senderPair);
    final recipientPublic = await pairing.exportPublicKey(recipientPair);
    const sessionId = '00000000-0000-0000-0000-000000000101';
    const challenge = 'same-secret-challenge';
    const senderDeviceId = '00000000-0000-0000-0000-000000000102';
    const recipientDeviceId = '00000000-0000-0000-0000-000000000103';

    final senderContext = HealthPairingContext(
      sessionId: sessionId,
      challenge: challenge,
      senderDeviceId: senderDeviceId,
      recipientDeviceId: recipientDeviceId,
      keyVersion: 7,
      senderEphemeralPublicKey: senderPublic,
      recipientEphemeralPublicKey: recipientPublic,
    );
    final recipientContext = HealthPairingContext(
      sessionId: sessionId,
      challenge: challenge,
      senderDeviceId: senderDeviceId,
      recipientDeviceId: recipientDeviceId,
      keyVersion: 7,
      senderEphemeralPublicKey: senderPublic,
      recipientEphemeralPublicKey: recipientPublic,
    );

    final senderCode = await pairing.derivePairingSas(
      localPrivateKey: senderPair,
      peerPublicKey: recipientPublic,
      context: senderContext,
    );
    final recipientCode = await pairing.derivePairingSas(
      localPrivateKey: recipientPair,
      peerPublicKey: senderPublic,
      context: recipientContext,
    );

    expect(senderCode.length, 11);
    expect(senderCode.split('-'), hasLength(3));
    expect(recipientCode, senderCode);
  });

  test('pairing HKDF context and SAS match the Web protocol vector', () async {
    final client = SupabaseClient('https://example.invalid', 'anon');
    final service = HealthE2eeService(client: client);
    final pairing = HealthE2eePairing(client: client, healthE2ee: service);
    final sender = {
      'kty': 'EC',
      'crv': 'P-256',
      'x': 'x',
      'y': 'y',
    };
    final recipient = {
      'kty': 'EC',
      'crv': 'P-256',
      'x': 'u',
      'y': 'v',
    };
    final context = HealthPairingContext(
      sessionId: '00000000-0000-0000-0000-000000000001',
      challenge: 'challenge',
      senderDeviceId: '00000000-0000-0000-0000-000000000002',
      recipientDeviceId: '00000000-0000-0000-0000-000000000003',
      keyVersion: 1,
      senderEphemeralPublicKey: sender,
      recipientEphemeralPublicKey: recipient,
    );
    final shared = List<int>.generate(32, (i) => i);

    final wrap = await pairing.derivePairingBits(
      sharedSecret: shared,
      context: context,
      purpose: 'wrap',
    );
    expect(
      _hex(wrap),
      'a750433fc32daf87979fa6c2622b50234090a04f85ce93a805f9fabf4ca8c1f1',
    );

    final sas = await pairing.derivePairingSasFromSharedSecret(
      sharedSecret: shared,
      context: context,
    );
    expect(sas, '043-272-618');

    final expectedContext = jsonEncode([
      'pace-health-pairing-v2',
      context.sessionId,
      context.challenge,
      context.senderDeviceId,
      context.recipientDeviceId,
      1,
      jsonEncode({'crv': 'P-256', 'kty': 'EC', 'x': 'x', 'y': 'y'}),
      jsonEncode({'crv': 'P-256', 'kty': 'EC', 'x': 'u', 'y': 'v'}),
    ]);
    expect(utf8.decode(context.contextBytes()), expectedContext);
  });
}

String _hex(List<int> bytes) =>
    bytes.map((b) => b.toRadixString(16).padLeft(2, '0')).join();
