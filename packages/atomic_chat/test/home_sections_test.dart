import 'dart:async';
import 'dart:convert';

import 'package:atomic_chat/atomic_chat.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'assistant_screens_test.dart' show FakeApi, app;

/// An account with a private drive, as a store that syncs holds it.
class _Account extends FakeApi {
  _Account(
      {this.home = 'atomic:home',
      Object? panels,
      bool here = true,
      List<String>? drives = const []})
      : drive = here
            ? {
                if (drives != null)
                  'https://atomicdata.dev/properties/drives': drives,
                if (panels != null) sidebarPanelsProperty: panels,
              }
            : null;

  final String home;

  /// The private drive; null while it is not on this device.
  Map<String, Object?>? drive;
  bool failReads = false, failWrites = false;
  Completer<void>? slowWrite;
  final written = <Object>[];

  final _changes = StreamController<List<String>>.broadcast();
  @override
  Stream<List<String>> get resourceChanges => _changes.stream;
  @override
  final ValueNotifier<int> storeChanges = ValueNotifier(0);

  /// A sync brought the drive with [panels].
  void arrives(Object? panels) {
    drive = {
      'https://atomicdata.dev/properties/drives': <String>[],
      if (panels != null) sidebarPanelsProperty: panels,
    };
    _changes.add([home.replaceFirst('atomic:', 'did:ad:')]);
    storeChanges.value++;
  }

  @override
  Future<String?> privateDriveSubject() async => home;
  @override
  Future<bool> hasOnboardingBoard() async => true;

  @override
  Future<String> embedCall(String method, String argsJson) async {
    expectSync((method, argsJson), ('getResource', '["$home"]'));
    if (failReads) throw StateError('read failed');
    final drive = this.drive;
    // As the store answers: the resource's JSON, as a string.
    return jsonEncode(drive == null ? null : jsonEncode(drive));
  }

  @override
  Future<void> setJson(String subject, String property, Object json) async {
    expectSync((subject, property), (home, sidebarPanelsProperty));
    await slowWrite?.future;
    if (failWrites) throw StateError('write failed');
    written.add(json);
    drive = {...?drive, property: json};
    _changes.add([subject]);
  }
}

Future<void> _open(WidgetTester tester, _Account api) async {
  await tester.pumpWidget(
      app(ChatsScreen(key: ObjectKey(api), drive: 'did:ad:a', api: api)));
  await tester.pumpAndSettle();
}

/// Longer than the old choices wait for a sync.
Future<void> _wait(WidgetTester tester) async {
  await tester.pump(HomePanels.carryDelay + const Duration(seconds: 1));
  await tester.pumpAndSettle();
}

Set<HomeSection> _shown() => {
      for (final s in HomeSection.values)
        if (find
            .byKey(ValueKey('home-panel-${s.name}'), skipOffstage: false)
            .evaluate()
            .isNotEmpty)
          s
    };

final _default = HomeSection.values.toSet().difference(HomeLayout.offByDefault);

Future<void> _openDialog(WidgetTester tester) async {
  await tester.longPress(find.byKey(const ValueKey('home-panel-toggle-apps')));
  await tester.pumpAndSettle();
}

Finder _box(HomeSection s) => find.descendant(
    of: find.byKey(ValueKey('home-section-${s.name}')),
    matching: find.byType(Checkbox));

