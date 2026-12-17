import 'package:flutter/material.dart';

import '../../core/storage/local_store.dart';
import '../../ui/pace_theme.dart';
import 'note_sync_contract.dart';

class NotesPage extends StatefulWidget {
  const NotesPage({super.key, required this.localStore});
  final LocalStore localStore;

  @override
  State<NotesPage> createState() => _NotesPageState();
}

class _NotesPageState extends State<NotesPage> {
  static const _notesKey = 'pace.notes.list';
  static const _legacyNotesKey = 'pace.notes';

  @override
  void initState() {
    super.initState();
    widget.localStore.addChangeListener(_onLocalStoreChange);
    _migrateLegacyNotes();
  }

  @override
  void dispose() {
    widget.localStore.removeChangeListener(_onLocalStoreChange);
    super.dispose();
  }

  void _onLocalStoreChange(String key) {
    if (!mounted) return;
    if (key == '*' || key == _notesKey || key == _legacyNotesKey) {
      setState(() {});
    }
  }

  Future<void> _migrateLegacyNotes() async {
    // An existing canonical list (including an empty list) is authoritative.
    // Never resurrect deleted notes from the older Flutter-only key.
    if (widget.localStore.read(_notesKey) is List) return;
    final legacy = widget.localStore.read(_legacyNotesKey);
    if (legacy is! List || legacy.isEmpty) return;

    final migrated = migrateLegacyNotes(legacy);
    if (migrated.isNotEmpty && mounted) {
      await widget.localStore.write(_notesKey, migrated);
    }
  }

  List<Map<String, dynamic>> _notes() {
    final raw = widget.localStore.read(_notesKey);
    if (raw is List) {
      return raw.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList();
    }

    // Render legacy data immediately while the asynchronous one-time
    // migration is being committed to the shared key.
    return migrateLegacyNotes(widget.localStore.read(_legacyNotesKey));
  }

  Future<void> _edit([Map<String, dynamic>? existing]) async {
    final originalHtml = existing?['html']?.toString() ??
        plainTextToNoteHtml(existing?['body']?.toString() ?? '');
    final originalBody = noteHtmlToPlainText(originalHtml);
    final title = TextEditingController(text: existing?['title']?.toString() ?? '');
    final body = TextEditingController(text: originalBody);
    final result = await showDialog<Map<String, String>>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text(existing == null ? 'Nouvelle note' : 'Modifier la note'),
        content: SizedBox(
          width: 520,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              TextField(
                controller: title,
                decoration: const InputDecoration(labelText: 'Titre'),
              ),
              const SizedBox(height: 8),
              TextField(
                controller: body,
                minLines: 5,
                maxLines: 10,
                decoration: const InputDecoration(labelText: 'Texte'),
              ),
            ],
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context),
            child: const Text('Annuler'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(context, {
              'title': title.text.trim(),
              'body': body.text,
            }),
            child: const Text('Enregistrer'),
          ),
        ],
      ),
    );
    title.dispose();
    body.dispose();
    if (result == null || (result['title'] ?? '').isEmpty) return;

    final notes = _notes();
    final now = DateTime.now().millisecondsSinceEpoch;
    final id = existing?['id']?.toString() ??
        DateTime.now().microsecondsSinceEpoch.toString();
    final createdAt = existing?['createdAt'] is num
        ? (existing!['createdAt'] as num).toInt()
        : now;

    final next = <String, dynamic>{
      ...?existing,
      'id': id,
      'title': result['title'],
      // Preserve rich Web formatting when the native editor only changes the
      // title. A body edit intentionally stores simple HTML paragraphs.
      'html': result['body'] == originalBody
          ? originalHtml
          : plainTextToNoteHtml(result['body'] ?? ''),
      'pinned': existing?['pinned'] == true,
      'color': existing?['color']?.toString() ?? 'default',
      'createdAt': createdAt,
      'updatedAt': now,
    };
    next.remove('body');

    if (existing == null) {
      notes.insert(0, next);
    } else {
      final index = notes.indexWhere((note) => note['id']?.toString() == id);
      // Do not resurrect a note deleted on another device while this dialog
      // was open.
      if (index < 0) return;
      notes[index] = next;
    }

    await widget.localStore.write(_notesKey, notes);
    if (mounted) setState(() {});
  }

  Future<void> _delete(Map<String, dynamic> note) async {
    final notes = _notes()
      ..removeWhere((n) => n['id']?.toString() == note['id']?.toString());
    await widget.localStore.write(_notesKey, notes);
    if (mounted) setState(() {});
  }

  @override
  Widget build(BuildContext context) {
    final notes = _notes();
    return ListView(
      padding: const EdgeInsets.all(20),
      children: [
        Row(
          mainAxisAlignment: MainAxisAlignment.spaceBetween,
          children: [
            Text(
              'Notes',
              style: Theme.of(context).textTheme.headlineMedium?.copyWith(
                    fontWeight: FontWeight.w700,
                  ),
            ),
            IconButton(onPressed: _edit, icon: const Icon(Icons.add)),
          ],
        ),
        const SizedBox(height: 14),
        if (notes.isEmpty)
          const PaceGlassCard(child: ListTile(title: Text('Aucune note'))),
        for (final note in notes)
          Padding(
            padding: const EdgeInsets.only(bottom: 8),
            child: PaceGlassCard(
              child: ListTile(
                title: Text(note['title']?.toString() ?? 'Note'),
                subtitle: Text(
                  noteHtmlToPlainText(
                    note['html']?.toString() ?? note['body']?.toString() ?? '',
                  ),
                  maxLines: 3,
                  overflow: TextOverflow.ellipsis,
                ),
                onTap: () => _edit(note),
                trailing: IconButton(
                  onPressed: () => _delete(note),
                  icon: const Icon(Icons.delete_outline),
                ),
              ),
            ),
          ),
      ],
    );
  }
}
