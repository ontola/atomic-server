import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';

import '../chat_parts.dart';
import '../hosted_voice.dart' show pcmLevel;
import 'live_audio.dart';
import 'live_prompt.dart';
import 'live_transcript.dart';
import 'live_voice.dart';

/// What a call is doing.
enum LiveState { connecting, listening, speaking, working, ended }

/// Why a call ended, or never began.
enum LiveEnd {
  /// The person ended it, or the other side did in the normal way.
  done,
  micDenied,
  audioBusy,
  audioFailed,
  signIn,
  credits,
  notAllowed,
  otherCall,
  unavailable,
  idle,
  limit,
  offline,
  content,
  failed,
}

/// The outcome of work the voice model handed over.
class LiveAnswer {
  const LiveAnswer({this.text = '', this.error, this.stopped = false});

  /// The answer's own text, after its last tool call.
  final String text;

  /// Why it failed; null when it did not.
  final String? error;

  /// The person stopped it in the chat.
  final bool stopped;
}

/// One live voice call with GPT-Live: the audio, the socket, the transcript
/// and the work the voice model hands over ("delegation"). The work is the
/// chat's own answer ([answer]), so it has the same tools, rights and review
/// as a typed question.
///
/// Work runs one at a time. What is asked while it runs waits for it and is
/// then answered with that outcome in the history, so a correction is
/// neither lost nor done twice. Ending the call lets work finish, and what
/// waited too: it was asked for, and its answer goes in the chat, where Stop
/// ends it.
class LiveCall extends ChangeNotifier {
  LiveCall({
    required this.voice,
    required this.audio,
    required this.history,
    required this.save,
    required this.answer,
    required this.notice,
    required this.language,
    DateTime Function()? now,
  }) : _now = now ?? DateTime.now {
    _fresh = Timer(tapGuard, () {});
  }

  final LiveVoice voice;
  final LiveAudio audio;

  /// The chat so far, with everything given to [save].
  final List<ChatEntry> Function() history;

  /// Adds a message made of the transcript to the chat.
  final void Function(ChatEntry entry) save;

  /// Answers the person's latest words in `history`. `beforeSave` is called
  /// just before the answer goes in the chat, `onStep` with each step it
  /// takes, in a few words, and with '' once it writes. Never throws.
  final Future<LiveAnswer> Function(List<ChatEntry> history,
      void Function() beforeSave, void Function(String step) onStep) answer;

  final LiveAudioNotice notice;

  /// The device's language tag.
  final String language;

  final DateTime Function() _now;

  /// How long a tap on the hang-up button does nothing: a call starts by
  /// itself, and a second tap meant for what was there before ended it.
  static const tapGuard = Duration(seconds: 1);

  /// How long connecting may take.
  static const startTimeout = Duration(seconds: 20);

  /// How long the server gets to confirm the end of the session.
  static const closeTimeout = Duration(seconds: 10);

  /// Work that takes longer than this is reported on, and how often at most.
  static Duration progressAfter = const Duration(seconds: 5);
  static const progressEvery = Duration(seconds: 7);

  /// The speech model's voice.
  static const voiceName = 'marin';

  static int _calls = 0;
  final int _number = ++_calls;

  final _clock = Stopwatch();
  final _transcript = LiveTranscript();
  final _closed = Completer<void>();
  LiveSocket? _socket;
  StreamSubscription<LiveAudioEvent>? _audioEvents;
  StreamSubscription<dynamic>? _messages;
  late final Timer _fresh;
  Timer? _tick, _startLimit, _drain, _bargeIn;
  Completer<void>? _finalized;

  bool _begun = false, _started = false, _left = false;
  LiveEnd? _end;
  DateTime? _startedAt, _endedAt;
  bool _muted = false;

  /// The level of who speaks now, 0..1.
  final level = ValueNotifier<double>(0);

  /// When what was given to the speaker has been heard, and the last of it
  /// that was not silence.
  DateTime? _playedAt, _voicedUntil;

