import 'package:atomic_chat/atomic_chat.dart'
    show
        AiChatSettings,
        AppTopBar,
        HostedAi,
        HostedAvailability,
        SpeechInput,
        VoiceSettings,
        accountVoiceAvailability,
        mayLinkToPurchases,
        readableHorizontalPadding,
        showAiModelPicker;
import 'package:atomic_sync_ui/atomic_sync_ui.dart' as shared;
import 'package:flutter/material.dart';
import 'package:url_launcher/url_launcher.dart';

import '../assistant/atomic_assistant_api.dart';
import '../atomic/account_store.dart';
import '../atomic/own_ai.dart';
import '../theme.dart';
import 'ai_usage_screen.dart';

/// Everything about the AI in one place, as the web app's AI settings: which
/// AI answers (the included AI of the atomic.place account, or the person's
/// own OpenRouter key), the credits and where to buy more, the model; the
/// voice input; and, when opened from a chat, what that chat used and Report
/// this chat.
class AiSettingsScreen extends StatefulWidget {
  /// The account's credits; [AccountStore.aiCredits] by default.
  final Future<shared.AtomicAiCredits?> Function()? loadCredits;

  /// The account's usage report; [AccountStore.aiUsage] by default.
  final Future<shared.AtomicAiUsage?> Function()? loadUsage;

  /// Every model of the included AI; [AccountStore.aiModels] by default.
  final Future<List<shared.AtomicAiModel>?> Function()? loadModels;

  /// Every model of the own provider; [OwnAi.models] by default.
  final Future<List<shared.AtomicAiModel>?> Function()? loadOwnModels;

  /// What the own OpenRouter key has spent; [OwnAi.keyUsage] by default.
  final Future<OwnKeyUsage?> Function()? loadKeyUsage;

  /// The account portal, where credits are bought; [AccountStore.portal] by
  /// default.
  final Future<Uri?> Function()? loadPortal;

  /// The chat these settings were opened from, if any.
  final AiChatSettings? chat;

  /// The device's speech recogniser, for the voice language list; the
  /// platform's by default.
  final SpeechInput? speechInput;

  /// Whether the account can transcribe; looked up from the linked account by
  /// default.
  final Future<HostedAvailability> Function()? voiceAvailability;

  const AiSettingsScreen({
    super.key,
    this.chat,
    this.speechInput,
    this.voiceAvailability,
    this.loadCredits,
    this.loadUsage,
    this.loadModels,
    this.loadOwnModels,
    this.loadPortal,
    this.loadKeyUsage,
  });

  @override
  State<AiSettingsScreen> createState() => _AiSettingsScreenState();
}

class _AiSettingsScreenState extends State<AiSettingsScreen> {
  shared.Translate get t => shared.tOf(context);

