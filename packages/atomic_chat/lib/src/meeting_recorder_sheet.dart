import 'dart:async';

import 'package:atomic_sync_ui/atomic_sync_ui.dart'
    show AtomicSpinner, ErrorText, tOf;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'hosted_ai.dart';
import 'hosted_voice.dart';
import 'meeting_recorder.dart';
import 'mic_waveform.dart';

/// One confirmed action on the meeting's Notes page. A transcript requests
/// a draft instead of the microphone. The native account never leaves Dart.
class MeetingRecorderSheet extends StatefulWidget {
  final Future<HostedAi?> Function() getAi;
  final Future<void> closed;
  final Future<void> Function(String text, int at) onLine;
  final Future<void> Function(bool recording) onRecordingChange;
  final String? transcript;
  final String notes;

  @visibleForTesting
  static PcmRecorder Function()? recorderFactory;

  const MeetingRecorderSheet({
    super.key,
    required this.getAi,
    required this.closed,
    required this.onLine,
    required this.onRecordingChange,
    required this.transcript,
    required this.notes,
  });

  @override
  State<MeetingRecorderSheet> createState() => _MeetingRecorderSheetState();
}

enum _Phase { checking, ready, starting, listening, finishing, failed }

class _MeetingRecorderSheetState extends State<MeetingRecorderSheet>
    with WidgetsBindingObserver {
  _Phase _phase = _Phase.checking;
  HostedAi? _ai;
  MeetingRecorder? _recorder;
  Timer? _timer;
  String? _error;
  // This device remembers the recorder's responsibility, never anyone's consent.
  static const _responsibilityKey =
      'meeting_recording_responsibility_acknowledged';
  SharedPreferences? _prefs;
  bool _checked = false;
  bool get _acknowledged => _prefs?.get(_responsibilityKey) == true;
  bool get _canStart => _draft || _acknowledged || _checked;
  bool _closed = false;
  Future<void> _delivered = Future.value();
  bool get _draft => widget.transcript != null;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    widget.closed.then((_) => _finish(false));
    _check();
  }

  Future<void> _check() async {
    try {
      final ai = await widget.getAi();
      if (!mounted || _closed) return;
      if (ai == null || !ai.available) {
        _fail(tOf(context)('Sign in or add an OpenRouter key in AI settings.'));
        return;
      }
      _ai = ai;
      if (!_draft) {
        try {
          _prefs = await SharedPreferences.getInstance();
        } catch (_) {
          // Ask again when device preferences are unavailable.
        }
        if (!mounted || _closed) return;
      }
      setState(() => _phase = _Phase.ready);
    } catch (_) {
      if (mounted) _fail(tOf(context)('Could not reach your account.'));
    }
  }

  void _fail(String message) {
    if (_closed) return;
    _endTimer();
    setState(() {
      _phase = _Phase.failed;
      _error = message;
    });
  }

  void _deliver(Future<void> Function() send) {
    _delivered = _delivered.then((_) async {
      if (!_closed) await send();
    }).catchError((_) {
      if (!mounted || _closed) return;
      _fail(tOf(context)('Could not save the transcript.'));
      unawaited(_recorder?.dispose());
    });
  }

  Future<void> _start() async {
    if (_phase != _Phase.ready || !_canStart) return;
    final ai = _ai!;
    setState(() => _phase = _Phase.starting);
    try {
      if (_checked) {
        try {
          await _prefs?.setBool(_responsibilityKey, true);
        } catch (_) {
          // The acknowledgment still applies to this recording.
        }
        if (_closed) return;
      }
      if (!ai.consent) await ai.enable();
      if (_closed) return;
      if (_draft) {
        final minutes = await ai.draftMeetingMinutes(
            widget.transcript!.trim(), widget.notes.trim(),
            cancelled: () => _closed);
        _finish(minutes);
        return;
      }
      final availability = await accountVoiceAvailability(ai);
      if (_closed) return;
      if (!availability.ok) {
        _fail(availability.reason!);
        return;
      }
      final recorder = _recorder = MeetingRecorder(
        ai: ai,
        recorder: MeetingRecorderSheet.recorderFactory?.call(),
        onError: _fail,
        onLine: (text, at) => _deliver(() => widget.onLine(text, at)),
        onRecordingChange: (active) {
          // A disconnected mic can stop before the last transcript arrives.
          if (!active && !_closed && _phase == _Phase.listening) {
            _endTimer();
            setState(() => _phase = _Phase.finishing);
          }
          _deliver(() => widget.onRecordingChange(active));
        },
      );
      await recorder.start();
      if (_closed || _phase != _Phase.starting) return;
      unawaited(_keepScreenOn(true));
      _timer =
          Timer.periodic(const Duration(seconds: 1), (_) => setState(() {}));
      setState(() => _phase = _Phase.listening);
    } catch (e) {
      if (!mounted || _closed) return;
      _fail(_draft
          ? tOf(context)(
              'Could not draft minutes. Check your AI settings and try again.')
          : hostedVoiceMessage(e));
    }
  }

  // Keep the live timer visible when the phone is on a meeting table.
  // Other hosts of atomic_chat can omit this channel.
  Future<void> _keepScreenOn(bool enabled) async {
    const channel = OptionalMethodChannel('atomic_chat/meeting');
    try {
      await channel.invokeMethod<void>('setKeepScreenOn', enabled);
    } on PlatformException {
      // Recording can continue without an idle timer override.
    }
  }

  void _endTimer() {
    if (_timer == null) return;
    _timer!.cancel();
    _timer = null;
    unawaited(_keepScreenOn(false));
  }

  Future<void> _stop() async {
    if (_closed || _phase != _Phase.listening) return;
    _endTimer();
    setState(() => _phase = _Phase.finishing);
    try {
      await _recorder!.stop();
      await _delivered;
      if (_phase == _Phase.finishing) _finish(true);
    } catch (e) {
      _fail(hostedVoiceMessage(e));
    }
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.hidden ||
        state == AppLifecycleState.paused) {
      if (_phase == _Phase.starting && !_draft) _finish(false);
      unawaited(_stop());
    }
  }

  void _finish(Object? result) {
    if (_closed) return;
    _closed = true;
    _endTimer();
    unawaited(_recorder?.dispose());
    _recorder = null;
    Navigator.of(context).pop(result);
  }

  @override
  void dispose() {
    _closed = true;
    _endTimer();
    WidgetsBinding.instance.removeObserver(this);
    unawaited(_recorder?.dispose());
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final t = tOf(context);
    final ai = _ai;
    final seconds = _timer?.tick ?? 0;
    final listening = _phase == _Phase.listening;
    final finishing = _phase == _Phase.finishing;
    return PopScope(
      canPop: false,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop && !listening && !finishing) _finish(false);
      },
      child: SafeArea(
        top: false,
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(20),
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            SizedBox(
                width: double.infinity,
                child: Text(
                  _draft ? t('Draft minutes') : t('Microphone only'),
                  textAlign: TextAlign.center,
                  style: Theme.of(context).textTheme.titleLarge,
                )),
            const SizedBox(height: 16),
            if (_error != null)
              ErrorText(t(_error!))
            else if (listening)
              Row(mainAxisAlignment: MainAxisAlignment.center, children: [
                Icon(Icons.mic, color: Theme.of(context).colorScheme.error),
                const SizedBox(width: 8),
                Text(
                    '${seconds ~/ 60}:${(seconds % 60).toString().padLeft(2, '0')}',
                    style: Theme.of(context).textTheme.headlineMedium),
              ])
            else if (finishing)
              Text(t('Finishing transcript…'))
            else if (_phase != _Phase.ready || ai == null)
              const AtomicSpinner()
            else if (_draft)
              Text(ai.ownKey
                  ? t('Send the transcript and meeting notes to your AI model using your OpenRouter key?')
                  : t('Send the transcript and meeting notes to your AI model using Atomic credits?'))
            else ...[
              Text(ai.ownKey
                  ? t('Audio goes to OpenRouter for transcription using your key.')
                  : t('Audio goes to Whisper via OpenRouter using Atomic credits.')),
              const SizedBox(height: 8),
              Text(t(
                  'Atomic saves only the transcript. Everyone who can read this meeting can see it.')),
              if (!_acknowledged)
                CheckboxListTile(
                  contentPadding: EdgeInsets.zero,
                  controlAffinity: ListTileControlAffinity.leading,
                  title: Text(t(
                      'I understand that I’m responsible for getting permission to record and transcribe each meeting.')),
                  value: _checked,
                  onChanged: (value) =>
                      setState(() => _checked = value == true),
                ),
            ],
            if (listening && _recorder != null) ...[
              const SizedBox(height: 12),
              _MeetingInput(recorder: _recorder!),
            ],
            const SizedBox(height: 16),
            Wrap(alignment: WrapAlignment.center, spacing: 8, children: [
              if (!listening)
                TextButton(
                  onPressed: () =>
                      _finish(_error != null && _draft ? null : false),
                  child: Text(_error != null
                      ? t('Close')
                      : finishing
                          ? t('Discard pending audio')
                          : t('Cancel')),
                ),
              if (listening)
                FilledButton.icon(
                  onPressed: _stop,
                  icon: const Icon(Icons.stop),
                  label: Text(t('Stop listening')),
                ),
              if (_phase == _Phase.ready)
                FilledButton(
                  onPressed: _canStart ? _start : null,
                  child: Text(ai?.consent == false
                      ? _draft
                          ? t('Turn on AI and continue')
                          : t('Turn on AI and start listening')
                      : _draft
                          ? t('Draft minutes')
                          : t('Start listening')),
                ),
            ]),
          ]),
        ),
      ),
    );
  }
}