  /// When speech last arrived for the speaker, and how long that piece was:
  /// the next one is due by then.
  DateTime? _lastVoice;
  Duration _lastPiece = Duration.zero;

  /// How far the call was when the assistant began to be heard.
  Duration _voicedFrom = Duration.zero;

  final _seen = <String>{};
  final _waiting = <String>[];
  bool _working = false, _answering = false;
  Future<void> _worked = Future.value();

  /// The step to tell of (see [_tellStep]), of which delegation, and from
  /// when on it may be told.
  String _step = '', _delegation = '';
  DateTime _tellFrom = DateTime(0);

  /// Transcript pieces of the person, to see when they stop coming; when the
  /// last came, and where on the session's timeline it ended.
  int _heard = 0;
  DateTime _heardAt = DateTime(0);
  int _heardEnd = 0;
  int _events = 0;

  /// Perf: when the session began, the last delegation came, the last result
  /// was handed over, and the last sound ends.
  int _startedMs = 0;
  int? _delegatedAt, _resultAt, _soundEnd;
  bool _firstSound = true;

  /// Null while the call is on.
  LiveEnd? get end => _end;
  bool get active => _begun && _end == null;

  bool get muted => _muted;

  /// Work it handed over goes on, also after the end.
  bool get working => _working;

  /// Done when the work under way is, with its answer given to [save]; also
  /// when there was none.
  Future<void> get worked => _worked;

  /// Done once the server confirmed the end (or the wait for it ran out): a
  /// next call can begin.
  Future<void> get closed => _closed.future;

  LiveState get state => _end != null
      ? LiveState.ended
      : !_started
          ? LiveState.connecting
          : _voiced
              ? LiveState.speaking
              : _working
                  ? LiveState.working
                  : LiveState.listening;

  Duration get elapsed {
    final from = _startedAt;
    return from == null ? Duration.zero : (_endedAt ?? _now()).difference(from);
  }

  /// What was said and is not saved yet, in order. The turns after
  /// [workIndex] were said while an answer is being written: they go under
  /// it.
  List<ChatEntry> get turns => [
        for (final t in _transcript.turns)
          if (!t.readOut && t.text.isNotEmpty) _entry(t, t.text),
      ];

  /// How many of [turns] go above the answer being written.
  int get workIndex {
    final at = turns.indexWhere((t) => t.role == 'user');
    return at < 0 ? turns.length : at;
  }

  bool get _voiced => _voicedUntil?.isAfter(_now()) ?? false;
  int get _queuedMs {
    final until = _playedAt;
    return until == null ? 0 : until.difference(_now()).inMilliseconds;
  }

  void _lap(String what) =>
      debugPrint('[ai-perf] live +${_clock.elapsedMilliseconds}ms $what');

  void _changed() {
    if (!_left) notifyListeners();
  }

  /// Starts the call. The microphone comes first: a refusal costs nothing.
  Future<void> start() async {
    if (_begun) return;
    _begun = true;
    _clock.start();
    _changed();
    _audioEvents = audio.events
        .listen(_onAudio, onError: (Object _) => _finish(LiveEnd.audioFailed));
    try {
      await audio.start(notice);
    } on LiveAudioException catch (e) {
      return _finish(_audioEnd(e.failure));
    } catch (_) {
      return _finish(LiveEnd.audioFailed);
    }
    if (_end != null) return;
    _lap('audio on');
    _startLimit = Timer(startTimeout, () => _finish(LiveEnd.unavailable));
    final LiveSocket socket;
    try {
      socket = await voice.connect();
    } on LiveRefused catch (e) {
      _lap('refused ${e.status}');
      return _finish(switch (e.status) {
        401 => LiveEnd.signIn,
        402 => LiveEnd.credits,
        403 => LiveEnd.notAllowed,
        409 => LiveEnd.otherCall,
        _ => LiveEnd.unavailable,
      });
    } catch (_) {
      return _finish(LiveEnd.offline);
    }
    if (_end != null) return unawaited(socket.close());
    _lap('socket open');
    _socket = socket;
    _messages = socket.messages
        .listen(_onMessage, onError: (Object _) => _gone(), onDone: _gone);
    _send({
      'type': 'session.start',
      'session': {
        'instructions': liveInstructions(language),
        'input': liveInput(history()),
        'audio': {
          'format': {'type': 'audio/pcm', 'rate': liveSampleRate},
          'output': {'voice': voiceName},
        },
        'speech_eagerness': 'medium',
        'delegation': {'type': 'client'},
      },
    });
  }

