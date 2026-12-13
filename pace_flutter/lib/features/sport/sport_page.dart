import 'dart:async';
import 'dart:convert';

import 'package:material_ui/material_ui.dart';

import '../../core/storage/local_store.dart';
import '../../ui/pace_theme.dart';
import 'sport_ids.dart';

class SportPage extends StatefulWidget {
  const SportPage({super.key, required this.localStore});
  final LocalStore localStore;

  @override
  State<SportPage> createState() => _SportPageState();
}

class _SportPageState extends State<SportPage> {
  @override
  void initState() {
    super.initState();
    widget.localStore.addChangeListener(_onLocalStoreChange);
    unawaited(_migrateLegacySportIds());
  }

  @override
  void dispose() {
    widget.localStore.removeChangeListener(_onLocalStoreChange);
    super.dispose();
  }

  void _onLocalStoreChange(String key) {
    if (!mounted) return;
    if (key == '*' ||
        key == 'pace.sport.exercises' ||
        key == 'pace.sport.programs' ||
        key == 'pace.sport.sessions' ||
        key == 'pace.sport.active') {
      setState(() {});
    }
  }

  Future<void> _migrateLegacySportIds() async {
    final exerciseIds = <String, String>{};
    final programIds = <String, String>{};
    final sessionIds = <String, String>{};

    final rawExercises = widget.localStore.read('pace.sport.exercises');
    final rawPrograms = widget.localStore.read('pace.sport.programs');
    final rawSessions = widget.localStore.read('pace.sport.sessions');
    final rawActive = widget.localStore.read('pace.sport.active');
    final rawOverload = widget.localStore.read('pace.sport.overload');

    if (rawExercises is List) {
      final next = rawExercises.whereType<Map>().map((raw) {
        final item = Map<String, dynamic>.from(raw);
        item['id'] = normalizeSportUuid(item['id'], exerciseIds);
        return item;
      }).toList();
      if (jsonEncode(next) != jsonEncode(rawExercises)) {
        await widget.localStore.write('pace.sport.exercises', next);
      }
    }

    if (rawPrograms is List) {
      final next = rawPrograms.whereType<Map>().map((raw) {
        final item = Map<String, dynamic>.from(raw);
        item['id'] = normalizeSportUuid(item['id'], programIds);
        final rawItems = item['items'];
        if (rawItems is List) {
          item['items'] = rawItems.whereType<Map>().map((rawItem) {
            final programItem = Map<String, dynamic>.from(rawItem);
            programItem['exerciseId'] =
                normalizeSportUuid(programItem['exerciseId'], exerciseIds);
            return programItem;
          }).toList();
        }
        return item;
      }).toList();
      if (jsonEncode(next) != jsonEncode(rawPrograms)) {
        await widget.localStore.write('pace.sport.programs', next);
      }
    }

    String? normalizeProgramReference(Object? value) {
      final current = value?.toString() ?? '';
      if (current.isEmpty) return null;
      if (isSportUuid(current)) return current;
      // Do not turn a dangling legacy program reference into a new UUID:
      // the relational workout table has a foreign key to sport_programs.
      return programIds[current];
    }

    List<Map<String, dynamic>> normalizeSessions(List<dynamic> raw) =>
        raw.whereType<Map>().map((rawSession) {
          final session = Map<String, dynamic>.from(rawSession);
          session['id'] = normalizeSportUuid(session['id'], sessionIds);
          final normalizedProgramId = normalizeProgramReference(session['programId']);
          if (normalizedProgramId == null) {
            session.remove('programId');
          } else {
            session['programId'] = normalizedProgramId;
          }
          final rawExercises = session['exercises'];
          if (rawExercises is List) {
            session['exercises'] = rawExercises.whereType<Map>().map((rawExercise) {
              final exercise = Map<String, dynamic>.from(rawExercise);
              exercise['exerciseId'] =
                  normalizeSportUuid(exercise['exerciseId'], exerciseIds);
              return exercise;
            }).toList();
          }
          return session;
        }).toList();

    if (rawSessions is List) {
      final next = normalizeSessions(rawSessions);
      if (jsonEncode(next) != jsonEncode(rawSessions)) {
        await widget.localStore.write('pace.sport.sessions', next);
      }
    }

    if (rawActive is Map) {
      final next = Map<String, dynamic>.from(rawActive);
      next['id'] = normalizeSportUuid(next['id'], sessionIds);
      final normalizedProgramId = normalizeProgramReference(next['programId']);
      if (normalizedProgramId == null) {
        next.remove('programId');
      } else {
        next['programId'] = normalizedProgramId;
      }
      final rawExercises = next['exercises'];
      if (rawExercises is List) {
        next['exercises'] = rawExercises.whereType<Map>().map((rawExercise) {
          final exercise = Map<String, dynamic>.from(rawExercise);
          exercise['exerciseId'] =
              normalizeSportUuid(exercise['exerciseId'], exerciseIds);
          return exercise;
        }).toList();
      }
      if (jsonEncode(next) != jsonEncode(rawActive)) {
        await widget.localStore.write('pace.sport.active', next);
      }
    }

    if (rawOverload is Map && exerciseIds.isNotEmpty) {
      final next = <String, dynamic>{};
      for (final entry in rawOverload.entries) {
        next[normalizeSportUuid(entry.key, exerciseIds)] = entry.value;
      }
      if (jsonEncode(next) != jsonEncode(rawOverload)) {
        await widget.localStore.write('pace.sport.overload', next);
      }
    }
  }