void main() {
  test('the default layout shows every section in the declared order', () {
    const layout = HomeLayout();
    expect(layout.visible, HomeSection.values);
  });

  test(
      'notifications come after Drives by default, and a stored layout '
      'without them gets them there', () {
    expect(HomeSection.values.take(2),
        [HomeSection.drives, HomeSection.notifications]);
    final layout = HomeLayout.fromNames(
        order: ['chats', 'drives', 'recents', 'activity', 'favorites']);
    expect(layout.order.indexOf(HomeSection.notifications),
        layout.order.indexOf(HomeSection.drives) + 1);
    // My tasks right after Notifications, then the rest.
    expect(layout.order.indexOf(HomeSection.tasks),
        layout.order.indexOf(HomeSection.notifications) + 1);
    // Messages comes before Favorites and AI chats, as in the web sidebar.
    expect(layout.order.indexOf(HomeSection.messages),
        lessThan(layout.order.indexOf(HomeSection.favorites)));
  });

  test('move swaps with the visible neighbour and skips hidden sections', () {
    var layout = const HomeLayout()
        .setHidden(HomeSection.notifications, true)
        .setHidden(HomeSection.tasks, true)
        .setHidden(HomeSection.favorites, true);
    expect(layout.canMove(HomeSection.drives, -1), isFalse);
    layout = layout.move(HomeSection.activity, -1);
    expect(layout.visible.take(2), [HomeSection.activity, HomeSection.drives]);
    // Favorites kept its slot in the full order.
    expect(layout.order.contains(HomeSection.favorites), isTrue);
  });

  test('stored names: unknown dropped, new sections go to their place', () {
    final layout = HomeLayout.fromNames(
      order: ['chats', 'bogus', 'drives', 'chats'],
      hidden: ['drives', 'bogus'],
    );
    expect(layout.order[0], HomeSection.chats);
    expect(layout.order.toSet(), HomeSection.values.toSet());
    expect(layout.order.length, HomeSection.values.length);
    expect(layout.hidden, {HomeSection.drives});
  });

  test('Drives and Activity start off, also next to an older layout', () async {
    HomeLayout.fresh = HomeLayout.closed;
    SharedPreferences.setMockInitialValues({});
    expect((await HomeLayout.load()).hidden, HomeLayout.offByDefault);
    SharedPreferences.setMockInitialValues({
      homeLegacyHiddenKey: ['messages'],
    });
    expect((await HomeLayout.load()).hidden,
        {...HomeLayout.offByDefault, HomeSection.messages});
  });

  test('Reset to default leaves Drives and Activity off', () {
    final reset = const HomeLayout().reset();
    expect(reset.hidden, HomeLayout.offByDefault);
  });

  test('persists per device', () async {
    SharedPreferences.setMockInitialValues({});
    await const HomeLayout()
        .move(HomeSection.chats, -1)
        .toggleCollapsed(HomeSection.favorites)
        .setHidden(HomeSection.messages, true)
        .save();
    final loaded = await HomeLayout.load();
    expect(loaded.order.indexOf(HomeSection.chats),
        HomeSection.values.indexOf(HomeSection.chats) - 1);
    expect(loaded.collapsed, {HomeSection.favorites});
    expect(loaded.hidden, {HomeSection.messages});
  });
  test(
      'a layout stored before My tasks gets it after Notifications, shown '
      'unless hidden', () async {
    HomeLayout.fresh = HomeLayout.closed;
    SharedPreferences.setMockInitialValues({
      homeOrderKey: [
        'drives',
        'notifications',
        'activity',
        'messages',
        'favorites',
        'chats'
      ],
      homeHiddenKey: ['drives', 'activity'],
      homeCollapsedKey: ['notifications'],
    });
    final layout = await HomeLayout.load();
    expect(layout.order.take(4).toList(), [
      HomeSection.drives,
      HomeSection.notifications,
      HomeSection.tasks,
      HomeSection.activity
    ]);
    expect(layout.visible, contains(HomeSection.tasks));
    // A fresh install starts with it folded, like every panel.
    expect(HomeLayout.closed.collapsed, contains(HomeSection.tasks));
    expect(HomeLayout.offByDefault, isNot(contains(HomeSection.tasks)));
  });

  test('the web sidebar\'s panels in its order, Ontologies off', () {
    expect(HomeSection.values, [
      HomeSection.drives,
      HomeSection.notifications,
      HomeSection.tasks,
      HomeSection.activity,
      HomeSection.messages,
      HomeSection.favorites,
      HomeSection.sharedWithMe,
      HomeSection.chats,
      HomeSection.ontologies,
      HomeSection.apps,
    ]);
    expect(HomeLayout.offByDefault, contains(HomeSection.ontologies));
    expect(HomeLayout.offByDefault, isNot(contains(HomeSection.apps)));
    expect(HomeLayout.closed.collapsed, HomeSection.values.toSet());
  });

  test('a saved layout gets Ontologies hidden once, and nothing else',
      () async {
    HomeLayout.fresh = HomeLayout.closed;
    SharedPreferences.setMockInitialValues({
      homeOrderKey: [
        'drives', 'notifications', 'tasks', 'activity', //
        'messages', 'favorites', 'chats'
      ],
      // Drives and Activity were turned on, Favorites off.
      homeHiddenKey: ['favorites'],
      homeCollapsedKey: ['messages'],
    });
    final layout = await HomeLayout.load();
    expect(layout.hidden, {HomeSection.favorites, HomeSection.ontologies});
    expect(layout.collapsed, {
      HomeSection.messages,
      HomeSection.sharedWithMe,
      HomeSection.ontologies,
      HomeSection.apps,
    });
    expect(layout.order, HomeSection.values);
    // Turned on, it stays on.
    await layout.setHidden(HomeSection.ontologies, false).save();
    expect((await HomeLayout.load()).hidden, {HomeSection.favorites});
  });

  group('on the private drive', () {
    setUp(() {
      HomeLayout.fresh = HomeLayout.closed;
      SharedPreferences.setMockInitialValues({});
    });

    testWidgets('its choices show at the start, and change live',
        (tester) async {
      final api = _Account(panels: {
        'aichats': false,
        'sharedwithme': false,
        'ontologies': true,
        'activity': 'broken',
        'later': true,
      });
      await _open(tester, api);
      expect(
          _shown(),
          {
            ..._default,
            HomeSection.ontologies,
          }.difference({HomeSection.chats, HomeSection.sharedWithMe}));

      api.arrives({'messages': false});
      await tester.pumpAndSettle();
      expect(_shown(), _default.difference({HomeSection.messages}));
      expect(api.written, isEmpty);

      // The copy on this device shows when the drive cannot be read.
      await _open(tester, _Account(here: false));
      expect(_shown(), _default.difference({HomeSection.messages}));
      await _open(tester, _Account()..failReads = true);
      expect(_shown(), _default.difference({HomeSection.messages}));
    });

    testWidgets('a value that is no object is the default', (tester) async {
      for (final broken in ['x', 3, <Object>[]]) {
        final api = _Account(panels: broken);
        await _open(tester, api);
        expect(_shown(), _default);
        await _wait(tester);
        expect(api.written, isEmpty);
      }
    });

    testWidgets('quick toggles all stick, and unknown names stay',
        (tester) async {
      final api = _Account(panels: {'later': true, 'other': 'x', 'apps': true});
      await _open(tester, api);
      await _openDialog(tester);
      api.slowWrite = Completer();
      await tester.tap(_box(HomeSection.messages));
      await tester.pump();
      await tester.tap(_box(HomeSection.chats));
      await tester.pump();
      expect(_shown(),
          _default.difference({HomeSection.messages, HomeSection.chats}));
      api.slowWrite!.complete();
      await tester.pumpAndSettle();
      expect(api.written.last, {
        'later': true,
        'other': 'x',
        'apps': true,
        'messages': false,
        'aichats': false,
      });
      expect(_shown(),
          _default.difference({HomeSection.messages, HomeSection.chats}));
    });

    testWidgets('a toggle keeps what another device changed under the dialog',
        (tester) async {
      final api = _Account(panels: {'apps': true});
      await _open(tester, api);
      await _openDialog(tester);
      api.arrives({'apps': true, 'messages': false});
      await tester.pumpAndSettle();
      await tester.tap(_box(HomeSection.chats));
      await tester.pumpAndSettle();
      expect(api.written, [
        {'apps': true, 'messages': false, 'aichats': false}
      ]);
    });

    testWidgets('a failed write keeps the choice and is tried again',
        (tester) async {
      final api = _Account(panels: {'apps': true})..failWrites = true;
      await _open(tester, api);
      await _openDialog(tester);
      await tester.tap(_box(HomeSection.messages));
      await tester.pumpAndSettle();
      expect(_shown(), isNot(contains(HomeSection.messages)));
      expect(tester.takeException(), isNull);

      // Also after a restart, and next to what came in meanwhile.
      final later = _Account(panels: {'apps': false})..failWrites = true;
      await _open(tester, later);
      expect(_shown(),
          _default.difference({HomeSection.messages, HomeSection.apps}));
      later.failWrites = false;
      later.storeChanges.value++;
      await tester.pumpAndSettle();
      expect(later.written, [
        {'apps': false, 'messages': false}
      ]);
    });

    testWidgets('a toggle before the drive is here waits for it',
        (tester) async {
      final api = _Account(here: false);
      await _open(tester, api);
      await _openDialog(tester);
      await tester.tap(_box(HomeSection.messages));
      await tester.pumpAndSettle();
      expect(api.written, isEmpty);
      api.arrives({'aichats': false});
      await tester.pumpAndSettle();
      expect(api.written, [
        {'aichats': false, 'messages': false}
      ]);
    });

    const old = {
      homeHiddenKey: ['messages', 'chats', 'drives', 'activity', 'ontologies'],
    };

    testWidgets('choices of this device go to a drive without any, once',
        (tester) async {
      SharedPreferences.setMockInitialValues(old);
      final api = _Account();
      await _open(tester, api);
      final shown =
          _default.difference({HomeSection.messages, HomeSection.chats});
      expect(_shown(), shown);
      // A sync gets the time to bring the drive's own value.
      expect(api.written, isEmpty);
      await _wait(tester);
      expect(api.written, [
        {'messages': false, 'aichats': false}
      ]);

      // Gone from the drive again: not written a second time.
      api.arrives(null);
      await _wait(tester);
      expect(_shown(), _default);
      await _open(tester, _Account());
      await _wait(tester);
      expect(api.written, hasLength(1));
    });

    testWidgets('the list from before Drives and Activity goes along too',
        (tester) async {
      SharedPreferences.setMockInitialValues({
        homeLegacyHiddenKey: ['favorites'],
      });
      final api = _Account();
      await _open(tester, api);
      await _wait(tester);
      expect(api.written, [
        {'favorites': false}
      ]);
    });

    testWidgets('a value on the drive goes before those of this device',
        (tester) async {
      SharedPreferences.setMockInitialValues(old);
      final api = _Account();
      await _open(tester, api);
      api.arrives({'favorites': false});
      await tester.pumpAndSettle();
      expect(_shown(), _default.difference({HomeSection.favorites}));
      await _wait(tester);
      expect(api.written, isEmpty);
    });

    testWidgets(
        'a drive that is not here, not real yet or unreadable gets '
        'nothing', (tester) async {
      SharedPreferences.setMockInitialValues(old);
      for (final api in [
        _Account(here: false),
        // Made on this device before the real one arrived.
        _Account(drives: null),
        _Account()..failReads = true,
      ]) {
        await _open(tester, api);
        await _wait(tester);
        api.storeChanges.value++;
        await _wait(tester);
        expect(api.written, isEmpty);
        expect(_shown(),
            _default.difference({HomeSection.messages, HomeSection.chats}));
      }
      // Still there for when it arrives.
      final api = _Account();
      await _open(tester, api);
      await _wait(tester);
      expect(api.written, hasLength(1));
    });

    testWidgets('a toggle waits while the drive is not the real one yet',
        (tester) async {
      final placeholder = _Account(drives: null);
      await _open(tester, placeholder);
      await _openDialog(tester);
      await tester.tap(_box(HomeSection.messages));
      await tester.pumpAndSettle();
      expect(placeholder.written, isEmpty);
      expect(_shown(), isNot(contains(HomeSection.messages)));

      final real = _Account(panels: {'apps': false});
      await _open(tester, real);
      expect(real.written, [
        {'apps': false, 'messages': false}
      ]);
    });

    testWidgets('a fresh install writes nothing, folds and order neither',
        (tester) async {
      final api = _Account();
      await _open(tester, api);
      await tester.tap(find.byKey(const ValueKey('home-panel-toggle-apps')));
      await tester.pumpAndSettle();
      await _wait(tester);
      expect(api.written, isEmpty);
      final p = await SharedPreferences.getInstance();
      expect(p.getStringList(homeCollapsedKey), isNot(contains('apps')));
    });

    testWidgets('another account does not get the choices of the first',
        (tester) async {
      SharedPreferences.setMockInitialValues(old);
      final a = _Account(home: 'atomic:a');
      await _open(tester, a);
      final b = _Account(home: 'atomic:b');
      await _open(tester, b);
      expect(_shown(), _default);
      await _openDialog(tester);
      await tester.tap(_box(HomeSection.favorites));
      await tester.pumpAndSettle();
      await _wait(tester);
      expect(b.written, [
        {'favorites': false}
      ]);
      expect(a.written, isEmpty);

      await _open(tester, a);
      expect(_shown(),
          _default.difference({HomeSection.messages, HomeSection.chats}));
      await _wait(tester);
      expect(a.written, [
        {'messages': false, 'aichats': false}
      ]);
    });
  });
}