  static LiveEnd _audioEnd(LiveAudioFailure f) => switch (f) {
        LiveAudioFailure.denied => LiveEnd.micDenied,
        LiveAudioFailure.busy => LiveEnd.audioBusy,
        LiveAudioFailure.failed => LiveEnd.audioFailed,
      };

  void _send(Map<String, dynamic> event) {
    try {
      _socket?.send(jsonEncode(event));
    } catch (_) {
      // The socket is closing: its end is reported by [_gone].
    }
  }

  // --- Audio -----------------------------------------------------------------

  void _onAudio(LiveAudioEvent event) {
    if (_end != null) return;
    switch (event) {
      case LiveMicFrame(:final pcm):
        if (!_started) return;
        if (!_voiced) level.value = _muted ? 0 : pcmLevel(pcm);
        // The session's clock runs on the audio it gets: muted, it gets
        // silence, so that results are still spoken.
        _send({
          'type': 'session.input_audio.append',
          'audio': base64Encode(_muted ? Uint8List(pcm.length) : pcm),
        });
      case LiveAudioLost(:final failure):
        _lap('audio lost: ${failure.name}');
        _finish(_audioEnd(failure));
      case LiveAudioEndPressed():
        _finish(LiveEnd.done);
      case LiveAudioRouted(:final route):
        _lap('route $route');
    }
  }

  void setMuted(bool on) {
    if (!_started || _end != null || on == _muted) return;
    _muted = on;
    _send({'type': 'session.input_audio.${on ? 'mute' : 'unmute'}'});
    _changed();
  }

  void _play(Uint8List pcm) {
    final loud = pcmLevel(pcm);
    // Behind, after a stall of the network: silence is left out to catch up.
    if (loud == 0 && _queuedMs > 300) return;
    final now = _now();
    final before = _playedAt;
    final from = before != null && before.isAfter(now) ? before : now;
    final until = from.add(liveAudioDuration(pcm.length));
    _playedAt = until;
    audio.play(pcm);
    if (loud == 0) return;
    if (_firstSound) {
      _firstSound = false;
      _lap('first sound');
    }
    final ms = _clock.elapsedMilliseconds;
    if (_delegatedAt case final at?) {
      _delegatedAt = null;
      _lap('first sound ${ms - at}ms after a delegation');
    }
    if (_resultAt case final at?) {
      _resultAt = null;
      _lap('first sound ${ms - at}ms after a result');
    }
    if (_soundEnd case final at? when ms - at >= 1000) {
      _lap('sound after ${ms - at}ms without');
    }
    _soundEnd = ms + until.difference(now).inMilliseconds;
    final spoke = _voiced;
    _voicedUntil = until;
    _lastVoice = now;
    _lastPiece = liveAudioDuration(pcm.length);
    if (!spoke) _voicedFrom = elapsed;
    level.value = loud;
    _drain ??= Timer(until.difference(now), _drained);
    if (!spoke) _changed();
  }

  /// The speaker may be done: back to listening.
  void _drained() {
    _drain = null;
    final left = _voicedUntil?.difference(_now()) ?? Duration.zero;
    if (left > Duration.zero) {
      _drain = Timer(left, _drained);
      return;
    }
    level.value = 0;
    _changed();
  }

