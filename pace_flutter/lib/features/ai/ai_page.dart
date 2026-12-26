import 'package:cross_file/cross_file.dart';
import 'package:material_ui/material_ui.dart';

import '../../core/photo/photo_picker_button.dart';
import '../../core/storage/local_store.dart';
import '../../core/supabase/pace_supabase.dart';
import '../../core/sync/sync_service.dart';
import 'ai_models.dart';
import 'ai_service.dart';

class AiPage extends StatefulWidget {
  const AiPage({super.key, required this.localStore, required this.auth, required this.sync});

  final LocalStore localStore;
  final PaceAuthService auth;
  final SyncService sync;

  @override
  State<AiPage> createState() => _AiPageState();
}

class _AiPageState extends State<AiPage> {
  late final PaceAiService _service = PaceAiService(localStore: widget.localStore, sync: widget.sync, auth: widget.auth);
  final _input = TextEditingController();
  final _scroll = ScrollController();
  List<AiConversation> _history = const [];
  AiConversation? _conversation;
  List<AiMessage> _messages = const [];
  XFile? _selectedImage;
  bool _loading = false;
  bool _ephemeral = false;
  bool _suggestionsEnabled = true;
  String _search = '';

  @override
  void initState() {
    super.initState();
    final rawSuggestions = widget.localStore.read('pace.settings.ai.suggestions.enabled');
    _suggestionsEnabled = rawSuggestions is bool ? rawSuggestions : true;
    widget.localStore.addChangeListener(_onLocalStoreChange);
    _openInitialConversation();
  }

  void _onLocalStoreChange(String key) {
    if (key != 'pace.settings.ai.suggestions.enabled' || !mounted) return;
    final raw = widget.localStore.read(key);
    final enabled = raw is bool ? raw : true;
    if (_suggestionsEnabled != enabled) setState(() => _suggestionsEnabled = enabled);
  }