  bool _own = false, _hasKey = false;
  shared.AtomicAiCredits? _credits;
  OwnKeyUsage? _keyUsage;
  Uri? _portal;
  bool _loading = false, _failed = false;
  String? _model, _modelLabel;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() => _loading = true);
    final own = await OwnAi.enabled();
    final hasKey = await OwnAi.apiKey() != null;
    final model = await HostedAi.storedModel();
    final label = await HostedAi.storedModelLabel();
    Uri? portal;
    shared.AtomicAiCredits? credits = _credits;
    var failed = false;
    try {
      portal = await (widget.loadPortal ?? AccountStore.portal)();
      credits = await (widget.loadCredits ?? AccountStore.aiCredits)();
    } catch (_) {
      failed = true;
    }
    if (!mounted) return;
    setState(() {
      if (!hasKey) _keyUsage = null;
      _own = own;
      _hasKey = hasKey;
      _model = model;
      _modelLabel = label;
      _portal = portal;
      _credits = credits;
      _failed = failed;
      _loading = false;
    });
    // OpenRouter is a second round trip; the screen does not wait for it.
    if (hasKey) {
      final usage = await (widget.loadKeyUsage ?? OwnAi.keyUsage)()
          .catchError((Object _) => null);
      if (mounted) setState(() => _keyUsage = usage);
    }
  }

  Future<void> _useIncluded() async {
    await OwnAi.setEnabled(false);
    if (mounted) setState(() => _own = false);
  }

  Future<void> _useOwn() async {
    if (_hasKey) {
      await OwnAi.setEnabled(true);
      if (mounted) setState(() => _own = true);
    } else {
      await _editKey();
    }
  }

  /// Asks for the OpenRouter key; saving it switches to it, removing it
  /// switches back.
  Future<void> _editKey() async {
    final field = TextEditingController();
    final key = await showDialog<String>(
      context: context,
      builder: (dialog) => AlertDialog(
        title: Text(t('OpenRouter API key')),
        content: TextField(
          key: const Key('ai-key-field'),
          controller: field,
          obscureText: true,
          autofocus: true,
          decoration: const InputDecoration(hintText: 'sk-or-…'),
        ),
        actions: [
          if (_hasKey)
            TextButton(
              key: const Key('ai-key-remove'),
              onPressed: () => Navigator.pop(dialog, ''),
              child: Text(t('Remove key')),
            ),
          TextButton(
              onPressed: () => Navigator.pop(dialog),
              child: Text(t('Cancel'))),
          TextButton(
              key: const Key('ai-key-save'),
              onPressed: () => Navigator.pop(dialog, field.text.trim()),
              child: Text(t('Save'))),
        ],
      ),
    );
    if (key == null) return;
    await OwnAi.setApiKey(key);
    if (key.isNotEmpty) await OwnAi.setEnabled(true);
    if (mounted) {
      setState(() {
        _hasKey = key.isNotEmpty;
        _own = key.isNotEmpty;
        _keyUsage = null;
      });
    }
    if (key.isNotEmpty) {
      final usage = await (widget.loadKeyUsage ?? OwnAi.keyUsage)()
          .catchError((Object _) => null);
      if (mounted) setState(() => _keyUsage = usage);
    }
  }

  /// The model in use: the stored choice while the provider allows it, else
  /// its default.
  shared.AtomicAiModel? get _chosenModel {
    final stored = _model;
    if (_own) {
      return shared.AtomicAiModel(
          id: stored ?? OwnAi.defaultModel,
          label: stored == null ? OwnAi.defaultModel : (_modelLabel ?? ''));
    }
    final models = _credits?.models ?? const <shared.AtomicAiModel>[];
    final listed = models.where((m) => m.id == stored).firstOrNull;
    if (listed != null) return listed;
    if (_credits?.allModels == true && stored != null && stored.isNotEmpty) {
      return shared.AtomicAiModel(id: stored, label: _modelLabel ?? '');
    }
    return models.firstOrNull;
  }

  Future<void> _pickModel() async {
    final credits = _credits;
    final picked = await showAiModelPicker(context,
        models:
            _own ? const [] : credits?.models ?? const <shared.AtomicAiModel>[],
        selected: _chosenModel?.id ?? '',
        loadAll: _own
            ? (widget.loadOwnModels ?? OwnAi.models)
            : credits?.allModels == true
                ? (widget.loadModels ?? AccountStore.aiModels)
                : null);
    if (picked == null) return;
    await HostedAi.storeModel(picked.id, label: picked.name);
    if (mounted) {
      setState(() {
        _model = picked.id;
        _modelLabel = picked.name;
      });
    }
  }

  String _creditsLine() {
    final c = _credits;
    if (c == null) return _failed ? t('Could not load') : '—';
    final resets = c.resetsAt?.toLocal();
    return [
      if (c.allowance > 0)
        t('{left} of {total} this month',
            {'left': c.remaining, 'total': c.allowance})
      else
        t('{n} left', {'n': c.remaining}),
      if (c.used > 0) t('{n} used', {'n': c.used}),
      if (c.purchased > 0) t('{n} purchased', {'n': c.purchased}),
      if (resets != null)
        t('resets {date}', {
          'date': '${resets.year}-${resets.month.toString().padLeft(2, '0')}-'
              '${resets.day.toString().padLeft(2, '0')}',
        }),
      if (_failed) t('offline, last known'),
    ].join(' · ');
  }

  Future<HostedAvailability> _voiceAvailability() async =>
      accountVoiceAvailability(await const AtomicAssistantApi().hostedAi());

  Widget _radio(bool on) =>
      Icon(on ? Icons.radio_button_checked : Icons.radio_button_unchecked,
          size: 24);

  @override
  Widget build(BuildContext context) {
    final c = context.appColors;
    final credits = _credits;
    final canChoose = _own ||
        (credits != null && (credits.allModels || credits.models.length > 1));
    return Scaffold(
      backgroundColor: c.bgBody,
      appBar: AppTopBar(title: t('AI settings')),
      body: LayoutBuilder(
        builder: (context, box) => ListView(
          padding: readableHorizontalPadding(box.maxWidth, gutter: 16),
          children: [
            if (widget.chat != null)
              shared.SyncSection(title: t('This chat'), children: [
                shared.SyncRow(
                  key: const Key('chat-usage'),
                  icon: Icons.data_usage,
                  title: t('Used in this chat'),
                  subtitle: widget.chat!.usage,
                ),
                if (widget.chat!.onReport != null)
                  shared.SyncRow(
                    key: const Key('chat-report'),
                    icon: Icons.flag_outlined,
                    title: t('Report this chat'),
                    subtitle: t('Tell us what went wrong'),
                    onTap: widget.chat!.onReport,
                  ),
              ]),
            shared.SyncSection(title: t('AI provider'), children: [
              shared.SyncRow(
                key: const Key('ai-mode-included'),
                icon: Icons.auto_awesome_outlined,
                title: t('atomic.place (included)'),
                subtitle: credits == null && !_loading
                    ? t('Your atomic.place account (not linked)')
                    : t('Your atomic.place account, paid with its credits'),
                trailing: _radio(!_own),
                onTap: _useIncluded,
              ),
              shared.SyncRow(
                key: const Key('ai-mode-own'),
                icon: Icons.key_outlined,
                title: t('Your own OpenRouter key'),
                subtitle: !_hasKey
                    ? t('Add an API key')
                    : _keyUsage == null
                        ? t('Key saved')
                        : '${t('Key saved')} · ${_keyUsage!.line}',
                trailing: _radio(_own),
                onTap: _useOwn,
              ),
              if (_hasKey)
                shared.SyncRow(
                  key: const Key('ai-key-row'),
                  icon: Icons.edit_outlined,
                  title: t('Change or remove the key'),
                  onTap: _editKey,
                ),
            ]),
            if (!_own)
              shared.SyncSection(title: t('Credits'), children: [
                shared.SyncRow(
                  key: const Key('ai-credits-row'),
                  icon: Icons.account_balance_wallet_outlined,
                  title: t('AI credits'),
                  subtitle: _creditsLine(),
                  trailing: _loading
                      ? const shared.SyncSpinner()
                      : IconButton(
                          tooltip: t('Refresh AI credits'),
                          icon: const Icon(Icons.refresh, size: 24),
                          constraints:
                              const BoxConstraints(minWidth: 48, minHeight: 48),
                          onPressed: _load),
                ),
                if (_portal != null && mayLinkToPurchases)
                  shared.SyncRow(
                    key: const Key('ai-buy-credits'),
                    icon: Icons.add_card_outlined,
                    title: t('Buy credits'),
                    onTap: () => launchUrl(
                        _portal!.replace(
                            path: '/dashboard', query: null, fragment: null),
                        mode: LaunchMode.externalApplication),
                  ),
                if (credits != null)
                  shared.SyncRow(
                    key: const Key('ai-usage-row'),
                    icon: Icons.bar_chart,
                    title: t('AI usage'),
                    subtitle: t('Credits, models and chats this month'),
                    onTap: () =>
                        Navigator.of(context).push(MaterialPageRoute<void>(
                      builder: (_) => AiUsageScreen(
                          loadCredits: widget.loadCredits,
                          loadUsage: widget.loadUsage),
                    )),
                  ),
              ]),
            if (canChoose)
              shared.SyncSection(title: t('Chat'), children: [
                shared.SyncRow(
                  key: const Key('ai-model-row'),
                  icon: Icons.tune,
                  title: t('AI model'),
                  subtitle: _chosenModel?.name,
                  onTap: _pickModel,
                ),
              ]),
            VoiceSettings(
              input: widget.speechInput,
              availability: widget.voiceAvailability ?? _voiceAvailability,
              ownKey: _own,
            ),
          ],
        ),
      ),
    );
  }
}
