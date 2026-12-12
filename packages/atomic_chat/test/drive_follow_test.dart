import 'dart:convert';

import 'package:atomic_chat/atomic_chat.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'assistant_screens_test.dart' show FakeApi, app;

const _home =
    (subject: 'did:ad:home', name: 'Home', emoji: null, picture: null);
const _work =
    (subject: 'did:ad:work', name: 'Work', emoji: null, picture: null);
const _club = (subject: 'did:ad:club', name: 'Club', emoji: '⚽', picture: null);

/// A store that answers `getResource` with [resources] (subject → JSON-AD).
class _Api extends FakeApi {
  final Map<String, Map<String, Object?>> resources;
  _Api(this.resources) : super(driveList: const [_home, _work, _club]);

  @override
  Future<String> embedCall(String method, String argsJson) async {
    if (method != 'getResource') return 'null';
    final subject = (jsonDecode(argsJson) as List).first as String;
    return jsonEncode(resources[subject]);
  }
}

Widget _shell(FakeApi api) => app(AppShell(
      api: api,
      drive: 'did:ad:home',
      warmPool: (_) => null,
      profile: (_) => const Scaffold(body: Text('profile page')),
      home: ChatsScreen(drive: 'did:ad:home', api: api),
    ));

String _header(WidgetTester tester) =>
    tester.widget<Text>(find.byKey(const Key('current-drive-name'))).data!;

Future<TestGesture> _hold(WidgetTester tester, String key) async {
  final gesture =
      await tester.startGesture(tester.getCenter(find.byKey(Key(key))));
  await tester.pump(const Duration(milliseconds: 600));
  await tester.pump(const Duration(milliseconds: 200));
  return gesture;
}

Future<void> _releaseOn(
    WidgetTester tester, TestGesture gesture, String label) async {
  await gesture.moveTo(tester.getCenter(find.text(label)));
  await tester.pump();
  await gesture.up();
  await tester.pumpAndSettle();
}

