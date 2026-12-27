import 'package:pace/core/platform/health_adapter.dart';

/// Merges local Health Connect / HealthKit samples with client-decrypted
/// E2EE samples. This is a read-only projection: it never writes plaintext
/// health data to LocalStore or user_state.
List<PaceHealthSample> mergeHealthSampleSources({
  required List<PaceHealthSample> localSamples,
  required List<Map<String, dynamic>> encryptedSamples,
}) {
  final byIdentity = <String, PaceHealthSample>{};

  String identity(PaceHealthSample sample) => [
        sample.type,
        sample.timestamp.toUtc().microsecondsSinceEpoch,
        sample.value.toStringAsPrecision(15),
        sample.unit ?? '',
        sample.source ?? 'manual',
      ].join('|');

  for (final sample in localSamples) {
    if (!sample.value.isFinite) continue;
    byIdentity.putIfAbsent(identity(sample), () => sample);
  }

  for (final row in encryptedSamples) {
    final type = row['type'];
    final value = row['value'];
    if (type is! String || type.isEmpty || value is! num || !value.isFinite) {
      continue;
    }

    final timestampValue = row['ts'] ?? row['timestamp'];
    final createdAt = row['created_at'];
    final timestamp = timestampValue is String
        ? DateTime.tryParse(timestampValue)
        : createdAt is String
            ? DateTime.tryParse(createdAt)
            : null;
    if (timestamp == null) continue;

    final source = row['source'];
    final metadata = row['metadata'];
    final unit = metadata is Map ? metadata['unit'] : null;
    final sample = PaceHealthSample(
      type: type,
      value: value.toDouble(),
      timestamp: timestamp.toUtc(),
      source: source is String && source.isNotEmpty ? source : 'manual',
      unit: unit is String && unit.isNotEmpty ? unit : null,
    );
    byIdentity.putIfAbsent(identity(sample), () => sample);
  }

  final result = byIdentity.values.toList()
    ..sort((a, b) => b.timestamp.compareTo(a.timestamp));
  return result;
}
