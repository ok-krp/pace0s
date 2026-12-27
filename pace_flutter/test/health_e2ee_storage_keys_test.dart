import 'package:flutter_test/flutter_test.dart';
import 'package:pace/core/security/health_e2ee_storage_keys.dart';

void main() {
  test('master/device key names differ across accounts but remain stable per account', () {
    final keyA = HealthE2eeStorageKeys.accountScoped('pace.health.e2ee.master.v1', 'user-a');
    final keyB = HealthE2eeStorageKeys.accountScoped('pace.health.e2ee.master.v1', 'user-b');

    expect(keyA, isNot(keyB));
    expect(HealthE2eeStorageKeys.accountScoped('pace.health.e2ee.master.v1', 'user-a'), keyA);
  });

  test('pairing material is also scoped by account', () {
    final keyA = HealthE2eeStorageKeys.pairing('pace.health.e2ee.pairing.v1.', 'user-a', 'session-1', 'ephemeral');
    final keyB = HealthE2eeStorageKeys.pairing('pace.health.e2ee.pairing.v1.', 'user-b', 'session-1', 'ephemeral');
    expect(keyA, isNot(keyB));
  });

  test('rejects empty, multiline account IDs and invalid pairing identifiers', () {
    expect(() => HealthE2eeStorageKeys.accountScoped('pace.health.e2ee.device.id.v1', '  '), throwsArgumentError);
    expect(() => HealthE2eeStorageKeys.accountScoped('pace.health.e2ee.device.id.v1', 'user\na'), throwsArgumentError);
    expect(() => HealthE2eeStorageKeys.accountScoped('pace.health.e2ee.device.id.v1', 'user\ra'), throwsArgumentError);
    expect(() => HealthE2eeStorageKeys.pairing('prefix.', 'user-a', '', 'secret'), throwsArgumentError);
  });
}
