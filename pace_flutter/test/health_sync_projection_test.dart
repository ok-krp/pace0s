import 'package:flutter_test/flutter_test.dart';
import 'package:pace/core/platform/health_adapter.dart';
import 'package:pace/features/health/health_sync_projection.dart';

void main() {
  group('Encrypted Health cross-device projection', () {
    final timestamp = DateTime.parse('2026-12-17T08:30:00.000Z');

    test('merges local and decrypted cloud samples without duplicating the same measurement', () {
      final local = PaceHealthSample(
        type: 'heart_rate',
        value: 72,
        timestamp: DateTime.utc(2026, 12, 17, 8, 30),
        unit: 'bpm',
        source: 'health_connect',
      );

      final merged = mergeHealthSampleSources(
        localSamples: [local],
        encryptedSamples: [
          {
            'id': 'cloud-copy',
            'ts': timestamp.toIso8601String(),
            'type': 'heart_rate',
            'value': 72.0,
            'source': 'health_connect',
            'metadata': {'unit': 'bpm'},
            'created_at': '2026-12-17T08:31:00.000Z',
          },
          {
            'id': 'remote-only',
            'ts': '2026-12-17T07:15:00.000Z',
            'type': 'steps',
            'value': 1250,
            'source': 'healthkit',
            'metadata': {'unit': 'count'},
            'created_at': '2026-12-17T07:16:00.000Z',
          },
        ],
      );

      expect(merged, hasLength(2));
      expect(merged.first.type, 'heart_rate');
      expect(merged.first.value, 72);
      expect(merged.first.unit, 'bpm');
      expect(merged.last.type, 'steps');
      expect(merged.last.value, 1250);
      expect(merged.last.source, 'healthkit');
      expect(merged.last.timestamp.isBefore(merged.first.timestamp), isTrue);
    });

    test('ignores malformed encrypted rows and non-finite numeric values', () {
      final merged = mergeHealthSampleSources(
        localSamples: const [],
        encryptedSamples: [
          {
            'type': 'heart_rate',
            'value': double.nan,
            'ts': timestamp.toIso8601String(),
          },
          {
            'type': 'steps',
            'value': 100,
            'ts': 'not-a-date',
          },
          {
            'value': 100,
            'ts': timestamp.toIso8601String(),
          },
        ],
      );

      expect(merged, isEmpty);
    });

    test('uses the encrypted row creation timestamp when sample timestamp is absent', () {
      final merged = mergeHealthSampleSources(
        localSamples: const [],
        encryptedSamples: [
          {
            'type': 'weight_kg',
            'value': 54.5,
            'created_at': '2026-12-17T08:00:00.000Z',
            'metadata': {'unit': 'kg'},
          },
        ],
      );

      expect(merged, hasLength(1));
      expect(merged.single.timestamp, DateTime.parse('2026-12-17T08:00:00.000Z'));
      expect(merged.single.unit, 'kg');
    });
  });
}
