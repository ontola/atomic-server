import 'package:atomic_chat/atomic_chat.dart';
import 'package:atomic_sync_ui/atomic_sync_ui.dart' show AtomicLocale, tFor;
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'unimplemented_api.dart';

Map<String, dynamic> _text(String t) => {
      'choices': [
        {
          'delta': {'content': t}
        }
      ]
    };

/// A bridge whose page holds [held]; keeping or undoing removes them.
class _ReviewBridge implements WebToolBridge, ReviewableBridge {
  _ReviewBridge(this.held);
  List<PendingChange> held;
  final decided = <String>[];

  @override
  Future<List<ToolDef>> listTools() async => const [];
  @override
  Future<String> systemPrompt() async => 'WEB PROMPT';
  @override
  Future<String> run(String name, Map<String, dynamic> args) async => '{}';

  @override
  Future<List<PendingChange>> pendingChanges() async => held;

  List<PendingChange> _drop(String verb, String? subject) {
    decided.add('$verb ${subject ?? 'all'}');
    held = [
      if (subject != null) ...held.where((c) => c.subject != subject),
    ];
    return held;
  }

  @override
  Future<List<PendingChange>> acceptChanges([String? subject]) async =>
      _drop('keep', subject);
  @override
  Future<List<PendingChange>> revertChanges([String? subject]) async =>
      _drop('undo', subject);
}

/// The host's own changes; some undone ones were changed since.
class _HostChanges extends _ReviewBridge implements PartialUndo {
  _HostChanges(super.held, {this.stays = const []});
  final List<PendingChange> stays;
  @override
  List<PendingChange> leftAlone = const [];
  bool fails = false;
  @override
  Future<List<PendingChange>> revertChanges([String? subject]) {
    if (fails) throw StateError('no');
    leftAlone = stays;
    return super.revertChanges(subject);
  }
}

class _Api extends UnimplementedApi {
  _Api(this.ai);
  final HostedAi ai;
  @override
  Future<HostedAi?> hostedAi() async => ai;
  @override
  Future<List<ChatMessage>> messages(String chat) async => const [];
  @override
  Future<String> newChat(String name) async => 'did:ad:chat';
  @override
  Future<void> addMessage(String chat, String role, String text) async {}
  @override
  Future<void> addEntry(String chat, String role, List<ChatPart> parts) async {}
}

HostedAi _ai({void Function()? onAsked}) => HostedAi(
      status: {'enabled': true, 'consent': true, 'model': 'm'},
      completions: (messages, model, tools) {
        onAsked?.call();
        return Stream.value(_text('Done.'));
      },
      enable: () async => {},
    );

const _two = [
  PendingChange(subject: 'did:ad:a', title: 'Plan', summary: 'Changed name'),
  PendingChange(subject: 'did:ad:b', title: 'Notes', summary: 'Changed text'),
];

Future<void> _send(WidgetTester tester, String text) async {
  await tester.enterText(find.byType(TextField), text);
  await tester.pump();
  await tester.tap(find.byTooltip(tFor(AtomicLocale.override ?? 'en')('Send')));
  await tester.pumpAndSettle();
}

Future<_ReviewBridge> _open(WidgetTester tester,
    {_HostChanges? changes, bool undoOnly = false}) async {
  final bridge = _ReviewBridge([]);
  // The first answer makes the edits.
  final made = changes?.held;
  changes?.held = [];
  var asked = false;
  void edit() {
    if (asked) return;
    asked = true;
    bridge.held = List.of(_two);
    changes?.held = made!;
  }

  await tester.pumpWidget(MaterialApp(
    theme: ThemeData(extensions: [AppColors.light]),
    home: const Text('home'),
  ));
  tester.state<NavigatorState>(find.byType(Navigator)).push(
      MaterialPageRoute<void>(
          builder: (_) => ChatScreen(
              api: _Api(_ai(onAsked: edit)),
              toolBridge: bridge,
              changes: changes,
              undoOnly: undoOnly)));
  await tester.pumpAndSettle();
  // An answer ends: the screen asks the page what it holds.
  await _send(tester, 'Edit it');
  return bridge;
}

const _lamp =
    PendingChange(subject: 'did:ad:lamp', title: 'Lamp', summary: 'Added');
// The page changed this one too.
const _hostPlan =
    PendingChange(subject: 'did:ad:a', title: 'Plan', summary: 'Changed size');