  /// The person spoke while the assistant was heard. GPT-Live hears that
  /// itself and stops making sound, but does not say so, and what it sent
  /// before is still in the queue. So: no new speech for a moment while there
  /// is some left to play means it stopped, and the rest is dropped. When it
  /// talks on (the person only said "mm-hmm") nothing is. [endMs] tells the
  /// words apart from those before the reply, whose transcript came late.
  void _onSpokenOver(int endMs) {
    if (_bargeIn != null || !_voiced) return;
    if (endMs < _voicedFrom.inMilliseconds + 300) return;
    var looks = 0;
    _bargeIn = Timer.periodic(const Duration(milliseconds: 100), (timer) {
      final last = _lastVoice;
      if (!_voiced || last == null || ++looks > 15) {
        timer.cancel();
        _bargeIn = null;
        return;
      }
      if (_now().difference(last) <
          _lastPiece + const Duration(milliseconds: 250)) {
        return;
      }
      timer.cancel();
      _bargeIn = null;
      _lap('interrupted, ${_queuedMs}ms dropped');
      _silence();
      _changed();
    });
  }

  void _silence() {
    audio.flush();
    _playedAt = _voicedUntil = null;
    _soundEnd = _clock.elapsedMilliseconds;
    _drain?.cancel();
    _drain = null;
    level.value = 0;
  }

  // --- Events ----------------------------------------------------------------

  void _onMessage(dynamic raw) {
    final Map<String, dynamic> event;
    try {
      event = jsonDecode(raw as String) as Map<String, dynamic>;
    } catch (_) {
      return;
    }
    final type = event['type'];
    if (type == 'session.closed') {
      final reason = event['reason'];
      _finalized?.complete();
      _finalized = null;
      _finish(
          switch (reason) {
            'expired' => LiveEnd.limit,
            'content' => LiveEnd.content,
            'connection_lost' => LiveEnd.offline,
            _ => LiveEnd.done,
          },
          confirmed: true);
      return;
    }
    if (_end != null) return;
    switch (type) {
      case 'session.started':
        if (_started) return;
        _started = true;
        _startedAt = _now();
        _startedMs = _clock.elapsedMilliseconds;
        _startLimit?.cancel();
        _tick = Timer.periodic(const Duration(seconds: 1), (_) {
          _answering
              ? _tellStep()
              : _saveTurns(_transcript.takeSettled(_now()));
          _changed();
        });
        _lap('session started');
        _changed();
      case 'session.output_audio.delta':
        if (event['delta'] case final String delta) {
          final Uint8List pcm;
          try {
            pcm = base64Decode(delta);
          } on FormatException {
            return;
          }
          _play(pcm);
        }
      case 'session.input_transcript.delta':
        final end = (event['end_ms'] as num?)?.toInt() ?? 0;
        _heard++;
        _heardAt = _now();
        if (end > _heardEnd) _heardEnd = end;
        _onSpokenOver(end);
        _onTranscript('user', event);
      case 'session.output_transcript.delta':
        _onTranscript('assistant', event);
      case 'session.delegation.created':
        final id = (event['delegation'] as Map?)?['id'];
        if (id is String && _seen.add(id)) {
          _lap('delegation');
          _delegatedAt = _clock.elapsedMilliseconds;
          _waiting.add(id);
          if (!_working) _worked = _work();
        }
      case 'error':
        _onError(event['error']);
    }
  }

  void _onTranscript(String role, Map<String, dynamic> event) {
    final delta = event['delta'];
    if (delta is! String) return;
    final start = (event['start_ms'] as num?)?.toInt() ?? 0;
    _transcript.add(role, delta, start,
        (event['end_ms'] as num?)?.toInt() ?? start, _now());
    _changed();
  }

  void _onError(Object? raw) {
    final error = raw is Map ? raw : const {};
    final code = '${error['code'] ?? error['type']}';
    // The code only: a message can quote what was sent.
    _lap('error $code');
    final end = _endOf(code);
    if (end != null) return _finish(end);
    if (!_started) return _finish(LiveEnd.failed);
    // A result it did not take (too long by its own count): say it shorter.
    final sent = _sent.remove(error['client_event_id']);
    if (sent != null && sent.$3.length > 80) {
      _append(sent.$1, sent.$2,
          spokenText(sent.$3, maxTokens: roughTokens(sent.$3) ~/ 2));
    }
  }

