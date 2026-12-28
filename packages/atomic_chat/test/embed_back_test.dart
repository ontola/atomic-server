import 'dart:convert';

import 'package:atomic_chat/atomic_chat.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'unimplemented_api.dart';
import 'warm_resource_web_view_test.dart' show FakeWarmPage;

/// A page that starts covered and answers `back()` from a history of its own.
class _Page extends FakeWarmPage {
  _Page(super.send);
  int history = 0;
  @override
  Future<Object> runJavaScriptReturningResult(String script) async {
    if (hangs) return super.runJavaScriptReturningResult(script);
    if (!script.contains('back()') || history == 0) return false;
    history--;
    return true;
  }

  @override
  Future<void> runJavaScript(String script) async {
    await super.runJavaScript(script);
    final flush = RegExp(r'flush:(\d+)').firstMatch(script);
    if (flush == null || hangs) return;
    post({'method': 'flushed', 'flush': int.parse(flush.group(1)!)});
  }

  void post(Map<String, Object?> message) => send(jsonEncode(message));
}

/// A page whose keyboard comes up at the third time of asking.
class _TypingPage extends _Page implements TypingPage {
  _TypingPage(super.send);
  int asked = 0;
  @override
  Future<bool> showKeyboard() async => ++asked == 3;
}

/// A server that only notes the query the page is loaded with.
class _Server implements EmbedServer {
  final asked = <Map<String, dynamic>?>[];
  @override
  Uri get page => _Url(this);
  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _Url implements Uri {
  _Url(this.server);
  final _Server server;
  @override
  dynamic noSuchMethod(Invocation invocation) {
    server.asked.add(invocation.namedArguments[#queryParameters]);
    throw 'no page in a test';
  }
}

void main() {
  late _Page page;

  setUp(() => ResourceView.pageFactory = (send) => page = _Page(send));
  tearDown(() => ResourceView.pageFactory = null);

  const resource =
      ResourceView(api: UnimplementedApi(), drive: 'd', subject: 's');
  const myTasks =
      ResourceView(api: UnimplementedApi(), drive: 'd', path: '/app/my-tasks');
  const settings = ResourceView(
      api: UnimplementedApi(),
      drive: 'd',
      path: '/app/settings',
      title: 'Settings');

  final arrow = find.byType(EmbedBackButton);

  Future<void> open(WidgetTester tester, Widget view,
      {Size size = const Size(390, 844)}) async {
    tester.view
      ..physicalSize = size
      ..devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(MaterialApp(
      theme: ThemeData(extensions: const [AppColors.light]),
      home: const Scaffold(body: Text('home')),
    ));
    tester
        .state<NavigatorState>(find.byType(Navigator))
        .push(MaterialPageRoute<void>(builder: (_) => view));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 800));
  }

  /// Waits out the timers of a page that was closed or never shown.
  Future<void> close(WidgetTester tester) async {
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(seconds: 6));
  }

  testWidgets('a page to type in asks for the keyboard until it is up',
      (tester) async {
    late _TypingPage typing;
    ResourceView.pageFactory = (send) => typing = _TypingPage(send);
    await open(
        tester,
        const ResourceView(
            api: UnimplementedApi(),
            drive: 'd',
            path: '/app/my-tasks',
            typing: true));
    expect(typing.asked, 0);
    typing.post({'method': 'revealed', 'ms': 1});
    await tester.pump(const Duration(milliseconds: 100));
    await tester.pump(const Duration(milliseconds: 100));
    expect(typing.asked, 3);
    await tester.pump(const Duration(seconds: 2));
    expect(typing.asked, 3);
    await close(tester);
  });

  testWidgets('the page may measure in fractions of a millisecond',
      (tester) async {
    await open(tester, resource);
    page.post({'method': 'painted', 'ms': 12.5});
    await tester.pump();
    expect(tester.takeException(), isNull);
    await close(tester);
  });