FakeApi _manyDrives() => FakeApi(driveList: [
      _home,
      for (var i = 1; i <= 6; i++)
        (subject: 'did:ad:d$i', name: 'Drive $i', emoji: null, picture: null),
    ]);

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    resetDriveVisits();
    ResourceView.serverFactory = () async => throw 'no server in a test';
  });

  group('the drive of a resource', () {
    test('is its drive property, a drive its own, else unknown', () async {
      final api = _Api({
        'did:ad:doc': {
          'https://atomicdata.dev/properties/drive': 'did:ad:work'
        },
        'did:ad:work': {
          'https://atomicdata.dev/properties/isA': [
            'https://atomicdata.dev/classes/Drive'
          ]
        },
        'did:ad:loose': {'https://atomicdata.dev/properties/name': 'x'},
      });
      expect(await driveOfResource(api, 'did:ad:doc'), 'did:ad:work');
      expect(await driveOfResource(api, 'did:ad:work'), 'did:ad:work');
      expect(await driveOfResource(api, 'did:ad:loose'), isNull);
      expect(await driveOfResource(api, 'did:ad:missing'), isNull);
    });
  });

  testWidgets('the home follows when another page makes a drive current',
      (tester) async {
    final api = _Api({});
    await tester.pumpWidget(_shell(api));
    await tester.pumpAndSettle();
    expect(_header(tester), 'Home');

    final shell =
        tester.widget<ShellScope>(find.byType(ShellScope).first).controller;
    expect(shell.activeDriveInfo.value, _home);
    shell.drive.value = 'did:ad:work';
    await tester.pumpAndSettle();

    expect(api.activeSet, ['did:ad:work']);
    expect(_header(tester), 'Work');
    expect(shell.activeDriveInfo.value, _work);
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(seconds: 6));
  });

  testWidgets('the hold menu, header and sync page share the drive picture',
      (tester) async {
    const studio = (
      subject: 'did:ad:studio',
      name: 'Studio',
      emoji: '🎨',
      picture: ResourcePicture(file: 'did:ad:studio-picture')
    );
    final api = FakeApi(driveList: const [_home, studio]);
    await tester.pumpWidget(_shell(api));
    await tester.pumpAndSettle();
    final shell =
        tester.widget<ShellScope>(find.byType(ShellScope).first).controller;
    final picture = find.byWidgetPredicate(
        (w) => w is RowLeading && w.image?.file == studio.picture.file);
    final gesture = await _hold(tester, 'current-drive-switch');
    expect(picture, findsOneWidget);
    await _releaseOn(tester, gesture, 'Studio');
    expect(shell.activeDriveInfo.value, studio);
    expect(
        find.descendant(
            of: find.byKey(const Key('current-drive-header')),
            matching: picture),
        findsOneWidget);
    await tester.tap(find.byKey(const Key('current-drive-switch')));
    await tester.pumpAndSettle();
    expect(
        find.descendant(
            of: find.byKey(const Key('drive-switcher-row-did:ad:studio')),
            matching: picture),
        findsOneWidget);
  });

  testWidgets('holding the drive lists the others; letting go on one switches',
      (tester) async {
    final api = _Api({});
    await tester.pumpWidget(app(ChatsScreen(drive: 'did:ad:home', api: api)));
    await tester.pumpAndSettle();

    final switcher = find.byKey(const Key('current-drive-switch'));
    expect(tester.widget(switcher), isA<HoldFan>());

    final gesture = await _hold(tester, 'current-drive-switch');
    // The current drive is not offered.
    expect(find.text('Work'), findsOneWidget);
    expect(find.textContaining('Club'), findsWidgets);
    expect(find.text('Home'), findsOneWidget, reason: 'only the header');

    await _releaseOn(tester, gesture, 'Work');

    expect(api.activeSet, ['did:ad:work']);
    expect(_header(tester), 'Work');
    expect(find.byKey(const Key('drive-switcher')), findsNothing);
  });

  testWidgets('drag from the title to list all drives beyond the five recent',
      (tester) async {
    final api = _manyDrives();
    await tester.pumpWidget(_shell(api));
    await tester.pumpAndSettle();
    final gesture = await _hold(tester, 'current-drive-open');
    expect(find.text('Drive 5'), findsOneWidget);
    expect(find.text('Drive 6'), findsNothing);
    await _releaseOn(tester, gesture, 'List all drives');

    expect(find.byKey(const Key('drive-switcher')), findsOneWidget);
    expect(find.text('Drive 6'), findsOneWidget);
    expect(tester.testTextInput.isVisible, isFalse);
    expect(api.activeSet, isEmpty);
  });

  testWidgets('drag from the selector to search drives with the field focused',
      (tester) async {
    final api = _Api({});
    await tester.pumpWidget(_shell(api));
    await tester.pumpAndSettle();
    final gesture = await _hold(tester, 'current-drive-switch');
    await _releaseOn(tester, gesture, 'Search drives');

    final search = find.byKey(const Key('drive-switcher-search'));
    expect(tester.testTextInput.isVisible, isTrue);
    tester.testTextInput.enterText('work');
    await tester.pumpAndSettle();
    expect(tester.widget<TextField>(search).controller!.text, 'work');
    expect(find.text('Work'), findsOneWidget);
    expect(find.textContaining('Club'), findsNothing);
    expect(api.activeSet, isEmpty);
  });

  testWidgets('the hold actions are available without other drives',
      (tester) async {
    final api = FakeApi(driveList: const [_home]);
    await tester.pumpWidget(_shell(api));
    await tester.pumpAndSettle();
    final gesture = await _hold(tester, 'current-drive-switch');
    expect(find.text('List all drives'), findsOneWidget);
    expect(find.text('Search drives'), findsOneWidget);
    await gesture.cancel();
    await tester.pumpAndSettle();
    expect(api.activeSet, isEmpty);
  });

  testWidgets('a short landscape hold leaves the actions clear of the finger',
      (tester) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(640, 320);
    addTearDown(tester.view.reset);
    final api = _manyDrives();
    await tester.pumpWidget(_shell(api));
    await tester.pumpAndSettle();
    final gesture = await _hold(tester, 'current-drive-switch');
    await gesture.up();
    await tester.pumpAndSettle();

    expect(find.text('List all drives'), findsOneWidget);
    expect(find.text('Search drives'), findsOneWidget);
    expect(find.text('New drive'), findsOneWidget);
    expect(api.activeSet, isEmpty);
    await tester.tap(find.text('List all drives'));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('drive-switcher')), findsOneWidget);
  });

  testWidgets('holding the drive offers New drive, which opens the form',
      (tester) async {
    await tester.pumpWidget(_shell(_Api({})));
    await tester.pumpAndSettle();

    final gesture = await _hold(tester, 'current-drive-switch');
    await _releaseOn(tester, gesture, 'New drive');

    final view = tester.widget<ResourceView>(find.byType(ResourceView));
    expect(view.path, '/app/new-drive');
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(seconds: 6));
  });

  testWidgets('the switcher offers New drive above the drives', (tester) async {
    await tester.pumpWidget(_shell(_Api({})));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('current-drive-switch')));
    await tester.pumpAndSettle();

    final create = tester.getRect(find.byKey(const Key('drive-switcher-new')));
    final first = tester
        .getRect(find.byKey(const ValueKey('drive-switcher-row-did:ad:work')));
    expect(create.bottom, lessThanOrEqualTo(first.top));
    await tester.tap(find.byKey(const Key('drive-switcher-new')));
    await tester.pumpAndSettle();
    expect(tester.widget<ResourceView>(find.byType(ResourceView)).path,
        '/app/new-drive');
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(seconds: 6));
  });

  testWidgets('one swipe from the selector to a drive switches to it',
      (tester) async {
    final api = _Api({});
    await tester.pumpWidget(app(ChatsScreen(drive: 'did:ad:home', api: api)));
    await tester.pumpAndSettle();

    final switcher = find.byKey(const Key('current-drive-switch'));
    final gesture = await tester.startGesture(tester.getCenter(switcher));
    // No wait: moving the finger opens the list at once.
    await gesture.moveBy(const Offset(0, 20));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 200));
    await gesture.moveTo(tester.getCenter(find.text('Work')));
    await tester.pump();
    await gesture.up();
    await tester.pumpAndSettle();

    expect(api.activeSet, ['did:ad:work']);
    expect(_header(tester), 'Work');
  });

  testWidgets('a tap on the selector still opens the switcher', (tester) async {
    final api = _Api({});
    await tester.pumpWidget(app(ChatsScreen(drive: 'did:ad:home', api: api)));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('current-drive-switch')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('drive-switcher')), findsOneWidget);
    expect(api.activeSet, isEmpty);
  });

  testWidgets(
      'on a phone, picking a drive in the switcher only changes the sidebar',
      (tester) async {
    final api = _Api({});
    await tester.pumpWidget(_shell(api));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('current-drive-switch')));
    await tester.pumpAndSettle();
    await tester
        .tap(find.byKey(const ValueKey('drive-switcher-row-did:ad:work')));
    await tester.pumpAndSettle();
    expect(api.activeSet, ['did:ad:work']);
    expect(_header(tester), 'Work');
    expect(find.byType(ResourceView), findsNothing,
        reason: 'the drive page would cover the tree just picked');
  });
}
