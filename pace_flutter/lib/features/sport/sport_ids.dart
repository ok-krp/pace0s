import 'dart:math';

final RegExp _sportUuidPattern = RegExp(
  r'^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
  caseSensitive: false,
);

bool isSportUuid(Object? value) =>
    value is String && _sportUuidPattern.hasMatch(value);

String newSportUuid() {
  final random = Random.secure();
  final bytes = List<int>.generate(16, (_) => random.nextInt(256));
  // RFC 4122 UUID version 4 and its required variant bits.
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  final hex = bytes.map((byte) => byte.toRadixString(16).padLeft(2, '0')).join();
  return '${hex.substring(0, 8)}-${hex.substring(8, 12)}-${hex.substring(12, 16)}-${hex.substring(16, 20)}-${hex.substring(20, 32)}';
}

/// Maps legacy timestamp IDs to a UUID once, preserving references between
/// exercises, programs and sessions during the local-state migration.
String normalizeSportUuid(Object? value, Map<String, String> remappedIds) {
  final current = value?.toString() ?? '';
  if (isSportUuid(current)) return current;
  final key = current.isEmpty ? '__missing_${remappedIds.length}' : current;
  return remappedIds.putIfAbsent(key, newSportUuid);
}