  String _today() {
    final d = DateTime.now();
    return '${d.year.toString().padLeft(4, '0')}-${d.month.toString().padLeft(2, '0')}-${d.day.toString().padLeft(2, '0')}';
  }

  List<Map<String, dynamic>> _exercises() {
    final raw = widget.localStore.read('pace.sport.exercises');
    if (raw is! List) return [];
    return raw.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList();
  }

  List<Map<String, dynamic>> _programs() {
    final raw = widget.localStore.read('pace.sport.programs');
    if (raw is! List) return [];
    return raw.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList();
  }

  List<Map<String, dynamic>> _sessions() {
    final raw = widget.localStore.read('pace.sport.sessions');
    if (raw is! List) return [];
    return raw.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList();
  }

  Future<void> _startFree() async {
    final session = {
      'id': newSportUuid(),
      'date': _today(),
      'name': 'Séance libre',
      'startedAt': DateTime.now().millisecondsSinceEpoch,
      'exercises': <dynamic>[],
    };
    await widget.localStore.write('pace.sport.active', session);
    if (mounted) setState(() {});
  }

  Future<void> _finish() async {
    final raw = widget.localStore.read('pace.sport.active');
    if (raw is! Map) return;
    final session = Map<String, dynamic>.from(raw);
    final ended = DateTime.now().millisecondsSinceEpoch;
    session['endedAt'] = ended;
    session['durationMin'] = ((ended - ((session['startedAt'] as num?)?.toInt() ?? ended)) / 60000).round();
    final sessions = _sessions();
    sessions.insert(0, session);
    await widget.localStore.write('pace.sport.sessions', sessions);
    await widget.localStore.remove('pace.sport.active');
    if (mounted) setState(() {});
  }

  Future<void> _addExercise() async {
    final name = TextEditingController();
    final muscle = TextEditingController();
    final result = await showDialog<Map<String, String>>(
      context: context,
      builder: (context) => AlertDialog(title: const Text('Nouvel exercice'), content: Column(mainAxisSize: MainAxisSize.min, children: [TextField(controller: name, autofocus: true, decoration: const InputDecoration(labelText: 'Nom')), TextField(controller: muscle, decoration: const InputDecoration(labelText: 'Muscle'))]), actions: [TextButton(onPressed: () => Navigator.pop(context), child: const Text('Annuler')), FilledButton(onPressed: () => Navigator.pop(context, {'name': name.text.trim(), 'muscle': muscle.text.trim()}), child: const Text('Ajouter'))]),
    );
    name.dispose();
    muscle.dispose();
    if (result == null || result['name']!.isEmpty) return;
    final exercises = _exercises();
    exercises.add({'id': newSportUuid(), 'name': result['name'], 'muscle': result['muscle'] ?? ''});
    await widget.localStore.write('pace.sport.exercises', exercises);
    if (mounted) setState(() {});
  }

