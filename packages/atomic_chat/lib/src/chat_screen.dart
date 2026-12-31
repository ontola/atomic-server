import 'package:atomic_sync_ui/atomic_sync_ui.dart'
    show ErrorText, ClickCursor, AtomicSpinner;
import 'package:atomic_sync_ui/atomic_sync_ui.dart'
    show AppColors, AppColorsExt, Perf, Translate, shownError, tOf;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart' show Clipboard, ClipboardData;
import 'package:flutter/rendering.dart' show ScrollCacheExtent;
import 'dart:async';
import 'dart:convert';
import 'dart:io' show Platform;
import 'package:flutter/foundation.dart'
    show ValueListenable, kIsWeb, visibleForTesting;
import 'dart:math' as math;

import 'app_top_bar.dart';
import 'home_sections.dart' show HomeSection;
import 'package:shared_preferences/shared_preferences.dart';

import 'models.dart';
import 'app_shell.dart';
import 'assistant_api.dart';
import 'ai_tools.dart';
import 'web_tool_bridge.dart';
import 'attachments.dart';
import 'resource_row.dart';
import 'chat_parts.dart';
import 'chat_window.dart';
import 'scroll_to_bottom_button.dart';
import 'size_meter.dart';
import 'markdown_view.dart';
import 'chat_bubbles.dart';
import 'chat_text_styles.dart';
import 'tool_step.dart';
import 'toast.dart';
import 'native_views.dart';
import 'package:url_launcher/url_launcher.dart';
import 'package:atomic_agent_tools/web_tools.dart' show WebTools;
import 'ai_usage.dart';
import 'ai_sign_up_dialog.dart';
import 'hosted_ai.dart';
import 'hosted_voice.dart';
import 'voice.dart';
import 'list_and_field.dart';
import 'resource_chrome.dart';
import 'report_chat_dialog.dart';
import 'live/live_audio.dart';
import 'live/live_call.dart';
import 'live/live_call_bar.dart';
import 'live/live_prompt.dart';
import 'live/live_voice.dart';

/// A resource the person attached to a new chat as context.
typedef _Attached = ContextResource;

/// What the person points at in the host, such as a wall in a 3D view. It goes
/// with the next message: see [ChatScreen.pointer].
class ChatPointer {
  const ChatPointer(this.label, this.text, {this.focus = false});

  /// Short, for the chip over the message field.
  final String label;

  /// Markdown added under what the person writes, for the person and the AI to
  /// read. A resource is best a link, `[name](subject)`.
  final String text;

  /// The message field gets the cursor.
  final bool focus;
}

/// Most characters of one attached resource, and of all of them, sent to the AI.
const _maxItemChars = 4000;
const _maxContextChars = 12000;

/// Most recently opened resources offered in the picker.
const _maxRecent = 6;

/// Most pills in the new-chat context picker.
const _maxPills = 5;

/// A chat: the text of each message, newest at the bottom, and, when an AI is
/// available, a field to write to it. A chat without a [subject] is new: it is
/// created with the first message.
///
/// In [voiceMode] the chat is a live voice call ([LiveCall]). It goes on with
/// the screen off, if the host can do that; leaving the screen, or covering it
/// with another page, ends it. Where no call can be had (the AI offers none,
/// see [HostedAi.live], or the host has no audio for it) the chat says why, and
/// is typed.
class ChatScreen extends StatefulWidget {
  final AssistantApi api;
  final String? subject;

  /// The drive the chat is in, for the breadcrumbs.
  final String drive;
  final String title;

  /// Speech to text; the plugin one when null, created only when first used.
  final SpeechInput? speechInput;

  /// The account (Whisper) speech to text; made from the linked account's AI
  /// when null.
  final HostedSpeechInput? hostedSpeechInput;

  /// Whether the language sheet lists languages for the account engine.
  final bool accountLanguageHints;

  /// A spoken chat: a live call.
  final bool voiceMode;

  /// In [voiceMode]: the person chose a call just now, so it starts by itself
  /// once they have read what one costs. A chat that exists ([subject]) never
  /// calls by itself.
  final bool callAtOnce;

  /// The microphone and speaker of a live call; the phone's own when null.
  final LiveAudio? liveAudio;

  /// Gets photos and files to attach; [defaultAttachmentPicker] when null.
  final AttachmentPicker? attachmentPicker;

  /// Buttons of the host in the title bar, before the page's own, and rows of
  /// the host in the attach sheet, after the usual ones.
  final List<Widget> actions;
  final List<AttachAction> attachActions;

  /// How a step of the host's own [tools] reads in the chat; null for a step
  /// this package names itself (see [toolLabel]). Only for show: the chat
  /// stores, and the AI gets, the call as it was.
  final ToolLook? Function(ToolPart step)? toolLook;

  /// What the person points at now, null for nothing. Shown over the field,
  /// where it can be removed, and part of the next message that has a text.
  /// Both make it null.
  final ValueNotifier<ChatPointer?>? pointer;

  /// Opens a link of a message in the host. False leaves it to the chat.
  final bool Function(String url)? onLink;

  /// Files pushed into the composer from outside the attach sheet (for example
  /// desktop Cmd+V clipboard images or drag-and-drop). Each batch goes through
  /// the same validation and shrinking as the attach button.
  final Stream<List<PickedFile>>? incomingFiles;

  /// The tools the model may call; the assistant's own ([assistantTools],
  /// the shell) when null. Only an AI that reports tool calls gets
  /// them.
  final List<AiTool>? tools;

  /// The web app's AI tools and system prompt (see [WebToolBridge]); the
  /// device's [defaultToolBridge] when null and [tools] is not given.
  final WebToolBridge? toolBridge;

  /// The edits of the host's own [tools], shown in one bar with those of the web
  /// app's tools; each is undone where it was made. `RecordedChanges` of
  /// atomic_chat_store keeps them for tools that write through a `Store`.
  final ReviewableBridge? changes;

  /// The person does not have to decide on the model's edits: the bar offers
  /// only Undo, leaving the screen asks nothing, and the edits of an answer are
  /// kept once the next message is sent. False: they keep or undo each, and
  /// leaving with some undecided asks.
  final bool undoOnly;

  /// The bridge for a device without one given: a hidden web view of the
  /// embedded page on a phone or tablet, none elsewhere (tests, desktop).
  /// `drive` gives the subject of the drive the tools work on.
  static WebToolBridge? Function(
          AssistantApi api, Future<String> Function() drive) defaultToolBridge =
      (api, drive) => !kIsWeb && (Platform.isAndroid || Platform.isIOS)
          ? WebViewToolBridge(api: api, drive: drive)
          : null;

  /// Sent as the first message when this screen opens a new chat (a null
  /// [subject]), once, as if the person had typed it and pressed send. When
  /// the AI is not available it stays in the field instead.
  final String? initialPrompt;

  /// A resource attached to the chat as context from the start, like one
  /// picked with the attach button.
  final ContextResource? initialContext;

  const ChatScreen({
    super.key,
    required this.api,
    this.subject,
    this.initialPrompt,
    this.initialContext,
    this.drive = '',
    this.title = '',
    this.speechInput,
    this.hostedSpeechInput,
    this.accountLanguageHints = hostedLanguageHintSupported,
    this.voiceMode = false,
    this.callAtOnce = true,
    this.liveAudio,
    this.tools,
    this.toolBridge,
    this.changes,
    this.undoOnly = false,
    this.attachmentPicker,
    this.actions = const [],
    this.attachActions = const [],
    this.toolLook,
    this.pointer,
    this.onLink,
    this.incomingFiles,
  });

  /// Ends every answer being written and every live call, also of a screen
  /// that was left, and waits until what came so far is saved, [wait] at most:
  /// for a host that is about to sign in as somebody else.
  static Future<void> stopAnswers(
          {Duration wait = const Duration(seconds: 5)}) =>
      Future.wait([
        for (final chat in _ChatScreenState._alive.toList()) chat._end(),
      ]).timeout(wait, onTimeout: () => const []);

  @override
  State<ChatScreen> createState() => _ChatScreenState();
}

/// An answer being written, owned by no screen: it outlives the screen that
/// asked, and a screen opened on the chat meanwhile attaches to it.
class _LiveRun {
  /// The answer's parts so far.
  final parts = ValueNotifier<List<ChatPart>>(const []);

  /// Completes when the answer is written to the store (or given up).
  final _done = Completer<void>();
  Future<void> get done => _done.future;
}

/// The runs of the chats being answered, by chat subject.
final _liveRuns = <String, _LiveRun>{};

class _ChatScreenState extends State<ChatScreen> with WidgetsBindingObserver {
  /// The screens that are open, and those left while something of theirs is
  /// still being answered or saved.
  static final _alive = <_ChatScreenState>{};

  /// [ChatScreen.stopAnswers] is ending the answer: no other one, and no call,
  /// starts.
  bool _ending = false;

  Future<void> _end() async {
    _ending = true;
    _cancelHosted();
    _stopListening();
    // The microphone is off at once; its work ends with the answer.
    _call?.hangUp();
    _stopAnswer();
    // The run (or the call) saves them after its answer.
    if (_live == null && !(_call?.working ?? false)) _saveQueued();
    try {
      await _saved();
    } finally {
      _ending = false;
    }
  }

  /// Done when the call's work is, and all that was said here is in the chat.
  Future<void> _saved() async {
    await _call?.worked;
    await _live?.done;
    await _persistTail;
  }

  final _input = TextEditingController();
  final _focus = FocusNode();
  String? _chat;

  /// The window of the chat on screen: its newest messages, older ones read
  /// as the list scrolls up, and the ones written here added at the end
  /// (see [ChatWindow]). A chat can be very long; only this is held.
  late final ChatWindow<ChatEntry> _window = ChatWindow(
    readPage: (before, limit) =>
        widget.api.chatEntriesPage(_chat!, before: before, limit: limit),
    // Only this screen writes the chat while it is open: nothing is polled;
    // this reads the newest pages back after a far scroll up dropped them.
    readAfter: (after, limit) =>
        widget.api.chatEntriesAfter(_chat!, after, limit: limit),
    idOf: (m) => m.id,
    onOlderPage: (ms, n) => Perf.span('chat older page $n', ms),
  );
  late final _keeper = ChatScrollKeeper(_window,
      controller: ChatScrollController(correction: _holdCorrection));

  // Following an answer as it streams in (see [_settle]): the list follows
  // the growing answer at the bottom while the answer's top is in view;
  // once the answer fills the screen its top is held there, so it can be
  // read from its start. A person who scrolls takes over.
  final _listKey = GlobalKey();
  final _sentKey = GlobalKey();
  final _answerKey = GlobalKey();

  /// The answer's height, recorded by the answer's own layout.
  final _answerMeter = SizeMeter();

  /// The list's padding at the bottom (where the newest message sits) and at
  /// the top; answers are held [_holdLine] below the list's top.
  static const _listPadding = 8.0;
  static const _holdLine = 16.0;

  /// The question just sent and the answer to it (`partial` while it
  /// streams), or on opening the chat its newest answer.
  String? _sentId;
  String? _answerId;

  /// Following the answer at the bottom.
  bool _follow = false;

  /// The answer's top reached the top of the list: held there.
  bool _pinned = false;

  /// Height of the question just sent (measured after layout, it does not
  /// change while the answer streams). The answer is at least as tall as
  /// the list minus this, so the question sits at the top with the answer
  /// growing under it; that room is part of the answer's own layout, so a
  /// new section never moves the question.
  double _sentHeight = 0;
  double? _answerHeight;
  bool _settleQueued = false;

  /// The messages hidden from this screen (see [_hide]).
  final Set<String> _hidden = {};

  /// The window without what was hidden: what is shown, and what the model
  /// reads.
  List<ChatEntry> get _messages => [
        for (final m in _window.items)
          if (!_hidden.contains(m.id)) m,
      ];
  Object? get _loadError => _window.error;
  bool _noChatYet = false;
  bool get _loaded => _window.loaded || _noChatYet;

  /// The bridge made by [ChatScreen.defaultToolBridge], kept for the screen.
  WebToolBridge? _ownBridge;
  bool _bridgeMade = false;

  /// The web app's tools for this chat: the one given, else the device's own
  /// (made once). None when [ChatScreen.tools] is given.
  WebToolBridge? _toolBridge() {
    if (widget.toolBridge != null) return widget.toolBridge;
    if (widget.tools != null) return null;
    if (!_bridgeMade) {
      _bridgeMade = true;
      _ownBridge = ChatScreen.defaultToolBridge(widget.api, _drive);
    }
    return _ownBridge;
  }

  /// The drive the person is in, when the shell knows it, else their first.
  Future<String> _drive() async {
    final current =
        mounted ? ShellScope.maybeOf(context)?.drive.value ?? '' : '';
    if (current.isNotEmpty) return current;
    try {
      final drives = visibleDrives(await widget.api.drives());
      return drives.isEmpty ? '' : drives.first.subject;
    } catch (_) {
      return '';
    }
  }

  /// The AI of the linked account, once looked up; null when there is none.
  HostedAi? _ai;
  bool _aiLooked = false;

  /// The answer's parts as they stream in; null when none is coming.
  List<ChatPart>? _partial;

  /// Shows what arrived since the screen last showed the answer: at most
  /// about 30 times a second, not on every piece.
  Timer? _flush;
  bool _sending = false;
  String? _error;

  /// Why the last answer failed, in words; with Try again.
  String? _runError;

  /// The chat's name: the one it was opened with, or the one made for it.
  late String _title = widget.title;

  /// The name a chat made here got from its first words, until the AI has
  /// named it.
  String? _autoTitle;

  /// What the person attached, in the order they picked it; sent to the AI
  /// with every message of this screen, never stored in the chat.
  final List<_Attached> _attached = [];

