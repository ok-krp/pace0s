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

    expect(senderCode, matches(RegExp(r'^\\d{3}-\\d{3}-\\d{3}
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
      'f25e983db5136bae11f78f5e7ea4b854b9b949858cc98c41327c6146f988dea7',
    );

    final sas = await pairing.derivePairingSasFromSharedSecret(
      sharedSecret: shared,
      context: context,
    );
    expect(sas, '285-396-110');

    final expectedContext = jsonEncode([
      'pace-health-pairing-v1',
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
)));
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
      'f25e983db5136bae11f78f5e7ea4b854b9b949858cc98c41327c6146f988dea7',
    );

    final sas = await pairing.derivePairingSasFromSharedSecret(
      sharedSecret: shared,
      context: context,
    );
    expect(sas, '285-396-110');

    final expectedContext = jsonEncode([
      'pace-health-pairing-v1',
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