enum _Signal { listening, quiet, stalled }

/// Read from the same PCM frames used for transcription. A wall clock also
/// advances the waveform when the device stops delivering frames entirely.
class _MeetingInput extends StatefulWidget {
  const _MeetingInput({required this.recorder});

  final MeetingRecorder recorder;

  @override
  State<_MeetingInput> createState() => _MeetingInputState();
}

class _MeetingInputState extends State<_MeetingInput> {
  static const _period = Duration(milliseconds: 100);
  static const _timeout = Duration(seconds: 5);
  final _levels = <double>[];
  late final Timer _timer;
  Duration _lastFrame = Duration.zero, _lastSound = Duration.zero;
  _Signal _signal = _Signal.listening;

  @override
  void initState() {
    super.initState();
    _timer = Timer.periodic(_period, _sample);
  }

  @override
  void dispose() {
    _timer.cancel();
    super.dispose();
  }

  void _sample(Timer timer) {
    final elapsed = _period * timer.tick;
    final level = widget.recorder.takeInputLevel();
    if (level != null) _lastFrame = elapsed;
    if ((level ?? 0) > 0) _lastSound = elapsed;
    final signal = elapsed - _lastFrame >= _timeout
        ? _Signal.stalled
        : elapsed - _lastSound >= _timeout
            ? _Signal.quiet
            : _Signal.listening;
    // Let recent sound scroll off, then skip redraws in a quiet room.
    if (signal == _signal && (level ?? 0) == 0 && !_levels.any((v) => v > 0)) {
      return;
    }
    setState(() {
      _signal = signal;
      _levels.add(level ?? 0);
      if (_levels.length > MicWaveform.count) _levels.removeAt(0);
    });
  }

  @override
  Widget build(BuildContext context) {
    final t = tOf(context);
    return Column(mainAxisSize: MainAxisSize.min, children: [
      RepaintBoundary(child: MicWaveform(levels: _levels)),
      Semantics(
        liveRegion: _signal != _Signal.listening,
        child: Text(
          switch (_signal) {
            _Signal.listening => t('Keep this screen open and awake.'),
            _Signal.quiet => t('No sound detected. Check your microphone.'),
            _Signal.stalled =>
              t('No microphone input. Stop and start listening again.'),
          },
          textAlign: TextAlign.center,
        ),
      ),
    ]);
  }
}