  /// [ChatScreen.initialPrompt] was handed to [_send].
  bool _initialPromptSent = false;
  final Map<String, String> _attachedText = {};

  /// The device's own web tools, for when the web app's are not there.
  final _web = WebTools();

  /// Resources added with the attach button (not one of the pills): their
  /// chips show also on a chat that is still empty.
  final Set<String> _fromDrive = {};

  /// Photos and files to go with the next message.
  final List<FilePart> _files = [];

  /// Files delivered through [ChatScreen.incomingFiles] before [_ai] was ready.
  final List<PickedFile> _earlyFiles = [];
  StreamSubscription<List<PickedFile>>? _incomingFilesSub;

  /// What the picker offers, once read.
  List<DriveInfo>? _drives;
  List<(String drive, RecentResource)>? _recent;
  bool _pickerRead = false;

  SpeechInput? _inputInst;
  HostedSpeechInput? _hostedInst;
  bool _listening = false;

  /// The recording was ended and the account is transcribing it.
  bool _transcribing = false;

  /// The current listen is on the account engine, not the device's.
  bool _hostedActive = false;

  /// A one-line note about the engine, e.g. why the device's was used.
  String? _voiceNote;

  /// True from the tap until the recogniser is really listening; the
  /// permission prompt pauses the app and must not cancel that.
  bool _starting = false;
  double _level = 0;

  /// The last input levels, newest last, for the waveform.
  final List<double> _levels = [];

  /// Bumped whenever listening starts or is cancelled, so late results of an
  /// older session are ignored.
  int _listenSession = 0;

  /// The language tag shown on the mic while listening, e.g. `nl-NL`.
  String? _activeLocale;

  /// Text recognised in the current listen.
  bool _heard = false;

  /// Listening ended without any words: a gentle hint instead of silence.
  bool _noSpeechHint = false;

  /// "Stop and send" is waiting for the final transcript; blocks a second tap.
  bool _finalising = false;

  /// Completed by the recogniser's final result while finalising.
  Completer<void>? _finalWaiter;

  /// The account engine was stopped by "Stop and send": its text is sent as
  /// soon as the transcription arrives.
  bool _sendWhenTranscribed = false;

  /// How long "Stop and send" waits for the device recogniser's final result
  /// before sending the latest partial one. The recogniser needs a moment
  /// after the stop; sending earlier would cut off the last words.
  static const _finalWait = Duration(milliseconds: 2500);

  /// When the account engine was last found usable, so a tap on the mic does
  /// not wait for a network round trip (speech in that time would be lost).
  DateTime? _accountOkAt;
  static const _accountOkFor = Duration(minutes: 5);

  /// What a live call costs, once it is known that one can be had here.
  LiveVoiceStatus? _liveOffer;

  /// Why no live call can be had, once that is known.
  NoLive? _noLive;

  /// Being found out.
  bool _liveAsked = false;

  /// The live call that is on, or the last one.
  LiveCall? _call;
  late final LiveAudio _liveAudio = widget.liveAudio ?? NativeLiveAudio();
  bool get _calling => _call != null && _call!.end == null;

  /// An answer is being written, or a call that was hung up is still at work
  /// and can begin another: one at a time.
  bool get _busy => _sending || (_call?.working ?? false);

  /// In [dispose], where [mounted] is still true.
  bool _leaving = false;

  /// [ChatScreen.callAtOnce], until it was used: a look-up later on (after the
  /// AI settings, say) does not call again.
  late bool _callAtOnce =
      widget.voiceMode && widget.callAtOnce && widget.subject == null;

  /// SharedPreferences key: [_livePrice] of the call the person last started,
  /// having read what it costs and where their voice goes. A next one like it
  /// starts at once, also after one that was refused.
  static const _liveSeenKey = 'live_voice_seen';

