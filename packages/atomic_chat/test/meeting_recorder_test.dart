import 'dart:async';
import 'dart:typed_data';

import 'package:atomic_chat/src/hosted_ai.dart';
import 'package:atomic_chat/src/hosted_voice.dart';
import 'package:atomic_chat/src/meeting_recorder.dart';
import 'package:flutter_test/flutter_test.dart';

class _Mic implements PcmRecorder {
  final audio = StreamController<Uint8List>.broadcast(sync: true);
  Future<bool> permission = Future.value(true);
  Future<void>? opening;
  Uint8List? tail;
  bool opened = false, disposed = false;
  int stops = 0;

  @override
  Future<bool> hasPermission() => permission;

  @override
  Future<Stream<Uint8List>> start() async {
    opened = true;
    await opening;
    return audio.stream;
  }

  @override
  Future<void> stop() async {
    stops++;
    if (tail != null) audio.add(tail!);
    await audio.close();
  }

  @override
  Future<void> dispose() async => disposed = true;
}

Uint8List _frames(int frames, {bool silent = false}) {
  final bytes = Uint8List(frames * 1024);
  if (!silent) bytes.fillRange(0, bytes.length, 32);
  return bytes;
}

void main() {
  late _Mic mic;
  late MeetingRecorder session;
  late List<Uint8List> requests;
  late List<(String, int)> lines;
  late List<bool> recording;
  late List<String> errors;
  late Future<String> Function() transcribe;

  setUp(() {
    mic = _Mic();
    requests = [];
    lines = [];
    recording = [];
    errors = [];
    transcribe = () async => ' line ${requests.length} ';
    session = MeetingRecorder(
      ai: HostedAi(
        status: {'enabled': true, 'consent': true},
        stream: (_, __) => const Stream.empty(),
        enable: () async => {},
        transcribe: (wav, {language}) {
          requests.add(wav);
          return transcribe();
        },
      ),
      recorder: mic,
      onRecordingChange: recording.add,
      onLine: (text, at) => lines.add((text, at)),
      onError: errors.add,
    );
  });
  tearDown(() => session.dispose());

  test('meter retains brief peaks across chunks separately from silence',
      () async {
    await session.start();
    expect(session.takeInputLevel(), isNull);
    final voice = _frames(1);
    mic.audio.add(voice.sublist(0, 77));
    expect(session.takeInputLevel(), isNull);
    mic.audio.add(voice.sublist(77));
    mic.audio.add(_frames(2, silent: true));
    expect(session.takeInputLevel(), pcmLevel(voice));
    expect(session.takeInputLevel(), isNull);
    mic.audio.add(_frames(2, silent: true));
    expect(session.takeInputLevel(), 0);
    await session.stop();
    expect(requests, isEmpty);
  });

  test('splits on pauses, times by samples and drains the microphone tail',
      () async {
    final first = Completer<String>();
    transcribe =
        () => requests.length == 1 ? first.future : Future.value('two');
    final before = DateTime.now().millisecondsSinceEpoch;
    await session.start();
    expect(recording, [true]);
    mic.audio.add(_frames(15, silent: true));
    final voice = _frames(8);
    // Platform chunks need not be multiples of our frame size.
    mic.audio.add(voice.sublist(0, 77));
    mic.audio.add(voice.sublist(77));
    mic.audio.add(_frames(25, silent: true));
    mic.tail = _frames(10);
    final drained = session.stop();
    await Future<void>.delayed(Duration.zero);
    expect(mic.disposed, isTrue);
    expect(requests, hasLength(1));
    expect(recording, [true, false]);
    first.complete('  one  ');
    await drained;
    await session.stop();
    expect(mic.stops, 1);
    expect(recording, [true, false]);
    expect(lines.map((line) => line.$1), ['one', 'two']);
    expect(lines.first.$2, greaterThanOrEqualTo(before + 15 * 32));
    expect(lines.last.$2 - lines.first.$2, (8 + 25) * 32);
    final padding = _frames(6, silent: true);
    expect(requests.first,
        pcmWav(Uint8List.fromList([...padding, ...voice, ...padding])));
    expect(errors, isEmpty);
  });

  test(
      'ignores silence and clicks, caps audio at 20 seconds and retains the remainder',
      () async {
    await session.start();
    mic.audio.add(_frames(1));
    mic.audio.add(_frames(25, silent: true));
    expect(requests, isEmpty);
    mic.audio.add(_frames(625 + 8));
    await session.stop();
    expect(requests.map((wav) => wav.length), [44 + 20 * 32000, 44 + 8 * 1024]);
    expect(lines, hasLength(2));
  });

  test('denied permission fails start and never opens the mic', () async {
    mic.permission = Future.value(false);
    await expectLater(session.start(), throwsA(isA<VoiceTranscribeError>()));
    expect(mic.opened, isFalse);
    expect(recording, isEmpty);
    expect(mic.disposed, isTrue);
  });

  test('failed platform startup releases the recorder', () async {
    final opening = Completer<void>();
    mic.opening = opening.future;
    final started = session.start();
    await Future<void>.delayed(Duration.zero);
    opening.completeError(StateError('Device busy'));
    await expectLater(started, throwsA(isA<VoiceTranscribeError>()));
    expect(recording, isEmpty);
    expect(mic.disposed, isTrue);
    expect(requests, isEmpty);
  });

  test('an interrupted stream retains the last words and reports the stop',
      () async {
    await session.start();
    mic.audio.add(_frames(6));
    await mic.audio.close();
    await Future<void>.delayed(Duration.zero);
    expect(mic.disposed, isTrue);
    expect(lines.single.$1, 'line 1');
    expect(errors.single, contains('microphone stopped'));
    expect(recording, [true, false]);
  });

  test('leaving during the permission prompt prevents a late start', () async {
    final permission = Completer<bool>();
    mic.permission = permission.future;
    final start = session.start();
    await session.dispose();
    permission.complete(true);
    await start;
    expect(mic.opened, isFalse);
  });

  test('leaving during platform startup releases the late recording', () async {
    final opening = Completer<void>();
    mic.opening = opening.future;
    final start = session.start();
    await Future<void>.delayed(Duration.zero);
    expect(mic.opened, isTrue);
    final cancelled = session.dispose();
    opening.complete();
    await Future.wait([start, cancelled]);
    expect(recording, isEmpty);
    expect(mic.stops, 1);
    expect(mic.disposed, isTrue);
    expect(requests, isEmpty);
  });

  test('disposal drops queued speech and ignores an in-flight reply', () async {
    final reply = Completer<String>();
    transcribe = () => reply.future;
    await session.start();
    mic.audio.add(_frames(625 * 2));
    await session.dispose();
    expect(mic.stops, 1);
    expect(recording, [true, false]);
    reply.complete('late');
    await Future<void>.delayed(Duration.zero);
    expect(requests, hasLength(1));
    expect(lines, isEmpty);
    expect(errors, isEmpty);
  });

  test('failed transcription stops the mic, reports once and never retries',
      () async {
    transcribe = () async => throw const VoiceTranscribeError('No credits.');
    await session.start();
    mic.audio.add(_frames(625 + 5));
    await Future<void>.delayed(Duration.zero);
    expect(mic.stops, 1);
    await session.stop();
    expect(requests, hasLength(1));
    expect(errors, ['No credits.']);
    expect(recording, [true, false]);
  });

  test('stops at a bounded backlog and drains serially', () async {
    final reply = Completer<String>();
    transcribe = () => reply.future;
    await session.start();
    for (var i = 0; i < 10; i++) {
      mic.audio.add(_frames(5));
      mic.audio.add(_frames(25, silent: true));
    }
    await Future<void>.delayed(Duration.zero);
    expect(mic.stops, 1);
    expect(requests, hasLength(1));
    reply.complete('ok');
    await session.stop();
    expect(requests, hasLength(6));
    expect(lines, hasLength(6));
    expect(errors.single, contains('fell behind'));
  });
}
