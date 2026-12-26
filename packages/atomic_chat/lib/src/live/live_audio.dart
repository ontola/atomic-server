import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart'
    show EventChannel, MethodChannel, MissingPluginException, PlatformException;
import 'package:permission_handler/permission_handler.dart';

import '../hosted_voice.dart' show PluginPcmRecorder;

/// The format of a live call, in and out: mono signed 16-bit little endian
/// PCM at 24 kHz.
const liveSampleRate = 24000;

/// How long [bytes] of live audio last.
Duration liveAudioDuration(int bytes) =>
    Duration(microseconds: bytes * 1000000 ~/ (liveSampleRate * 2));

/// Why a call's audio did not start or stopped by itself.
enum LiveAudioFailure {
  /// The person did not allow the microphone.
  denied,

  /// Another app (a phone call) holds the sound, or took it.
  busy,

  /// The device could not start or lost its audio.
  failed,
}

class LiveAudioException implements Exception {
  const LiveAudioException(this.failure);
  final LiveAudioFailure failure;

  @override
  String toString() => 'LiveAudioException(${failure.name})';
}

/// What happens to a call's audio.
sealed class LiveAudioEvent {
  const LiveAudioEvent();
}

/// What the microphone heard: PCM in the live format, any whole number of
/// samples. Comes without a pause while the audio runs, silence included.
class LiveMicFrame extends LiveAudioEvent {
  const LiveMicFrame(this.pcm);
  final Uint8List pcm;
}

/// The audio is gone (a phone call, a lost device): the call cannot go on.
class LiveAudioLost extends LiveAudioEvent {
  const LiveAudioLost(this.failure);
  final LiveAudioFailure failure;
}

/// The person ended the call outside the app, on its notification.
class LiveAudioEndPressed extends LiveAudioEvent {
  const LiveAudioEndPressed();
}

/// Where the voice is heard now: `speaker`, `wired`, `bluetooth`, `earpiece`
/// (or a name of the implementation's own). For the log only.
class LiveAudioRouted extends LiveAudioEvent {
  const LiveAudioRouted(this.route);
  final String route;
}

/// The words of the notification that keeps a call going with the screen off.
typedef LiveAudioNotice = ({String title, String body, String end});

/// The microphone and the speaker of a live call: full duplex, with the
/// speaker's sound taken out of what the microphone hears. The phone's own is
/// [NativeLiveAudio]; a watch that sends its audio to the phone is another.
abstract interface class LiveAudio {
  /// Whether this device can do it at all. Asks the person nothing.
  Future<bool> available();

  /// Asks for what it needs and starts both directions. Throws a
  /// [LiveAudioException] with nothing left running. Listen to [events] first.
  Future<void> start(LiveAudioNotice notice);

  /// What happens from [start] until [stop].
  Stream<LiveAudioEvent> get events;

  /// Plays [pcm] after what is queued already. Never waits for the sound.
  void play(Uint8List pcm);

  /// Drops everything that was not heard yet and falls silent at once.
  void flush();

  /// Releases the microphone, the speaker, the route and the notification.
  /// Safe to call at any time, more than once, also while [start] runs.
  Future<void> stop();
}

/// [LiveAudio] of the phone, done by the host app's native side
/// (`LiveAudio.kt`, `LiveAudio.swift`) over [methods] and [frames]. A host
/// without it is simply not [available].
class NativeLiveAudio implements LiveAudio {
  NativeLiveAudio({Future<bool> Function()? permission})
      : _permission = permission ?? _askPermission;

  static const methods = MethodChannel('atomic_chat/live_audio');
  static const frames = EventChannel('atomic_chat/live_audio/events');

  final Future<bool> Function() _permission;
  bool _stopped = false;

  static Future<bool> _askPermission() async {
    final recorder = PluginPcmRecorder();
    final bool ok;
    try {
      ok = await recorder.hasPermission();
    } finally {
      unawaited(recorder.dispose());
    }
    // For the call's notification, with its End button. The call works
    // without it too.
    if (ok && defaultTargetPlatform == TargetPlatform.android) {
      try {
        await Permission.notification.request();
      } catch (_) {}
    }
    return ok;
  }

  @override
  Future<bool> available() async {
    if (kIsWeb) return false;
    try {
      return await methods.invokeMethod<bool>('available') ?? false;
    } on MissingPluginException {
      return false;
    } on PlatformException {
      return false;
    }
  }

  @override
  late final Stream<LiveAudioEvent> events = frames
      .receiveBroadcastStream()
      .map(_event)
      .where((e) => e != null)
      .cast<LiveAudioEvent>();

  static LiveAudioEvent? _event(Object? raw) {
    if (raw is Uint8List) return LiveMicFrame(raw);
    if (raw is! Map) return null;
    return switch (raw['event']) {
      'busy' => const LiveAudioLost(LiveAudioFailure.busy),
      'failed' => const LiveAudioLost(LiveAudioFailure.failed),
      'end' => const LiveAudioEndPressed(),
      'route' => LiveAudioRouted('${raw['route']}'),
      _ => null,
    };
  }

  @override
  Future<void> start(LiveAudioNotice notice) async {
    _stopped = false;
    if (!await _permission()) {
      throw const LiveAudioException(LiveAudioFailure.denied);
    }
    // Ended while the permission question was open.
    if (_stopped) throw const LiveAudioException(LiveAudioFailure.failed);
    try {
      await methods.invokeMethod<void>('start', {
        'title': notice.title,
        'body': notice.body,
        'end': notice.end,
      });
    } on PlatformException catch (e) {
      throw LiveAudioException(switch (e.code) {
        'denied' => LiveAudioFailure.denied,
        'busy' => LiveAudioFailure.busy,
        _ => LiveAudioFailure.failed,
      });
    }
    if (_stopped) {
      await _invoke('stop');
      throw const LiveAudioException(LiveAudioFailure.failed);
    }
  }

  @override
  void play(Uint8List pcm) => unawaited(_invoke('play', pcm));

  @override
  void flush() => unawaited(_invoke('flush'));

  @override
  Future<void> stop() {
    _stopped = true;
    return _invoke('stop');
  }

  static Future<void> _invoke(String method, [Object? arguments]) async {
    try {
      await methods.invokeMethod<void>(method, arguments);
    } on MissingPluginException {
      // No native side: nothing runs.
    } on PlatformException catch (e) {
      debugPrint('[voice] live audio $method failed: ${e.code}');
    }
  }
}
