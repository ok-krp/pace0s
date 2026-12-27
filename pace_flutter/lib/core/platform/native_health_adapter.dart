import 'package:health/health.dart';

import 'health_adapter.dart';

/// Reads the cross-vendor health records exposed by Apple HealthKit and
/// Android Health Connect. Watch/balance vendors must publish their records
/// to one of these platform stores; Pace does not invent missing measurements.
class NativeHealthAdapter implements HealthAdapter {
  NativeHealthAdapter() : _health = Health();

  final Health _health;

  List<HealthDataType> _supportedTypes() {
    const common = <HealthDataType>[
      HealthDataType.STEPS,
      HealthDataType.ACTIVE_ENERGY_BURNED,
      HealthDataType.BASAL_ENERGY_BURNED,
      HealthDataType.HEART_RATE,
      HealthDataType.RESTING_HEART_RATE,
      HealthDataType.RESPIRATORY_RATE,
      HealthDataType.BLOOD_OXYGEN,
      HealthDataType.BODY_TEMPERATURE,
      HealthDataType.WEIGHT,
      HealthDataType.BODY_FAT_PERCENTAGE,
      HealthDataType.BODY_MASS_INDEX,
      HealthDataType.LEAN_BODY_MASS,
      HealthDataType.SLEEP_ASLEEP,
      HealthDataType.SLEEP_AWAKE,
      HealthDataType.SLEEP_DEEP,
      HealthDataType.SLEEP_LIGHT,
      HealthDataType.SLEEP_REM,
      HealthDataType.WORKOUT,
    ];

    if (_health.platformType == HealthPlatformType.googleHealthConnect) {
      return [
        ...common,
        HealthDataType.TOTAL_CALORIES_BURNED,
        HealthDataType.HEART_RATE_VARIABILITY_RMSSD,
        HealthDataType.BODY_WATER_MASS,
      ];
    }
    if (_health.platformType == HealthPlatformType.appleHealth) {
      return [
        ...common,
        HealthDataType.HEART_RATE_VARIABILITY_SDNN,
        HealthDataType.ELECTRODERMAL_ACTIVITY,
      ];
    }
    return common;
  }

  String _canonicalType(HealthDataType type) {
    switch (type) {
      case HealthDataType.STEPS:
        return 'steps';
      case HealthDataType.ACTIVE_ENERGY_BURNED:
        return 'kcal_active';
      case HealthDataType.BASAL_ENERGY_BURNED:
        return 'kcal_basal';
      case HealthDataType.TOTAL_CALORIES_BURNED:
        return 'kcal_total';
      case HealthDataType.HEART_RATE:
        return 'heart_rate';
      case HealthDataType.RESTING_HEART_RATE:
        return 'resting_heart_rate';
      case HealthDataType.HEART_RATE_VARIABILITY_RMSSD:
        return 'hrv_rmssd_ms';
      case HealthDataType.HEART_RATE_VARIABILITY_SDNN:
        return 'hrv_sdnn_ms';
      case HealthDataType.RESPIRATORY_RATE:
        return 'respiratory_rate';
      case HealthDataType.BLOOD_OXYGEN:
        return 'oxygen_saturation';
      case HealthDataType.BODY_TEMPERATURE:
        return 'temperature_c';
      case HealthDataType.WEIGHT:
        return 'weight_kg';
      case HealthDataType.BODY_FAT_PERCENTAGE:
        return 'body_fat_pct';
      case HealthDataType.BODY_MASS_INDEX:
        return 'bmi';
      case HealthDataType.LEAN_BODY_MASS:
        return 'lean_mass_kg';
      case HealthDataType.BODY_WATER_MASS:
        return 'body_water_kg';
      case HealthDataType.ELECTRODERMAL_ACTIVITY:
        return 'electrodermal_activity';
      case HealthDataType.SLEEP_ASLEEP:
        return 'sleep_asleep_min';
      case HealthDataType.SLEEP_AWAKE:
        return 'sleep_awake_min';
      case HealthDataType.SLEEP_DEEP:
        return 'sleep_deep_min';
      case HealthDataType.SLEEP_LIGHT:
        return 'sleep_light_min';
      case HealthDataType.SLEEP_REM:
        return 'sleep_rem_min';
      default:
        return type.name.toLowerCase();
    }
  }

  Future<void> _configure() => _health.configure();

  @override
  Future<bool> isAvailable() async {
    try {
      await _configure();
      final status = await _health.getHealthConnectSdkStatus();
      if (status != null) return status == HealthConnectSdkStatus.sdkAvailable;
      return _health.platformType == HealthPlatformType.appleHealth;
    } catch (_) {
      return false;
    }
  }

  @override
  Future<bool> requestPermissions() async {
    try {
      await _configure();
      final types = _supportedTypes();
      return await _health.requestAuthorization(
        types,
        permissions: List<HealthDataAccess>.filled(types.length, HealthDataAccess.READ),
      );
    } catch (_) {
      return false;
    }
  }

  @override
  Future<List<PaceHealthSample>> readRecent({Duration window = const Duration(days: 7)}) async {
    try {
      await _configure();
      final end = DateTime.now();
      final start = end.subtract(window);
      final points = await _health.getHealthDataFromTypes(
        types: _supportedTypes(),
        startTime: start,
        endTime: end,
      );
      final unique = _health.removeDuplicates(points);
      return unique.where((point) => point.value is NumericHealthValue).map((point) {
        final numeric = (point.value as NumericHealthValue).numericValue.toDouble();
        return PaceHealthSample(
          type: _canonicalType(point.type),
          value: numeric,
          timestamp: point.dateTo.toLocal(),
          unit: point.unitString,
          source: point.sourceName,
        );
      }).toList()
        ..sort((a, b) => b.timestamp.compareTo(a.timestamp));
    } catch (_) {
      return const <PaceHealthSample>[];
    }
  }
}
