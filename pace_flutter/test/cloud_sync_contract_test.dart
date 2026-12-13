import 'package:flutter_test/flutter_test.dart';
import 'package:pace/core/compliance/compliance_service.dart';
import 'package:pace/core/sync/sync_service.dart';

void main() {
  group('Versioned Flutter consent storage', () {
    test('keeps native legal versions aligned with Web consent versions', () {
      expect(PaceComplianceService.currentLegalVersion, '2026-07-10');
      expect(PaceComplianceService.currentPolicyVersion, '2026-07-10');
    });

    test('reads sync_cloud only from the legal options snapshot', () {
      expect(
        PaceComplianceService.legalConsentOptionGranted(
          {'sync_cloud': true, 'health_cloud_sync': false},
          'sync_cloud',
        ),
        isTrue,
      );
      expect(
        PaceComplianceService.legalConsentOptionGranted(
          {'health_cloud_sync': true},
          'sync_cloud',
        ),
        isFalse,
      );
      expect(
        PaceComplianceService.legalConsentOptionGranted(
          {'sync_cloud': false, 'health_cloud_sync': true},
          'sync_cloud',
        ),
        isFalse,
      );
      expect(
        PaceComplianceService.legalConsentOptionGranted(null, 'sync_cloud'),
        isFalse,
      );
    });

    test('changes one legal option without discarding other decisions', () {
      final current = <String, dynamic>{
        'sync_cloud': false,
        'health_data': true,
        'health_cloud_sync': true,
        'custom_future_option': 'preserve',
      };
      final updated = PaceComplianceService.withLegalConsentOption(
        current,
        option: 'sync_cloud',
        granted: true,
      );
      expect(updated['sync_cloud'], isTrue);
      expect(updated['health_data'], isTrue);
      expect(updated['health_cloud_sync'], isTrue);
      expect(updated['custom_future_option'], 'preserve');
      expect(current['sync_cloud'], isFalse);
    });
  });

  group('CloudSyncWriteResponse', () {
    test('accepts the ordered RPC response contract', () {
      final result = CloudSyncWriteResponse.fromRpc({
        'accepted': true,
        'updated_at': '2026-09-30T07:30:00.123456+00:00',
      });

      expect(result.accepted, isTrue);
      expect(result.updatedAt, '2026-09-30T07:30:00.123456+00:00');
    });

    test('accepts a rejected write with the authoritative server timestamp', () {
      final result = CloudSyncWriteResponse.fromRpc({
        'accepted': false,
        'updated_at': '2026-09-30T07:31:00+00:00',
      });

      expect(result.accepted, isFalse);
      expect(result.updatedAt, '2026-09-30T07:31:00+00:00');
    });

    test('rejects the old boolean response shape', () {
      expect(
        () => CloudSyncWriteResponse.fromRpc(true),
        throwsA(isA<FormatException>()),
      );
    });

    test('rejects malformed ordered responses', () {
      expect(
        () => CloudSyncWriteResponse.fromRpc({'accepted': true}),
        throwsA(isA<FormatException>()),
      );
      expect(
        () => CloudSyncWriteResponse.fromRpc({
          'accepted': 'true',
          'updated_at': '2026-09-30T07:30:00+00:00',
        }),
        throwsA(isA<FormatException>()),
      );
    });
  });
}
