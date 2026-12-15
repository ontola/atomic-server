import 'dart:async';
import 'dart:convert';

import 'package:atomic_chat/atomic_chat.dart';
import 'package:atomic_chat/src/meeting_recorder_sheet.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'hosted_voice_test.dart' show FakeRecorder, pcm;
import 'resource_view_test.dart' show FakePage;
import 'unimplemented_api.dart';

const _subject = 'atomic:meeting';

class _Api extends UnimplementedApi {
  int lookups = 0;
  bool own = false;
  bool aiConsent = true;
  bool enabled = true;
  late final transcript = Completer<String>();
  final prompts = <String>[];

  @override
  Future<HostedAi?> hostedAi() async {
    lookups++;
    return HostedAi(
      status: {'enabled': true, 'consent': aiConsent, 'model': 'test'},
      ownKey: own,
      enable: () async => {'enabled': true, 'consent': true, 'model': 'test'},
      voiceStatus: () async => {'enabled': enabled},
      transcribe: (wav, {language}) => transcript.future,
      stream: (messages, model) {
        prompts.add(messages.last['content']!);
        return Stream.value('## Decisions\n- Ship "today".');
      },
    );
  }
}

void main() {
  const channel = MethodChannel('atomic_chat/meeting');
  final screen = <bool>[];
  late FakePage page;
  late FakeRecorder mic;
  late _Api api;
  const started =
      'window.atomicEmbed?.meetingRecordingChanged?.("$_subject",true)';
  const stopped =
      'window.atomicEmbed?.meetingRecordingChanged?.("$_subject",false)';
  Iterable<String> recordingEvents() =>
      page.scripts.where((s) => s.contains('meetingRecordingChanged'));

  setUp(() {
    SharedPreferences.setMockInitialValues({});
    screen.clear();
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
      if (call.method == 'setKeepScreenOn') screen.add(call.arguments as bool);
      return null;
    });
    ResourceView.pageFactory = (send) => page = FakePage(send);
    MeetingRecorderSheet.recorderFactory = () => mic;
    mic = FakeRecorder();
    api = _Api();
  });

  tearDown(() {
    ResourceView.pageFactory = null;
    MeetingRecorderSheet.recorderFactory = null;
  });

  Future<void> open(WidgetTester tester, {bool notes = true}) async {
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.pumpWidget(MaterialApp(
      theme: ThemeData(extensions: const [AppColors.light]),
      home: ResourceView(
          api: api, drive: 'drive', subject: _subject, webPage: notes),
    ));
    await tester.pumpAndSettle();
  }

  // Stream cancellation can complete in the root zone outside the fake clock.
  Future<void> drain(WidgetTester tester) async {
    await tester.pump();
    await tester.runAsync(() => Future<void>.delayed(Duration.zero));
  }

  Future<void> close(WidgetTester tester) async {
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(seconds: 6));
  }

  void request(int id,
      {String method = 'listenToMeeting',
      List<String> args = const [_subject]}) {
    page.send(jsonEncode({'id': id, 'method': method, 'args': args}));
  }

  Future<void> listen(WidgetTester tester) async {
    await open(tester);
    request(1);
    await tester.pumpAndSettle();
    final start = find.widgetWithText(FilledButton, 'Start listening');
    expect(tester.widget<FilledButton>(start).onPressed, isNull);
    await tester.tap(find.byType(Checkbox));
    await tester.pumpAndSettle();
    expect(screen, isEmpty);
    expect(recordingEvents(), isEmpty);
    await tester.tap(start);
    await tester.pumpAndSettle();
  }

  testWidgets(
      'a real input waveform distinguishes stalled and quiet microphones',
      (tester) async {
    await listen(tester);
    final waveform = find.byKey(const Key('mic-waveform'));
    final bars =
        find.descendant(of: waveform, matching: find.byType(AnimatedContainer));
    const tick = Duration(milliseconds: 100);
    expect(waveform, findsOneWidget);
    final quiet = tester.getSize(bars.last).height;
    await tester.pump(const Duration(seconds: 5));
    expect(find.textContaining('No microphone input'), findsOneWidget);
    expect(tester.getSize(bars.last).height, quiet);

    mic.chunks.add(pcm(96, amplitude: 0));
    await tester.pump(tick);
    expect(find.textContaining('No microphone input'), findsNothing);
    expect(find.textContaining('No sound detected'), findsOneWidget);

    // Both levels fit into one second, before the first transcription.
    mic.chunks.add(pcm(96, amplitude: 0.02));
    await tester.pump(tick);
    expect(find.textContaining('No sound detected'), findsNothing);
    mic.chunks.add(pcm(96, amplitude: 0.25));
    await tester.pump(tick);
    final soft = tester.getSize(bars.last).height;
    expect(soft, greaterThan(quiet));
    await tester.pump(tick);
    expect(tester.getSize(bars.last).height, greaterThan(soft));
    expect(recordingEvents(), [started]);

    await tester.pump(const Duration(seconds: 6));
    await tester.pump(tick);
    expect(find.textContaining('No microphone input'), findsOneWidget);
    expect(tester.getSize(bars.last).height, quiet);
    await tester.tap(find.text('Stop listening'));
    await tester.pump();
    expect(waveform, findsNothing);
    await drain(tester);
    api.transcript.complete('');
    await tester.pumpAndSettle();
    await close(tester);
  });

  testWidgets(
      'remembers responsibility on this device but still requires an explicit start',
      (tester) async {
    await listen(tester);
    await close(tester);
    SharedPreferences.resetStatic();
    final prefs = await SharedPreferences.getInstance();
    expect(prefs.getKeys(), {'meeting_recording_responsibility_acknowledged'});
    expect(
        prefs.getBool('meeting_recording_responsibility_acknowledged'), true);

    api = _Api()..aiConsent = false;
    mic = FakeRecorder();
    await open(tester);
    request(2);
    await tester.pumpAndSettle();
    expect(find.byType(Checkbox), findsNothing);
    expect(find.textContaining('Whisper'), findsOneWidget);
    expect(find.text('Stop listening'), findsNothing);
    expect(screen, [true, false]);
    await tester.tap(find.text('Turn on AI and start listening'));
    await tester.pumpAndSettle();
    expect(find.text('Stop listening'), findsOneWidget);
    expect(screen, [true, false, true]);
    await close(tester);
  });

  testWidgets('checking then cancelling does not remember the acknowledgment',
      (tester) async {
    await open(tester);
    request(1);
    await tester.pumpAndSettle();
    await tester.tap(find.byType(Checkbox));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Cancel'));
    await tester.pumpAndSettle();
    request(2);
    await tester.pumpAndSettle();
    expect(find.textContaining('responsible for getting permission'),
        findsOneWidget);
    final start = find.widgetWithText(FilledButton, 'Start listening');
    expect(tester.widget<FilledButton>(start).onPressed, isNull);
    expect(screen, isEmpty);
    await close(tester);
  });

  testWidgets(
      'only visible Notes for the requested meeting can listen or draft',
      (tester) async {
    await open(tester, notes: false);
    request(1);
    request(2, method: 'draftMeetingMinutes', args: [_subject, 'a', 'b']);
    await tester.pumpAndSettle();
    expect(api.lookups, 0);
    expect(page.scripts, contains('window.__atomicReply(1,true,"false")'));
    expect(page.scripts, contains('window.__atomicReply(2,true,"false")'));
    expect(recordingEvents(), isEmpty);
    await close(tester);
  });

  testWidgets('declines a mismatched subject and overlapping sessions',
      (tester) async {
    await open(tester);
    request(1, args: ['other']);
    request(2);
    request(3);
    await tester.pumpAndSettle();
    expect(api.lookups, 1);
    expect(page.scripts, contains('window.__atomicReply(1,true,"false")'));
    expect(page.scripts, contains('window.__atomicReply(3,true,"false")'));
    expect(find.textContaining('Whisper'), findsOneWidget);
    await tester.tap(find.text('Cancel'));
    await tester.pumpAndSettle();
    expect(page.scripts, contains('window.__atomicReply(2,true,"false")'));
    await close(tester);
  });

  testWidgets(
      'stays on Notes while listening and delivers final text before replying',
      (tester) async {
    await listen(tester);
    expect(screen, [true]);
    expect(recordingEvents(), [started]);
    await tester.pump(const Duration(seconds: 2));
    expect(find.text('0:02'), findsOneWidget);
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    mic.chunks.add(pcm(900));
    await tester.tap(find.text('Stop listening'));
    await tester.pumpAndSettle();
    expect(mic.stops, 1);
    expect(screen, [true, false]);
    expect(find.text('Finishing transcript…'), findsOneWidget);
    expect(page.scripts.where((s) => s.contains('__atomicReply')), isEmpty);
    expect(recordingEvents(), [started, stopped]);
    const text = 'She said "test".\nNext line.';
    await drain(tester);
    api.transcript.complete(text);
    await tester.pumpAndSettle();
    final line =
        page.scripts.singleWhere((s) => s.contains('meetingTranscript'));
    expect(
        line,
        startsWith(
            'window.atomicEmbed?.meetingTranscript?.("$_subject",${jsonEncode(text)},'));
    expect(line, matches(RegExp(r',\d{13}\)$')));
    expect(page.scripts,
        containsAllInOrder([line, 'window.__atomicReply(1,true,"true")']));
    await close(tester);
  });

  testWidgets('backgrounding stops the microphone and drains the tail',
      (tester) async {
    await listen(tester);
    mic.chunks.add(pcm(700));
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
    await tester.pump();
    expect(mic.stops, 1);
    expect(screen, [true, false]);
    await drain(tester);
    api.transcript.complete('Last phrase');
    expect(recordingEvents(), [started, stopped]);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.pumpAndSettle();
    expect(page.scripts.any((s) => s.contains('Last phrase')), isTrue);
    expect(page.scripts, contains('window.__atomicReply(1,true,"true")'));
    await close(tester);
  });

  testWidgets(
      'a revoked meeting cancels, dropping late audio and settling both calls',
      (tester) async {
    await listen(tester);
    mic.chunks.add(pcm(900));
    request(2, method: 'stopMeetingRecording', args: ['other']);
    await tester.pump();
    expect(mic.stops, 0);
    request(3, method: 'stopMeetingRecording');
    await tester.pumpAndSettle();
    expect(mic.stops, 1);
    expect(screen, [true, false]);
    api.transcript.complete('Late');
    await tester.pump();
    expect(page.scripts.any((s) => s.contains('meetingTranscript')), isFalse);
    expect(page.scripts, contains('window.__atomicReply(1,true,"false")'));
    expect(page.scripts, contains('window.__atomicReply(3,true,"null")'));
    await close(tester);
  });

  testWidgets('denied permission leaves the meeting untouched', (tester) async {
    mic.allowed = false;
    await listen(tester);
    expect(find.text('Microphone permission is needed.'), findsOneWidget);
    expect(recordingEvents(), isEmpty);
    await close(tester);
  });

  testWidgets('refuses unavailable voice before opening a microphone',
      (tester) async {
    api.enabled = false;
    MeetingRecorderSheet.recorderFactory = () => throw StateError('unexpected');
    await listen(tester);
    expect(find.text('Voice is not on for your account.'), findsOneWidget);
    expect(screen, isEmpty);
    await close(tester);
  });

  testWidgets('a microphone failure restores normal screen timeout',
      (tester) async {
    await listen(tester);
    mic.chunks.add(pcm(900));
    mic.chunks.addError(StateError('microphone disconnected'));
    await drain(tester);
    await tester.pumpAndSettle();
    expect(recordingEvents(), [started, stopped]);
    expect(screen, [true, false]);
    expect(find.byKey(const Key('mic-waveform')), findsNothing);
    expect(find.text('Finishing transcript…'), findsOneWidget);
    api.transcript.complete('Last phrase');
    await tester.pumpAndSettle();
    expect(find.text('Microphone input failed.'), findsOneWidget);
    await close(tester);
    expect(screen, [true, false]);
  });

  testWidgets('removing the recording sheet releases the screen',
      (tester) async {
    await listen(tester);
    await close(tester);
    expect(screen, [true, false]);
  });

  testWidgets('a host without a screen channel can still record',
      (tester) async {
    tester.binding.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, null);
    await listen(tester);
    expect(find.text('Stop listening'), findsOneWidget);
    await close(tester);
    expect(mic.stops, 1);
  });

  testWidgets(
      'asks for personal-key confirmation and returns the draft as JSON text',
      (tester) async {
    api.own = true;
    await open(tester);
    request(1,
        method: 'draftMeetingMinutes', args: [_subject, 'Speech', 'Notes']);
    await tester.pumpAndSettle();
    expect(find.textContaining('your OpenRouter key'), findsOneWidget);
    expect(api.prompts, isEmpty);
    await tester.tap(find.widgetWithText(FilledButton, 'Draft minutes'));
    await drain(tester);
    await tester.pumpAndSettle();
    expect(api.prompts.single, contains('Speech'));
    expect(api.prompts.single, contains('Notes'));
    expect(recordingEvents(), isEmpty);
    expect(screen, isEmpty);
    const draft = '## Decisions\n- Ship "today".';
    expect(
        page.scripts,
        contains(
            'window.__atomicReply(1,true,${jsonEncode(jsonEncode(draft))})'));
    await close(tester);
  });
}
