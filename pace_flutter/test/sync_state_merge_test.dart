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

    test('uses the newer local hydration total on same-day conflicts', () {
      final merged = mergeWaterTotals(
        local: {
          '2026-08-03': 2150,
          '2026-08-04': 1200,
        },
        remote: {
          '2026-08-03': 1800,
          '2026-08-04': 1500,
          '2026-08-05': 800,
        },
        preferLocal: true,
      );

      expect(merged, {
        '2026-08-03': 2150,
        '2026-08-04': 1200,
        '2026-08-05': 800,
      });
    });

    test('does not let a stale local hydration total roll back a newer remote total', () {
      final merged = mergeWaterTotals(
        local: {
          '2026-08-03': 1800,
          '2026-08-05': 800,
        },
        remote: {
          '2026-08-03': 2150,
          '2026-08-04': 1500,
        },
        preferLocal: false,
      );

      expect(merged, {
        '2026-08-03': 2150,
        '2026-08-04': 1500,
        '2026-08-05': 800,
      });
    });

    test('preserves local same-day water totals and independent remote days', () {
      final base = {
        '2026-08-03': 1800,
        '2026-08-04': 1200,
      };
      final local = {
        '2026-08-03': 2150,
        '2026-08-04': 1200,
      };
      final remote = {
        '2026-08-03': 1800,
        '2026-08-04': 1500,
        '2026-08-05': 800,
      };

      final merged = mergeUserStateValues(
        base: base,
        hasBase: true,
        local: local,
        remote: remote,
      ) as Map;

      expect(merged, {
        '2026-08-03': 2150,
        '2026-08-04': 1500,
        '2026-08-05': 800,
      });
    });
  });
}
