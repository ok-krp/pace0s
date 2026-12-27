import 'dart:collection';
import 'dart:convert';

bool jsonValuesEqual(dynamic left, dynamic right) =>
    _canonicalJson(left) == _canonicalJson(right);

/// Merge daily hydration totals from two device snapshots.
/// Independent dates are always retained; [preferLocal] resolves only
/// same-date collisions and is based on the mutation timestamp at the caller.
Map<String, dynamic> mergeWaterTotals({
  required dynamic local,
  required dynamic remote,
  required bool preferLocal,
}) {
  final localMap = local is Map
      ? local.map((key, value) => MapEntry(key.toString(), value))
      : <String, dynamic>{};
  final remoteMap = remote is Map
      ? remote.map((key, value) => MapEntry(key.toString(), value))
      : <String, dynamic>{};
  return preferLocal
      ? <String, dynamic>{...remoteMap, ...localMap}
      : <String, dynamic>{...localMap, ...remoteMap};
}

/// Three-way merge for offline user_state snapshots.
///
/// Stable-ID arrays (Nutrition, Sport sessions, exercises and programs) retain
/// independent additions and edits from both devices. A deletion wins only
/// against an unchanged copy; an edit on the other device is preserved.
dynamic mergeUserStateValues({
  required dynamic base,
  required dynamic local,
  required dynamic remote,
  required bool hasBase,
}) {
  if (jsonValuesEqual(local, remote)) return local;
  if (hasBase && jsonValuesEqual(local, base)) return remote;
  if (hasBase && jsonValuesEqual(remote, base)) return local;

  if (local is Map && remote is Map) {
    return _mergeMaps(
      base: base,
      local: local,
      remote: remote,
      hasBase: hasBase,
    );
  }
  if (local is List && remote is List) {
    return _mergeLists(
      base: base,
      local: local,
      remote: remote,
      hasBase: hasBase,
    );
  }

  // For concurrent edits to a scalar field, preserve the explicit local
  // mutation. The compare-and-swap still prevents an unseen server version
  // from being overwritten without this merge step.
  return local;
}

Map<String, dynamic> _stringMap(Map value) =>
    value.map((key, item) => MapEntry(key.toString(), item));

dynamic _mergeMaps({
  required dynamic base,
  required Map local,
  required Map remote,
  required bool hasBase,
}) {
  final baseMap = hasBase && base is Map ? _stringMap(base) : <String, dynamic>{};
  final localMap = _stringMap(local);
  final remoteMap = _stringMap(remote);
  final keys = LinkedHashSet<String>()
    ..addAll(remoteMap.keys)
    ..addAll(localMap.keys)
    ..addAll(baseMap.keys);
  final merged = <String, dynamic>{};

  for (final key in keys) {
    final hasLocal = localMap.containsKey(key);
    final hasRemote = remoteMap.containsKey(key);
    final hasBaseKey = hasBase && baseMap.containsKey(key);
    if (hasLocal && hasRemote) {
      merged[key] = mergeUserStateValues(
        base: baseMap[key],
        local: localMap[key],
        remote: remoteMap[key],
        hasBase: hasBaseKey,
      );
    } else if (hasLocal) {
      final localValue = localMap[key];
      if (!hasBaseKey || !jsonValuesEqual(localValue, baseMap[key])) {
        merged[key] = localValue;
      }
    } else if (hasRemote) {
      final remoteValue = remoteMap[key];
      if (!hasBaseKey || !jsonValuesEqual(remoteValue, baseMap[key])) {
        merged[key] = remoteValue;
      }
    }
  }
  return merged;
}

dynamic _mergeLists({
  required dynamic base,
  required List local,
  required List remote,
  required bool hasBase,
}) {
  final sample = base is List && base.isNotEmpty
      ? base
      : (local.isNotEmpty ? local : remote);
  final isIdList = sample.isNotEmpty &&
      sample.every((item) => item is Map && item['id'] is String);

  if (isIdList) {
    final baseById = _indexById(hasBase ? base : null);
    final localById = _indexById(local);
    final remoteById = _indexById(remote);
    final ids = LinkedHashSet<String>()
      ..addAll(remoteById.keys)
      ..addAll(localById.keys)
      ..addAll(baseById.keys);
    final merged = <dynamic>[];

    for (final id in ids) {
      final hasBaseItem = hasBase && baseById.containsKey(id);
      final hasLocal = localById.containsKey(id);
      final hasRemote = remoteById.containsKey(id);
      if (hasLocal && hasRemote) {
        merged.add(mergeUserStateValues(
          base: baseById[id],
          local: localById[id],
          remote: remoteById[id],
          hasBase: hasBaseItem,
        ));
      } else if (hasLocal) {
        final localItem = localById[id];
        if (!hasBaseItem ||
            !jsonValuesEqual(localItem, baseById[id])) {
          merged.add(localItem);
        }
      } else if (hasRemote) {
        final remoteItem = remoteById[id];
        if (!hasBaseItem ||
            !jsonValuesEqual(remoteItem, baseById[id])) {
          merged.add(remoteItem);
        }
      }
    }
    return merged;
  }

  if (hasBase && base is List) {
    final baseKeys = base.map(_canonicalJson).toSet();
    final localKeys = local.map(_canonicalJson).toSet();
    final remoteKeys = remote.map(_canonicalJson).toSet();
    final ordered = LinkedHashMap<String, dynamic>();
    for (final item in [...remote, ...local]) {
      final key = _canonicalJson(item);
      if (!baseKeys.contains(key) ||
          (localKeys.contains(key) && remoteKeys.contains(key))) {
        ordered[key] = item;
      }
    }
    return ordered.values.toList();
  }

  final ordered = LinkedHashMap<String, dynamic>();
  for (final item in [...remote, ...local]) {
    ordered[_canonicalJson(item)] = item;
  }
  return ordered.values.toList();
}

Map<String, dynamic> _indexById(dynamic value) {
  final result = <String, dynamic>{};
  if (value is! List) return result;
  for (final item in value) {
    if (item is Map && item['id'] is String) {
      result[item['id'] as String] = item;
    }
  }
  return result;
}

String _canonicalJson(dynamic value) {
  if (value is Map) {
    final map = _stringMap(value);
    final keys = map.keys.toList()..sort();
    return '{${keys.map((key) => '${jsonEncode(key)}:${_canonicalJson(map[key])}').join(',')}}';
  }
  if (value is List) {
    return '[${value.map(_canonicalJson).join(',')}]';
  }
  return jsonEncode(value);
}
