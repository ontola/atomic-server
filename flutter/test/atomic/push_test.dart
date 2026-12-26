import 'dart:async';
import 'dart:convert';

import 'package:atomic_app/atomic/atomic_auth.dart';
import 'package:atomic_app/atomic/push.dart';
import 'package:atomic_app/atomic/push_config.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

class FakeMessaging implements PushMessaging {
  int made = 0;
  String? current;
  bool offline = false;
  final calls = <String>[];
  final changed = StreamController<void>.broadcast();

  @override
  Future<String?> token() async {
    calls.add('token');
    return current ??= 'token-${++made}';
  }

  @override
  Future<void> deleteToken() async {
    calls.add('delete');
    if (offline) throw StateError('SERVICE_NOT_AVAILABLE');
    current = null;
  }

  @override
  Stream<void> get tokenChanged => changed.stream;
}

({String subject, String secret}) account(String name, int seed) => (
      subject: 'did:ad:agent:$name',
      secret: base64Encode(utf8.encode(jsonEncode({
        'subject': 'did:ad:agent:$name',
        'privateKey': encodeAtomicBase64(List.filled(32, seed)),
      }))),
    );

void main() {
  final anna = account('anna', 1), bob = account('bob', 2);
  late FakeMessaging firebase;
  late ({String subject, String secret})? signedIn;
  late bool wanted;
  late List<String> servers;
  late DateTime now;
  late Map<String, int> answers;
  late bool offline;

  /// `METHOD server agent endpoint` of each request.
  late List<String> sent;
  late List<String> logs;
  late DebugPrintCallback print;

  setUp(() {
    SharedPreferences.setMockInitialValues({});
    firebase = FakeMessaging();
    signedIn = anna;
    wanted = true;
    servers = ['https://a.example', 'https://b.example'];
    now = DateTime(2026, 12, 26, 12);
    answers = {};
    offline = false;
    sent = [];
    logs = [];
    print = debugPrint;
    debugPrint = (message, {wrapWidth}) => logs.add('$message');
  });

  tearDown(() {
    debugPrint = print;
    for (final line in logs) {
      expect(line, isNot(contains('token-')), reason: 'a token was logged');
    }
  });

  Push make({bool supported = true}) => Push(
        messaging: firebase,
        supported: supported,
        identity: () async => signedIn,
        wanted: () async => wanted,
        servers: () async => servers,
        gateway: 'https://gate.example',
        now: () => now,
        client: () => MockClient((request) async {
          if (offline) throw http.ClientException('offline', request.url);
          expect(request.url.path, '/push-devices');
          expect(request.headers['x-atomic-signature'], isNotEmpty);
          expect(request.headers['content-type'], startsWith('application/json'));
          final endpoint = (jsonDecode(request.body) as Map)['endpoint'];
          sent.add('${request.method} ${request.url.host} '
              '${request.headers['x-atomic-agent']!.split(':').last} $endpoint');
          return http.Response('', answers[request.url.host] ?? 204);
        }),
      );

  String line(String method, String host, String who, int token) =>
      '$method $host $who https://gate.example/push/fcm/token-$token';

  test('this build has no Firebase project: push is off', () async {
    debugDefaultTargetPlatformOverride = TargetPlatform.android;
    addTearDown(() => debugDefaultTargetPlatformOverride = null);
    expect(PushConfig.options, isNull);
    final push = Push(messaging: firebase);
    expect(push.supported, isFalse);
    await push.update();
    await push.finishLeaving();
    expect(firebase.calls, isEmpty);
    expect(logs, isEmpty);
    debugDefaultTargetPlatformOverride = null;
  });

  test('not wanted, or nobody signed in: Firebase does not start', () async {
    wanted = false;
    await make().update();
    wanted = true;
    signedIn = null;
    await make().update();
    expect(firebase.calls, isEmpty);
    expect(sent, isEmpty);
  });

  test('registers with every server, once a day, also after a restart',
      () async {
    await make().update();
    expect(sent, unorderedEquals(
        [line('POST', 'a.example', 'anna', 1), line('POST', 'b.example', 'anna', 1)]));
    sent.clear();
    now = now.add(const Duration(hours: 23));
    await make().update();
    expect(sent, isEmpty);
    now = now.add(const Duration(hours: 2));
    await make().update();
    expect(sent, hasLength(2));
  });

  test('the endpoint is not in the settings', () async {
    await make().update();
    final prefs = await SharedPreferences.getInstance();
    for (final key in prefs.getKeys()) {
      expect('${prefs.get(key)}', isNot(contains('token-')));
    }
  });

  test('a new server is told at once, and one without drives forgets', () async {
    final push = make();
    await push.update();
    sent.clear();
    servers = ['https://b.example', 'https://c.example'];
    await push.update();
    expect(sent, unorderedEquals([
      line('POST', 'c.example', 'anna', 1),
      line('DELETE', 'a.example', 'anna', 1),
    ]));
  });

  test('an older server is left alone for the day, a failing one asked again',
      () async {
    answers = {'a.example': 404, 'b.example': 500};
    final push = make();
    await push.update();
    expect(logs.single, contains('https://b.example answered 500'));
    sent.clear();
    await push.update();
    expect(sent, [line('POST', 'b.example', 'anna', 1)]);
  });

  test('a new token goes to every server', () async {
    final push = make();
    await push.update();
    sent.clear();
    firebase.current = 'token-2';
    firebase.changed.add(null);
    await pumpEventQueue();
    expect(sent, unorderedEquals(
        [line('POST', 'a.example', 'anna', 2), line('POST', 'b.example', 'anna', 2)]));
  });

  test('signing out unregisters as who left, and deletes the token', () async {
    final push = make();
    await push.update();
    sent.clear();
    signedIn = null;
    await push.update();
    expect(sent, unorderedEquals(
        [line('DELETE', 'a.example', 'anna', 1), line('DELETE', 'b.example', 'anna', 1)]));
    expect(firebase.current, isNull);
    sent.clear();
    firebase.calls.clear();
    await push.update();
    expect(sent, isEmpty);
    expect(firebase.calls, isEmpty);
  });

  test('switching notifications off unregisters, and on registers again',
      () async {
    final push = make();
    await push.update();
    wanted = false;
    await push.update();
    expect(sent.where((s) => s.startsWith('DELETE')), hasLength(2));
    sent.clear();
    wanted = true;
    await push.update();
    expect(sent, contains(line('POST', 'a.example', 'anna', 2)));
  });

  test('another account gets a token of its own', () async {
    final push = make();
    await push.update();
    sent.clear();
    signedIn = bob;
    await push.update();
    expect(sent, unorderedEquals([
      line('DELETE', 'a.example', 'anna', 1),
      line('DELETE', 'b.example', 'anna', 1),
      line('POST', 'a.example', 'bob', 2),
      line('POST', 'b.example', 'bob', 2),
    ]));
  });

  test('signing out offline does not fail; the token goes once there is a '
      'connection, also after a restart', () async {
    final push = make();
    await push.update();
    offline = firebase.offline = true;
    signedIn = null;
    await push.update();
    expect(firebase.current, 'token-1');

    // Nobody else goes on with that token.
    signedIn = bob;
    sent.clear();
    await push.update();
    expect(sent, isEmpty);

    offline = firebase.offline = false;
    final restarted = make();
    await restarted.finishLeaving();
    expect(firebase.current, isNull);
    firebase.calls.clear();
    await restarted.finishLeaving();
    expect(firebase.calls, isEmpty);
    await restarted.update();
    expect(sent, contains(line('POST', 'a.example', 'bob', 2)));
  });
}