  @override
  void initState() {
    super.initState();
    _alive.add(this);
    WidgetsBinding.instance.addObserver(this);
    _inputInst = widget.speechInput;
    _hostedInst = widget.hostedSpeechInput;
    _input.addListener(_inputChanged);
    _chat = widget.subject;
    widget.pointer?.addListener(_pointed);

    _subscribeIncomingFiles();
    _readMessages();
    final prompt = widget.initialPrompt?.trim() ?? '';
    final attached = widget.initialContext;
    if (_chat == null && attached != null) {
      _attached.add(attached);
      _fromDrive.add(attached.subject);
    }
    if (_chat == null && prompt.isNotEmpty) {
      _input.text = prompt;
      _lookUpAi().then((_) {
        if (!mounted || _initialPromptSent) return;
        _initialPromptSent = true;
        // Without an AI the prompt waits in the field for the person.
        if (_ai != null) _send();
      });
    } else {
      _lookUpAi();
    }
    if (_chat == null) _readPicker();
    // New on a new chat that is still empty: its field gets the cursor.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      final route = ModalRoute.of(context);
      if (route != null) {
        final shell = ShellScope.maybeOf(context);
        // AI voice, chosen again on a voice chat that is still empty: a call.
        shell?.onReselect(route, widget.voiceMode ? _chosenAgain : _focusInput);
        // The menu button brings the page back, not the call.
        if (widget.voiceMode && _chat == null) {
          shell?.reopenAs(
              route,
              ChatScreen(
                  api: widget.api,
                  title: widget.title,
                  voiceMode: true,
                  callAtOnce: false));
        }
      }
    });
  }

  /// The AI settings page; the AI is looked up again after it, as the mode
  /// or the key may have changed.
  Future<void> _openAiSettings() async {
    final chat = _chat;
    final t = tOf(context);
    String usage;
    try {
      final total = chat == null ? null : await widget.api.chatUsage(chat);
      usage = total == null ? t('Nothing used yet') : formatUsageTotal(total);
    } catch (e) {
      usage = t('Could not load the usage: {why}', {'why': shownError(t, e)});
    }
    if (!mounted) return;
    await widget.api.openAiSettings(context,
        chat: AiChatSettings(
          usage: usage,
          onReport: _messages.isEmpty
              ? null
              : () => showReportChatDialog(context,
                  api: widget.api, title: _title, messages: _messages),
        ));
    if (mounted) await _lookUpAi(quiet: true);
  }

  bool _hadText = false;

  void _inputChanged() {
    final has = _input.text.trim().isNotEmpty;
    if (has == _hadText && !_noSpeechHint) return;
    _hadText = has;
    // Typing clears the hint.
    if (mounted) setState(() => _noSpeechHint = false);
  }

  @override
  void didUpdateWidget(covariant ChatScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.incomingFiles != widget.incomingFiles) {
      _incomingFilesSub?.cancel();
      _incomingFilesSub = null;
      _subscribeIncomingFiles();
    }
  }

  void _subscribeIncomingFiles() {
    final stream = widget.incomingFiles;
    if (stream == null) return;
    _incomingFilesSub = stream.listen((files) {
      if (!mounted || files.isEmpty) return;
      if (_ai == null && !_aiLooked) {
        _earlyFiles.addAll(files);
        return;
      }
      unawaited(_addPickedFiles(files));
    });
  }

  @override
  void dispose() {
    widget.pointer?.removeListener(_pointed);

    _incomingFilesSub?.cancel();
    // Before the rest: what was said is saved and the microphone is let go.
    _leaving = true;
    _call?.removeListener(_callChanged);
    _call?.leave();
    // An answer on its way is NOT cancelled by leaving the screen: it runs to
    // its end, is saved, and a screen opened meanwhile shows it live (see
    // [_LiveRun]). Cancelling here lost the whole answer.
    if (_sending) {
      _ownBridgeOpenUntilDone = true;
    } else {
      _saveQueued();
      _flush?.cancel();
      _sub?.cancel();
      final own = _ownBridge;
      if (own is WebViewToolBridge) own.close();
    }
    unawaited(_saved().whenComplete(() => _alive.remove(this)));
    _pending.dispose();
    _window.removeListener(_windowChanged);
    _window.dispose();
    _keeper.dispose();
    _input.removeListener(_inputChanged);
    WidgetsBinding.instance.removeObserver(this);
    _signUpPoll?.cancel();
    _listenSession++;
    _inputInst?.stop();
    if (widget.hostedSpeechInput == null) {
      _hostedInst?.dispose();
    } else {
      _hostedInst?.cancel();
    }
    _focus.dispose();
    _input.dispose();
    super.dispose();
  }

  bool _ownBridgeOpenUntilDone = false;

  /// The model's edits, saved already, for the person to keep or undo (see
  /// [ReviewableBridge]). The page that can undo them lives only as long as
  /// this screen, so leaving with some in review asks first ([_confirmLeave]);
  /// the app going to the background changes nothing: the screen and the
  /// page stay, and the bar is still there when the app is back.
  final _pending = ValueNotifier<List<_HeldChange>>(const []);

  /// Who holds edits: the host for its own tools, and the web app's page.
  List<ReviewableBridge> get _reviewers {
    final changes = widget.changes;
    final bridge = widget.toolBridge ?? _ownBridge;
    return [
      if (changes != null) changes,
      if (bridge is ReviewableBridge && !identical(bridge, changes))
        bridge as ReviewableBridge,
    ];
  }

  /// Asks each of [reviewers] what it holds after [ask]; one that fails keeps
  /// what it had in the bar. False when one failed.
  Future<bool> _askReviewers(Iterable<ReviewableBridge> reviewers,
      Future<List<PendingChange>> Function(ReviewableBridge) ask) async {
    var ok = true;
    for (final reviewer in reviewers) {
      try {
        final held = await ask(reviewer);
        if (!mounted) continue;
        _pending.value = [
          for (final r in _reviewers)
            if (identical(r, reviewer))
              for (final change in held) (source: r, change: change)
            else
              ..._pending.value.where((h) => identical(h.source, r)),
        ];
      } catch (_) {
        ok = false;
      }
    }
    return ok;
  }

  Future<void> _refreshPending() =>
      _askReviewers(_reviewers, (r) => r.pendingChanges());

  /// Keeps ([keep]) or undoes [one] edit, or all of them.
  Future<void> _decide({required bool keep, _HeldChange? one}) async {
    final reviewers = one != null
        ? [one.source]
        : [
            for (final r in _reviewers)
              if (_pending.value.any((h) => identical(h.source, r))) r
          ];
    final subject = one?.change.subject;
    final left = <String>{};
    final ok = await _askReviewers(reviewers, (r) async {
      if (keep) return r.acceptChanges(subject);
      final held = await r.revertChanges(subject);
      if (r is PartialUndo) left.addAll(r.leftAlone.map((c) => c.title));
      return held;
    });
    // What a failed undo did take back is gone from the bar.
    if (!ok) await _refreshPending();
    if (!mounted || (ok && left.isEmpty)) return;
    ScaffoldMessenger.maybeOf(context)?.showSnackBar(SnackBar(
        content: Text(ok
            ? t('Changed since, so not undone: {names}',
                {'names': left.join(', ')})
            : keep
                ? t('Could not keep the changes. Try again.')
                : t('Could not undo the changes. Try again.'))));
  }

  /// With [ChatScreen.undoOnly]: a next message keeps the edits so far, also
  /// those of an earlier screen that the host still holds.
  Future<void> _keepForNext() async {
    if (!widget.undoOnly) return;
    await _askReviewers([
      for (final r in _reviewers)
        if (identical(r, widget.changes) ||
            _pending.value.any((h) => identical(h.source, r)))
          r
    ], (r) => r.acceptChanges());
  }

  /// Back with changes in review: their undo is lost with the page, so ask.
  Future<void> _confirmLeave() async {
    final choice = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text(_pendingTitle(t, _pending.value.length)),
        content: Text(t(
            'They are saved. Undo them now if you do not want them: that '
            'is no longer offered when you come back.')),
        actions: [
          TextButton(
              onPressed: () => Navigator.pop(context),
              child: Text(t('Stay'))),
          TextButton(
              onPressed: () => Navigator.pop(context, false),
              child: Text(t('Undo all'))),
          FilledButton(
              onPressed: () => Navigator.pop(context, true),
              child: Text(t('Keep all'))),
        ],
      ),
    );
    if (choice == null || !mounted) return;
    await _decide(keep: choice);
    if (mounted && _pending.value.isEmpty) Navigator.maybePop(context);
  }

  static String _pendingTitle(Translate t, int n) =>
      n == 1 ? t('1 change by AI') : t('{n} changes by AI', {'n': n});

  /// The list of changes, each with Keep and Undo.
  void _openReview() {
    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      builder: (sheet) => _ReviewSheet(
        pending: _pending,
        onDecide: (keep, one) => _decide(keep: keep, one: one),
        onOpen: (subject) {
          Navigator.pop(sheet);
          _openLink(subject);
        },
      ),
    );
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      // Back from the mail app: the account may exist now.
      if (_signUpSent && _noAi) _lookUpAi(quiet: true);
      return;
    }
    if (_starting) return;
    _stopListening();
  }

  HostedSpeechInput get _hosted =>
      _hostedInst ??= HostedSpeechInput.forAccount(_ai);

  /// Throws away an account recording or transcription under way.
  void _cancelHosted() {
    if (!_hostedActive || !(_listening || _transcribing)) return;
    _listenSession++;
    _sendWhenTranscribed = false;
    _listening = false;
    _starting = false;
    _transcribing = false;
    _level = 0;
    _hosted.cancel();
    if (mounted) setState(() {});
  }

  /// Ends listening; what was heard so far stays in the field.
  void _stopListening({bool stopInput = true}) {
    if (!_listening) return;
    if (_hostedActive) {
      // Still waiting for the microphone: nothing to transcribe.
      if (_starting) return _cancelHosted();
      // The recording is sent for transcription; its text arrives later.
      final session = _listenSession;
      _listening = false;
      _level = 0;
      _transcribing = true;
      final hosted = _hosted;
      hosted.stop().whenComplete(() {
        if (mounted && session == _listenSession && _transcribing) {
          setState(() => _transcribing = false);
        }
      });
      if (mounted) setState(() {});
      return;
    }
    _listenSession++;
    _listening = false;
    _starting = false;
    _level = 0;
    if (!_heard) _noSpeechHint = true;
    if (stopInput) _inputInst?.stop();
    if (mounted) setState(() {});
  }

  Future<SharedPreferences?> _prefs() async {
    try {
      return await SharedPreferences.getInstance();
    } catch (_) {
      return null;
    }
  }

  /// Which engine to use now: the chosen one, else the account's when it can
  /// be used. [note] says why the device's was used instead of the chosen one.
  Future<({String engine, String? note})> _resolveEngine(
      SharedPreferences? prefs) async {
    final chosen = prefs?.getString(voiceEngineKey);
    if (chosen == voiceEngineDevice) {
      return (engine: voiceEngineDevice, note: null);
    }
    HostedAvailability avail;
    final okAt = _accountOkAt;
    if (okAt != null && DateTime.now().difference(okAt) < _accountOkFor) {
      return (engine: voiceEngineAccount, note: null);
    }
    try {
      avail = await _hosted.availability();
    } catch (_) {
      avail =
          const HostedAvailability.unavailable('Could not reach your account.');
    }
    if (avail.ok) {
      _accountOkAt = DateTime.now();
      return (engine: voiceEngineAccount, note: null);
    }
    _accountOkAt = null;
    if (chosen == null) return (engine: voiceEngineDevice, note: null);
    return (
      engine: voiceEngineDevice,
      note: '${shownError(t, avail.reason ?? 'The account is not available.')} '
          '${t('Using this device instead.')}',
    );
  }

  /// Send button and Enter: while the mic is on, a recording is being
  /// transcribed or the recogniser is finalising, the words still to come are
  /// waited for and sent together with the composer text, once.
  Future<void> _submit() {
    if (_listening || _transcribing || _finalising) return _stopAndSend();
    return _send();
  }

  /// Stops the device recogniser and waits for its final result (at most
  /// [_finalWait]; the latest partial one stands in). False when the listen
  /// was replaced or ended meanwhile, which also handled what was heard.
  Future<bool> _finaliseDevice() async {
    final session = _listenSession;
    final waiter = _finalWaiter = Completer<void>();
    setState(() => _finalising = true);
    _inputInst?.stop();
    await waiter.future.timeout(_finalWait, onTimeout: () {});
    _finalWaiter = null;
    if (!mounted) return false;
    setState(() => _finalising = false);
    if (session != _listenSession) return false;
    _stopListening(stopInput: false);
    return true;
  }

  /// Stops dictation and sends what was recognised, as if the normal send
  /// button was pressed, but only once the final transcript is in: the
  /// account's after its transcription, the device's after the recogniser's
  /// final result. The words are appended to the composer text first.
  Future<void> _stopAndSend() async {
    if (_finalising) return;
    if (_transcribing) {
      // Already stopped: the text is sent when the transcription arrives.
      _sendWhenTranscribed = true;
      return;
    }
    if (!_listening) return;
    if (_hostedActive) {
      // Nothing recorded yet: nothing to send.
      if (_starting) return _cancelHosted();
      // The account transcribes after the stop; the final result sends.
      _sendWhenTranscribed = true;
      _stopListening();
      return;
    }
    if (!await _finaliseDevice()) return;
    if (_input.text.trim().isEmpty && _files.isEmpty) {
      setState(() => _noSpeechHint = true);
      return;
    }
    _send();
  }

  Future<void> _toggleListening() async {
    // A send queued behind the transcription stays queued.
    if (!_transcribing) _sendWhenTranscribed = false;
    if (_listening) {
      _stopListening();
      return;
    }
    if (_transcribing || _finalising) return;
    // Typed text stays; what is heard is appended after it.
    String baseOf(String typed) =>
        typed.isEmpty || typed.endsWith(' ') || typed.endsWith('\n')
            ? typed
            : '$typed ';
    final session = ++_listenSession;
    _hostedActive = false;
    setState(() {
      _noSpeechHint = false;
      _voiceNote = null;
      _heard = false;
      _listening = true;
      _starting = true;
      _level = 0;
      _levels.clear();
      _error = null;
    });
    final prefs = await _prefs();
    final choice = await _resolveEngine(prefs);
    final hosted = choice.engine == voiceEngineAccount;
    if (!mounted || session != _listenSession) return;
    _hostedActive = hosted;
    final SpeechInput input =
        hosted ? _hosted : (_inputInst ??= PluginSpeechInput());
    String? localeId;
    if (hosted) {
      if (widget.accountLanguageHints || (_ai?.ownKey ?? false)) {
        localeId = prefs?.getString(voiceLanguageKey);
      }
    } else {
      localeId = prefs?.getString(voiceLocaleKey);
      localeId ??= await input.systemLocale();
      if (!mounted || session != _listenSession) return;
    }
    final base = baseOf(_input.text);
    setState(() {
      _voiceNote = choice.note;
      _activeLocale = hosted ? 'whisper' : localeId?.replaceAll('_', '-');
    });
    if (hosted) {
      _hosted.onTranscribing = (on) {
        if (!mounted || session != _listenSession) return;
        setState(() {
          _listening = false;
          _starting = false;
          _level = 0;
          _transcribing = on;
        });
      };
    }
    final ok = await input.start(
      localeId: localeId,
      onText: (text, isFinal) {
        if (!mounted || session != _listenSession) return;
        if (text.isNotEmpty) _heard = true;
        // Account text arrives once, at the end: after whatever was typed
        // meanwhile.
        final at = hosted ? baseOf(_input.text) : base;
        _input.value = TextEditingValue(
          text: '$at$text',
          selection: TextSelection.collapsed(offset: at.length + text.length),
        );
        if (isFinal) {
          setState(() {
            _listening = false;
            _transcribing = false;
            _level = 0;
            _noSpeechHint = !_heard;
          });
          final waiter = _finalWaiter;
          if (waiter != null && !waiter.isCompleted) waiter.complete();
          if (_sendWhenTranscribed) {
            _sendWhenTranscribed = false;
            if (_input.text.trim().isNotEmpty) _send();
          }
        } else if (_noSpeechHint) {
          setState(() => _noSpeechHint = false);
        }
      },
      onError: (e) {
        if (!mounted || session != _listenSession) return;
        _sendWhenTranscribed = false;
        final waiter = _finalWaiter;
        if (waiter != null && !waiter.isCompleted) waiter.complete();
        // The account engine gives plain messages, the device codes.
        final message = hosted ? e : voiceErrorMessage(e);
        setState(() {
          _listening = false;
          _transcribing = false;
          _level = 0;
          // Hearing nothing is a normal end, not a failure.
          if (message != null) {
            _error = message;
          } else if (!_heard) {
            _noSpeechHint = true;
          }
        });
      },
      onLevel: (level) {
        if (!mounted || session != _listenSession || !_listening) return;
        setState(() {
          _level = level.clamp(0.0, 1.0);
          _levels.add(_level);
          if (_levels.length > 24) _levels.removeAt(0);
        });
      },
    );
    if (session == _listenSession) _starting = false;
    if (!mounted || session != _listenSession) {
      if (ok && hosted) _hosted.cancel();
      return;
    }
    if (ok) {
      // Now it is recording: the mic and waveform say so.
      setState(() {});
    } else {
      setState(() {
        _listening = false;
        _level = 0;
        _error = 'Voice input is not available. Allow the microphone in '
            'system settings.';
      });
    }
  }

  /// Voice mode: finds out whether a live call can be had here; the chat says
  /// why where it cannot. With [call] one starts at once, if the person has
  /// read what it costs; the microphone stays off until then.
  Future<void> _openVoice({bool call = false}) async {
    if (_liveAsked) return;
    if (_liveOffer == null) {
      await _askLive();
    } else if (!call) {
      return;
    }
    final seen = call ? (await _prefs())?.getString(_liveSeenKey) : null;
    if (mounted && _liveOffer != null && seen == _livePrice) {
      await _startCall();
    }
  }

  /// The page opened, or the AI was found or enabled only now.
  Future<void> _voiceReady() {
    final call = _callAtOnce;
    _callAtOnce = false;
    return _openVoice(call: call);
  }

  void _chosenAgain() {
    _callAtOnce = true;
    if (_ai case final ai? when ai.available && ai.consent) _voiceReady();
  }

  Future<void> _askLive() async {
    setState(() => _liveAsked = true);
    LiveVoiceStatus? offer;
    NoLive? why;
    try {
      final live = _ai?.live;
      if (live == null || !await _liveAudio.available()) {
        why = NoLive.device;
      } else {
        offer = await live.status().timeout(const Duration(seconds: 8));
        if (offer?.enabled != true) why = NoLive.account;
      }
    } catch (_) {
      why = NoLive.unreachable;
    }
    if (!mounted) return;
    setState(() {
      _liveAsked = false;
      _noLive = why;
      _liveOffer = why == null ? offer : null;
    });
  }

  /// What a call costs and where the voice goes, as [_liveSeenKey] keeps it.
  String get _livePrice => _ai?.live?.ownKey ?? false
      ? 'own'
      : '${_liveOffer?.creditsPerMinute}'
          '${_liveOffer?.direct ?? false ? ' openai' : ''}';

  Future<void> _startCall() async {
    final live = _ai?.live;
    if (live == null ||
        _ending ||
        _ai?.consent != true ||
        _calling ||
        _busy ||
        _queued.isNotEmpty) {
      return;
    }
    if (ShellScope.maybeOf(context)?.call?.active ?? false) {
      setState(() => _error = tOf(context)(
          'Leave the meeting call first, then start a voice call.'));
      return;
    }
    final last = _call;
    last?.removeListener(_callChanged);
    _cancelHosted();
    _stopListening();
    // The first question should not wait for the web app's tools.
    final bridge = _ai!.supportsTools ? _toolBridge() : null;
    if (bridge != null) _ai!.warmWeb(bridge);
    final call = LiveCall(
      voice: live,
      audio: _liveAudio,
      history: () => _messages,
      save: _saveSpoken,
      answer: _answerSpoken,
      notice: liveNotice(tOf(context)),
      language:
          WidgetsBinding.instance.platformDispatcher.locale.toLanguageTag(),
    )..addListener(_callChanged);
    setState(() {
      _call = call;
      _error = null;
      _runError = null;
      _voiceNote = null;
    });
    final price = _livePrice;
    unawaited(_prefs().then((p) => p?.setString(_liveSeenKey, price)));
    // The account takes one call at a time.
    await last?.closed;
    if (!mounted || call.end != null) return;
    await call.start();
  }

  void _callChanged() {
    final call = _call;
    if (!mounted || call == null) return;
    setState(() {
      if (call.end == LiveEnd.notAllowed) {
        _noLive = NoLive.account;
        _liveOffer = null;
      }
    });
    if (call.end != null) {
      _nameSpoken();
      // Typed after hanging up, while the call's work went on.
      if (!call.working) unawaited(_sendQueued());
    }
  }

  /// A message made of what was said in a live call.
  void _saveSpoken(ChatEntry entry) {
    if (_chat == null) _autoTitle ??= _shortName(entry.text);
    _persist('message', () async {
      await widget.api
          .addEntry(await _chatFor(entry.text), entry.role, entry.parts);
    });
    if (mounted && !_leaving) {
      _window.add(entry);
      _noLongerNew();
    }
  }

  /// The chat to write in: made, named after [text], with its first message.
  Future<String> _chatFor(String text) async {
    final made = _chat;
    if (made != null) return made;
    final chat = _chat = await widget.api.newChat(_shortName(text));
    _noLongerNew();
    final live = _live;
    if (live != null) _liveRuns[chat] ??= live;
    return chat;
  }

  static String _shortName(String text) =>
      text.length > 40 ? '${text.substring(0, 40)}…' : text;

  /// Names a chat that began with a call after what was said in it.
  void _nameSpoken() {
    final ai = _ai;
    if (ai == null || _autoTitle == null || _sending || _ending) return;
    String first(String role) =>
        _messages
            .where((m) => m.role == role && m.text.isNotEmpty)
            .firstOrNull
            ?.text ??
        '';
    final asked = first('user'), said = first('assistant');
    if (asked.isEmpty || said.isEmpty) return;
    unawaited(_nameChat(ai, asked, said));
  }

  /// The answer to what was asked aloud: the same as to a typed message.
  Future<LiveAnswer> _answerSpoken(List<ChatEntry> history,
          VoidCallback beforeSave, void Function(String step) onStep) =>
      _answer(history.lastWhere((m) => m.role == 'user'), history,
          saveQuestion: false, beforeSave: beforeSave, onStep: onStep);

  /// Long-press on the mic: the AI settings, where the voice engine and its
  /// language are.
  Future<void> _openVoiceSettings() async {
    _stopListening();
    await _openAiSettings();
    if (mounted) setState(() => _noSpeechHint = false);
  }

  /// Since the screen was made, for the `chat data` / `chat painted` marks.
  final Stopwatch _opened = Stopwatch()..start();

  void _windowChanged() {
    if (mounted) setState(() {});
  }

  Future<void> _readMessages() async {
    _window.addListener(_windowChanged);
    final chat = _chat;
    if (chat == null) {
      setState(() => _noChatYet = true);
      return;
    }
    await _window.open();
    if (!mounted || _window.error != null) return;
    final live = _liveRuns[chat];
    if (live != null && !_sending) _followRun(live);
    final messages = _window.items;
    // Back in a chat whose newest answer is longer than the screen: open at
    // its start, not at its end.
    if (messages.isNotEmpty && messages.last.role == 'assistant') {
      setState(() => _answerId = messages.last.id);
      WidgetsBinding.instance.addPostFrameCallback((_) => _showAnswerStart());
    }
    Perf.span('chat data ${messages.length}', _opened.elapsedMilliseconds);
    WidgetsBinding.instance.addPostFrameCallback((_) => Perf.span(
        'chat painted ${messages.length}', _opened.elapsedMilliseconds));
    if (messages.isEmpty) _readPicker();
  }

  /// Shows an answer that is still being written by an earlier screen of this
  /// chat; when it is saved the chat is read again.
  void _followRun(_LiveRun live) {
    void show() {
      if (mounted) setState(() => _partial = List.of(live.parts.value));
    }

    setState(() {
      _sending = true;
      _partial = List.of(live.parts.value);
      _answerId = 'partial';
      _follow = true;
    });
    live.parts.addListener(show);
    live.done.whenComplete(() async {
      live.parts.removeListener(show);
      if (!mounted) return;
      await _window.open();
      if (!mounted) return;
      setState(() {
        _sending = false;
        _partial = null;
        final all = _window.items;
        if (all.isNotEmpty && all.last.role == 'assistant') {
          _answerId = all.last.id;
        }
      });
      unawaited(_sendQueued());
    });
  }

  /// The run this screen started.
  _LiveRun? _live;

  /// The list's box and the top line answers are held at (below the
  /// list's padding), in global coordinates.
  (RenderBox, double)? _listBox() {
    final list = _listKey.currentContext?.findRenderObject();
    if (list is! RenderBox || !list.hasSize || !list.attached) return null;
    return (list, list.localToGlobal(Offset.zero).dy + _holdLine);
  }

  RenderBox? _boxOf(GlobalKey key) {
    final box = key.currentContext?.findRenderObject();
    return box is RenderBox && box.hasSize && box.attached ? box : null;
  }

  /// Scroll so the answer's top is at the top of the list, when it is
  /// above it (an answer taller than the screen).
  void _showAnswerStart() {
    final list = _listBox();
    final answer = _boxOf(_answerKey);
    if (list == null || answer == null || !_keeper.controller.hasClients) {
      return;
    }
    final top = answer.localToGlobal(Offset.zero).dy;
    if (top < list.$2 - 0.5) {
      final pos = _keeper.controller.position;
      pos.jumpTo(math.min(pos.maxScrollExtent, pos.pixels + list.$2 - top));
    }
  }

  void _queueSettle() {
    if (_settleQueued) return;
    _settleQueued = true;
    WidgetsBinding.instance.addPostFrameCallback((_) => _settle());
  }

  /// After each frame while an answer streams in: make room below it so the
  /// question sits at the top (the sent height is measured here, it needs a
  /// rebuild).
  void _settle() {
    _settleQueued = false;
    if (!mounted) return;
    final sent = _boxOf(_sentKey);
    if (sent != null && (sent.size.height - _sentHeight).abs() > 0.5) {
      setState(() => _sentHeight = sent.size.height);
    }
  }

  /// Asked by the list while it lays out (see
  /// [ChatScrollController.correction]), so a correction is never a frame
  /// late: follow the answer at the bottom while its top is in view; then
  /// hold its top at the top of the list. When the person scrolled away (or
  /// the top is held), what is on screen stays put as the answer grows (in an
  /// upside-down list a growing last message pushes everything up). Returns
  /// how far the offset must move; the list lays out again at once.
  double _holdCorrection(double pixels, double min, double max) {
    // Nothing but the scroll metrics and the answer's own recorded height
    // is read: other boxes may not be asked for their size or transform
    // while the list lays out. The list is upside down and the answer is
    // its newest row, so it spans [_listPadding, _listPadding + h] from the
    // bottom of the content, and its top is that far above the bottom of the
    // list, less the offset.
    final h = _answerMeter.height;
    if (!_sending || h == null || !_keeper.controller.hasClients) return 0;
    final position = _keeper.controller.position;
    if (!position.hasViewportDimension) return 0;
    final grew = _answerHeight == null ? 0.0 : h - _answerHeight!;
    _answerHeight = h;
    double want = 0;
    if (_follow && !_pinned) {
      final top = position.viewportDimension - _listPadding - h + pixels;
      if (top < _holdLine - 0.5) {
        _pinned = true;
        want = _holdLine - top;
      }
    } else if (grew.abs() > 0.01 && pixels > 0.5) {
      want = grew;
    }
    if (want == 0) return 0;
    return math.min(max, math.max(min, pixels + want)) - pixels;
  }

  /// A drag by the person ends following the answer.
  bool _onScrollStart(ScrollStartNotification n) {
    if (n.dragDetails != null) _follow = false;
    return false;
  }

  /// A new chat is for writing: the field gets the cursor as soon as it can.
  void _pointed() {
    if (!mounted) return;
    setState(() {});
    if (widget.pointer?.value?.focus == true) _focus.requestFocus();
  }

  void _focusInput() {
    if (widget.subject != null) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && _ai != null && _ai!.available && _ai!.consent) {
        _focus.requestFocus();
      }
    });
  }

  /// The drives and the recently opened resources of all of them, newest
  /// first, for the picker.
  Future<void> _readPicker() async {
    if (_pickerRead) return;
    _pickerRead = true;
    List<DriveInfo> drives;
    try {
      drives = await widget.api.drives();
    } catch (_) {
      drives = const [];
    }
    final lists = await Future.wait([
      for (final d in drives)
        widget.api.recentResources(d.subject).then(
              (list) => [for (final r in list) (d.subject, r)],
              onError: (Object _) => <(String, RecentResource)>[],
            ),
    ]);
    final recent = [for (final l in lists) ...l]
      ..sort((a, b) => b.$2.openedAt.compareTo(a.$2.openedAt));
    if (mounted) {
      setState(() {
        _drives = drives;
        _recent = recent.take(_maxRecent).toList();
      });
    }
  }

  void _toggle(_Attached item) {
    setState(() {
      final at = _attached.indexWhere((a) => a.subject == item.subject);
      if (at >= 0) {
        _attached.removeAt(at);
      } else {
        _attached.add(item);
      }
    });
  }

  /// The text of what was attached, to go ahead of the history; null when
  /// nothing was.
  Future<String?> _contextText() async {
    if (_attached.isEmpty) return null;
    final parts = <String>[];
    for (final a in List.of(_attached)) {
      var text = _attachedText[a.subject];
      if (text == null) {
        try {
          text =
              await widget.api.resourceText(a.subject, maxChars: _maxItemChars);
        } catch (_) {
          continue;
        }
        _attachedText[a.subject] = text;
      }
      if (text.length > _maxItemChars) text = text.substring(0, _maxItemChars);
      final kind = classLabel(a.className);
      parts.add('${a.title}${kind.isEmpty ? '' : ' ($kind)'}\n$text');
    }
    if (parts.isEmpty) return null;
    final all = 'The user attached these resources as context:\n\n'
        '${parts.join('\n\n')}';
    return all.length > _maxContextChars
        ? all.substring(0, _maxContextChars)
        : all;
  }

  /// Looks the AI up. [quiet] (the retry while waiting for the account) says
  /// nothing when there is still none or the look-up fails.
  Future<void> _lookUpAi({bool quiet = false}) async {
    try {
      final ai = await widget.api.hostedAi();
      if (quiet && ai == null) return;
      if (mounted) {
        setState(() {
          _ai = ai;
          _aiLooked = true;
        });
        if (ai != null) _signedUp();
        if (ai != null && _earlyFiles.isNotEmpty) {
          final queued = List<PickedFile>.of(_earlyFiles);
          _earlyFiles.clear();
          unawaited(_addPickedFiles(queued));
        }
        // Warm at open: boot the hidden page and read its tools and prompt
        // now, so the first answer does not wait for them.
        if (ai != null && ai.supportsTools) {
          final bridge = _toolBridge();
          if (bridge != null) ai.warmWeb(bridge);
        }
        if (widget.voiceMode) {
          if (ai != null && ai.available && ai.consent) _voiceReady();
        } else {
          _focusInput();
        }
      }
    } catch (e) {
      if (mounted && !quiet) {
        setState(() {
          _aiLooked = true;
          _error = HostedAi.errorMessage(e);
        });
      }
    }
  }

  Future<void> _enableAi() async {
    try {
      await _ai!.enable();
      if (mounted) {
        setState(() => _error = null);
        widget.voiceMode ? _voiceReady() : _focusInput();
      }
    } catch (e) {
      if (mounted) setState(() => _error = HostedAi.errorMessage(e));
    }
  }

  /// Local writes run one after another (the user message before the answer)
  /// but never hold up the model request or the screen.
  Future<void> _persistTail = Future.value();
  int _localId = 0;

  ToastController? _toasts;

  /// For texts that may come after the screen has gone, as [_toasts].
  late Translate t;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _toasts = ToastScope.maybeOf(context);
    t = tOf(context);
    // Another page covers this one whole (a dialog or sheet does not): the
    // microphone may not stay on where nothing shows it.
    if (!TickerMode.valuesOf(context).enabled) _call?.hangUp();
  }

  /// Backoff between the tries of a failing write.
  @visibleForTesting
  static List<Duration> saveBackoff = const [
    Duration(milliseconds: 500),
    Duration(seconds: 2),
    Duration(seconds: 6),
  ];

  /// Runs a write, again after a pause when it fails: a write that fails
  /// quietly lost the answer. The person is told, with a retry.
  void _persist(String label, Future<void> Function() job) {
    _persistTail = _persistTail.then((_) async {
      final sw = Stopwatch()..start();
      Object? failure;
      for (var attempt = 0; attempt <= saveBackoff.length; attempt++) {
        try {
          await job();
          failure = null;
          break;
        } catch (e) {
          failure = e;
          debugPrint('[chat] persist $label failed (try ${attempt + 1}): $e');
          if (attempt == 0) {
            _toasts?.show('chat-save', t("Couldn't save the answer, retrying"),
                severity: ToastSeverity.error);
          }
          if (attempt < saveBackoff.length) {
            await Future<void>.delayed(saveBackoff[attempt]);
          }
        }
      }
      final toasts = _toasts;
      if (failure == null) {
        toasts?.resolve('chat-save');
      } else {
        final error = failure;
        toasts?.dismiss('chat-save');
        toasts?.show(
            'chat-save',
            switch (label) {
              'user message' => t("Couldn't save the user message"),
              'assistant message' => t("Couldn't save the assistant message"),
              _ => t("Couldn't save the message"),
            },
            severity: ToastSeverity.error,
            actionLabel: t('Retry'),
            duration: const Duration(seconds: 15),
            onAction: () => _persist(label, job));
        if (mounted) setState(() => _error = '$error');
      }
      debugPrint('[chat] persist $label took ${sw.elapsedMilliseconds}ms');
    });
  }

  /// Names the chat after its first exchange with the AI (the web app's
  /// chat does the same); the first words stay when it gives no title.
  Future<void> _nameChat(HostedAi ai, String question, String answer) async {
    _autoTitle = null;
    try {
      // The chat exists once its first message is saved.
      await _persistTail;
      final title = await ai.title(question, answer, chat: _chat);
      if (title == null) return;
      await _rename(title);
    } catch (e) {
      debugPrint('[chat] naming the chat failed: $e');
    }
  }

  /// Gives the chat a new name.
  Future<void> _rename(String title) async {
    final chat = _chat;
    if (chat == null) return;
    await widget.api.renameResource(chat, title);
    if (mounted) setState(() => _title = title);
  }

  /// The title was tapped: ask for a new name.
  Future<void> _askRename() async {
    var typed = _title;
    final title = await showDialog<String>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text(t('Rename chat')),
        content: TextFormField(
          key: const Key('rename-field'),
          initialValue: _title,
          autofocus: true,
          textInputAction: TextInputAction.done,
          onChanged: (v) => typed = v,
          onFieldSubmitted: (v) => Navigator.pop(context, v),
        ),
        actions: [
          TextButton(
              onPressed: () => Navigator.pop(context),
              child: Text(t('Cancel'))),
          TextButton(
              onPressed: () => Navigator.pop(context, typed),
              child: Text(t('Save'))),
        ],
      ),
    );
    final name = title?.trim() ?? '';
    if (name.isEmpty || name == _title || !mounted) return;
    _autoTitle = null;
    try {
      await _rename(name);
    } catch (e) {
      _toasts?.show('chat-rename', t("Couldn't rename the chat"),
          severity: ToastSeverity.error);
    }
  }

  /// Ask the question before the failed answer again. A failed answer that
  /// holds something is carried on from, not thrown away: tools it ran
  /// would run a second time (the web app's "Try again").
  void _retry() {
    final asked = _messages;
    if (_busy || _calling || _ai?.consent != true) return;
    final at = asked.lastIndexWhere((m) => m.role == 'user');
    if (at < 0) return;
    _answer(asked[at], asked, saveQuestion: false);
  }

  /// Drops the last answer and writes another to the question before it.
  void _regenerate() {
    final asked = _messages;
    if (_busy || _calling || _ai?.consent != true || asked.isEmpty) return;
    final reply = asked.last;
    if (reply.role != 'assistant') return;
    final before = asked.sublist(0, asked.length - 1);
    if (before.isEmpty || before.last.role != 'user') return;
    setState(() => _hidden.add(reply.id));
    _answer(before.last, before, saveQuestion: false);
  }

  /// Takes a message off this screen. The chat log is append-only (the app
  /// can add entries, not remove them), so the message stays in the chat and
  /// is back when the chat is opened again.
  void _hide(ChatEntry m) => setState(() => _hidden.add(m.id));

  /// The actions of a message, in a sheet.
  Future<void> _messageMenu(ChatEntry m) async {
    final c = context.appColors;
    final last = _messages.isNotEmpty && _messages.last.id == m.id;
    final text = m.text;
    Widget tile(String key, IconData icon, String title,
            {String? subtitle, required VoidCallback onTap}) =>
        ListTile(
          key: Key(key),
          leading: Icon(icon, color: c.main),
          title: Text(title),
          subtitle: subtitle == null ? null : Text(subtitle),
          onTap: () {
            Navigator.pop(context);
            onTap();
          },
        );
    await showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      builder: (context) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            if (text.isNotEmpty)
              tile('message-copy', Icons.copy_rounded, t('Copy message'),
                  onTap: () async {
                await Clipboard.setData(ClipboardData(text: text));
                _toasts?.show('chat-copied', t('Copied'));
              }),
            if (last && m.role == 'assistant')
              tile('message-regenerate', Icons.refresh,
                  t('Regenerate response'),
                  onTap: _regenerate),
            tile('message-hide', Icons.visibility_off_outlined,
                t('Hide message'),
                subtitle: t('Only on this screen; the chat keeps it'),
                onTap: () => _hide(m)),
            const SizedBox(height: 8),
          ],
        ),
      ),
    );
  }

  StreamSubscription<AiEvent>? _sub;
  Completer<void>? _streamDone;

  /// Stop writing the reply: the request is cancelled and what came so far
  /// stays as the answer (nothing is kept when it is empty).
  void _stopAnswer() {
    _sub?.cancel();
    _sub = null;
    final done = _streamDone;
    if (done != null && !done.isCompleted) done.complete();
  }

  Future<void> _send() async {
    final text = _input.text.trim();
    final ai = _ai;
    if ((text.isEmpty && _files.isEmpty) ||
        ai == null ||
        _calling ||
        // A prompt handed to the chat waits in the field until they agree.
        !ai.consent ||
        _transcribing) {
      return;
    }
    // A recording for the account is dropped, not sent along.
    _cancelHosted();
    _stopListening();
    _input.clear();
    final userParts = <ChatPart>[
      if (text.isNotEmpty) TextPart(text),
      if (widget.pointer?.value case final at? when text.isNotEmpty)
        TextPart(at.text),
      ..._files,
    ];
    if (text.isNotEmpty) widget.pointer?.value = null;
    _files.clear();
    if (_busy) {
      setState(() => _queued.addAll(userParts));
      return;
    }
    await _ask(userParts);
  }

  /// Written while an answer was on its way. The AI gets it after the round of
  /// tool calls it is in, or else after its answer.
  final _queued = <ChatPart>[];

  /// Told to the AI with a message that came in the middle of its work.
  static const _steered = 'The last message of the person came while you were '
      'still working on the one before it. Take it into account, and then '
      'finish what you were doing, unless it says otherwise.';

  /// Sends what is [_queued]. [steered]: the AI was not done yet.
  Future<void> _sendQueued({bool steered = false}) async {
    // Another answer began meanwhile: it goes after that one.
    if (_queued.isEmpty || (mounted && _busy)) return;
    // The person left, or signs in as somebody else.
    if (!mounted || _ending) return _saveQueued();
    final parts = List.of(_queued);
    _queued.clear();
    await _ask(parts, steered: steered);
  }

  /// Keeps what is [_queued] in the chat, without an answer.
  void _saveQueued() {
    if (_queued.isEmpty) return;
    final parts = List.of(_queued);
    _queued.clear();
    _persist('user message', () async {
      final chat = _chat;
      if (chat != null) await widget.api.addEntry(chat, 'user', parts);
    });
  }

  /// Puts what is [_queued] back in the field.
  void _unqueue() {
    if (_queued.isEmpty) return;
    final text = [ChatEntry.textOf(_queued), _input.text.trim()]
        .where((t) => t.isNotEmpty)
        .join('\n\n');
    setState(() {
      _files.insertAll(0, _queued.whereType<FilePart>());
      _queued.clear();
      _input.value = TextEditingValue(
          text: text, selection: TextSelection.collapsed(offset: text.length));
    });
  }

  Future<void> _ask(List<ChatPart> userParts, {bool steered = false}) async {
    final userMessage = ChatEntry(
      id: 'local-${_localId++}',
      role: 'user',
      createdAt: DateTime.now().millisecondsSinceEpoch,
      parts: userParts,
      context: List.of(_attached),
    );
    _window.add(userMessage);
    // What the model reads: the window (the newest messages at least); the
    // AI cuts a long one to its latest part.
    await _answer(userMessage, _messages, saveQuestion: true, steered: steered);
  }

  /// Writes the answer to [asked] (the chat up to [userMessage], or further
  /// when carrying on from a half answer). A new question is saved with
  /// [saveQuestion]; Regenerate and Try again ask the one already there.
  ///
  /// With [beforeSave] it was asked in a live call: the model is told so, and
  /// [beforeSave] runs just before the answer is saved, and [onStep] with the
  /// words of each tool step, or '' when text comes. Returns the outcome,
  /// which only a call reads: that of this answer, also when a message that
  /// was [_queued] is sent after it.
  Future<LiveAnswer> _answer(ChatEntry userMessage, List<ChatEntry> asked,
      {required bool saveQuestion,
      bool steered = false,
      VoidCallback? beforeSave,
      void Function(String step)? onStep}) async {
    final spokenTurn = beforeSave != null;
    final ai = _ai;
    if (ai == null) return const LiveAnswer(error: 'There is no AI.');
    if (_ending) return const LiveAnswer(error: 'The chat was closed.');
    final userParts = userMessage.parts;
    final text = ChatEntry.textOf(userParts);
    final sw = Stopwatch()..start();
    void lap(String what) =>
        debugPrint('[ai-perf] +${sw.elapsedMilliseconds}ms $what');
    final name = text.isNotEmpty
        ? text
        : (userParts.whereType<FilePart>().first.filename ?? 'Attachment');
    final first = _shortName(name);
    // A chat made here is stored under its first words until the AI names it.
    if (saveQuestion && _chat == null) _autoTitle = first;
    if (_keeper.controller.hasClients) _keeper.controller.jumpTo(0);
    setState(() {
      _sending = true;
      _error = null;
      _runError = null;
      _partial = [];
      // The question goes to the top, the answer grows below it.
      // (In a call the chat just stays at its end.)
      _sentId = spokenTurn ? null : userMessage.id;
      _answerId = 'partial';
      _follow = !spokenTurn;
      _pinned = false;
      _sentHeight = 0;
      _answerHeight = null;
    });
    // Written in: New makes another chat from now on, also while the chat
    // itself is still being created.
    if (_chat == null) _noLongerNew();
    // The run belongs to the app, not to this screen (see [_LiveRun]).
    final live = _live = _LiveRun();
    if (_chat != null) _liveRuns[_chat!] = live;
    // The user message is saved in the background; the chat exists from the
    // first message on, named after it.
    if (saveQuestion) {
      _persist('user message', () async {
        final chat = await _chatFor(first);
        _liveRuns[chat] ??= live;
        await widget.api.addEntry(chat, 'user', userParts);
      });
    }
    // The answer's parts as they arrive: text, and tool calls in between.
    final parts = <ChatPart>[];
    var stopped = false;
    String? failure;
    // Left off after a round of tool calls, for a message that was waiting.
    var leftOff = false;
    Future<void>? ended;
    // The text since the last tool call: the answer itself.
    final closing = StringBuffer();
    try {
      await _keepForNext();
      final attached = await _contextText();
      final context = [
        if (spokenTurn) voiceTurnPrompt,
        if (attached != null) attached,
        if (steered) _steered,
      ].join('\n\n');
      lap('context ready');
      final done = _streamDone = Completer<void>();
      var first = true;
      final tools = ai.supportsTools
          ? (widget.tools ??
              assistantTools(widget.api, drive: _drive, web: _web))
          : null;
      allowLinksOf(asked, _web);
      final bridge = ai.supportsTools ? _toolBridge() : null;
      final answer = _ending
          ? const Stream<AiEvent>.empty()
          : ai.run(asked,
              context: context.isEmpty ? null : context,
              tools: tools ?? const [],
              bridge: bridge,
              chat: () => _chat);
      _sub = answer.listen(
        (event) {
          if (first) {
            first = false;
            lap('first event');
          }
          switch (event) {
            case AiTextDelta(:final text):
              closing.write(text);
              onStep?.call('');
              if (parts.isNotEmpty && parts.last is TextPart) {
                parts.last = TextPart((parts.last as TextPart).text + text);
              } else {
                parts.add(TextPart(text));
              }
              _showLater(parts);
            case AiUsage():
              break;
            case AiNotice(:final text):
              parts.add(TextPart('_${shownError(t, text)}_\n\n'));
              _showNow(parts);
            case AiToolStarted(:final part):
              closing.clear();
              parts.add(part);
              _showNow(parts);
              onStep
                  ?.call(widget.toolLook?.call(part)?.label ?? toolLabel(part));
            case AiToolFinished(:final part):
              final at = parts.indexWhere(
                  (p) => p is ToolPart && p.toolCallId == part.toolCallId);
              at < 0 ? parts.add(part) : parts[at] = part;
              _showNow(parts);
              unawaited(_refreshPending());
            case AiStepFinished():
              // What was asked aloud is finished first.
              if (spokenTurn || _queued.isEmpty || done.isCompleted) break;
              leftOff = true;
              ended = _sub?.cancel();
              done.complete();
          }
        },
        onError: (Object e, StackTrace st) {
          if (!done.isCompleted) done.completeError(e, st);
        },
        onDone: () {
          if (!done.isCompleted) done.complete();
        },
        cancelOnError: true,
      );
      await done.future;
      stopped = _sub == null;
      lap(stopped ? 'stopped' : 'stream done');
    } catch (e) {
      failure = HostedAi.errorMessage(e);
      if (mounted) {
        setState(() => _runError = failure);
      }
    } finally {
      _sub?.cancel();
      _sub = null;
      _streamDone = null;
      _flush?.cancel();
      _flush = null;
      // A call cut off by Stop (or an error) did not finish.
      for (var i = 0; i < parts.length; i++) {
        final p = parts[i];
        if (p is ToolPart && p.state.running) parts[i] = p.failed('Stopped');
      }
      final keep =
          ChatEntry.textOf(parts).isNotEmpty || parts.any((p) => p is ToolPart);
      beforeSave?.call();
      if (keep) {
        final saved = List<ChatPart>.of(parts);
        final reply = ChatEntry(
          id: 'local-${_localId++}',
          role: 'assistant',
          createdAt: DateTime.now().millisecondsSinceEpoch,
          parts: saved,
        );
        _persist('assistant message', () async {
          final chat = _chat;
          if (chat != null) {
            await widget.api.addEntry(chat, 'assistant', saved);
          }
        });
        if (mounted) _window.add(reply);
        // The saved answer takes the streamed one's place (and its key).
        _answerId = reply.id;
      }
      if (_ending || !mounted) _saveQueued();
      if (mounted) {
        setState(() {
          _sending = false;
          _partial = null;
        });
      }
      lap('done');
      unawaited(_refreshPending());
      _live?.parts.value = List.of(parts);
      // The run is over once its answer is written (or given up on).
      _persistTail.whenComplete(() {
        if (_live == live) _live = null;
        _liveRuns.removeWhere((_, r) => identical(r, live));
        if (!live._done.isCompleted) live._done.complete();
        if (_ownBridgeOpenUntilDone && !mounted) {
          final own = _ownBridge;
          if (own is WebViewToolBridge) own.close();
        }
      });
    }
    final answer = ChatEntry.textOf(parts);
    final outcome =
        LiveAnswer(text: closing.toString(), error: failure, stopped: stopped);
    if (spokenTurn) {
      // Else [_callChanged] sends it, once the call has no more work.
      if (failure != null || stopped) _unqueue();
      return outcome;
    }
    if (failure == null &&
        !stopped &&
        answer.isNotEmpty &&
        _autoTitle != null &&
        _messages.length <= 2) {
      unawaited(_nameChat(ai, text.isEmpty ? name : text, answer));
    }
    if (_queued.isNotEmpty) {
      // Not sent after an error or Stop: back in the field, to send again.
      if ((failure != null || stopped) && mounted) {
        _unqueue();
      } else {
        // The host finishes the answer it was at first.
        await ended?.timeout(const Duration(seconds: 5), onTimeout: () {});
        await _sendQueued(steered: leftOff);
        return outcome;
      }
    }
    return outcome;
  }

  /// Shows [parts] as the partial reply on the next tick of a ~30 fps
  /// clock: a fast stream redraws (and re-reads its Markdown) less often
  /// than it delivers pieces.
  void _showLater(List<ChatPart> parts) {
    if (_flush != null) return;
    // The first piece shows at once: the dots give way to text.
    final wait = _partial == null || _partial!.isEmpty
        ? Duration.zero
        : const Duration(milliseconds: 33);
    _flush = Timer(wait, () => _showNow(parts));
  }

  /// Shows [parts] as the partial reply now (a tool call starts or ends).
  void _showNow(List<ChatPart> parts) {
    _flush?.cancel();
    _flush = null;
    _live?.parts.value = List.of(parts);
    if (mounted && _partial != null) {
      setState(() => _partial = List.of(parts));
    }
  }

  /// An attached image, large.
  void _showImage(FilePart p) {
    final bytes = p.bytes;
    if (bytes == null) return;
    showDialog<void>(
      context: context,
      builder: (context) => Dialog(
        clipBehavior: Clip.antiAlias,
        child: InteractiveViewer(child: Image.memory(bytes)),
      ),
    );
  }

  /// Opens a link of a message: a resource in the app, anything else
  /// outside it.
  void _openLink(String url) {
    if (widget.onLink?.call(url) ?? false) return;
    final subject = linkSubject(url);
    if (subject != null) {
      openFromList<void>(
        context,
        (_) => openResourceView(api: widget.api, drive: '', subject: subject),
        subject: subject,
      );
      return;
    }
    if (isShortRef(url)) {
      _openShortRef(url);
      return;
    }
    final uri = launchableLink(url);
    if (uri == null) return _linkFailed(url);
    launchUrl(uri, mode: LaunchMode.externalApplication).then((ok) {
      if (!ok) _linkFailed(url);
    }, onError: (Object _) => _linkFailed(url));
  }

  /// An AI's short ref (`#RbGIlHy6`, the start of a subject): the device's
  /// store finds the resource it stands for.
  Future<void> _openShortRef(String ref) async {
    String? subject;
    try {
      final answer = await widget.api.embedCall('expandRef', jsonEncode([ref]));
      final found = jsonDecode(answer);
      if (found is String && found.isNotEmpty) subject = found;
    } catch (_) {}
    if (!mounted) return;
    if (subject == null) return _linkFailed(ref);
    _openLink(subject);
  }

  /// A tap on a link always shows something: what could not be opened.
  void _linkFailed(String url) {
    if (!mounted) return;
    ScaffoldMessenger.maybeOf(context)
        ?.showSnackBar(SnackBar(
            content: Text(t('Could not open {url}', {'url': url}))));
  }

  /// The chat exists now: in the shell this page is no longer the bar's
  /// "new chat", and New opens another.
  void _noLongerNew() {
    if (!mounted) return;
    final route = ModalRoute.of(context);
    final shell = ShellScope.maybeOf(context);
    if (route == null || shell == null) return;
    shell.setKind(route, null);
    final chat = _chat;
    if (chat != null) {
      shell.reopenAs(
          route, ChatScreen(api: widget.api, subject: chat, title: _title));
    }
  }

  String get _headerTitle {
    if (_title.isNotEmpty) return _title;
    final t = tOf(context);
    if (widget.voiceMode) return t('Voice chat');
    return _chat == null ? t('New chat') : t('Untitled chat');
  }

  @override
  Widget build(BuildContext context) {
    final c = context.appColors;
    return ChatTextScope(
        child: SectionBack(
            section: HomeSection.chats,
            child: ValueListenableBuilder<List<_HeldChange>>(
                valueListenable: _pending,
                builder: (context, pending, scaffold) => PopScope(
                      canPop: widget.undoOnly || pending.isEmpty,
                      onPopInvokedWithResult: (didPop, _) {
                        if (!didPop) _confirmLeave();
                      },
                      child: scaffold!,
                    ),
                child: ResourceMenuScope(
                    api: widget.api,
                    subject: _chat ?? '',
                    child: Scaffold(
                      backgroundColor: c.bgBody,
                      appBar: AppTopBar(
                        compact: true,
                        title: _headerTitle,
                        actions: [
                          ...widget.actions,
                          if (widget.api.canOpenAiSettings)
                            IconButton(
                              key: const Key('chat-ai-button'),
                              tooltip: t('AI'),
                              icon: const Icon(Icons.tune),
                              onPressed: _openAiSettings,
                            ),
                          const ResourceMoreButton(),
                        ],
                        // As wide as its text: the rest of the bar moves a
                        // desktop window.
                        titleWidget: Align(
                            alignment: Alignment.centerLeft,
                            heightFactor: 1,
                            child: InkWell(
                              key: const Key('chat-title'),
                              onTap: _chat == null ? null : _askRename,
                              child: ChatHeader(
                                title: _headerTitle,
                                subtitle: _ai?.canChoose == true
                                    ? _ai!.modelLabel
                                    : tOf(context)('AI assistant'),
                                onSubtitleTap: widget.api.canOpenAiSettings
                                    ? _openAiSettings
                                    : null,
                                icon: Icons.auto_awesome_outlined,
                              ),
                            )),
                      ),
                      body: ListAndField(
                          fullWidthField: true,
                          list: _list(c),
                          field:
                              Column(mainAxisSize: MainAxisSize.min, children: [
                            ValueListenableBuilder<List<_HeldChange>>(
                                valueListenable: _pending,
                                builder: (context, pending, _) => pending
                                        .isEmpty
                                    ? const SizedBox.shrink()
                                    : _ReviewBar(
                                        count: pending.length,
                                        action:
                                            widget.undoOnly
                                                ? t('Undo')
                                                : t('Review'),
                                        onAction: widget.undoOnly
                                            ? () => _decide(keep: false)
                                            : _openReview)),
                            _composer(c),
                          ])),
                    )))));
  }

  Widget _list(AppColors c) {
    if (_loadError != null) {
      return Center(
        child: ErrorText('$_loadError', color: c.alert),
      );
    }
    if (!_loaded) return const Center(child: AtomicSpinner());
    // What is said in a call and not saved yet; with an answer being written,
    // what was said since goes under it.
    final said = _call?.turns ?? const <ChatEntry>[];
    final above = _partial == null ? said.length : _call?.workIndex ?? 0;
    final shown = [
      ..._messages,
      ...said.take(above),
      if (_partial != null)
        ChatEntry(
            id: 'partial', role: 'assistant', createdAt: 0, parts: _partial!),
      ...said.skip(above),
    ];
    if (shown.isEmpty) return _noAi ? _noAiState(c) : _picker(c);
    final ids = [for (final m in shown) m.id];
    final at = {for (var i = 0; i < ids.length; i++) ids[i]: i};
    if (_sending) _queueSettle();
    final list = LayoutBuilder(
      builder: (context, box) => NotificationListener<ScrollStartNotification>(
        onNotification: _onScrollStart,
        child: ListView.builder(
          key: _listKey,
          controller: _keeper.controller,
          reverse: true,
          physics: chatScrollPhysics,
          scrollCacheExtent: const ScrollCacheExtent.viewport(1.5),
          keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
          padding: readableHorizontalPadding(box.maxWidth,
                  gutter: ChatTextStyles.gutter)
              .copyWith(top: _listPadding, bottom: _listPadding),
          itemCount: shown.length + (_window.hasOlder ? 1 : 0),
          findChildIndexCallback: (key) => reversedIndexOf(key, ids, at),
          itemBuilder: (context, i) {
            if (i == shown.length) {
              // The top: older messages are being read.
              return const Padding(
                padding: EdgeInsets.all(12),
                child: Center(
                    child: SizedBox(
                        width: 16, height: 16, child: AtomicSpinner())),
              );
            }
            _keeper.built(i);
            final index = shown.length - 1 - i;
            final m = shown[index];
            final mine = m.role == 'user';
            final newDay = m.createdAt > 0 &&
                (index == 0 && !_window.hasOlder ||
                    index > 0 &&
                        shown[index - 1].createdAt > 0 &&
                        otherDay(shown[index - 1].createdAt, m.createdAt));
            final first = index == 0 || shown[index - 1].role != m.role;
            final last =
                index == shown.length - 1 || shown[index + 1].role != m.role;
            // Room under the question for the answer being sent (see
            // [_sentHeight]); none when opening a chat.
            final room = m.id == _answerId && _sentId != null && _sentHeight > 0
                ? math.max(0.0, box.maxHeight - 32 - _sentHeight)
                : 0.0;
            final menu = !_sending &&
                m.id != 'partial' &&
                !said.any((s) => s.id == m.id);
            final bubble = GestureDetector(
                key: Key('message-${m.id}'),
                behavior: HitTestBehavior.translucent,
                onLongPress: menu ? () => _messageMenu(m) : null,
                onSecondaryTap: menu ? () => _messageMenu(m) : null,
                child: Align(
                  alignment: mine
                      ? Alignment.centerRight
                      : room > 0
                          ? Alignment.topLeft
                          : Alignment.centerLeft,
                  child: Container(
                    margin:
                        EdgeInsets.only(top: ChatTextStyles.gapAbove(first)),
                    padding: ChatTextStyles.bubblePadding,
                    constraints: BoxConstraints(
                      // An answer may hold code and tables: a little wider.
                      maxWidth: ChatTextStyles.bubbleMaxWidth(
                          box.maxWidth -
                              2 *
                                  (ChatTextStyles.gutter +
                                      readableSideInset(box.maxWidth)),
                          answer: !mine),
                    ),
                    decoration: ChatTextStyles.bubbleDecoration(c,
                        mine: mine, joinAbove: !first, joinBelow: !last),
                    child: _bubble(c, m, mine),
                  ),
                ));
            final keyed = m.id == _answerId
                ? KeyedSubtree(
                    key: _answerKey,
                    child: MeasuredSize(
                      meter: _answerMeter,
                      child: ConstrainedBox(
                        constraints: BoxConstraints(minHeight: room),
                        child: bubble,
                      ),
                    ))
                : m.id == _sentId
                    ? KeyedSubtree(key: _sentKey, child: bubble)
                    : bubble;
            return KeyedSubtree(
              key: ValueKey(m.id),
              child: newDay
                  ? Column(children: [
                      DaySeparator(dayLabel(m.createdAt),
                          color: c.textSecondary),
                      keyed,
                    ])
                  : keyed,
            );
          },
        ),
      ),
    );
    return Stack(children: [
      list,
      ScrollToBottomButton(keeper: _keeper),
    ]);
  }

  /// What a message shows: its text in Markdown, its tool calls as steps.
  Widget _bubble(AppColors c, ChatEntry m, bool mine) {
    final partial = m.id == 'partial';
    if (partial && m.parts.isEmpty) {
      return const SizedBox(
        width: 16,
        height: 16,
        child: AtomicSpinner(),
      );
    }
    final titles = toolTitles(m.parts);
    final children = <Widget>[];
    final images = [
      for (final p in m.parts)
        if (p is FilePart && p.isImage) p,
    ];
    final others = [
      for (final p in m.parts)
        if (p is FilePart && !p.isImage)
          AttachmentChip(
            icon: Icons.description_outlined,
            label: p.filename ?? t('Attached file'),
            onMine: mine,
          ),
      for (final r in m.context)
        AttachmentChip(
          icon: iconForClass(r.className),
          emoji: r.emoji,
          label: r.title.isEmpty ? t('Resource') : r.title,
          onMine: mine,
          onTap: () => _openLink(r.subject),
        ),
    ];
    if (images.isNotEmpty) {
      children.add(Wrap(
        spacing: 6,
        runSpacing: 6,
        children: [
          for (final p in images)
            ClickCursor(
              enabled: true,
              child: GestureDetector(
                onTap: () => _showImage(p),
                child: AttachmentThumb(p, size: images.length == 1 ? 160 : 96),
              ),
            ),
        ],
      ));
    }
    if (others.isNotEmpty) {
      if (children.isNotEmpty) children.add(const SizedBox(height: 6));
      children.add(Wrap(spacing: 6, runSpacing: 4, children: others));
    }
    for (var i = 0; i < m.parts.length; i++) {
      final p = m.parts[i];
      final last = i == m.parts.length - 1;
      final Widget? w = switch (p) {
        TextPart(:final text) when text.trim().isNotEmpty => MarkdownView(
            text,
            key: partial && last ? const Key('chat-partial') : null,
            streaming: partial && last,
            // A long press opens the message's menu (see [_messageMenu]).
            selectable: partial,
            inline: mine,
            style: mine
                ? ChatTextStyles.of(context).bodyMine
                : ChatTextStyles.of(context).body,
            onLink: _openLink,
            linkColor: mine ? ChatTextStyles.onOwn : null,
          ),
        ToolPart() => ToolStepRow(p,
            key: ValueKey(p.toolCallId),
            titles: titles,
            look: widget.toolLook?.call(p)),
        _ when reasoningText(p) != null => ReasoningRow(reasoningText(p)!),
        _ => null,
      };
      if (w == null) continue;
      if (children.isNotEmpty) {
        children.add(SizedBox(height: p is ToolPart ? 2 : 8));
      }
      children.add(w);
    }
    // Still thinking after a tool call: the dots say so.
    if (partial &&
        m.parts.last is ToolPart &&
        !(m.parts.last as ToolPart).state.running) {
      children.add(const Padding(
        padding: EdgeInsets.only(top: 6),
        child: SizedBox(
          width: 14,
          height: 14,
          child: AtomicSpinner(),
        ),
      ));
    }
    if (children.length == 1) return children.single;
    return Column(
      crossAxisAlignment:
          mine ? CrossAxisAlignment.end : CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: children,
    );
  }

  /// A small pill; the selected one is told apart by colour, not an icon.
  Widget _pill(AppColors c, _Attached item) {
    final on = _attached.any((a) => a.subject == item.subject);
    final title =
        item.title.length > 22 ? '${item.title.substring(0, 21)}…' : item.title;
    final label = item.emoji == null ? title : '${item.emoji} $title';
    return Material(
      color: on ? c.main.withValues(alpha: 0.12) : c.bg1,
      shape: StadiumBorder(
        side: BorderSide(
          color: on ? c.main.withValues(alpha: 0.6) : c.bg1,
        ),
      ),
      child: InkWell(
        mouseCursor: WidgetStateMouseCursor.clickable,
        customBorder: const StadiumBorder(),
        onTap: () => _toggle(item),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 5),
          child: Text(
            label,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(
              fontSize: ChatTextStyles.metaSize,
              color: on ? c.main : c.textSecondary,
            ),
          ),
        ),
      ),
    );
  }

  /// What a new chat shows instead of messages: a few resources to give the
  /// AI as context (up to 5: two drives, then the latest opened). Optional;
  /// the chat starts without if nothing is picked.
  Widget _picker(AppColors c) {
    final t = tOf(context);
    final drives = _drives ?? const <DriveInfo>[];
    final recent = _recent ?? const <(String, RecentResource)>[];
    final options = <_Attached>[
      for (final d in drives.take(2))
        (
          subject: d.subject,
          title: d.name.isEmpty ? t('Untitled drive') : d.name,
          className: 'Drive',
          emoji: d.emoji,
        ),
    ];
    for (final (_, r) in recent) {
      if (options.length >= _maxPills) break;
      if (options.any((o) => o.subject == r.subject)) continue;
      options.add((
        subject: r.subject,
        title: r.title.isEmpty ? t('Untitled') : r.title,
        className: r.className,
        emoji: r.emoji,
      ));
    }
    if (options.isEmpty) return const SizedBox.shrink();
    return Center(
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(
              t('Add context?'),
              style: TextStyle(
                  color: c.textSecondary, fontSize: ChatTextStyles.metaSize),
            ),
            const SizedBox(height: 8),
            Wrap(
              alignment: WrapAlignment.center,
              spacing: 6,
              runSpacing: 8,
              children: [for (final o in options) _pill(c, o)],
            ),
          ],
        ),
      ),
    );
  }

  /// What is [_queued], and a way to take it back.
  Widget _queuedRow(AppColors c) {
    final t = tOf(context);
    final text = ChatEntry.textOf(_queued).trim();
    return Padding(
      key: const Key('chat-queued'),
      padding: const EdgeInsets.only(left: 12, bottom: 6),
      child: Row(children: [
        Icon(Icons.schedule, size: 16, color: c.textSecondary),
        const SizedBox(width: 8),
        Expanded(
          child: Text(
            t('Next: {message}',
                {'message': text.isEmpty ? t('your attachment') : text}),
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(
                color: c.textSecondary, fontSize: ChatTextStyles.statusSize),
          ),
        ),
        IconButton(
          tooltip: t('Edit before it is sent'),
          visualDensity: VisualDensity.compact,
          icon: const Icon(Icons.edit_outlined, size: 16),
          onPressed: _unqueue,
        ),
      ]),
    );
  }

  /// What goes with the next message: photos and files, and the attached
  /// resources; each removable.
  Widget _chips(AppColors c) => Align(
        alignment: Alignment.centerLeft,
        child: Padding(
          padding: const EdgeInsets.only(bottom: 6),
          child: Wrap(
            spacing: 6,
            runSpacing: 4,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              for (final f in _files)
                if (f.isImage)
                  Stack(
                    key: ValueKey(f),
                    clipBehavior: Clip.none,
                    children: [
                      AttachmentThumb(f, size: 48),
                      Positioned(
                        top: -6,
                        right: -6,
                        child: _removeDot(
                            c, f.filename ?? t('image'), () => _removeFile(f)),
                      ),
                    ],
                  )
                else
                  AttachmentChip(
                    key: ValueKey(f),
                    icon: Icons.description_outlined,
                    label: f.filename ?? t('File'),
                    onRemove: () => _removeFile(f),
                  ),
              if (widget.pointer?.value case final at?)
                AttachmentChip(
                  key: const Key('chat-pointer'),
                  icon: Icons.place_outlined,
                  label: at.label,
                  onRemove: () => widget.pointer?.value = null,
                ),
              for (final a in _attached)
                Chip(
                  avatar: a.emoji == null
                      ? Icon(iconForClass(a.className), size: 16)
                      : Text(a.emoji!),
                  label: Text(a.title, overflow: TextOverflow.ellipsis),
                  visualDensity: VisualDensity.compact,
                  onDeleted: () => _toggle(a),
                  deleteButtonTooltipMessage:
                      t('Remove {name}', {'name': a.title}),
                ),
            ],
          ),
        ),
      );

  Widget _removeDot(AppColors c, String name, VoidCallback onTap) => Material(
        color: c.bg2,
        shape: const CircleBorder(),
        child: InkResponse(
          mouseCursor: WidgetStateMouseCursor.clickable,
          onTap: onTap,
          radius: 14,
          child: Padding(
            padding: const EdgeInsets.all(3),
            child: Icon(Icons.close,
                size: 12,
                color: c.textPrimary,
                semanticLabel: t('Remove {name}', {'name': name})),
          ),
        ),
      );

  void _removeFile(FilePart f) => setState(() => _files.remove(f));

  /// The attach button: photos, the camera, a file, or a resource.
  Future<void> _attach() async {
    final ai = _ai;
    if (ai == null) return;
    final picker = widget.attachmentPicker ?? defaultAttachmentPicker;
    final choice = await showAttachSheet(context,
        picker: picker, images: ai.acceptsImages, extra: widget.attachActions);
    if (choice == null || !mounted) return;
    if (choice == AttachChoice.drive) {
      await _readPicker();
      if (!mounted) return;
      final r = await showDrivePicker(context, api: widget.api, recent: [
        for (final (_, r) in _recent ?? const <(String, RecentResource)>[]) r
      ]);
      if (r == null || !mounted) return;
      setState(() {
        _fromDrive.add(r.subject);
        if (!_attached.any((a) => a.subject == r.subject)) _attached.add(r);
      });
      return;
    }
    if (picker == null) return;
    List<PickedFile> files;
    try {
      files = switch (choice) {
        AttachChoice.photos => await picker.pickImages(),
        AttachChoice.camera => [
            if (await picker.takePhoto() case final f?) f,
          ],
        _ => await picker.pickFiles(),
      };
    } catch (e) {
      if (mounted) {
        setState(() =>
            _error = '${t("Couldn't attach")}: ${shownError(t, e)}');
      }
      return;
    }
    await _addPickedFiles(files);
  }

  Future<void> _addPickedFiles(List<PickedFile> files) async {
    final ai = _ai;
    if (ai == null || files.isEmpty) return;
    final picker = widget.attachmentPicker ?? defaultAttachmentPicker;
    String? problem;
    final parts = <FilePart>[];
    for (final f in files) {
      final p = attachmentProblem(f,
          images: ai.acceptsImages, picker: picker, t: t);
      if (p != null) {
        problem = p;
        continue;
      }
      parts.add(await attachmentPart(f));
    }
    if (!mounted) return;
    setState(() {
      _files.addAll(parts);
      _error = problem;
    });
  }

  /// Looked up, and there is no AI to write to (no account on the device).
  bool get _noAi => _aiLooked && _ai == null;

  String get _noAiTitle => t('AI chat needs an atomic.place account');

  /// A sign-up link is mailed: the chat looks for the account until it is
  /// there.
  bool _signUpSent = false;
  Timer? _signUpPoll;

  /// The open sign-up dialog's route, closed once the account is found.
  Route<void>? _signUpDialog;

  void _signUpMailed() {
    _signUpSent = true;
    _signUpPoll?.cancel();
    _signUpPoll = Timer.periodic(const Duration(seconds: 4), (_) {
      if (_noAi) _lookUpAi(quiet: true);
    });
  }

  Future<void> _openSignUp() async {
    final route = DialogRoute<void>(
      context: context,
      builder: (_) =>
          AiSignUpDialog(send: widget.api.signUpForAi, onSent: _signUpMailed),
    );
    _signUpDialog = route;
    await Navigator.of(context).push(route);
    if (_signUpDialog == route) _signUpDialog = null;
  }

  /// The account turned up: the dialog that waited for it goes.
  void _signedUp() {
    _signUpPoll?.cancel();
    _signUpSent = false;
    final route = _signUpDialog;
    _signUpDialog = null;
    if (route != null && route.isActive) {
      Navigator.of(context).removeRoute(route);
    }
  }

  Future<void> _connectAccount() async {
    setState(() => _error = null);
    try {
      await widget.api.connectAccount(context);
      if (mounted) await _lookUpAi();
    } catch (e) {
      if (mounted) setState(() => _error = HostedAi.errorMessage(e));
    }
  }

  /// Under the notice: the button that signs in, through the host's own page
  /// or [AiSignUpDialog].
  Widget _signUpStep(AppColors c) {
    if (widget.api.canConnectAccount) {
      return FilledButton(
        key: const Key('connect-account'),
        onPressed: _connectAccount,
        child: Text(t('Sign in or create an account')),
      );
    }
    if (!widget.api.canSignUpForAi) return const SizedBox.shrink();
    return FilledButton(
      key: const Key('sign-up-open'),
      onPressed: _openSignUp,
      child: Text(t('Sign in or create an account')),
    );
  }

  /// What a new chat shows without an AI: why, instead of a context picker
  /// for a chat that cannot be had and a line under an empty page.
  Widget _noAiState(AppColors c) => Center(
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(32),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(Icons.auto_awesome_outlined, size: 40, color: c.main),
              const SizedBox(height: 16),
              Text(
                _noAiTitle,
                key: const Key('no-ai-title'),
                textAlign: TextAlign.center,
                style: TextStyle(
                    color: c.textPrimary,
                    fontSize: 18,
                    fontWeight: FontWeight.w600),
              ),
              const SizedBox(height: 8),
              Text(
                _error == null
                    ? t('The AI runs on the account, and this device has none '
                        'linked. Your drives, documents and chat rooms work '
                        'without one.')
                    : shownError(t, _error!),
                textAlign: TextAlign.center,
                style: TextStyle(color: c.textSecondary, height: 1.4),
              ),
              const SizedBox(height: 16),
              ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 360),
                child: _signUpStep(c),
              ),
              if (widget.api.canOpenAiSettings) _settingsButton(),
            ],
          ),
        ),
      );

  /// Buy AI credits (the portal's dashboard), and switch AI in the settings.
  Widget _buyCredits(HostedAi? ai) {
    final url = ai?.creditsUrl;
    return Wrap(children: [
      if (url != null)
        TextButton(
          key: const Key('chat-buy-credits'),
          onPressed: () => _openLink('$url'),
          child: Text(tOf(context)('Buy credits')),
        ),
      if (widget.api.canOpenAiSettings) _settingsButton(),
    ]);
  }

  Widget _settingsButton() => TextButton(
        key: const Key('chat-ai-settings'),
        onPressed: _openAiSettings,
        child: Text(tOf(context)('AI settings')),
      );

  /// The credits are gone before a question is sent (the web app's notice).
  Widget _creditsBar(AppColors c, HostedAi ai) => Padding(
        padding: const EdgeInsets.only(bottom: 6),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(_noCredits,
                key: const Key('chat-no-credits'),
                style: TextStyle(
                    color: c.textSecondary, fontSize: ChatTextStyles.metaSize)),
            _buyCredits(ai),
          ],
        ),
      );

  String get _noCredits => tOf(context)(
      'Included AI is unavailable or your credits have run out. Check your '
      'account allowance. There are no automatic extra charges.');

  /// Why the last answer failed, with Try again (and Buy AI credits when the
  /// account is out of them), as the web app's chat shows it.
  Widget _runErrorBar(AppColors c, HostedAi? ai) {
    final error = _runError!;
    final t = tOf(context);
    return Padding(
      padding: const EdgeInsets.only(bottom: 6),
      child: Column(
        key: const Key('chat-error'),
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          ErrorText(
              t('No answer from Included AI: {error}',
                  {'error': shownError(t, error)}),
              color: c.alert, fontSize: ChatTextStyles.metaSize),
          if (HostedAi.isOutOfCredits(error))
            Text(_noCredits,
                style: TextStyle(
                    color: c.textSecondary, fontSize: ChatTextStyles.metaSize)),
          Wrap(children: [
            if (HostedAi.isOutOfCredits(error)) _buyCredits(ai),
            TextButton(
              key: const Key('chat-retry'),
              onPressed: _retry,
              child: Text(t('Try again')),
            ),
          ]),
        ],
      ),
    );
  }

  /// The way to write, when there is an AI to write to; otherwise one line
  /// saying so.
  Widget _composer(AppColors c) {
    final ai = _ai;
    final t = tOf(context);
    Widget hint(String text) => Padding(
          padding: const EdgeInsets.fromLTRB(16, 8, 16, 16),
          child: Text(
            text,
            style: TextStyle(
                color: c.textSecondary, fontSize: ChatTextStyles.statusSize),
            textAlign: TextAlign.center,
          ),
        );
    // While the AI is looked up, the field is there already, switched off:
    // the messages above stay where they are when the answer lands.
    if (_noAi) {
      // An empty chat says it in the middle (see [_noAiState]).
      if (_messages.isEmpty) return const SizedBox.shrink();
      return SafeArea(
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          hint(_error == null ? '$_noAiTitle.' : shownError(t, _error!)),
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 0, 16, 16),
            child: _signUpStep(c),
          ),
        ]),
      );
    }
    if (ai != null && !ai.available) {
      return SafeArea(child: hint(t('Included AI is not available.')));
    }
    if (ai != null && !ai.consent) {
      return SafeArea(
        child: Padding(
          padding: const EdgeInsets.fromLTRB(16, 8, 16, 16),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(
                ai.consentTextIn(t),
                key: const Key('ai-consent-text'),
                style: TextStyle(
                    color: c.textSecondary,
                    fontSize: ChatTextStyles.statusSize),
                textAlign: TextAlign.center,
              ),
              const SizedBox(height: 8),
              FilledButton(
                onPressed: _enableAi,
                child: Text(tOf(context)('Turn on AI')),
              ),
              if (_error != null)
                ErrorText(_error!,
                    color: c.alert, fontSize: ChatTextStyles.metaSize),
            ],
          ),
        ),
      );
    }
    // A voice chat has one voice control, the call. The field comes under it
    // to go on after a call, and has the mic where no call can be had.
    final calls = widget.voiceMode && _noLive == null;
    final dictating = _listening || _transcribing;
    final field = !_calling &&
        (!calls ||
            _liveOffer != null &&
                (_call != null ||
                    _messages.isNotEmpty ||
                    _busy ||
                    dictating ||
                    _hadText ||
                    _files.isNotEmpty));
    return ChatComposerFrame(
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (_error != null)
            Padding(
              padding: const EdgeInsets.only(bottom: 6),
              child: Text(
                shownError(t, _error!),
                style: TextStyle(
                    color: c.alert, fontSize: ChatTextStyles.metaSize),
              ),
            ),
          if (_runError != null && !_calling) _runErrorBar(c, ai),
          if (_runError == null && ai != null && ai.remaining == 0)
            _creditsBar(c, ai),
          if (_files.isNotEmpty ||
              widget.pointer?.value != null ||
              (_attached.isNotEmpty &&
                  (_messages.isNotEmpty ||
                      _attached.any((a) => _fromDrive.contains(a.subject)))))
            _chips(c),
          if (_queued.isNotEmpty) _queuedRow(c),
          if (calls)
            LiveCallBar(
              call: _call,
              status: _liveOffer,
              ownKey: ai?.live?.ownKey ?? false,
              onStart:
                  ai == null || _busy || _queued.isNotEmpty ? null : _startCall,
              credits: _buyCredits(ai),
            ),
          if (_noLive != null)
            NoLiveLine(
              why: _noLive!,
              ownKey: ai?.live?.ownKey ?? false,
              onRetry:
                  _liveAsked ? null : () => _openVoice(call: _messages.isEmpty),
            ),
          if (_listening) _Waveform(levels: _levels),
          if (field)
            Row(
              crossAxisAlignment: CrossAxisAlignment.end,
              children: [
                IconButton(
                  key: const Key('chat-attach'),
                  tooltip: t('Attach'),
                  onPressed: ai == null || _transcribing ? null : _attach,
                  icon: const Icon(Icons.add_circle_outline),
                ),
                Expanded(
                  child: TextField(
                    controller: _input,
                    focusNode: _focus,
                    minLines: 1,
                    maxLines: 5,
                    textInputAction: TextInputAction.send,
                    // Stays enabled while a reply streams (`_send` ignores a
                    // second send), and submitting keeps focus: the keyboard
                    // stays open for the next message.
                    enabled: ai != null,
                    readOnly: _transcribing,
                    onEditingComplete: () {},
                    onSubmitted: (_) => _submit(),
                    style: ChatTextStyles.of(context).composer,
                    decoration: chatFieldDecoration(context),
                  ),
                ),
                if (!calls || dictating)
                  _MicButton(
                    listening: _listening,
                    level: _level,
                    locale: _activeLocale,
                    transcribing: _transcribing,
                    onLongPress: ai == null ||
                            _transcribing ||
                            !widget.api.canOpenAiSettings
                        ? null
                        : _openVoiceSettings,
                    onPressed: ai == null ? null : _toggleListening,
                  ),
                if (_sending)
                  ChatSendButton(
                    key: const Key('chat-stop'),
                    tooltip: t('Stop'),
                    onPressed: _stopAnswer,
                    icon: Icons.stop,
                  ),
                if (!_sending ||
                    (_hadText || _files.isNotEmpty) &&
                        !_listening &&
                        !_transcribing)
                  ChatSendButton(
                    key: _listening ? const Key('chat-stop-and-send') : null,
                    // While dictating, this is stop and send in one tap.
                    tooltip: _listening ? t('Stop and send') : t('Send'),
                    // While a recording is transcribed, tapping queues the
                    // send for when the text arrives.
                    onPressed: _finalising || ai == null
                        ? null
                        : _listening
                            ? _stopAndSend
                            : _transcribing
                                ? (_sendWhenTranscribed ? null : _stopAndSend)
                                : !(_hadText || _files.isNotEmpty)
                                    ? null
                                    : _send,
                  ),
              ],
            ),
          if (_voiceNote != null)
            Padding(
              padding: const EdgeInsets.only(top: 6),
              child: Text(
                _voiceNote!,
                key: const Key('voice-note'),
                style: TextStyle(
                    color: c.textSecondary, fontSize: ChatTextStyles.metaSize),
              ),
            ),
          if (_noSpeechHint && !_listening)
            Padding(
              padding: const EdgeInsets.only(top: 6),
              child: Text(
                t("Didn't hear anything. Check the language (long-press the "
                    'mic) and try again.'),
                key: const Key('voice-hint'),
                style: TextStyle(
                    color: c.textSecondary, fontSize: ChatTextStyles.metaSize),
              ),
            ),
        ],
      ),
    );
  }
}