  /// What an error's or a close's code means for the call; null: it goes on.
  static LiveEnd? _endOf(String code) => switch (code) {
        'credits_exhausted' ||
        'budget_exhausted' ||
        'insufficient_quota' =>
          LiveEnd.credits,
        'session_limit' || 'max_session_duration' => LiveEnd.limit,
        'idle' || 'idle_timeout' => LiveEnd.idle,
        'access_revoked' => LiveEnd.notAllowed,
        'unavailable' ||
        'restarting' ||
        'provider_unavailable' ||
        'relay_error' ||
        'authorization_unavailable' ||
        'server_restart' ||
        'reservation_expired' ||
        'rate_limited' =>
          LiveEnd.unavailable,
        'client_frame_rejected' || 'invalid_request' => LiveEnd.failed,
        _ => null,
      };

  /// The socket is gone without `session.closed`.
  void _gone() {
    if (_finalized != null) _lap('closed without confirmation');
    _finalized?.complete();
    _finalized = null;
    if (_end != null) return;
    _finish(
        _endOf(_socket?.closeReason ?? '') ??
            (_started ? LiveEnd.offline : LiveEnd.unavailable),
        confirmed: true);
  }

  // --- The work --------------------------------------------------------------

  /// Results sent, by event id, until the next one: (event, delegation, text).
  final _sent = <Object?, (String, String, String)>{};

  /// Tells the voice model about [delegation]: `commentary` is said aloud,
  /// `thinking` is only known.
  void _append(String event, String delegation, String content) {
    if (_end != null) return;
    final id = 'atomic-${++_events}';
    _sent
      ..clear()
      ..[id] = (event, delegation, content);
    _send({
      'type': 'session.$event.append',
      'event_id': id,
      'delegation_id': delegation,
      'content': content,
    });
  }

  void _onStep(String step) {
    _step = step;
    _tellStep();
  }

  /// Has the voice model say what is being done when the work takes long,
  /// so that the person is not left in silence. Not while someone speaks (the
  /// clock tries again), and not when a newer request makes it out of date:
  /// that would also take away the voice model's own "one moment" for it.
  void _tellStep() {
    final now = _now();
    if (!_answering ||
        _step.isEmpty ||
        _waiting.isNotEmpty ||
        _voiced ||
        now.isBefore(_tellFrom) ||
        now.difference(_heardAt) < const Duration(milliseconds: 1500)) {
      return;
    }
    final step = spokenText(_step, maxTokens: 40);
    _step = '';
    if (step.isEmpty) return;
    _tellFrom = now.add(progressEvery);
    _append('commentary', _delegation, '$progressPrefix $step');
    // Refused, it is not said again.
    _sent.clear();
    // The chat shows the step itself: what is said of it is no message.
    _transcript.answered();
    _lap('progress sent');
  }

