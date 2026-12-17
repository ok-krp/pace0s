import 'dart:math';

import 'dart:typed_data';

import 'package:cryptography/cryptography.dart';
import 'package:pointycastle/export.dart' as pc;

/// Portable P-256 key generation and ECDH for native Pace clients.
///
/// package:cryptography does not provide a pure-Dart ECDH-P256 implementation.
/// PointyCastle is already a direct dependency and supports the Flutter target
/// platforms used by Pace. The stored public/private key representation remains
/// the same 32-byte JWK coordinate/scalar format used by the previous client.
class HealthP256 {
  HealthP256._();

  static const int _coordinateLength = 32;
  static const String _curveName = 'prime256v1';
  static final pc.ECDomainParameters _domain =
      pc.ECDomainParameters(_curveName);

  /// Generates a P-256 key pair using Fortuna seeded from Random.secure().
  static Future<EcKeyPairData> generateKeyPair({
    String debugLabel = 'Pace Health ECDH P-256 key',
  }) async {
    final secureRandom = Random.secure();
    final seed = Uint8List.fromList(
      List<int>.generate(
        _coordinateLength,
        (_) => secureRandom.nextInt(256),
        growable: false,
      ),
    );
    final fortuna = pc.FortunaRandom()..seed(pc.KeyParameter(seed));
    final generator = pc.ECKeyGenerator()
      ..init(
        pc.ParametersWithRandom(
          pc.ECKeyGeneratorParameters(_domain),
          fortuna,
        ),
      );

    final generated = generator.generateKeyPair();
    final privateScalar = generated.privateKey.d;
    final publicPoint = generated.publicKey.Q;
    if (privateScalar == null ||
        publicPoint == null ||
        publicPoint.isInfinity) {
      throw StateError('P-256 key generation returned an invalid key pair.');
    }

    final publicBytes = publicPoint.getEncoded(false);
    if (publicBytes.length != 1 + _coordinateLength * 2 ||
        publicBytes.first != 0x04) {
      throw StateError('P-256 returned an unexpected public-key encoding.');
    }

    return EcKeyPairData(
      d: _bigIntToBytes(privateScalar, _coordinateLength),
      x: publicBytes.sublist(1, 1 + _coordinateLength),
      y: publicBytes.sublist(1 + _coordinateLength),
      type: KeyPairType.p256,
      debugLabel: debugLabel,
    );
  }

  /// Derives the standard 32-byte, big-endian P-256 ECDH shared secret.
  ///
  /// The peer point is decoded from the uncompressed SEC1 representation so
  /// malformed/off-curve points are rejected before the agreement is run.
  static List<int> sharedSecret({
    required EcKeyPairData localKeyPair,
    required List<int> remoteX,
    required List<int> remoteY,
  }) {
    if (localKeyPair.type != KeyPairType.p256) {
      throw ArgumentError.value(localKeyPair.type, 'localKeyPair.type');
    }
    if (remoteX.length != _coordinateLength ||
        remoteY.length != _coordinateLength) {
      throw const FormatException('A P-256 public key must use 32-byte coordinates.');
    }

    final privateScalar = _bytesToBigInt(localKeyPair.d);
    if (privateScalar <= BigInt.zero || privateScalar >= _domain.n) {
      throw const FormatException('The local P-256 private scalar is invalid.');
    }

    final encodedPoint = <int>[0x04, ...remoteX, ...remoteY];
    final remotePoint = _domain.curve.decodePoint(encodedPoint);
    if (remotePoint == null || remotePoint.isInfinity) {
      throw const FormatException('The remote P-256 public key is invalid.');
    }

    final agreement = pc.ECDHBasicAgreement()
      ..init(pc.ECPrivateKey(privateScalar, _domain));
    final shared = agreement.calculateAgreement(
      pc.ECPublicKey(remotePoint, _domain),
    );
    return _bigIntToBytes(shared, _coordinateLength);
  }

  static BigInt _bytesToBigInt(List<int> bytes) {
    if (bytes.length != _coordinateLength ||
        bytes.any((byte) => byte < 0 || byte > 255)) {
      throw const FormatException('A P-256 private scalar must be 32 bytes.');
    }

    var result = BigInt.zero;
    for (final byte in bytes) {
      result = (result << 8) | BigInt.from(byte);
    }
    return result;
  }

  static Uint8List _bigIntToBytes(BigInt value, int length) {
    if (value < BigInt.zero || value.bitLength > length * 8) {
      throw const FormatException('The P-256 value does not fit in 32 bytes.');
    }

    final bytes = Uint8List(length);
    var remaining = value;
    for (var index = length - 1; index >= 0; index--) {
      bytes[index] = (remaining & BigInt.from(0xff)).toInt();
      remaining = remaining >> 8;
    }
    if (remaining != BigInt.zero) {
      throw const FormatException('The P-256 value is too large.');
    }
    return bytes;
  }
}