/// Short wording for a recogniser error; null when it is not a failure (the
/// recogniser just heard nothing usable).
String? voiceErrorMessage(String code) {
  switch (code) {
    case 'error_no_match':
    case 'error_speech_timeout':
      return null;
    case 'error_network':
    case 'error_network_timeout':
    case 'error_server':
      return 'No internet connection for speech recognition.';
    case 'error_permission':
    case 'error_insufficient_permissions':
      return 'Microphone permission is needed.';
    case 'error_recognizer_busy':
    case 'error_busy':
      return 'Voice input is busy, try again.';
    default:
      return 'Voice input failed.';
  }
}

/// The mic button; while listening a soft ring behind the stop icon follows
/// the input level and breathes gently when it is quiet.
class _MicButton extends StatefulWidget {
  final bool listening;
  final double level;
  final VoidCallback? onPressed;
  final VoidCallback? onLongPress;
  final String? locale;
  final bool transcribing;

  const _MicButton({
    required this.listening,
    required this.level,
    required this.onPressed,
    this.onLongPress,
    this.locale,
    this.transcribing = false,
  });

  @override
  State<_MicButton> createState() => _MicButtonState();
}

class _MicButtonState extends State<_MicButton>
    with SingleTickerProviderStateMixin {
  late final AnimationController _breath;

  @override
  void initState() {
    super.initState();
    _breath = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 1200),
    );
    if (widget.listening) _breath.repeat(reverse: true);
  }

  @override
  void didUpdateWidget(_MicButton old) {
    super.didUpdateWidget(old);
    if (widget.listening && !_breath.isAnimating) {
      _breath.repeat(reverse: true);
    } else if (!widget.listening && _breath.isAnimating) {
      _breath.stop();
      _breath.value = 0;
    }
  }

  @override
  void dispose() {
    _breath.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final c = context.appColors;
    const area = 48.0;
    return SizedBox(
      width: area,
      height: area,
      child: Stack(
        alignment: Alignment.center,
        clipBehavior: Clip.none,
        children: [
          if (widget.listening)
            AnimatedBuilder(
              animation: _breath,
              builder: (context, _) {
                // Between 1.0x and 1.6x; the idle breath stays under 1.15x.
                final strength = widget.level > _breath.value * 0.25
                    ? widget.level
                    : _breath.value * 0.25;
                final size = area * (1 + 0.6 * strength.clamp(0.0, 1.0));
                return IgnorePointer(
                  child: OverflowBox(
                    maxWidth: area * 2,
                    maxHeight: area * 2,
                    child: AnimatedContainer(
                      key: const Key('mic-level-ring'),
                      duration: const Duration(milliseconds: 100),
                      width: size,
                      height: size,
                      decoration: BoxDecoration(
                        shape: BoxShape.circle,
                        color: c.main.withValues(alpha: 0.18),
                      ),
                    ),
                  ),
                );
              },
            ),
          if (widget.transcribing)
            const SizedBox(
              width: 22,
              height: 22,
              child: AtomicSpinner(key: Key('mic-transcribing')),
            )
          else
            Tooltip(
              message: widget.listening
                  ? tOf(context)('Stop voice input')
                  : tOf(context)('Start voice input'),
              // Long-press picks the language instead.
              triggerMode: TooltipTriggerMode.manual,
              child: GestureDetector(
                onLongPress: widget.onLongPress,
                child: IconButton(
                  onPressed: widget.onPressed,
                  color: widget.listening ? c.main : null,
                  icon: Icon(widget.listening ? Icons.stop : Icons.mic),
                ),
              ),
            ),
          if (widget.transcribing ||
              (widget.listening && widget.locale != null))
            Positioned(
              bottom: 1,
              child: IgnorePointer(
                child: Text(
                  widget.transcribing
                      ? tOf(context)('transcribing…')
                      : widget.locale!,
                  key: const Key('mic-locale'),
                  style: TextStyle(color: c.textSecondary, fontSize: 9),
                ),
              ),
            ),
        ],
      ),
    );
  }
}

