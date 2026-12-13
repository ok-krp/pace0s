import 'package:flutter_test/flutter_test.dart';
import 'package:pace/core/sync/state_merge.dart';

void main() {
  group('Offline user_state three-way merge', () {
    test('preserves independent records added on two devices', () {
      final merged = mergeUserStateValues(
        base: <dynamic>[],
        hasBase: true,
        local: [
          {'id': 'pc', 'name': 'Repas PC'},
        ],
        remote: [
          {'id': 'phone', 'name': 'Repas téléphone'},
        ],
      ) as List;

      expect(merged.map((item) => item['id']), containsAll(['pc', 'phone']));
    });

    test('combines different field edits on the same record', () {
      final base = [
        {'id': 'session-1', 'name': 'Push', 'notes': 'Initial', 'sets': 3},
      ];
      final local = [
        {'id': 'session-1', 'name': 'Push lourd', 'notes': 'Initial', 'sets': 3},
      ];
      final remote = [
        {'id': 'session-1', 'name': 'Push', 'notes': 'Téléphone', 'sets': 3},
      ];

      final merged = mergeUserStateValues(
        base: base,
        hasBase: true,
        local: local,
        remote: remote,
      ) as List;

      expect(merged.single['name'], 'Push lourd');
      expect(merged.single['notes'], 'Téléphone');
    });

    test('honors a local deletion when the remote copy is unchanged', () {
      final base = [
        {'id': 'meal-1', 'name': 'Yaourt'},
      ];
      final merged = mergeUserStateValues(
        base: base,
        hasBase: true,
        local: <dynamic>[],
        remote: base,
      ) as List;

      expect(merged, isEmpty);
    });

    test('preserves a remote edit when the local device deleted an old copy', () {
      final base = [
        {'id': 'meal-1', 'name': 'Yaourt'},
      ];
      final remote = [
        {'id': 'meal-1', 'name': 'Yaourt grec'},
      ];
      final merged = mergeUserStateValues(
        base: base,
        hasBase: true,
        local: <dynamic>[],
        remote: remote,
      ) as List;

      expect(merged.single['name'], 'Yaourt grec');
    });

    test('preserves a local edit when the remote device deleted an old copy', () {
      final base = [
        {'id': 'meal-1', 'name': 'Yaourt'},
      ];
      final local = [
        {'id': 'meal-1', 'name': 'Yaourt grec'},
      ];
      final merged = mergeUserStateValues(
        base: base,
        hasBase: true,
        local: local,
        remote: <dynamic>[],
      ) as List;

      expect(merged.single['name'], 'Yaourt grec');
    });
  });
}
