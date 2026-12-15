import 'dart:async';
import 'dart:collection';
import 'dart:math' as math;
import 'dart:typed_data';

import 'hosted_ai.dart';
import 'hosted_voice.dart';

/// One foreground meeting. Keep the mic running while the previous utterance
/// is transcribed. Report microphone activity separately from final text.
class MeetingRecorder {
  MeetingRecorder({
    required this.ai,
    required this.onLine,
    required this.onRecordingChange,
    required this.onError,
    PcmRecorder? recorder,
  }) : _recorder = recorder ?? PluginPcmRecorder();

  final HostedAi ai;
  final void Function(String text, int at) onLine;
  final void Function(bool recording) onRecordingChange;
  final void Function(String message) onError;
  final PcmRecorder _recorder;

  // Match meetingCapture.ts. Frame boundaries depend on PCM sample counts,
  // never on the sizes or arrival times of the platform's stream events.
  static const _second = hostedSampleRate * 2;
  static const _frame = 512 * 2;
  static const _padding = 6 * _frame;
  static const _maxPending = 6;
  final _pcm = Uint8List(20 * _second);
  final _pending = Queue<({Uint8List wav, int at})>();
  int _started = 0, _elapsedBytes = 0, _at = 0;
  int _length = 0, _speech = 0, _quiet = 0;
  double? _peak;
  bool _used = false, _cancelled = false;
  String? _error;
  Future<Stream<Uint8List>>? _opening;
  StreamSubscription<Uint8List>? _subscription;
  Future<void>? _closing, _sending, _finished;

  /// Loudest 32 ms RMS level since the previous read. Zero means quiet
  /// frames arrived, null means the microphone supplied no frames.
  double? takeInputLevel() {
    final level = _peak;
    _peak = null;
    return level;
  }

  /// The host checks account availability and obtains consent before start.
  Future<void> start() async {
    if (_used || _closing != null) throw StateError('Recorder already used.');
    _used = true;
    try {
      if (!ai.available || !ai.consent || ai.transcribe == null) {
        throw const VoiceTranscribeError('Enable voice transcription first.');
      }
      if (!await _recorder.hasPermission()) {
        throw const VoiceTranscribeError('Microphone permission is needed.');
      }
      if (_closing != null) return;
      final stream = await (_opening = _recorder.start());
      if (_closing != null) return;
      _started = DateTime.now().millisecondsSinceEpoch;
      _subscription = stream.listen(
        _receive,
        onError: (Object _) => _interrupt('Microphone input failed.'),
        onDone: () {
          if (_closing == null) _interrupt('The microphone stopped.');
        },
      );
      onRecordingChange(true);
    } catch (e) {
      if (_closing != null) return;
      await dispose();
      if (e is VoiceTranscribeError) rethrow;
      throw const VoiceTranscribeError('Could not start the microphone.');
    }
  }

  void _receive(Uint8List bytes) {
    var offset = 0;
    while (offset < bytes.length && !_cancelled && _error == null) {
      final count = math.min(_frame - _length % _frame, bytes.length - offset);
      _pcm.setRange(_length, _length + count, bytes, offset);
      offset += count;
      _length += count;
      _elapsedBytes += count;
      if (_length % _frame != 0) continue;

      final frame = Uint8List.sublistView(_pcm, _length - _frame, _length);
      final level = pcmLevel(frame);
      _peak = math.max(_peak ?? 0, level);
      if (level > 0) {
        if (_speech == 0) {
          _at = _started + (_elapsedBytes - _frame) * 1000 ~/ _second;
        }
        _speech += _frame;
        _quiet = 0;
      } else if (_speech == 0) {
        // Keep a short lead-in to avoid cutting off the first syllable.
        if (_length > _padding) {
          _pcm.setRange(0, _padding, _pcm, _length - _padding);
          _length = _padding;
        }
        continue;
      } else {
        _quiet += _frame;
      }
      final pause = _length >= 12 * _second ? 8 : 25;
      if (_length == _pcm.length || _quiet >= pause * _frame) _flush();
    }
  }

  void _flush() {
    // Keep only whole 16-bit samples. Ignore short clicks and trim silence.
    final end = _length - _length % 2 - math.max<int>(0, _quiet - _padding);
    final speech = _speech;
    _length = _speech = _quiet = 0;
    if (speech < 3 * _frame) return;
    final wav = pcmWav(Uint8List.sublistView(_pcm, 0, end));
    _pending.add((wav: wav, at: _at));
    _sending ??= _drain();
    if (_pending.length >= _maxPending) {
      _interrupt('Listening stopped because transcription fell behind.');
    }
  }

  Future<void> _drain() async {
    try {
      while (_pending.isNotEmpty) {
        final chunk = _pending.first;
        final text = await ai.transcribe!(chunk.wav)
            .timeout(const Duration(seconds: 90));
        if (_cancelled) return;
        _pending.removeFirst();
        if (text.trim().isNotEmpty) onLine(text.trim(), chunk.at);
      }
    } catch (e) {
      // The provider may already have billed this request. Never resend it.
      _pending.clear();
      _length = _speech = _quiet = 0;
      _interrupt(hostedVoiceMessage(e));
    } finally {
      _sending = null;
    }
  }

  void _interrupt(String message) {
    if (_cancelled) return;
    _error ??= message;
    unawaited(stop());
  }

  Future<void> _release() async {
    try {
      if (_opening != null) {
        // A route may close during startup. The plugin delivers the last
        // bytes while stop closes the stream, so stay subscribed until then.
        await _opening;
        await _recorder.stop();
      }
    } catch (_) {
      _error ??= 'Could not stop the microphone normally.';
    }
    // Only a completed start acquired a subscription. Report its stop once,
    // even when a pending transcript still needs time to arrive.
    if (_subscription != null) onRecordingChange(false);
    try {
      await _subscription?.cancel();
    } finally {
      await _recorder.dispose();
    }
  }

  /// Release the device first and wait for the remaining lines, in order.
  Future<void> stop() => _finished ??= _finish();

  Future<void> _finish() async {
    await (_closing ??= _release());
    if (_cancelled) return;
    _flush();
    _pcm.fillRange(0, _pcm.length, 0);
    await _sending;
    if (!_cancelled && _error != null) onError(_error!);
  }

  /// Leaving the screen discards pending audio and ignores any late reply.
  Future<void> dispose() {
    _cancelled = true;
    _pending.clear();
    _pcm.fillRange(0, _pcm.length, 0);
    return _closing ??= _release();
  }
}
