import 'dart:async';
import 'dart:convert';

import 'package:atomic_chat/atomic_chat.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'unimplemented_api.dart';

class FakeWarmPage implements WarmPage {
  FakeWarmPage(this.send);
  final void Function(String message) send;
  final scripts = <String>[];
  final _ready = Completer<void>();
  bool released = false;

  /// What the liveness check finds: a page answering, a dead one throwing,
  /// or one that never answers.
  bool alive = true;
  bool hangs = false;
  void Function(String)? handler;
  VoidCallback? loaded;

  void becomeReady() => _ready.complete();
  void fail() {
    _ready.future.ignore();
    _ready.completeError('boom');
  }

  @override
  bool get isReady => _ready.isCompleted && !released;
  @override
  Future<void> get whenReady => _ready.future;
  @override
  set onMessage(void Function(String)? h) => handler = h;
  @override
  set onLoaded(VoidCallback? h) => loaded = h;
  @override
  Future<void> runJavaScript(String script) async => scripts.add(script);
  @override
  Future<Object> runJavaScriptReturningResult(String script) {
    if (hangs) return Completer<Object>().future;
    if (!alive) return Future.error('renderer gone');
    return Future.value('"object"');
  }

  @override
  Widget build() => const Center(child: Text('warm page'));
  @override
  void release() => released = true;
}

class _Api extends UnimplementedApi {
  const _Api();
  @override
  Future<String> embedCall(String method, String argsJson) async => '"x"';
}

class _CountingApi extends UnimplementedApi {
  final calls = <String>[];
  @override
  Future<String> embedCall(String method, String argsJson) async {
    calls.add('$method $argsJson');
    return '[${calls.length}]';
  }
}

/// Answers each read with one `{s: subject}` row per subject.
class _RowsApi extends UnimplementedApi {
  final asked = <List<Object?>>[];
  @override
  Future<String> embedCall(String method, String argsJson) async {
    final subjects = (jsonDecode(argsJson) as List).first as List<Object?>;
    asked.add(subjects);
    return jsonEncode([
      for (final s in subjects) {'s': s}
    ]);
  }
}

class _ChangingApi extends UnimplementedApi {
  final changes = StreamController<List<String>>.broadcast(sync: true);
  @override
  Stream<List<String>>? get resourceChanges => changes.stream;
}

