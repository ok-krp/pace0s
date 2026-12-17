int _noteEpoch(dynamic value, int fallback) {
  if (value is num && value.isFinite) return value.toInt();
  if (value is String) {
    final parsed = DateTime.tryParse(value);
    if (parsed != null) return parsed.millisecondsSinceEpoch;
  }
  return fallback;
}

/// Converts the HTML used by the Web rich-text editor into readable native
/// text without changing the stored HTML.
String noteHtmlToPlainText(String html) {
  var text = html
      .replaceAll(RegExp(r'<br\s*/?>', caseSensitive: false), '\n')
      .replaceAll(
        RegExp(r'</(p|div|li|h[1-6]|blockquote|tr)>', caseSensitive: false),
        '\n',
      )
      .replaceAll(RegExp(r'<[^>]*>'), '')
      .replaceAll('&nbsp;', ' ')
      .replaceAll('&#160;', ' ')
      .replaceAll('&amp;', '&')
      .replaceAll('&lt;', '<')
      .replaceAll('&gt;', '>')
      .replaceAll('&quot;', '"')
      .replaceAll('&#39;', "'")
      .replaceAll('&#x27;', "'")
      .replaceAll('&apos;', "'");
  return text.replaceAll(RegExp(r'\n{3,}'), '\n\n').trim();
}

/// Stores plain native text in the HTML field consumed by the Web editor.
String plainTextToNoteHtml(String plainText) {
  String escape(String value) => value
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');

  return plainText
      .replaceAll('\r\n', '\n')
      .replaceAll('\r', '\n')
      .split('\n')
      .map((line) => line.isEmpty ? '<p><br></p>' : '<p>${escape(line)}</p>')
      .join();
}

/// One-time migration from the legacy Flutter-only pace.notes shape to the
/// shared Web/Flutter pace.notes.list contract.
List<Map<String, dynamic>> migrateLegacyNotes(dynamic value, {int? nowMs}) {
  if (value is! List) return <Map<String, dynamic>>[];
  final now = nowMs ?? DateTime.now().millisecondsSinceEpoch;
  final migrated = <Map<String, dynamic>>[];

  for (var index = 0; index < value.length; index++) {
    final raw = value[index];
    if (raw is! Map) continue;
    final source = Map<String, dynamic>.from(raw);
    final createdAt = _noteEpoch(source['createdAt'], _noteEpoch(source['updatedAt'], now));
    final updatedAt = _noteEpoch(source['updatedAt'], createdAt);
    final existingHtml = source['html'];
    final body = source['body']?.toString() ?? '';
    final html = existingHtml is String
        ? existingHtml
        : plainTextToNoteHtml(body);

    final note = <String, dynamic>{
      ...source,
      'id': source['id']?.toString().isNotEmpty == true
          ? source['id'].toString()
          : 'legacy-note-$createdAt-$index',
      'title': source['title']?.toString() ?? 'Note',
      'html': html,
      'pinned': source['pinned'] == true,
      'color': source['color']?.toString() ?? 'default',
      'createdAt': createdAt,
      'updatedAt': updatedAt,
    };
    note.remove('body');
    migrated.add(note);
  }

  return migrated;
}
