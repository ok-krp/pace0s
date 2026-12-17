import '../../core/platform/health_adapter.dart';

class PaceHealthSummary {
  const PaceHealthSummary({
    required this.activeKcal,
    required this.totalBurnedKcal,
    required this.consumedKcal,
    required this.energyBalanceKcal,
    required this.steps,
    required this.weightKg,
    required this.bodyFatPercent,
    required this.bodyWaterKg,
    required this.leanMassKg,
    required this.sleepMinutes,
    required this.sleepScore,
    required this.restingHeartRate,
    required this.heartRateVariabilityMs,
    required this.recoveryLabel,
    required this.recoveryDetail,
  });

  final double? activeKcal;
  final double? totalBurnedKcal;
  final double? consumedKcal;
  final double? energyBalanceKcal;
  final int? steps;
  final double? weightKg;
  final double? bodyFatPercent;
  final double? bodyWaterKg;
  final double? leanMassKg;
  final int? sleepMinutes;
  final int? sleepScore;
  final double? restingHeartRate;
  final double? heartRateVariabilityMs;
  final String recoveryLabel;
  final String recoveryDetail;
}

String _localDay(DateTime value) {
  final date = value.toLocal();
  return '${date.year.toString().padLeft(4, '0')}-${date.month.toString().padLeft(2, '0')}-${date.day.toString().padLeft(2, '0')}';
}

double? _sumType(List<PaceHealthSample> samples, String type) {
  final matching = samples.where((sample) => sample.type == type).toList();
  if (matching.isEmpty) return null;
  return matching.fold<double>(0, (total, sample) => total + sample.value);
}

PaceHealthSample? _latestOf(List<PaceHealthSample> samples, String type) {
  final matching = samples.where((sample) => sample.type == type).toList()
    ..sort((a, b) => b.timestamp.compareTo(a.timestamp));
  return matching.isEmpty ? null : matching.first;
}

double? _dailyLatest(
  List<PaceHealthSample> samples,
  String type,
  String day,
) {
  final matching = samples
      .where((sample) => sample.type == type && _localDay(sample.timestamp) == day)
      .toList()
    ..sort((a, b) => b.timestamp.compareTo(a.timestamp));
  return matching.isEmpty ? null : matching.first.value;
}

PaceHealthSummary calculateHealthSummary({
  required List<PaceHealthSample> samples,
  required double? consumedKcal,
  DateTime? now,
}) {
  final date = now ?? DateTime.now();
  final todayKey = _localDay(date);
  final today = samples.where((sample) => _localDay(sample.timestamp) == todayKey).toList();

  final activeKcal = _sumType(today, 'kcal_active');
  final basalKcal = _sumType(today, 'kcal_basal');
  final totalRecord = _sumType(today, 'kcal_total');
  // Android exposes total energy directly. Apple HealthKit generally exposes
  // active and basal energy separately, so combine them when both are present.
  final totalBurned = totalRecord != null && totalRecord > 0
      ? totalRecord
      : activeKcal != null && basalKcal != null
          ? activeKcal + basalKcal
          : null;

  final sleepDeep = _sumType(today, 'sleep_deep_min') ?? 0;
  final sleepLight = _sumType(today, 'sleep_light_min') ?? 0;
  final sleepRem = _sumType(today, 'sleep_rem_min') ?? 0;
  final stagedSleep = sleepDeep + sleepLight + sleepRem;
  final asleep = _sumType(today, 'sleep_asleep_min');
  final sleepMinutes = stagedSleep > 0
      ? stagedSleep.round()
      : asleep != null && asleep > 0
          ? asleep.round()
          : null;
  // This is a duration-only reference, not a medical or device sleep-quality score.
  final sleepScore = sleepMinutes == null
      ? null
      : ((sleepMinutes / 480).clamp(0, 1) * 100).round();

  final hrvSamples = samples.where((sample) =>
      sample.type == 'hrv_rmssd_ms' || sample.type == 'hrv_sdnn_ms').toList()
    ..sort((a, b) => b.timestamp.compareTo(a.timestamp));
  final hrvType = hrvSamples.isEmpty ? null : hrvSamples.first.type;
  final hrvToday = hrvType == null ? null : _dailyLatest(today, hrvType, todayKey);
  final restingToday = _dailyLatest(today, 'resting_heart_rate', todayKey);

  final previousDays = <(double, double)>[];
  if (hrvType != null) {
    for (var offset = 1; offset <= 6; offset += 1) {
      final day = _localDay(date.subtract(Duration(days: offset)));
      final hrvValue = _dailyLatest(samples, hrvType, day);
      final restingValue = _dailyLatest(samples, 'resting_heart_rate', day);
      if (hrvValue != null && restingValue != null) {
        previousDays.add((hrvValue, restingValue));
      }
    }
  }

  var recoveryLabel = 'Données insuffisantes';
  var recoveryDetail = 'Il faut plusieurs jours de mesures HRV et de fréquence cardiaque au repos pour établir une tendance.';
  if (hrvToday != null && restingToday != null && previousDays.length >= 3) {
    final hrvBaseline = previousDays.fold<double>(0, (sum, point) => sum + point.$1) / previousDays.length;
    final restingBaseline = previousDays.fold<double>(0, (sum, point) => sum + point.$2) / previousDays.length;
    if (hrvToday < hrvBaseline * 0.85 && restingToday > restingBaseline + 5) {
      recoveryLabel = 'Plus basse que ta tendance';
    } else if (hrvToday >= hrvBaseline * 0.95 && restingToday <= restingBaseline + 3) {
      recoveryLabel = 'Dans ta tendance';
    } else {
      recoveryLabel = 'Variable';
    }
    recoveryDetail = 'Comparaison de ta HRV et de ta fréquence cardiaque au repos avec les 6 jours précédents. Indicateur de tendance, pas un diagnostic.';
  } else if (hrvToday != null || restingToday != null) {
    recoveryLabel = 'Historique en construction';
  }

  final weight = _latestOf(samples, 'weight_kg')?.value;
  final bodyFat = _latestOf(samples, 'body_fat_pct')?.value;
  final bodyWater = _latestOf(samples, 'body_water_kg')?.value;
  final leanMass = _latestOf(samples, 'lean_mass_kg')?.value;
  final steps = _sumType(today, 'steps');
  final energyBalance = consumedKcal != null && totalBurned != null
      ? consumedKcal - totalBurned
      : null;

  return PaceHealthSummary(
    activeKcal: activeKcal,
    totalBurnedKcal: totalBurned,
    consumedKcal: consumedKcal,
    energyBalanceKcal: energyBalance,
    steps: steps?.round(),
    weightKg: weight,
    bodyFatPercent: bodyFat,
    bodyWaterKg: bodyWater,
    leanMassKg: leanMass,
    sleepMinutes: sleepMinutes,
    sleepScore: sleepScore,
    restingHeartRate: restingToday,
    heartRateVariabilityMs: hrvToday,
    recoveryLabel: recoveryLabel,
    recoveryDetail: recoveryDetail,
  );
}