  @override
  Widget build(BuildContext context) {
    final active = widget.localStore.read('pace.sport.active');
    final exercises = _exercises();
    final programs = _programs();
    final sessions = _sessions();
    return ListView(padding: const EdgeInsets.all(20), children: [
      Row(mainAxisAlignment: MainAxisAlignment.spaceBetween, children: [Text('Sport', style: Theme.of(context).textTheme.headlineMedium?.copyWith(fontWeight: FontWeight.w700)), IconButton(onPressed: _addExercise, icon: const Icon(Icons.add))]),
      const SizedBox(height: 12),
      if (active is Map) PaceGlassCard(child: ListTile(leading: const Icon(Icons.play_circle_outline), title: Text(active['name']?.toString() ?? 'Séance'), subtitle: const Text('Séance en cours'), trailing: FilledButton(onPressed: _finish, child: const Text('Terminer')))),
      if (active is! Map) PaceGlassCard(child: ListTile(leading: const Icon(Icons.fitness_center_outlined), title: const Text('Séance libre'), subtitle: const Text('Démarre une séance sans programme'), trailing: FilledButton(onPressed: _startFree, child: const Text('Démarrer')))),
      const SizedBox(height: 14),
      Text('Programmes', style: Theme.of(context).textTheme.titleMedium?.copyWith(fontWeight: FontWeight.w700)),
      const SizedBox(height: 8),
      if (programs.isEmpty) const PaceGlassCard(child: ListTile(title: Text('Aucun programme configuré'))),
      for (final program in programs) Padding(padding: const EdgeInsets.only(bottom: 8), child: PaceGlassCard(child: ListTile(title: Text(program['name']?.toString() ?? 'Programme'), subtitle: Text('${(program['items'] as List?)?.length ?? 0} exercices')))),
      const SizedBox(height: 14),
      Text('Exercices', style: Theme.of(context).textTheme.titleMedium?.copyWith(fontWeight: FontWeight.w700)),
      const SizedBox(height: 8),
      if (exercises.isEmpty) const PaceGlassCard(child: ListTile(title: Text('Aucun exercice'))),
      for (final exercise in exercises) Padding(padding: const EdgeInsets.only(bottom: 8), child: PaceGlassCard(child: ListTile(title: Text(exercise['name']?.toString() ?? 'Exercice'), subtitle: Text(exercise['muscle']?.toString() ?? '')))),
      const SizedBox(height: 14),
      Text('Historique', style: Theme.of(context).textTheme.titleMedium?.copyWith(fontWeight: FontWeight.w700)),
      const SizedBox(height: 8),
      if (sessions.isEmpty) const PaceGlassCard(child: ListTile(title: Text('Aucune séance terminée'))),
      for (final session in sessions.take(10))
        Padding(
          padding: const EdgeInsets.only(bottom: 8),
          child: PaceGlassCard(
            child: Padding(
              padding: const EdgeInsets.all(12),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(session['name']?.toString() ?? 'Séance',
                      style: Theme.of(context).textTheme.titleSmall?.copyWith(fontWeight: FontWeight.w700)),
                  const SizedBox(height: 3),
                  Text('${session['date'] ?? ''} · ${session['durationMin'] ?? 0} min',
                      style: Theme.of(context).textTheme.bodySmall),
                  if (session['exercises'] is List)
                    ...((session['exercises'] as List).whereType<Map>().map((rawExercise) {
                      final exercise = Map<String, dynamic>.from(rawExercise);
                      final exerciseId = exercise['exerciseId']?.toString();
                      final matches = exercises.where((item) => item['id']?.toString() == exerciseId);
                      final exerciseName = matches.isEmpty
                          ? 'Exercice'
                          : matches.first['name']?.toString() ?? 'Exercice';
                      final rawSets = exercise['sets'];
                      final sets = rawSets is List
                          ? rawSets.whereType<Map>().map((rawSet) => Map<String, dynamic>.from(rawSet)).toList()
                          : <Map<String, dynamic>>[];
                      final completed = sets.where((set) => set['done'] == true).length;
                      final setSummary = sets.map((set) =>
                          '${set['weight'] ?? 0} kg × ${set['reps'] ?? 0}').join(' · ');
                      return Padding(
                        padding: const EdgeInsets.only(top: 8),
                        child: Text(
                          '$exerciseName — $completed/${sets.length} séries${setSummary.isEmpty ? '' : ' · $setSummary'}',
                          style: Theme.of(context).textTheme.bodySmall,
                        ),
                      );
                    }))
                ],
              ),
            ),
          ),
        ),
    ]);
  }
}