/// A compact strip of thin rounded bars, one per recent input level.
class _Waveform extends StatelessWidget {
  final List<double> levels;

  const _Waveform({required this.levels});

  @override
  Widget build(BuildContext context) {
    final c = context.appColors;
    const count = 24;
    const maxH = 28.0;
    const minH = 3.0;
    // Pad on the left so the newest bar is always at the right.
    final shown = [
      for (var i = 0; i < count - levels.length; i++) 0.0,
      ...levels,
    ];
    return Padding(
      padding: const EdgeInsets.only(bottom: 6),
      child: SizedBox(
        key: const Key('mic-waveform'),
        height: maxH,
        child: Row(
          mainAxisAlignment: MainAxisAlignment.center,
          crossAxisAlignment: CrossAxisAlignment.center,
          children: [
            for (final l in shown)
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 1.5),
                child: AnimatedContainer(
                  duration: const Duration(milliseconds: 100),
                  width: 3,
                  height: minH + (maxH - minH) * l.clamp(0.0, 1.0),
                  decoration: BoxDecoration(
                    color: c.main,
                    borderRadius: BorderRadius.circular(2),
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }
}

/// An edit in review, and who can undo it.
typedef _HeldChange = ({ReviewableBridge source, PendingChange change});

/// "N changes by AI" above the composer, with Review or Undo.
class _ReviewBar extends StatelessWidget {
  final int count;
  final String action;
  final VoidCallback onAction;
  const _ReviewBar(
      {required this.count, required this.action, required this.onAction});

  @override
  Widget build(BuildContext context) {
    final c = context.appColors;
    final t = tOf(context);
    return Container(
      padding: const EdgeInsets.fromLTRB(16, 4, 8, 4),
      decoration: BoxDecoration(
          color: c.bgBody, border: Border(top: BorderSide(color: c.border))),
      child: Row(children: [
        Icon(Icons.auto_awesome_outlined, size: 18, color: c.textSecondary),
        const SizedBox(width: 8),
        Expanded(
            child: Text(_ChatScreenState._pendingTitle(t, count),
                style: TextStyle(color: c.textPrimary))),
        TextButton(onPressed: onAction, child: Text(action)),
      ]),
    );
  }
}

/// The changes in review: each resource with Keep and Undo, and Keep
/// all / Undo all. Closes when none are left.
class _ReviewSheet extends StatelessWidget {
  final ValueListenable<List<_HeldChange>> pending;
  final void Function(bool keep, _HeldChange? one) onDecide;
  final void Function(String subject) onOpen;
  const _ReviewSheet(
      {required this.pending, required this.onDecide, required this.onOpen});

  @override
  Widget build(BuildContext context) {
    final c = context.appColors;
    final t = tOf(context);
    return ValueListenableBuilder<List<_HeldChange>>(
      valueListenable: pending,
      builder: (context, changes, _) {
        if (changes.isEmpty) {
          WidgetsBinding.instance.addPostFrameCallback((_) {
            if (context.mounted) Navigator.maybePop(context);
          });
        }
        return SafeArea(
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 12, 8, 4),
              child: Row(children: [
                Expanded(
                    child: Text(_ChatScreenState._pendingTitle(t, changes.length),
                        style: TextStyle(
                            color: c.textPrimary,
                            fontSize: 16,
                            fontWeight: FontWeight.w600))),
                TextButton(
                    onPressed: () => onDecide(false, null),
                    child: Text(t('Undo all'))),
                FilledButton(
                    onPressed: () => onDecide(true, null),
                    child: Text(t('Keep all'))),
              ]),
            ),
            Flexible(
              child: ListView(shrinkWrap: true, children: [
                for (final held in changes)
                  ResourceRow(
                    title: held.change.title,
                    detail: held.change.summary.isEmpty
                        ? null
                        : held.change.summaryIn(t),
                    onTap: () => onOpen(held.change.subject),
                    trailing: Row(mainAxisSize: MainAxisSize.min, children: [
                      TextButton(
                          onPressed: () => onDecide(false, held),
                          child: Text(t('Undo'))),
                      TextButton(
                          onPressed: () => onDecide(true, held),
                          child: Text(t('Keep'))),
                    ]),
                  ),
              ]),
            ),
          ]),
        );
      },
    );
  }
}

/// Whether [url] is an AI's short ref to a resource: `#` and the first 8 or
/// more characters of its subject (see `browser/lib/src/subject-refs.ts`).
@visibleForTesting
bool isShortRef(String url) => RegExp(r'^#[A-Za-z0-9_-]{8,}$').hasMatch(url);

/// The link of a message as something to hand to the OS, or null. Only web,
/// mail and phone links leave the app: any other scheme (an app's own deep
/// link, `intent:`, `file:`, a pairing code) would have another app act on a
/// message's say-so.
@visibleForTesting
Uri? launchableLink(String url) {
  final uri = Uri.tryParse(url.trim());
  if (uri == null) return null;
  const allowed = {'http', 'https', 'mailto', 'tel'};
  return allowed.contains(uri.scheme.toLowerCase()) ? uri : null;
}

/// The resource a chat link points to: a subject itself, or the web app's
/// `…?subject=` link to one. Null for anything else.
String? linkSubject(String url) {
  bool isSubject(String s) =>
      s.startsWith('atomic:') || s.startsWith('did:ad:');
  if (isSubject(url)) return url;
  final inQuery = Uri.tryParse(url)?.queryParameters['subject'];
  return inQuery != null && isSubject(inQuery) ? inQuery : null;
}
