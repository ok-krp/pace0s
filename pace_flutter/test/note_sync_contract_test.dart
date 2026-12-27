import 'package:flutter_test/flutter_test.dart';
import 'package:pace/features/notes/note_sync_contract.dart';

void main() {
  group('Shared Notes format', () {
    test('converts Web rich-text HTML into readable native text', () {
      expect(
        noteHtmlToPlainText('<p>Première &amp; seconde</p><p>Ligne 2<br>Suite</p>'),
        'Première & seconde\nLigne 2\nSuite',
      );
    });

    test('escapes native plain text before storing it in the Web HTML field', () {
      final html = plainTextToNoteHtml('A & B < C\nDeuxième ligne');
      expect(html, '<p>A &amp; B &lt; C</p><p>Deuxième ligne</p>');
      expect(noteHtmlToPlainText(html), 'A & B < C\nDeuxième ligne');
    });

    test('migrates the former Flutter key while preserving stable IDs and metadata', () {
      final result = migrateLegacyNotes(
        [
          {
            'id': 'legacy-123',
            'title': 'Ancienne note',
            'body': 'Contenu historique',
            'updatedAt': '2026-12-01T10:00:00.000Z',
          },
        ],
        nowMs: 1800000000000,
      );

      expect(result, hasLength(1));
      expect(result.single['id'], 'legacy-123');
      expect(result.single['title'], 'Ancienne note');
      expect(result.single['html'], '<p>Contenu historique</p>');
      expect(result.single['pinned'], isFalse);
      expect(result.single['color'], 'default');
      expect(result.single['createdAt'], DateTime.parse('2026-12-01T10:00:00.000Z').millisecondsSinceEpoch);
      expect(result.single['updatedAt'], DateTime.parse('2026-12-01T10:00:00.000Z').millisecondsSinceEpoch);
      expect(result.single.containsKey('body'), isFalse);
    });

    test('keeps canonical rich text, pin state and color when normalizing legacy records', () {
      final result = migrateLegacyNotes([
        {
          'id': 'canonical-note',
          'title': 'Rich note',
          'html': '<p><strong>Important</strong></p>',
          'pinned': true,
          'color': 'violet',
          'createdAt': 100,
          'updatedAt': 200,
        },
      ], nowMs: 300);

      expect(result.single['html'], '<p><strong>Important</strong></p>');
      expect(result.single['pinned'], isTrue);
      expect(result.single['color'], 'violet');
      expect(result.single['createdAt'], 100);
      expect(result.single['updatedAt'], 200);
    });
  });
}