  for (final (name, view) in [('a resource', resource), ('My tasks', myTasks)]) {
    for (final size in const [Size(390, 844), Size(1200, 900)]) {
      testWidgets(
          '$name has a back arrow while it loads, at ${size.width.toInt()} wide',
          (tester) async {
        await open(tester, view, size: size);
        // Its tooltip is the platform's word for back.
        expect(tester.getRect(find.byTooltip('Back')),
            const Rect.fromLTWH(4, 0, 36, 36));

        // On top of the placeholder: it can be tapped.
        await tester.tap(arrow);
        await tester.pumpAndSettle();
        expect(find.text('home'), findsOneWidget);
        await close(tester);
      });
    }

    testWidgets('$name keeps the arrow until the page has painted its own',
        (tester) async {
      // Whichever the page says first, it takes both: its header is painted
      // and nothing covers the page any more.
      await open(tester, view);
      final header = {
        'method': 'header',
        if (view.subject.isNotEmpty) 'subject': view.subject,
      };
      page.post(header);
      await tester.pump(const Duration(seconds: 1));
      expect(arrow, findsOneWidget);
      page.post({'method': 'revealed', 'ms': 1});
      await tester.pump();
      expect(arrow, findsOneWidget);
      await tester.pumpAndSettle();
      expect(arrow, findsNothing);
      await close(tester);

      await open(tester, view);
      page.post({'method': 'revealed', 'ms': 1});
      await tester.pumpAndSettle();
      expect(arrow, findsOneWidget);

      page.post(header);
      await tester.pumpAndSettle();
      expect(arrow, findsNothing);
      await close(tester);
    });
  }

  testWidgets('the header of another resource does not uncover this one',
      (tester) async {
    await open(tester, resource);
    page.post({'method': 'header', 'subject': 'other'});
    await tester.pump();
    expect(arrow, findsOneWidget);
    await close(tester);
  });

  testWidgets('the page\'s arrow goes back in the page first, then leaves',
      (tester) async {
    await open(tester, myTasks);
    page.post({'method': 'header'});
    page.post({'method': 'revealed', 'ms': 1});
    await tester.pumpAndSettle();
    page.history = 1;

    page.post({'method': 'back'});
    await tester.pumpAndSettle();
    expect(page.history, 0);
    expect(find.text('warm page'), findsOneWidget);

    page.post({'method': 'back'});
    await tester.pumpAndSettle();
    expect(find.text('home'), findsOneWidget);
    await close(tester);
  });

  testWidgets('a page that answers nothing can still be left', (tester) async {
    await open(tester, resource);
    page.hangs = true;
    await tester.tap(arrow);
    await tester.pump(ResourceView.flushTimeout);
    await tester.pump(ResourceView.flushTimeout);
    await tester.pumpAndSettle();
    expect(find.text('home'), findsOneWidget);
    await close(tester);
  });

  testWidgets('a page with a title bar has the arrow of that bar only',
      (tester) async {
    await open(tester, settings);
    expect(arrow, findsNothing);
    expect(find.byType(BackButtonIcon), findsOneWidget);
    await close(tester);
  });

  testWidgets('a page that failed to load has the arrow', (tester) async {
    ResourceView.pageFactory = null;
    final serve = ResourceView.serverFactory;
    addTearDown(() => ResourceView.serverFactory = serve);
    ResourceView.serverFactory = () async => throw 'no server in a test';
    await open(tester, myTasks);
    expect(find.textContaining('no server in a test'), findsOneWidget);
    await tester.tap(arrow);
    await tester.pumpAndSettle();
    expect(find.text('home'), findsOneWidget);
    await close(tester);
  });

  testWidgets('the page is asked for an arrow, unless there is a title bar',
      (tester) async {
    ResourceView.pageFactory = null;
    final serve = ResourceView.serverFactory;
    addTearDown(() => ResourceView.serverFactory = serve);
    final server = _Server();
    ResourceView.serverFactory = () async => server;
    for (final view in [resource, myTasks, settings]) {
      await open(tester, view);
      await close(tester);
    }
    expect([for (final q in server.asked) q!['back']], ['1', '1', null]);

    // The page loaded ahead, which a resource takes.
    server.asked.clear();
    final pool = WarmResourceWebView(api: const UnimplementedApi())..warmUp();
    await tester.pump();
    pool.dispose();
    expect(server.asked.single!['back'], '1');
    await tester.pump(const Duration(seconds: 6));
  });

  testWidgets('the page hears whether it is what the person looks at',
      (tester) async {
    bool? last() => page.scripts
        .where((s) => s.contains('setInFront'))
        .map((s) => s.contains('(true)'))
        .lastOrNull;
    await open(tester, resource);
    page.scripts.clear();
    page.post({'method': 'header', 'subject': 's'});
    expect(last(), isTrue);

    // Another page of the app on top of it, and back.
    final navigator = tester.state<NavigatorState>(find.byType(Navigator));
    navigator.push(MaterialPageRoute<void>(
        builder: (_) => const Scaffold(body: Text('x'))));
    await tester.pump(const Duration(seconds: 1));
    expect(last(), isFalse);
    navigator.pop();
    await tester.pump(const Duration(seconds: 1));
    expect(last(), isTrue);

    addTearDown(() => tester.binding
        .handleAppLifecycleStateChanged(AppLifecycleState.resumed));
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    expect(last(), isFalse);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    expect(last(), isTrue);
    await close(tester);
  });
}