  Future<void> _work() async {
    _working = true;
    _changed();
    while (_waiting.isNotEmpty && !_left) {
      await _wordsAreIn();
      if (_left) break;
      // Everything asked so far is in the history: one answer for all of it.
      final ids = List.of(_waiting);
      _waiting.clear();
      final id = ids.removeLast();
      for (final other in ids) {
        _append('thinking', other,
            'This is handled together with the request after it.');
      }
      _saveTurns(_transcript.takeAll());
      if (_heard == 0) {
        _append('commentary', id,
            'The request could not be made out. Ask the person to repeat it.');
        continue;
      }
      final at = _clock.elapsedMilliseconds;
      _lap('the person stopped speaking ${at - _startedMs - _heardEnd}ms ago');
      _answering = true;
      _step = '';
      _delegation = id;
      _tellFrom = _now().add(progressAfter);
      LiveAnswer result;
      try {
        result = await answer(voiceHistory(history()),
            () => _saveTurns(_transcript.takeBeforeUser()), _onStep);
      } catch (e) {
        result = LiveAnswer(error: '${e.runtimeType}');
      }
      _answering = false;
      _lap('work took ${_clock.elapsedMilliseconds - at}ms');
      final spoken = spokenText(result.text);
      if (_waiting.isEmpty) _delegatedAt = null;
      if (result.stopped) _waiting.clear();
      // Nor is what comes next about a step any more.
      _transcript.answered(false);
      if (result.error != null) {
        _append(
            'commentary',
            id,
            'The request failed: ${spokenText(result.error!, maxTokens: 100)} '
                'Say plainly that it did not work. Do not claim that anything '
                'was done; the chat shows any step that was.');
      } else if (spoken.isEmpty) {
        _append(
            'commentary',
            id,
            'The work stopped without an answer, so it may not be finished. '
                'Say so, and that the chat shows the steps that were taken.');
      } else if (_waiting.isNotEmpty) {
        // Already out of date, perhaps: it is known, but not announced.
        _append(
            'thinking',
            id,
            'Outcome of the earlier request: $spoken\nA newer request is '
                'being worked on; wait for its outcome.');
      } else {
        _append('commentary', id, spoken);
        _transcript.answered();
        _resultAt = _clock.elapsedMilliseconds;
      }
      _changed();
    }
    _working = false;
    if (_end != null) _saveTurns(_transcript.takeAll());
    _changed();
  }

  /// The transcript trails the audio: a request can arrive before the words
  /// that make it up. Waits until no more come for a moment.
  Future<void> _wordsAreIn() async {
    const step = 50;
    var quiet = 0;
    var before = _heard;
    for (var waited = 0; _end == null; waited += step) {
      final heard = _transcript.turns.any((t) => t.role == 'user');
      if (heard ? quiet >= 350 || waited >= 1500 : waited >= 2500) break;
      await Future<void>.delayed(const Duration(milliseconds: step));
      quiet = _heard == before ? quiet + step : 0;
      before = _heard;
    }
  }

  void _saveTurns(List<LiveTurn> turns) {
    for (final t in turns) {
      final text = LiveTranscript.textOf(t);
      if (text.isNotEmpty) save(_entry(t, text));
    }
  }

  ChatEntry _entry(LiveTurn t, String text) => ChatEntry(
        id: '$liveTurnPrefix$_number-${t.id}',
        role: t.role,
        createdAt: _now().millisecondsSinceEpoch,
        parts: [TextPart(text)],
      );

  // --- The end ---------------------------------------------------------------

  /// Ends the call. The microphone is off at once; [closed] tells when the
  /// server confirmed.
  void hangUp() => _finish(LiveEnd.done);

  /// The hang-up button on the screen was tapped (see [tapGuard]).
  void tapHangUp() {
    if (!_fresh.isActive) hangUp();
  }

  /// The screen is going away: the call ends, what was said is saved, work
  /// under way finishes, and nothing new begins.
  void leave() {
    if (_left) return;
    if (_begun) _finish(LiveEnd.done);
    _left = true;
    _saveTurns(_transcript.takeAll());
  }

  void _finish(LiveEnd why, {bool confirmed = false}) {
    if (_end != null) return;
    _end = why;
    _endedAt = _now();
    for (final t in [_fresh, _tick, _startLimit, _drain, _bargeIn]) {
      t?.cancel();
    }
    level.value = 0;
    unawaited(_audioEvents?.cancel());
    unawaited(audio.stop());
    _lap('ended: ${why.name} after ${elapsed.inSeconds}s');
    if (!_working) _saveTurns(_transcript.takeAll());
    unawaited(_close(confirmed));
    _changed();
  }

  Future<void> _close(bool confirmed) async {
    final socket = _socket;
    if (socket != null) {
      if (_started && !confirmed) {
        final done = _finalized = Completer<void>();
        _send({'type': 'session.close'});
        await done.future
            .timeout(closeTimeout, onTimeout: () => _lap('end not confirmed'));
        _finalized = null;
      }
      unawaited(_messages?.cancel());
      try {
        await socket.close().timeout(const Duration(seconds: 5));
      } catch (_) {}
    }
    if (!_closed.isCompleted) _closed.complete();
  }
}
