import 'package:atomic_chat/atomic_chat.dart';
import 'package:atomic_sync_ui/atomic_sync_ui.dart' show AtomicLocale, tFor;
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'assistant_screens_test.dart' show FakeApi, app;

/// No account on the device; the host can sign one in.
class _NoAi extends FakeApi {
  @override
  Future<HostedAi?> hostedAi() async => null;
  @override
  bool get canConnectAccount => true;
}

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    AtomicLocale.override = 'nl';
  });
  tearDown(() => AtomicLocale.override = null);

  testWidgets('the search screen is in Dutch', (tester) async {
    await tester
        .pumpWidget(app(SearchScreen(drive: 'did:ad:drive', api: FakeApi())));
    await tester.pumpAndSettle();
    expect(find.text('Zoeken'), findsOneWidget);
    expect(find.byTooltip('Terug'), findsOneWidget);

    await tester.enterText(find.byType(TextField), 'zzz');
    await tester.pumpAndSettle();
    expect(find.byTooltip('Zoekopdracht wissen'), findsOneWidget);
    expect(find.text('Niets gevonden voor “zzz”'), findsOneWidget);
  });

  testWidgets('a search in a drive, or for one kind, is in Dutch',
      (tester) async {
    await tester.pumpWidget(app(SearchScreen(
        drive: 'did:ad:drive',
        api: FakeApi(),
        scopeDrive: 'did:ad:other',
        initialQuery: 'zzz')));
    await tester.pumpAndSettle();
    expect(find.text('In: deze drive'), findsOneWidget);
    expect(
        find.text('Niets gevonden voor “zzz” in deze drive'), findsOneWidget);
    expect(find.text('Alle drives doorzoeken'), findsOneWidget);

    await tester.pumpWidget(app(SearchScreen(
        key: UniqueKey(),
        drive: 'did:ad:drive',
        api: FakeApi(),
        kind: SearchKind.chats,
        initialQuery: 'zzz')));
    await tester.pumpAndSettle();
    expect(find.text('Niets gevonden voor “zzz” in AI-chats'), findsOneWidget);
    expect(find.byTooltip('Overal zoeken'), findsOneWidget);
  });

  testWidgets('a chat without an AI says why in Dutch', (tester) async {
    await tester.pumpWidget(app(ChatScreen(api: _NoAi())));
    await tester.pumpAndSettle();
    expect(find.text('Voor AI-chat heb je een atomic.place-account nodig'),
        findsOneWidget);
    expect(find.text('Inloggen of account aanmaken'), findsOneWidget);
  });

  testWidgets('what the AI needs consent for is in Dutch', (tester) async {
    final ai = HostedAi(
      status: {
        'enabled': true,
        'consent': false,
        'model': 'google/gemini-flash-latest'
      },
      stream: (messages, model) => const Stream.empty(),
      enable: () async => {'enabled': true, 'consent': true},
    );
    await tester.pumpWidget(app(ChatScreen(api: FakeApi(ai: ai))));
    await tester.pumpAndSettle();
    final text =
        tester.widget<Text>(find.byKey(const Key('ai-consent-text'))).data!;
    expect(text, startsWith('Je berichten, de bestanden'));
    expect(text, contains('naar je accountaanbieder'));
    expect(text, contains('(nu Google)'));
    expect(text, isNot(contains('{')));
  });

  test('times are in Dutch', () {
    final nl = tFor('nl');
    final now = DateTime(2026, 10, 19, 12);
    int ago(Duration d) => now.subtract(d).millisecondsSinceEpoch;
    expect(timeAgo(ago(const Duration(hours: 3)), now: now, t: nl),
        '3 uur geleden');
    expect(shortTimeAgo(ago(const Duration(days: 15)), now: now, t: nl),
        '2 wk geleden');
  });
}