  Future<void> _toggleSuggestions() async {
    final next = !_suggestionsEnabled;
    setState(() => _suggestionsEnabled = next);
    try {
      await widget.localStore.write('pace.settings.ai.suggestions.enabled', next);
    } catch (error) {
      if (!mounted) return;
      setState(() => _suggestionsEnabled = !next);
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('Impossible d’enregistrer ce réglage : $error')));
    }
  }

  List<String> _suggestionsForGoals() {
    final rawGoals = widget.localStore.read('pace.user.goals');
    final goals = rawGoals is Map ? rawGoals : const <String, dynamic>{};
    double? number(dynamic value) => value is num ? value.toDouble() : null;
    final kcal = number(goals['kcal']) ?? number(goals['daily_calorie_goal']) ?? 2300;
    final protein = number(goals['protein']) ?? number(goals['protein_g']) ?? number(goals['daily_protein_goal']);
    final trainingGoal = (goals['trainingGoal'] ?? goals['training_goal'] ?? '').toString().toLowerCase();
    final goalWeight = number(goals['weightGoalKg']) ?? number(goals['weight_goal_kg']);
    double? currentWeight = number(goals['weightKg']) ?? number(goals['weight_kg']);
    final rawWeights = widget.localStore.read('pace.weight');
    if (currentWeight == null && rawWeights is Map) {
      final entries = rawWeights.entries.toList()..sort((a, b) => b.key.toString().compareTo(a.key.toString()));
      for (final entry in entries) {
        final value = entry.value;
        final weight = value is Map ? number(value['w']) : number(value);
        if (weight != null && weight > 0) { currentWeight = weight; break; }
      }
    }
    final direction = currentWeight != null && goalWeight != null && currentWeight != goalWeight
        ? (goalWeight < currentWeight ? 'perte' : 'prise')
        : RegExp(r'cut|perte|maigrir|weight.?loss').hasMatch(trainingGoal)
            ? 'perte'
            : RegExp(r'bulk|prise|weight.?gain').hasMatch(trainingGoal)
                ? 'prise'
                : 'maintenance';
    final proteinPrompt = protein != null && protein > 0
        ? 'Vérifie si mon apport en protéines approche mon objectif de ${protein.toStringAsFixed(0)} g'
        : 'Vérifie si mes apports en protéines sont cohérents avec mes objectifs';
    if (direction == 'perte') {
      return [
        'Propose un repas rassasiant adapté à mon objectif de perte de poids',
        'Aide-moi à organiser une journée autour de ${kcal.toStringAsFixed(0)} kcal',
        proteinPrompt,
      ];
    }
    if (direction == 'prise') {
      return [
        'Propose un repas énergétique adapté à mon objectif de prise de poids',
        'Aide-moi à organiser une journée autour de ${kcal.toStringAsFixed(0)} kcal',
        proteinPrompt,
      ];
    }
    if (trainingGoal == 'hypertrophy') {
      return [
        'Propose un repas riche en protéines adapté à mon objectif d’hypertrophie',
        proteinPrompt,
        'Propose une progression d’entraînement orientée hypertrophie',
      ];
    }
    if (trainingGoal == 'strength') {
      return [
        'Propose une progression adaptée à mon objectif de force',
        proteinPrompt,
        'Aide-moi à organiser ma récupération entre les séances',
      ];
    }
    if (trainingGoal == 'fitness') {
      return [
        'Propose une routine équilibrée adaptée à mon objectif de remise en forme',
        'Analyse ma régularité et suggère un ajustement réaliste',
        'Aide-moi à organiser une journée autour de ${kcal.toStringAsFixed(0)} kcal',
      ];
    }
    return [
      'Aide-moi à organiser une journée adaptée à ${kcal.toStringAsFixed(0)} kcal',
      proteinPrompt,
      'Propose un repas équilibré adapté à mes objectifs',
    ];
  }

  @override
  void dispose() {
    widget.localStore.removeChangeListener(_onLocalStoreChange);
    _input.dispose();
    _scroll.dispose();
    super.dispose();
  }

  Future<void> _openInitialConversation() async {
    final history = await _service.loadConversations();
    if (!mounted) return;
    setState(() => _history = history);
    await _newConversation();
  }

  Future<void> _newConversation() async {
    final conversation = await _service.createConversation(ephemeral: _ephemeral);
    if (!mounted) return;
    setState(() {
      _conversation = conversation;
      _messages = const [];
      _selectedImage = null;
    });
    setState(() => _history = _service.loadLocalConversations());
  }

  Future<void> _openConversation(AiConversation conversation) async {
    final messages = await _service.loadMessages(conversation.id);
    if (!mounted) return;
    setState(() {
      _ephemeral = false;
      _conversation = conversation;
      _messages = messages;
      _selectedImage = null;
    });
    _jumpToEnd();
  }

  Future<void> _send() async {
    final text = _input.text.trim();
    final conversation = _conversation;
    final image = _selectedImage;
    final messageText = text.isEmpty && image != null ? 'Analyse cette image.' : text;
    if (messageText.isEmpty || conversation == null || _loading) return;
    _input.clear();
    final optimistic = AiMessage(id: 'local-${DateTime.now().microsecondsSinceEpoch}', role: 'user', text: messageText, createdAt: DateTime.now());
    setState(() {
      _messages = [..._messages, optimistic];
      _selectedImage = null;
      _loading = true;
    });
    _jumpToEnd();
    try {
      final response = image == null
          ? await _service.send(conversation: conversation, text: messageText)
          : await _service.sendWithImage(conversation: conversation, text: messageText, image: image);
      if (!mounted) return;
      setState(() {
        _messages = [..._messages, AiMessage(id: 'assistant-${DateTime.now().microsecondsSinceEpoch}', role: 'assistant', text: response, createdAt: DateTime.now())];
        _loading = false;
        _history = _service.loadLocalConversations();
      });
      _jumpToEnd();
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        if (image != null) _selectedImage = image;
      });
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(error.toString().replaceFirst('Bad state: ', ''))));
    }
  }

  void _jumpToEnd() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (_scroll.hasClients) _scroll.animateTo(_scroll.position.maxScrollExtent, duration: const Duration(milliseconds: 180), curve: Curves.easeOut);
    });
  }

  @override
  Widget build(BuildContext context) {
    final conversation = _conversation;
    return Scaffold(
      appBar: AppBar(
        leading: IconButton(
          tooltip: 'Historique des conversations',
          icon: const Icon(Icons.menu),
          onPressed: _openHistoryDrawer,
        ),
        title: Text(_ephemeral ? 'Chat éphémère' : 'Pace IA'),
        actions: [
          IconButton(
            tooltip: _suggestionsEnabled ? 'Masquer les suggestions' : 'Afficher les suggestions',
            icon: Icon(_suggestionsEnabled ? Icons.lightbulb : Icons.lightbulb_outline),
            onPressed: _toggleSuggestions,
          ),
          IconButton(
            tooltip: 'Chat éphémère',
            icon: const Icon(Icons.lock_clock),
            onPressed: () async {
              setState(() => _ephemeral = !_ephemeral);
              await _newConversation();
            },
          ),
          IconButton(tooltip: 'Mémoire', icon: const Icon(Icons.auto_awesome_outlined), onPressed: () => _openMemory()),
        ],
      ),
      body: Row(
        children: [
          if (MediaQuery.sizeOf(context).width >= 900) SizedBox(width: 300, child: _historyPanel()),
          Expanded(
            child: Column(
              children: [
                if (_ephemeral) const MaterialBanner(content: Text('Chat éphémère : cette conversation ne sera pas enregistrée dans l’historique ni dans la mémoire.'), actions: [SizedBox.shrink()]),
                Expanded(
                  child: conversation == null
                      ? const Center(child: CircularProgressIndicator())
                      : ListView.builder(
                          controller: _scroll,
                          padding: const EdgeInsets.fromLTRB(20, 20, 20, 12),
                          itemCount: _messages.length + (_messages.isEmpty && _suggestionsEnabled ? 1 : 0) + (_messages.isEmpty && !_suggestionsEnabled && !_loading ? 1 : 0) + (_loading ? 1 : 0),
                          itemBuilder: (_, index) {
                            final showSuggestions = _messages.isEmpty && _suggestionsEnabled;
                            if (showSuggestions && index == 0) {
                              return Padding(
                                padding: const EdgeInsets.only(bottom: 16),
                                child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    Text('Suggestions adaptées à tes objectifs', style: Theme.of(context).textTheme.titleMedium?.copyWith(fontWeight: FontWeight.w600)),
                                    const SizedBox(height: 10),
                                    Wrap(
                                      spacing: 8,
                                      runSpacing: 8,
                                      children: _suggestionsForGoals().map((suggestion) => ActionChip(
                                        label: Text(suggestion),
                                        onPressed: _loading ? null : () {
                                          _input.text = suggestion;
                                          _send();
                                        },
                                      )).toList(),
                                    ),
                                  ],
                                ),
                              );
                            }
                            if (_messages.isEmpty && !_suggestionsEnabled && !_loading) {
                              return Center(
                                child: Text(
                                  'Pose ta question à Pace IA ou décris ce que tu veux enregistrer.',
                                  textAlign: TextAlign.center,
                                  style: Theme.of(context).textTheme.bodyMedium?.copyWith(color: Theme.of(context).colorScheme.onSurfaceVariant),
                                ),
                              );
                            }
                            final messageIndex = index - (showSuggestions ? 1 : 0);
                            if (_loading && messageIndex == _messages.length) return const Align(alignment: Alignment.centerLeft, child: Padding(padding: EdgeInsets.all(12), child: CircularProgressIndicator()));
                            final message = _messages[messageIndex];
                            final isUser = message.role == 'user';
                            return Align(
                              alignment: isUser ? Alignment.centerRight : Alignment.centerLeft,
                              child: Container(
                                constraints: const BoxConstraints(maxWidth: 760),
                                margin: const EdgeInsets.only(bottom: 10),
                                padding: const EdgeInsets.all(14),
                                decoration: BoxDecoration(
                                  color: isUser ? Theme.of(context).colorScheme.primaryContainer : Theme.of(context).colorScheme.surfaceContainerHighest,
                                  borderRadius: BorderRadius.circular(16),
                                ),
                                child: SelectableText(message.text),
                              ),
                            );
                          },
                        ),
                ),
                SafeArea(
                  top: false,
                  child: Padding(
                    padding: const EdgeInsets.fromLTRB(14, 8, 14, 14),
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.end,
                      children: [
                        Expanded(
                          child: Column(
                            mainAxisSize: MainAxisSize.min,
                            crossAxisAlignment: CrossAxisAlignment.stretch,
                            children: [
                              PhotoPickerButton(onChanged: (file) => setState(() => _selectedImage = file), initialValue: _selectedImage),
                              const SizedBox(height: 8),
                              TextField(controller: _input, minLines: 1, maxLines: 6, onSubmitted: (_) => _send(), decoration: InputDecoration(hintText: _selectedImage == null ? (_ephemeral ? 'Message éphémère…' : 'Écrire à Pace IA…') : 'Décrivez ce que Pace doit analyser…', border: OutlineInputBorder(borderRadius: BorderRadius.circular(16)))),
                            ],
                          ),
                        ),
                        const SizedBox(width: 8),
                        IconButton.filled(tooltip: 'Envoyer', onPressed: _loading ? null : _send, icon: const Icon(Icons.arrow_upward)),
                      ],
                    ),
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Future<void> _openHistoryDrawer() async {
    await showGeneralDialog<void>(
      context: context,
      barrierDismissible: true,
      barrierLabel: 'Historique des conversations',
      barrierColor: Colors.black54,
      transitionDuration: const Duration(milliseconds: 220),
      pageBuilder: (dialogContext, animation, secondaryAnimation) {
        final width = MediaQuery.sizeOf(dialogContext).width;
        return Align(
          alignment: Alignment.centerLeft,
          child: Material(
            color: Theme.of(dialogContext).colorScheme.surface,
            elevation: 24,
            child: SafeArea(
              child: SizedBox(
                width: width * .88 > 360 ? 360 : width * .88,
                height: double.infinity,
                child: _historyPanel(onClose: () => Navigator.of(dialogContext).pop()),
              ),
            ),
          ),
        );
      },
      transitionBuilder: (context, animation, secondaryAnimation, child) {
        final curved = CurvedAnimation(parent: animation, curve: Curves.easeOutCubic);
        return SlideTransition(
          position: Tween<Offset>(begin: const Offset(-1, 0), end: Offset.zero).animate(curved),
          child: child,
        );
      },
    );
  }

  Widget _historyPanel({VoidCallback? onClose}) {
    final filtered = _history.where((item) => item.title.toLowerCase().contains(_search.toLowerCase())).toList();
    return DecoratedBox(
      decoration: BoxDecoration(border: Border(right: BorderSide(color: Theme.of(context).dividerColor))),
      child: Column(
        children: [
          Padding(
            padding: const EdgeInsets.all(12),
            child: Row(children: [Expanded(child: TextField(onChanged: (value) => setState(() => _search = value), decoration: const InputDecoration(prefixIcon: Icon(Icons.search), hintText: 'Rechercher', border: OutlineInputBorder()))), const SizedBox(width: 8), IconButton(onPressed: () async { await _newConversation(); onClose?.call(); }, icon: const Icon(Icons.add)), if (onClose != null) IconButton(onPressed: onClose, icon: const Icon(Icons.close))]),
          ),
          Expanded(
            child: ListView.builder(
              itemCount: filtered.length,
              itemBuilder: (_, index) {
                final item = filtered[index];
                final selected = item.id == _conversation?.id;
                return ListTile(
                  selected: selected,
                  title: Text(item.title, maxLines: 2, overflow: TextOverflow.ellipsis),
                  subtitle: Text(_formatDate(item.updatedAt)),
                  onTap: () async { await _openConversation(item); onClose?.call(); },
                  onLongPress: () => _conversationMenu(item),
                );
              },
            ),
          ),
        ],
      ),
    );
  }

  Future<void> _conversationMenu(AiConversation conversation) async {
    final action = await showModalBottomSheet<String>(
      context: context,
      builder: (_) => SafeArea(child: Column(mainAxisSize: MainAxisSize.min, children: [ListTile(leading: const Icon(Icons.edit), title: const Text('Renommer'), onTap: () => Navigator.pop(context, 'rename')), ListTile(leading: const Icon(Icons.delete_outline), title: const Text('Supprimer'), onTap: () => Navigator.pop(context, 'delete'))])),
    );
    if (action == 'rename' && mounted) {
      final controller = TextEditingController(text: conversation.title);
      final title = await showDialog<String>(context: context, builder: (_) => AlertDialog(title: const Text('Renommer'), content: TextField(controller: controller, autofocus: true), actions: [TextButton(onPressed: () => Navigator.pop(context), child: const Text('Annuler')), FilledButton(onPressed: () => Navigator.pop(context, controller.text), child: const Text('Enregistrer'))]));
      controller.dispose();
      if (title != null && title.trim().isNotEmpty) await _service.renameConversation(conversation.id, title);
    } else if (action == 'delete') {
      await _service.deleteConversation(conversation.id);
      if (conversation.id == _conversation?.id) await _newConversation();
    }
    if (mounted) setState(() => _history = _service.loadLocalConversations());
  }

  Future<void> _openMemory() async {
    await Navigator.push(context, MaterialPageRoute(builder: (_) => AiMemoryPage(service: _service)));
    if (mounted) setState(() {});
  }

  String _formatDate(DateTime date) => '${date.day.toString().padLeft(2, '0')}/${date.month.toString().padLeft(2, '0')}/${date.year}';
}

class AiMemoryPage extends StatefulWidget {
  const AiMemoryPage({super.key, required this.service});
  final PaceAiService service;

  @override
  State<AiMemoryPage> createState() => _AiMemoryPageState();
}

class _AiMemoryPageState extends State<AiMemoryPage> {
  late bool _enabled = widget.service.memoryEnabled;
  List<AiMemoryItem> _items = const [];

  @override
  void initState() {
    super.initState();
    _items = widget.service.loadMemory();
  }

  Future<void> _add() async {
    final controller = TextEditingController();
    final text = await showDialog<String>(context: context, builder: (_) => AlertDialog(title: const Text('Ajouter une mémoire'), content: TextField(controller: controller, autofocus: true, maxLines: 4), actions: [TextButton(onPressed: () => Navigator.pop(context), child: const Text('Annuler')), FilledButton(onPressed: () => Navigator.pop(context, controller.text), child: const Text('Ajouter'))]));
    controller.dispose();
    if (text != null && text.trim().isNotEmpty) {
      await widget.service.addMemory(text);
      setState(() => _items = widget.service.loadMemory());
    }
  }

  @override
  Widget build(BuildContext context) => Scaffold(
        appBar: AppBar(title: const Text('Mémoire IA')),
        body: ListView(
          padding: const EdgeInsets.all(20),
          children: [
            SwitchListTile.adaptive(title: const Text('Mémoire IA'), subtitle: const Text('Autoriser Pace IA à conserver des souvenirs persistants.'), value: _enabled, onChanged: (value) async { await widget.service.setMemoryEnabled(value); setState(() { _enabled = value; _items = widget.service.loadMemory(); }); }),
            const SizedBox(height: 8),
            if (!_enabled)
              const Card(
                child: Padding(
                  padding: EdgeInsets.all(16),
                  child: Text('La mémoire est désactivée. Les souvenirs existants sont supprimés du stockage local.'),
                ),
              ),
            if (_enabled) ...[
              FilledButton.icon(onPressed: _add, icon: const Icon(Icons.add), label: const Text('Ajouter un souvenir')),
              const SizedBox(height: 12),
              for (final item in _items) Card(child: ListTile(title: Text(item.text), subtitle: Text('Ajouté le ${item.createdAt.day}/${item.createdAt.month}/${item.createdAt.year}'), trailing: IconButton(icon: const Icon(Icons.delete_outline), onPressed: () async { await widget.service.deleteMemory(item.id); setState(() => _items = widget.service.loadMemory()); }))),
            ],
          ],
        ),
      );
}
