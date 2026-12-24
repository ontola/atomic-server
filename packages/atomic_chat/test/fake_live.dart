import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:atomic_chat/atomic_chat.dart';

/// The other end of a live call: what the app sent, and what it hears.
class FakeSocket implements LiveSocket {
  final sent = <Map<String, dynamic>>[];
  final _in = StreamController<dynamic>();
  bool closed = false;

  @override
  String? closeReason;
  @override
  Stream<dynamic> get messages => _in.stream;
  @override
  void send(String text) => sent.add(jsonDecode(text) as Map<String, dynamic>);
  @override
  Future<void> close() async => closed = true;

  void say(String type, [Map<String, dynamic> more = const {}]) =>
      _in.add(jsonEncode({'type': type, ...more}));
  void started() => say('session.started');
  void heard(String text, int start, int end) => say(
      'session.input_transcript.delta',
      {'delta': text, 'start_ms': start, 'end_ms': end});
  void spoke(String text, int start, int end) => say(
      'session.output_transcript.delta',
      {'delta': text, 'start_ms': start, 'end_ms': end});
  void sound(int ms, {int level = 9000}) {
    final pcm = Int16List(liveSampleRate * ms ~/ 1000);
    for (var i = 0; i < pcm.length; i++) {
      pcm[i] = i.isEven ? level : -level;
    }
    say('session.output_audio.delta',
        {'delta': base64Encode(pcm.buffer.asUint8List())});
  }

  void delegate(String id) => say('session.delegation.created', {
        'offset_ms': 0,
        'delegation': {'id': id, 'target': 'client'},
      });
  void error(String code, [String? event]) => say('error', {
        'error': {'code': code, 'message': 'x', 'client_event_id': event},
      });

  /// The connection drops.
  Future<void> drop([String? reason]) {
    closeReason = reason;
    return _in.close();
  }

  List<Map<String, dynamic>> of(String type) => [
        for (final e in sent)
          if (e['type'] == type) e
      ];
}

class FakeLiveAudio implements LiveAudio {
  FakeLiveAudio({this.has = true, this.refuse});
  bool has;
  LiveAudioFailure? refuse;
  int starts = 0, stops = 0, flushes = 0;
  final played = <Uint8List>[];
  LiveAudioNotice? notice;
  final controller = StreamController<LiveAudioEvent>.broadcast();

  bool get on => starts > stops;

  @override
  Future<bool> available() async => has;
  @override
  Future<void> start(LiveAudioNotice notice) async {
    this.notice = notice;
    starts++;
    final why = refuse;
    if (why != null) {
      stops++;
      throw LiveAudioException(why);
    }
  }

  @override
  Stream<LiveAudioEvent> get events => controller.stream;
  @override
  void play(Uint8List pcm) => played.add(pcm);
  @override
  void flush() => flushes++;
  @override
  Future<void> stop() async => stops = starts;

  void mic([int level = 6000]) {
    final pcm = Int16List(960)..fillRange(0, 960, level);
    controller.add(LiveMicFrame(pcm.buffer.asUint8List()));
  }
}
