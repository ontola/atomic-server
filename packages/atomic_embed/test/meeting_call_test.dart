import 'dart:convert';

import 'package:atomic_sync_ui/atomic_sync_ui.dart'
    show AtomicCallRefusal, AtomicCallRefused;
import 'package:atomic_embed/atomic_embed.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

/// A call page that needs no web view; keeps what the call sends back.
class _Page implements WarmPage {
  final scripts = <String>[];
  @override
  bool get isReady => true;
  @override
  Future<void> get whenReady async {}
  @override
  set onMessage(void Function(String)? handler) {}
  @override
  set onLoaded(VoidCallback? handler) {}
  @override
  Future<void> runJavaScript(String script) async => scripts.add(script);
  @override
  Future<Object> runJavaScriptReturningResult(String script) async => false;
  @override
  Widget build() => const SizedBox();
  @override
  void release() {}
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late _Page page;
  late void Function(String) send;

  setUp(() {
    MeetingCall.pageFactory = (url, onMessage) async {
      send = onMessage;
      return page = _Page();
    };
  });
  tearDown(() => MeetingCall.pageFactory = null);

  Future<String> ask(String method, List args) async {
    send(jsonEncode({'id': 7, 'method': method, 'args': args}));
    await pumpEventQueue();
    return page.scripts.last;
  }

  final room = 'ab' * 32;

  test('the page gets the LiveKit grant of the source', () async {
    final asked = <List<String>>[];
    final call = MeetingCall(
      call: (m, a) async => 'null',
      livekitToken: (meeting, name) async {
        asked.add([meeting, name]);
        return (url: 'wss://lk', token: 'jwt', hosted: true);
      },
    );
    await call.start('did:ad:meeting');
    final reply = await ask('livekitToken', [room, 'did:ad:agent:x']);
    expect(asked, [
      ['did:ad:meeting', 'did:ad:agent:x'],
    ]);
    expect(
      reply,
      'window.__atomicReply(7,true,${jsonEncode(jsonEncode({
            'url': 'wss://lk',
            'token': 'jwt',
            'hosted': true
          }))})',
    );
    call.dispose();
  });

  test('no grant is peer-to-peer, a refusal or a failure is no call', () async {
    final sources = <(LivekitTokenSource, Object?)>[
      ((m, n) async => null, null),
      (
        (m, n) async =>
            throw const AtomicCallRefused(AtomicCallRefusal.account),
        {'refused': 'account'},
      ),
      ((m, n) async => throw StateError('offline'), {'refused': 'later'}),
    ];
    for (final (source, answer) in sources) {
      final call = MeetingCall(
        call: (m, a) async => 'null',
        livekitToken: source,
      );
      await call.start('did:ad:meeting');
      expect(
        await ask('livekitToken', [room, '']),
        'window.__atomicReply(7,true,${jsonEncode(jsonEncode(answer))})',
      );
      call.dispose();
    }
  });

  test('a page cannot make a call that is only for the app', () async {
    final asked = <String>[];
    final call = MeetingCall(
      call: (m, a) async {
        asked.add(m);
        return '1';
      },
      livekitToken: (m, n) async => null,
    );
    await call.start('did:ad:meeting');
    expect(
      await ask('accessStatementRequest', ['https://x', 'm', 'read', 'n']),
      startsWith('window.__atomicReply(7,false,'),
    );
    expect(await ask('getAgent', []), 'window.__atomicReply(7,true,"1")');
    expect(asked, ['getAgent']);
    call.dispose();
  });

  test('the page tells how the call is carried', () async {
    final call = MeetingCall(
      call: (m, a) async => 'null',
      livekitToken: (m, n) async => null,
    );
    await call.start('did:ad:meeting');
    expect(call.transport, isNull);
    await ask('callTransport', ['livekit']);
    expect(call.transport, CallTransport.livekit);
    await ask('callTransport', ['mesh']);
    expect(call.transport, CallTransport.mesh);
    call.leave();
    expect(call.transport, isNull);
    call.dispose();
  });

  group('the call over the app', () {
    late MeetingCall call;

    Future<void> show(WidgetTester tester, {required bool expanded}) async {
      call = MeetingCall(
        call: (m, a) async => 'null',
        livekitToken: (m, n) async => null,
      );
      addTearDown(call.dispose);
      await call.start('did:ad:meeting', expanded: expanded);
      await tester.pumpWidget(
        MaterialApp(
          home: Stack(children: [MeetingCallOverlay(call: call)]),
        ),
      );
      await tester.pump();
    }

    for (final expanded in [true, false]) {
      testWidgets(
          'its buttons have a name and room to touch, '
          '${expanded ? 'full screen' : 'as a tile'}', (tester) async {
        final handle = tester.ensureSemantics();
        await show(tester, expanded: expanded);
        await expectLater(tester, meetsGuideline(labeledTapTargetGuideline));
        await expectLater(tester, meetsGuideline(androidTapTargetGuideline));
        handle.dispose();
      });
    }

    testWidgets('a screen reader can expand the tile', (tester) async {
      final handle = tester.ensureSemantics();
      await show(tester, expanded: false);
      expect(
        tester.getSemantics(find.bySemanticsLabel('Expand call')),
        isSemantics(isButton: true, hasTapAction: true),
      );
      handle.dispose();
    });

    testWidgets('the keyboard can expand, minimize and leave', (tester) async {
      await show(tester, expanded: false);
      Future<void> press(LogicalKeyboardKey key) async {
        await tester.sendKeyEvent(key);
        await tester.pump();
      }

      bool on(String key) => _focusIsIn(tester, key);
      Future<void> tabTo(String key) async {
        for (var i = 0; i < 6 && !on(key); i++) {
          await press(LogicalKeyboardKey.tab);
        }
        expect(on(key), isTrue, reason: key);
      }

      await tabTo('meeting-call-tile');
      await press(LogicalKeyboardKey.enter);
      expect(call.expanded, isTrue);
      await tabTo('meeting-call-collapse');
      await press(LogicalKeyboardKey.enter);
      expect(call.expanded, isFalse);
      await tabTo('meeting-call-leave');
      await press(LogicalKeyboardKey.enter);
      expect(call.active, isFalse);
    });

    testWidgets('dragging still moves the tile', (tester) async {
      await show(tester, expanded: false);
      final tile = find.byKey(const ValueKey('meeting-call-tile'));
      final before = tester.getTopLeft(tile);
      await tester.drag(tile, const Offset(-120, 90));
      await tester.pump();
      expect(tester.getTopLeft(tile), isNot(before));
      expect(call.expanded, isFalse);
    });
  });
}

/// Whether the keyboard focus is inside the widget with [key].
bool _focusIsIn(WidgetTester tester, String key) {
  final found = find.byKey(ValueKey(key)).evaluate();
  final focused = FocusManager.instance.primaryFocus?.context;
  if (found.isEmpty || focused == null) return false;
  var inside = focused == found.first;
  focused.visitAncestorElements((e) {
    inside = inside || e == found.first;
    return !inside;
  });
  return inside;
}
