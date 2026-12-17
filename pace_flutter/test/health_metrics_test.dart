import 'package:flutter_test/flutter_test.dart';
import 'package:pace/core/platform/health_adapter.dart';
import 'package:pace/features/health/health_metrics.dart';

void main() {
  final now = DateTime(2026, 12, 17, 18);

  PaceHealthSample sample(String type, double value, DateTime timestamp) =>
      PaceHealthSample(
        type: type,
        value: value,
        timestamp: timestamp,
        unit: null,
        source: 'test',
      );

  group('Pace Health summary', () {
    test('compares consumed calories with total calories burned', () {
      final result = calculateHealthSummary(
        samples: [
          sample('kcal_active', 500, DateTime(2026, 12, 17, 12)),
          sample('kcal_basal', 1700, DateTime(2026, 12, 17, 23)),
        ],
        consumedKcal: 2500,
        now: now,
      );

      expect(result.activeKcal, 500);
      expect(result.totalBurnedKcal, 2200);
      expect(result.energyBalanceKcal, 300);
    });

    test('prefers Health Connect total energy when available', () {
      final result = calculateHealthSummary(
        samples: [
          sample('kcal_active', 500, DateTime(2026, 12, 17, 12)),
          sample('kcal_basal', 1700, DateTime(2026, 12, 17, 12)),
          sample('kcal_total', 2300, DateTime(2026, 12, 17, 23)),
        ],
        consumedKcal: 2500,
        now: now,
      );

      expect(result.totalBurnedKcal, 2300);
      expect(result.energyBalanceKcal, 200);
    });

    test('uses the available sleep stages and calculates a duration-only reference', () {
      final result = calculateHealthSummary(
        samples: [
          sample('sleep_deep_min', 90, DateTime(2026, 12, 17, 2)),
          sample('sleep_light_min', 240, DateTime(2026, 12, 17, 3)),
          sample('sleep_rem_min', 90, DateTime(2026, 12, 17, 4)),
        ],
        consumedKcal: null,
        now: now,
      );

      expect(result.sleepMinutes, 420);
      expect(result.sleepScore, 88);
    });

    test('does not invent a recovery rating when the baseline is insufficient', () {
      final result = calculateHealthSummary(
        samples: [
          sample('hrv_rmssd_ms', 42, DateTime(2026, 12, 17, 7)),
          sample('resting_heart_rate', 58, DateTime(2026, 12, 17, 7)),
        ],
        consumedKcal: null,
        now: now,
      );

      expect(result.recoveryLabel, 'Historique en construction');
    });

    test('compares current HRV and resting heart rate with several previous days', () {
      final previous = <PaceHealthSample>[];
      for (var day = 11; day <= 16; day += 1) {
        previous.add(sample('hrv_rmssd_ms', 50, DateTime(2026, 12, day, 7)));
        previous.add(sample('resting_heart_rate', 55, DateTime(2026, 12, day, 7)));
      }
      previous
        ..add(sample('hrv_rmssd_ms', 38, DateTime(2026, 12, 17, 7)))
        ..add(sample('resting_heart_rate', 62, DateTime(2026, 12, 17, 7)));
      final result = calculateHealthSummary(
        samples: previous,
        consumedKcal: null,
        now: now,
      );

      expect(result.recoveryLabel, 'Plus basse que ta tendance');
    });
  });
}
