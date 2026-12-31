import 'package:atomic_sync_ui/atomic_sync_ui.dart' as shared;
import 'package:flutter/material.dart';

/// Credits as the person reads them: micros are thousandths of a credit, so
/// a short answer is a fraction (`0.42 credits`), a long chat whole ones.
String formatCredits(int micros, [shared.Translate t = shared.tEn]) {
  final credits = micros / 1000;
  final text = credits >= 10
      ? credits.round().toString()
      : credits
          .toStringAsFixed(2)
          .replaceFirst(RegExp(r'0+$'), '')
          .replaceFirst(RegExp(r'\.$'), '');
  return text == '1' ? t('1 credit') : t('{n} credits', {'n': text});
}

/// What the AI used, as the server reports it: `900 in, 40 out · 2 credits ·
/// 3 requests`.
String formatUsageTotal(shared.AtomicAiUsageTotal total,
        [shared.Translate t = shared.tEn]) =>
    [
      t('{input} in, {output} out',
          {'input': total.promptTokens, 'output': total.completionTokens}),
      if (total.costMicros > 0) formatCredits(total.costMicros, t),
      if (total.requests == 1)
        t('1 request')
      else
        t('{n} requests', {'n': total.requests}),
    ].join(' · ');

/// Asks which of [models] to use: a sheet with a row for each, the price
/// ceiling under its name when the portal gives one. With [loadAll] (the
/// account may use any model) it ends with an "All models…" row that opens
/// the whole list to search. Returns the picked model, null when dismissed.
Future<shared.AtomicAiModel?> showAiModelPicker(
  BuildContext context, {
  required List<shared.AtomicAiModel> models,
  required String selected,
  Future<List<shared.AtomicAiModel>?> Function()? loadAll,
}) =>
    showModalBottomSheet<shared.AtomicAiModel>(
      context: context,
      showDragHandle: true,
      isScrollControlled: loadAll != null,
      builder: (sheet) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            for (final m in models)
              ListTile(
                key: Key('ai-model-${m.id}'),
                title: Text(m.name),
                subtitle: m.priceHint.isEmpty
                    ? null
                    : Text(m.priceHintIn(shared.tOf(sheet))),
                trailing: m.id == selected ? const Icon(Icons.check) : null,
                onTap: () => Navigator.pop(sheet, m),
              ),
            if (loadAll != null)
              ListTile(
                key: const Key('ai-model-all'),
                title: Text(shared.tOf(sheet)('All models…')),
                trailing: const Icon(Icons.chevron_right),
                onTap: () async {
                  final picked = await Navigator.of(sheet).push(
                    MaterialPageRoute<shared.AtomicAiModel>(
                      builder: (_) =>
                          AllAiModelsPage(load: loadAll, selected: selected),
                    ),
                  );
                  if (picked != null && sheet.mounted) {
                    Navigator.pop(sheet, picked);
                  }
                },
              ),
            const SizedBox(height: 8),
          ],
        ),
      ),
    );

/// Whether [m] matches the search [query] on its label or id.
bool aiModelMatches(shared.AtomicAiModel m, String query) {
  final q = query.trim().toLowerCase();
  return q.isEmpty ||
      m.label.toLowerCase().contains(q) ||
      m.id.toLowerCase().contains(q);
}

/// The whole list of models, filtered as the person types. Pops the picked
/// model.
class AllAiModelsPage extends StatefulWidget {
  const AllAiModelsPage({super.key, required this.load, this.selected = ''});

  final Future<List<shared.AtomicAiModel>?> Function() load;
  final String selected;

  @override
  State<AllAiModelsPage> createState() => _AllAiModelsPageState();
}

class _AllAiModelsPageState extends State<AllAiModelsPage> {
  shared.Translate get t => shared.tOf(context);

  List<shared.AtomicAiModel>? _all;
  bool _failed = false;
  String _query = '';

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    List<shared.AtomicAiModel>? all;
    try {
      all = await widget.load();
    } catch (_) {}
    if (!mounted) return;
    setState(() {
      _all = all;
      _failed = all == null;
    });
  }

  @override
  Widget build(BuildContext context) {
    final all = _all;
    final shown = [
      if (all != null)
        for (final m in all)
          if (aiModelMatches(m, _query)) m,
    ];
    return Scaffold(
      appBar: AppBar(title: Text(t('All models'))),
      body: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 8, 16, 8),
            child: TextField(
              key: const Key('ai-model-search'),
              autofocus: true,
              decoration: InputDecoration(
                hintText: t('Search models'),
                prefixIcon: const Icon(Icons.search),
              ),
              onChanged: (v) => setState(() => _query = v),
            ),
          ),
          Expanded(
            child: all == null && !_failed
                ? const Center(child: shared.AtomicSpinner())
                : _failed
                    ? Center(child: Text(t('Could not load the models.')))
                    : ListView.builder(
                        itemCount: shown.length,
                        itemBuilder: (_, i) {
                          final m = shown[i];
                          return ListTile(
                            key: Key('ai-model-${m.id}'),
                            title: Text(m.name),
                            subtitle: Text([
                              m.id,
                              if (m.priceHint.isNotEmpty) m.priceHintIn(t),
                            ].join('\n')),
                            isThreeLine: m.priceHint.isNotEmpty,
                            trailing: m.id == widget.selected
                                ? const Icon(Icons.check)
                                : null,
                            onTap: () => Navigator.pop(context, m),
                          );
                        },
                      ),
          ),
        ],
      ),
    );
  }
}