void main() {
  final pages = <FakeWarmPage>[];
  late WarmResourceWebView pool;

  WarmResourceWebView makePool({bool failFirst = false}) {
    var n = 0;
    return WarmResourceWebView(
      api: const _Api(),
      rewarmDelay: Duration.zero,
      recoverDelay: const Duration(seconds: 5),
      livenessTimeout: const Duration(milliseconds: 500),
      builder: (onMessage) async {
        if (failFirst && n++ == 0) throw StateError('no server');
        final p = FakeWarmPage(onMessage);
        pages.add(p);
        return p;
      },
    );
  }

  setUp(pages.clear);
  tearDown(() => pool.dispose());

  test('warmUp makes exactly one spare', () async {
    pool = makePool();
    pool
      ..warmUp()
      ..warmUp();
    await pumpEventQueue();
    expect(pages, hasLength(1));
    expect(pool.hasSpare, isTrue);
    expect(pool.isReady, isFalse);
  });

  test('a spare remembers what changed while it waited, the newest ones',
      () async {
    final api = _ChangingApi();
    pool = WarmResourceWebView(
        api: api,
        rewarmDelay: const Duration(seconds: 5),
        builder: (onMessage) async {
          final p = FakeWarmPage(onMessage);
          pages.add(p);
          return p;
        })
      ..warmUp();
    await pumpEventQueue();
    pages.single.becomeReady();
    await pumpEventQueue();
    api.changes
      ..add(['a', 'b'])
      ..add([for (var i = 0; i < WarmResourceWebView.maxMissed - 1; i++) '$i'])
      ..add(['0']);
    final page = pool.take()!;
    // After it is taken its own view hears the changes.
    api.changes.add(['later']);
    final missed = WarmResourceWebView.missedChanges[page]!;
    expect(missed, hasLength(WarmResourceWebView.maxMissed));
    expect(missed, isNot(contains('a')));
    expect(missed, isNot(contains('later')));
    expect(missed, contains('b'));
    expect(missed.last, '0');
  });

  test('a spare that is not ready is not taken', () async {
    pool = makePool()..warmUp();
    await pumpEventQueue();
    expect(pool.take(), isNull);
    // It is still the spare, and gets taken once it is up.
    pages.single.becomeReady();
    await pumpEventQueue();
    final spare = pages.single;
    expect(pool.take(), same(spare));
  });

  test('taking a ready spare warms the next one, and only one', () async {
    pool = makePool()..warmUp();
    await pumpEventQueue();
    pages.single.becomeReady();
    await pumpEventQueue();

    final first = pool.take();
    expect(first, same(pages.first));
    await pumpEventQueue();
    expect(pages, hasLength(2));
    expect((first! as FakeWarmPage).released, isFalse,
        reason: 'the taker owns it');

    // Nothing more is started while the new spare lives.
    pool.warmUp();
    await pumpEventQueue();
    expect(pages, hasLength(2));
    expect(pool.take(), isNull);
  });

  test('a ready spare renders the likely next resource, then goes blank',
      () async {
    pool = makePool()..showAhead = () async => 'https://x/next';
    pool.warmUp();
    await pumpEventQueue();
    final page = pages.single;
    expect(page.scripts, isEmpty, reason: 'not before it is up');
    page.becomeReady();
    await pumpEventQueue();
    expect(page.scripts.single,
        allOf(contains('e.show("https://x/next")'), contains('e.show("")')),
        reason: 'shown, then blank: an attached page that already shows '
            'what it is asked for does not paint again');
    expect(WarmResourceWebView.shownAhead[page], 'https://x/next');
  });

  test('a page rendered ahead is not noted as opened', () async {
    pool = makePool()..warmUp();
    await pumpEventQueue();
    final page = pages.single;
    page.send(jsonEncode({
      'id': 4,
      'method': 'opened',
      'args': ['https://x/next']
    }));
    await pumpEventQueue();
    // Answered by the pool itself (the API would have noted it in Recents).
    expect(page.scripts.single, 'window.__atomicReply(4,true,null)');
  });

  test('a spare asking to open a native screen is told no', () async {
    pool = makePool()..warmUp();
    await pumpEventQueue();
    final page = pages.single;
    page.send(jsonEncode({
      'id': 5,
      'method': 'openNative',
      'args': ['https://atomicdata.dev/classes/ChatRoom', 'https://x/m', 'M']
    }));
    await pumpEventQueue();
    // The page's reply is the string "false", as the resource view's is.
    expect(page.scripts.single, 'window.__atomicReply(5,true,"false")');
  });

  test('a spare asking the assistant is told no', () async {
    pool = makePool()..warmUp();
    await pumpEventQueue();
    final page = pages.single;
    page.send(jsonEncode({
      'id': 8,
      'method': 'askAssistant',
      'args': ['Fix it', 'did:ad:app']
    }));
    await pumpEventQueue();
    expect(page.scripts.single, 'window.__atomicReply(8,true,"false")');
  });

  test('a spare asking for a call is told no', () async {
    pool = makePool()..warmUp();
    await pumpEventQueue();
    final page = pages.single;
    page.send(jsonEncode({
      'id': 6,
      'method': 'joinCall',
      'args': ['https://x/m']
    }));
    await pumpEventQueue();
    expect(page.scripts.single, 'window.__atomicReply(6,true,"false")');
  });

  test('a spare reporting the saved theme sets the app\'s', () async {
    SharedPreferences.setMockInitialValues({});
    addTearDown(() => AppThemeMode.mode.value = ThemeMode.system);
    pool = makePool()..warmUp();
    await pumpEventQueue();
    final page = pages.single;
    page.send(jsonEncode({
      'id': 3,
      'method': 'theme',
      'args': ['dark'],
    }));
    await pumpEventQueue();
    expect(AppThemeMode.mode.value, ThemeMode.dark);
    expect(page.scripts, contains('window.__atomicReply(3,true,"true")'));
  });

  test('a read started on pointer-down answers the page\'s first call once',
      () async {
    final api = _CountingApi();
    pool = WarmResourceWebView(
        api: api, rewarmDelay: Duration.zero, builder: (_) async => throw 'x');
    pool.prefetch('did:ad:doc');
    pool.prefetch('did:ad:doc');
    expect(api.calls, ['getResourcesWithSnapshots [["did:ad:doc"]]'],
        reason: 'a second pointer-down right after reads nothing again');

    expect(pool.takePrefetched('getResourcesWithSnapshots', '[["did:ad:x"]]'),
        isNull,
        reason: 'another resource');
    expect(pool.takePrefetched('query', '[["did:ad:doc"]]'), isNull);
    final answer =
        pool.takePrefetched('getResourcesWithSnapshots', '[["did:ad:doc"]]');
    expect(await answer, '[1]');
    expect(pool.takePrefetched('getResourcesWithSnapshots', '[["did:ad:doc"]]'),
        isNull,
        reason: 'taken once; later reads go to the store');
  });

  test('a prefetched resource read in one batch with others keeps its place',
      () async {
    final api = _RowsApi();
    pool = WarmResourceWebView(
        api: api, rewarmDelay: Duration.zero, builder: (_) async => throw 'x');
    pool.prefetch('b');
    final answer =
        pool.takePrefetched('getResourcesWithSnapshots', '[["a","b","c"]]');
    expect(jsonDecode((await answer)!), [
      {'s': 'a'},
      {'s': 'b'},
      {'s': 'c'},
    ]);
    expect(api.asked, [
      ['b'],
      ['a', 'c'],
    ]);
  });

  test('a failed start leaves no spare and take opens cold', () async {
    pool = makePool(failFirst: true)..warmUp();
    await pumpEventQueue();
    expect(pool.failures, 1);
    expect(pool.hasSpare, isFalse);
    expect(pool.take(), isNull);
    pool.warmUp();
    await pumpEventQueue();
    expect(pages, hasLength(1));
  });

  test('a spare that fails while loading is dropped and released', () async {
    pool = makePool()..warmUp();
    await pumpEventQueue();
    pages.single.fail();
    await pumpEventQueue();
    expect(pool.failures, 1);
    expect(pool.hasSpare, isFalse);
    expect(pages.single.released, isTrue);
  });

  test('dispose and release drop the spare', () async {
    pool = makePool()..warmUp();
    await pumpEventQueue();
    pool.release();
    expect(pages.single.released, isTrue);
    expect(pool.hasSpare, isFalse);
    pool.warmUp();
    await pumpEventQueue();
    expect(pages, hasLength(2));
    pool.dispose();
    expect(pages.last.released, isTrue);
    pool.warmUp();
    await pumpEventQueue();
    expect(pages, hasLength(2), reason: 'a disposed pool starts nothing');
  });

  WarmResourceWebView readyPool() => WarmResourceWebView(
        api: const _Api(),
        rewarmDelay: Duration.zero,
        builder: (m) async {
          final p = FakeWarmPage(m)..becomeReady();
          pages.add(p);
          return p;
        },
      );

  testWidgets('time in the background does not drop the spare', (tester) async {
    pool = readyPool()..warmUp();
    await tester.pump();
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
    await tester.pump(const Duration(hours: 1));
    expect(pool.isReady, isTrue);
    expect(pages.single.released, isFalse);

    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.pump();
    expect(pool.isReady, isTrue);
    expect(pages, hasLength(1), reason: 'a live spare is kept');
  });

  testWidgets('a spare that died in the background is replaced on resume',
      (tester) async {
    pool = readyPool()..warmUp();
    await tester.pump();
    pages.single.alive = false;
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    expect(pool.isReady, isFalse, reason: 'unproven until it answers');
    expect(pool.take(), isNull);
    await tester.pump();
    expect(pages.first.released, isTrue);
    expect(pages, hasLength(2));
    expect(pool.isReady, isTrue);
  });

  testWidgets('a spare that does not answer in time counts as dead',
      (tester) async {
    pool = readyPool()..warmUp();
    await tester.pump();
    pages.single.hangs = true;
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.pump(const Duration(milliseconds: 600));
    await tester.pump();
    expect(pages.first.released, isTrue);
    expect(pages, hasLength(2));
  });

  testWidgets('memory pressure drops the spare and warms it again later',
      (tester) async {
    pool = readyPool()..warmUp();
    await tester.pump();
    pool.didHaveMemoryPressure();
    expect(pages.single.released, isTrue);
    expect(pool.hasSpare, isFalse);
    await tester.pump(const Duration(seconds: 4));
    expect(pages, hasLength(1));
    await tester.pump(const Duration(seconds: 2));
    expect(pages, hasLength(2));
    expect(pool.isReady, isTrue);
  });

  testWidgets('a failed start is retried once, later', (tester) async {
    var n = 0;
    pool = WarmResourceWebView(
      api: const _Api(),
      builder: (m) async {
        n++;
        throw StateError('no server');
      },
    )..warmUp();
    await tester.pump();
    expect(n, 1);
    await tester.pump(const Duration(seconds: 6));
    expect(n, 2);
    await tester.pump(const Duration(seconds: 60));
    expect(n, 2, reason: 'only once; the next take or close starts one');
    pool.ensureSpare();
    await tester.pump(const Duration(seconds: 1));
    expect(n, 3);
  });

  test('a page that is not given back starts a spare when there is none',
      () async {
    pool = makePool();
    final stale = FakeWarmPage((_) {});
    expect(pool.giveBack(stale), isFalse);
    await pumpEventQueue();
    expect(pages, hasLength(1));
  });

  group('ResourceView with a spare', () {
    Future<void> openView(WidgetTester tester, ShellController shell,
        {Rect? menuAnchor}) async {
      await tester.pumpWidget(MaterialApp(
        theme: ThemeData(extensions: const [AppColors.light]),
        home: ShellScope(
          controller: shell,
          child: const Scaffold(body: Text('home')),
        ),
      ));
      final navigator = tester.state<NavigatorState>(find.byType(Navigator));
      navigator.push(MaterialPageRoute<void>(
        builder: (_) => ShellScope(
          controller: shell,
          child: ResourceView(
              api: const _Api(),
              drive: 'd',
              subject: 'https://x/s',
              menuAnchor: menuAnchor),
        ),
      ));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));
    }

    Future<void> closeAll(WidgetTester tester) async {
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(seconds: 1));
    }

    /// Closes the open view with its page answering the flush, as it does.
    Future<void> leave(WidgetTester tester, FakeWarmPage page,
        {bool answer = true}) async {
      final navigator = tester.state<NavigatorState>(find.byType(Navigator));
      unawaited(navigator.maybePop());
      await tester.pump();
      if (answer) {
        final id = RegExp(r'flush:(\d+)')
            .firstMatch(page.scripts.lastWhere((s) => s.contains('flush:')))!
            .group(1);
        page.handler!(
            jsonEncode({'method': 'flushed', 'flush': int.parse(id!)}));
      }
      await tester.pumpAndSettle();
      await tester.pump(const Duration(milliseconds: 100));
    }

    /// A pool with a ready spare, open in a view: the taken page is
    /// `pages.first` and the next spare `pages.last` (loading).
    Future<ShellController> openWithSpare(WidgetTester tester,
        {Rect? menuAnchor}) async {
      pool = makePool()..warmUp();
      await tester.pump();
      pages.single.becomeReady();
      await tester.pump();
      final shell = ShellController(drive: 'd')..warm = pool;
      await openView(tester, shell, menuAnchor: menuAnchor);
      expect(pages, hasLength(2));
      return shell;
    }

    setUp(() {
      ResourceView.releaseDelay = Duration.zero;
      ResourceView.flushTimeout = const Duration(milliseconds: 50);
    });

    testWidgets('takes the ready spare, shows the subject, warms the next',
        (tester) async {
      pool = makePool()..warmUp();
      await tester.pump();
      pages.single.becomeReady();
      await tester.pump();
      final shell = ShellController(drive: 'd')..warm = pool;

      await openView(tester, shell);

      expect(find.text('warm page'), findsOneWidget);
      final taken = pages.first;
      expect(taken.handler, isNotNull);
      expect(
          taken.scripts
              .any((s) => s.contains('e.open') && s.contains('"https://x/s"')),
          isTrue);
      // The colour scheme reaches the taken page like any other.
      expect(taken.scripts.any((s) => s.contains('setColorScheme')), isTrue);
      expect(pages, hasLength(2), reason: 'the next spare is warming');
      expect(pages.last.released, isFalse);
      await closeAll(tester);
    });

    testWidgets('the read started on pointer-down answers the page',
        (tester) async {
      final api = _CountingApi();
      pool = WarmResourceWebView(
        api: api,
        rewarmDelay: Duration.zero,
        builder: (onMessage) async {
          final p = FakeWarmPage(onMessage);
          pages.add(p);
          return p;
        },
      )..warmUp();
      await tester.pump();
      pages.single.becomeReady();
      await tester.pump();
      final shell = ShellController(drive: 'd')..warm = pool;
      pool.prefetch('https://x/s');

      await openView(tester, shell);
      final taken = pages.first;
      taken.handler!(jsonEncode({
        'id': 7,
        'method': 'getResourcesWithSnapshots',
        'args': [
          ['https://x/s']
        ],
      }));
      await tester.pump();
      expect(api.calls, hasLength(1), reason: 'not read a second time');
      expect(taken.scripts, contains('window.__atomicReply(7,true,"[1]")'));
      await closeAll(tester);
    });

    testWidgets('a page rendered ahead reads that resource again when taken',
        (tester) async {
      pool = makePool()..warmUp();
      await tester.pump();
      pages.single.becomeReady();
      await tester.pump();
      WarmResourceWebView.shownAhead[pages.single] = 'https://x/ahead';
      final shell = ShellController(drive: 'd')..warm = pool;

      await openView(tester, shell);

      expect(
          pages.first.scripts.any((s) =>
              s.contains('e.changed(["https://x/ahead"])') &&
              s.contains('"https://x/s"')),
          isTrue,
          reason: 'it may have changed while the page was hidden');
      await closeAll(tester);
    });

    testWidgets('leaving gives the taken page back over a loading spare',
        (tester) async {
      pool = makePool()..warmUp();
      await tester.pump();
      pages.single.becomeReady();
      await tester.pump();
      final shell = ShellController(drive: 'd')..warm = pool;
      await openView(tester, shell);
      final taken = pages.first;

      final navigator = tester.state<NavigatorState>(find.byType(Navigator));
      unawaited(navigator.maybePop());
      await tester.pump();
      // Answer the flush the view asked for.
      final id = RegExp(r'flush:(\d+)')
          .firstMatch(taken.scripts.lastWhere((s) => s.contains('flush:')))!
          .group(1);
      taken
          .handler!(jsonEncode({'method': 'flushed', 'flush': int.parse(id!)}));
      await tester.pumpAndSettle();
      await tester.pump(const Duration(milliseconds: 10));

      expect(find.text('home'), findsOneWidget);
      expect(taken.released, isFalse, reason: 'it is the spare now');
      expect(pool.attached, same(taken));
      expect(pages.last.released, isTrue, reason: 'the load is dropped');
    });

    testWidgets('a closed page becomes the spare, and the next open is warm',
        (tester) async {
      await openWithSpare(tester);
      final taken = pages.first;
      final loading = pages.last;

      await leave(tester, taken);

      expect(taken.released, isFalse);
      expect(loading.released, isTrue,
          reason: 'the load that was not ready is dropped');
      expect(pool.attached, same(taken));
      expect(taken.scripts.any((s) => s.contains('e.show("")')), isTrue,
          reason: 'blank until it is taken');
      expect(WarmResourceWebView.shownAhead[taken], 'https://x/s',
          reason: 'the taker reads it again');
      // Its calls are the pool's again.
      taken.handler!(jsonEncode({'id': 3, 'method': 'x', 'args': []}));
      await tester.pump();
      expect(taken.scripts, contains(r'window.__atomicReply(3,true,"\"x\"")'));

      final built = pages.length;
      expect(pool.take(), same(taken));
      expect(pages, hasLength(built + 1),
          reason: 'only the next spare is made, none for the open');
    });

    testWidgets('with a ready spare already there the closed page is released',
        (tester) async {
      await openWithSpare(tester);
      final taken = pages.first;
      final spare = pages.last..becomeReady();
      await tester.pump();

      await leave(tester, taken);

      expect(taken.released, isTrue);
      expect(spare.released, isFalse);
      expect(pool.attached, same(spare));
    });

    test('a ready page replaces a spare that is still loading', () async {
      pool = makePool()..warmUp();
      await pumpEventQueue();
      final loading = pages.single;
      final back = FakeWarmPage((_) {})..becomeReady();

      expect(pool.giveBack(back), isTrue);

      expect(loading.released, isTrue);
      expect(pool.take(), same(back));
      // The load that was dropped does not come back as a second spare.
      loading.becomeReady();
      await pumpEventQueue();
      expect(pool.attached, isNull);
    });

    test('a page that is not ready, or a pool that is gone, takes nothing',
        () async {
      pool = makePool();
      expect(pool.giveBack(FakeWarmPage((_) {})), isFalse);
      final back = FakeWarmPage((_) {})..becomeReady();
      pool.dispose();
      expect(pool.giveBack(back), isFalse);
      expect(back.released, isFalse, reason: 'the caller releases');
    });

    testWidgets('a page whose flush got no answer is not reused',
        (tester) async {
      await openWithSpare(tester);
      final taken = pages.first;

      await leave(tester, taken, answer: false);

      expect(taken.released, isTrue);
      expect(pool.attached, isNull);
    });

    testWidgets(
        'a menu-only page ends above the keyboard, and its dialogs '
        'start below the status bar', (tester) async {
      tester.view
        ..devicePixelRatio = 1
        ..physicalSize = const Size(360, 740)
        ..padding = const FakeViewPadding(top: 24);
      addTearDown(tester.view.reset);
      await openWithSpare(tester,
          menuAnchor: const Rect.fromLTWH(10, 10, 20, 20));
      await tester.pump(const Duration(milliseconds: 200));
      final page = find.ancestor(
          of: find.text('warm page'), matching: find.byType(Center));
      expect(tester.getRect(page), const Rect.fromLTWH(0, 0, 360, 740));
      expect(
          pages.first.scripts
              .any((s) => s.contains('"--safe-area-top","24.0px"')),
          isTrue);

      tester.view.viewInsets = const FakeViewPadding(bottom: 300);
      await tester.pump();
      expect(tester.getRect(page), const Rect.fromLTWH(0, 0, 360, 440));
      await closeAll(tester);
    });

    testWidgets('a menu-only page is not reused', (tester) async {
      await openWithSpare(tester,
          menuAnchor: const Rect.fromLTWH(10, 10, 20, 20));
      final taken = pages.first;

      await leave(tester, taken);

      expect(taken.released, isTrue);
      expect(pool.attached, isNot(same(taken)));
    });

    testWidgets('without a ready spare it opens the cold way', (tester) async {
      pool = makePool()..warmUp();
      await tester.pump();
      final shell = ShellController(drive: 'd')..warm = pool;
      final cold = <FakePage>[];
      ResourceView.pageFactory = (send) {
        final p = FakePage(send);
        cold.add(p);
        return p;
      };
      addTearDown(() => ResourceView.pageFactory = null);

      await openView(tester, shell);

      expect(cold, hasLength(1));
      expect(find.text('cold page'), findsOneWidget);
      expect(pages.single.handler, isNull, reason: 'the spare stays spare');
      await closeAll(tester);
    });
  });
}

class FakePage implements EmbedPage {
  FakePage(this.send);
  final void Function(String) send;
  @override
  Future<void> runJavaScript(String script) async {}
  @override
  Future<Object> runJavaScriptReturningResult(String script) async => false;
  @override
  Widget build() => const Center(child: Text('cold page'));
}