void main() {
  testWidgets('no bar without pending changes', (tester) async {
    final bridge = _ReviewBridge([]);
    await tester.pumpWidget(MaterialApp(
      theme: ThemeData(extensions: [AppColors.light]),
      home: ChatScreen(api: _Api(_ai()), toolBridge: bridge),
    ));
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField), 'Hi');
    await tester.pump();
    await tester.tap(find.byTooltip('Send'));
    await tester.pumpAndSettle();
    expect(find.textContaining('by AI'), findsNothing);
  });

  testWidgets('the bar counts the changes; the sheet keeps or undoes one',
      (tester) async {
    final bridge = await _open(tester);
    expect(find.text('2 changes by AI'), findsOneWidget);

    await tester.tap(find.text('Review'));
    await tester.pumpAndSettle();
    expect(find.text('Plan'), findsOneWidget);
    expect(find.text('Changed text'), findsOneWidget);

    await tester.tap(find.text('Keep').first);
    await tester.pumpAndSettle();
    expect(bridge.decided, ['keep did:ad:a']);
    expect(find.text('Plan'), findsNothing);
  });

  testWidgets('Undo all empties the list and closes the sheet', (tester) async {
    final bridge = await _open(tester);
    await tester.tap(find.text('Review'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Undo all'));
    await tester.pumpAndSettle();
    expect(bridge.decided, ['undo all']);
    expect(find.textContaining('by AI'), findsNothing);
    expect(find.text('Keep all'), findsNothing);
  });

  testWidgets('leaving with changes pending asks first', (tester) async {
    final bridge = await _open(tester);
    final navigator = tester.state<NavigatorState>(find.byType(Navigator));
    await navigator.maybePop();
    await tester.pumpAndSettle();
    expect(find.text('Keep all'), findsOneWidget);
    await tester.tap(find.text('Stay'));
    await tester.pumpAndSettle();
    expect(bridge.decided, isEmpty);
    expect(find.text('2 changes by AI'), findsOneWidget);
  });

  testWidgets('the changes of the host and the page are in one bar',
      (tester) async {
    final host = _HostChanges(const [_lamp, _hostPlan]);
    final bridge = await _open(tester, changes: host);
    expect(find.text('4 changes by AI'), findsOneWidget);
    await tester.tap(find.text('Review'));
    await tester.pumpAndSettle();
    // Each at its own source, also with the same resource in both.
    await tester.tap(find.text('Undo').at(1));
    await tester.pumpAndSettle();
    expect(host.decided, ['undo did:ad:a']);
    expect(bridge.decided, isEmpty);
    expect(find.text('3 changes by AI'), findsWidgets);
    await tester.tap(find.text('Keep all'));
    await tester.pumpAndSettle();
    expect(host.decided.last, 'keep all');
    expect(bridge.decided, ['keep all']);
    expect(find.textContaining('by AI'), findsNothing);
  });

  testWidgets('one source that fails does not stop the other', (tester) async {
    final host = _HostChanges(const [_lamp])..fails = true;
    final bridge = await _open(tester, changes: host, undoOnly: true);
    await tester.tap(find.text('Undo'));
    await tester.pumpAndSettle();
    expect(bridge.decided, ['undo all']);
    expect(find.text('1 change by AI'), findsOneWidget);
    expect(find.textContaining('Could not undo'), findsOneWidget);
  });

  testWidgets('what an undo left alone is said', (tester) async {
    await _open(tester,
        changes: _HostChanges(const [_lamp], stays: const [_lamp]),
        undoOnly: true);
    await tester.tap(find.text('Undo'));
    await tester.pumpAndSettle();
    expect(find.text('Changed since, so not undone: Lamp'), findsOneWidget);
    expect(find.textContaining('by AI'), findsNothing);
  });

  testWidgets('the bar and what an undo left alone are in Dutch',
      (tester) async {
    AtomicLocale.override = 'nl';
    addTearDown(() => AtomicLocale.override = null);
    await _open(tester,
        changes: _HostChanges(const [_lamp], stays: const [_lamp]),
        undoOnly: true);
    await tester.tap(find.text('Ongedaan maken'));
    await tester.pumpAndSettle();
    expect(find.text('Sindsdien gewijzigd, dus niet ongedaan gemaakt: Lamp'),
        findsOneWidget);
  });

  testWidgets('undo only: no choice, and leaving asks nothing', (tester) async {
    final host = _HostChanges(const [_lamp]);
    final bridge = await _open(tester, changes: host, undoOnly: true);
    expect(find.text('3 changes by AI'), findsOneWidget);
    expect(find.text('Review'), findsNothing);
    expect(find.text('Undo'), findsOneWidget);
    await tester.state<NavigatorState>(find.byType(Navigator)).maybePop();
    await tester.pumpAndSettle();
    expect(find.text('home'), findsOneWidget);
    expect(host.decided, ['keep all'], reason: 'before the first answer');
    expect(bridge.decided, isEmpty);
  });

  testWidgets('undo only: the next message keeps the changes', (tester) async {
    final host = _HostChanges(const [_lamp]);
    final bridge = await _open(tester, changes: host, undoOnly: true);
    host.decided.clear();
    await _send(tester, 'Now the next thing');
    expect(host.decided, ['keep all']);
    expect(bridge.decided, ['keep all']);
    expect(find.textContaining('by AI'), findsNothing);
  });

  testWidgets('without it the next message keeps nothing', (tester) async {
    final host = _HostChanges(const [_lamp]);
    final bridge = await _open(tester, changes: host);
    await _send(tester, 'Now the next thing');
    expect([...host.decided, ...bridge.decided], isEmpty);
    expect(find.text('3 changes by AI'), findsOneWidget);
  });
}
