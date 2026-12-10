import 'package:flutter_test/flutter_test.dart';
import 'package:pace/features/sport/sport_ids.dart';

void main() {
  group('Sport IDs', () {
    test('new workout IDs are valid RFC 4122 UUID v4 values', () {
      final id = newSportUuid();
      expect(isSportUuid(id), isTrue);
      expect(id.substring(14, 15), '4');
      expect('89ab'.contains(id.substring(19, 20).toLowerCase()), isTrue);
    });

    test('legacy IDs are remapped once and references stay stable', () {
      final mapping = <String, String>{};
      final first = normalizeSportUuid('1796849199766', mapping);
      final second = normalizeSportUuid('1796849199766', mapping);
      expect(isSportUuid(first), isTrue);
      expect(second, first);
    });

    test('existing UUIDs are preserved', () {
      const id = 'f7c7e239-30c3-4f34-996c-0dfd47964a71';
      expect(normalizeSportUuid(id, {}), id);
    });
  });
}
