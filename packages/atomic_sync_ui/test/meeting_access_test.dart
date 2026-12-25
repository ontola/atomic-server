import 'dart:convert';

import 'package:atomic_sync_ui/atomic_sync_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

const _portal = 'https://provider.example';
const _node = 'https://node1.example';
const _meeting = 'did:ad:meeting';

http.Response _json(Object? body, [int status = 200]) =>
    http.Response(jsonEncode(body), status);

http.Response _refusal(String code, [int status = 403]) =>
    _json({'error': 'No.', 'error_code': code}, status);

void main() {
  late List<http.Request> seen;
  late Map<String, http.Response Function(http.Request)> answers;
  late bool signedIn;
  late bool unreadable;
  late String? drive;

  late AtomicMeetingAccess access;

  List<String> paths() => [for (final r in seen) r.url.path];
  Map<String, dynamic> lastBody() =>
      jsonDecode(seen.last.body) as Map<String, dynamic>;

  setUp(() {
    seen = [];
    signedIn = true;
    unreadable = false;
    drive = 'atomic:drive';
    var nonce = 0;
    answers = {
      '/api/drives/host': (_) => _json({'http_origin': _node}),
      '/api/meetings/nonce': (_) => _json({'nonce': 'nonce-${++nonce}'}),
      '/access-statement': (r) => _json({
            'statement': 'about ${r.url.queryParameters['nonce']}',
            'node': 'n',
            'signature': 's',
          }),
      '/api/meetings/livekit-token': (_) =>
          _json({'url': 'wss://lk', 'token': 'jwt'}),
      '/api/meetings/recording/start': (_) =>
          _json({'egressId': 'EG_1', 'mediaUrl': 'https://m/1.mp4'}),
      '/api/meetings/recording/stop': (_) => _json({'ok': true}),
    };
    http.Client web() => MockClient((r) async {
          seen.add(r);
          return answers[r.url.path]!(r);
        });
    access = AtomicMeetingAccess(
      provider: _portal,
      httpClient: web,
      account: () async => unreadable
          ? throw StateError('keychain')
          : signedIn
              ? (AtomicAccountClient(_portal, client: web())
                ..restoreSession(
                    jsonEncode({'origin': _portal, 'token': 't1'})))
              : null,
      store: (method, args) async {
        final a = jsonDecode(args) as List;
        if (method == 'driveOf') return jsonEncode(drive);
        expect(method, 'accessStatementRequest');
        return jsonEncode({
          'url': Uri.parse('${a[0]}/access-statement').replace(
              queryParameters: {
                'subject': a[1],
                'right': a[2],
                'nonce': a[3]
              }).toString(),
          'headers': {'x-atomic-signature': 'sig'},
        });
      },
    );
  });

  Matcher refused(AtomicCallRefusal reason) => throwsA(
      isA<AtomicCallRefused>().having((e) => e.reason, 'reason', reason));

  test('joins with a statement of the server that hosts the drive', () async {
    final grant = await access.join(_meeting, 'me');
    expect(grant, (url: 'wss://lk', token: 'jwt', hosted: true));
    final asked = seen.firstWhere((r) => r.url.path == '/access-statement');
    expect(asked.url.origin, _node);
    expect(asked.url.queryParameters,
        {'subject': _meeting, 'right': 'read', 'nonce': 'nonce-1'});
    expect(asked.headers['x-atomic-signature'], 'sig');
    expect(lastBody(), {
      'access': {'statement': 'about nonce-1', 'signature': 's'},
      'name': 'me',
    });
  });

  test('without a Cloud Server the call is as before', () async {
    answers['/api/drives/host'] = (_) => http.Response('', 204);
    final grant = await access.join(_meeting, 'me');
    expect(grant?.hosted, isFalse);
    expect([for (final r in seen.take(2)) r.url.queryParameters['drive']],
        ['atomic:drive', 'did:ad:drive']);
    expect(lastBody(), {
      'room': await AtomicMeetingAccess.roomOf(_meeting),
      'name': 'me',
    });

    answers['/api/meetings/livekit-token'] = (_) => _json({}, 500);
    expect(await access.join(_meeting, 'me'), isNull);
    signedIn = false;
    expect(await access.join(_meeting, 'me'), isNull);
  });

  test('an account that cannot be read is nobody signed in', () async {
    unreadable = true;
    await expectLater(
        access.join(_meeting, 'me'), refused(AtomicCallRefusal.account));
    answers['/api/drives/host'] = (_) => http.Response('', 204);
    expect(await access.join(_meeting, 'me'), isNull);
  });

  test('never takes a failure for a drive without a server', () async {
    drive = null;
    await expectLater(
        access.join(_meeting, 'me'), refused(AtomicCallRefusal.later));
    expect(seen, isEmpty);
    drive = 'atomic:drive';

    for (final answer in [
      () => _json({}, 503),
      () => _json({'http_origin': 'http://plain.example'}),
      () => _json({}),
      () => throw http.ClientException('offline'),
    ]) {
      answers['/api/drives/host'] = (_) => answer();
      await expectLater(
          access.join(_meeting, 'me'), refused(AtomicCallRefusal.later));
    }
    expect(paths().toSet(), {'/api/drives/host'});
  });

  test('says why there is no call', () async {
    signedIn = false;
    await expectLater(
        access.join(_meeting, 'me'), refused(AtomicCallRefusal.account));
    signedIn = true;

    final cases = [
      ('/api/meetings/nonce', _json({}, 401), AtomicCallRefusal.account),
      ('/access-statement', _json({}, 401), AtomicCallRefusal.refused),
      ('/access-statement', _json({}, 404), AtomicCallRefusal.later),
      (
        '/access-statement',
        http.Response('<html>', 200),
        AtomicCallRefusal.later
      ),
      (
        '/api/meetings/livekit-token',
        _refusal('meeting_right_required'),
        AtomicCallRefusal.refused
      ),
      (
        '/api/meetings/livekit-token',
        _refusal('meeting_not_hosted'),
        AtomicCallRefusal.later
      ),
      ('/api/meetings/livekit-token', _json({}, 503), AtomicCallRefusal.later),
    ];
    for (final (path, answer, reason) in cases) {
      final before = answers[path]!;
      answers[path] = (_) => answer;
      await expectLater(access.join(_meeting, 'me'), refused(reason),
          reason: '$path ${answer.statusCode}');
      answers[path] = before;
    }
  });

  test('asks once for a new statement when the first is too old', () async {
    final token = answers['/api/meetings/livekit-token']!;
    var asked = 0;
    answers['/api/meetings/livekit-token'] =
        (r) => ++asked == 1 ? _refusal('meeting_access_invalid') : token(r);
    expect(await access.join(_meeting, 'me'), isNotNull);
    expect(lastBody()['access']['statement'], 'about nonce-2');

    asked = 0;
    answers['/api/meetings/livekit-token'] = (r) {
      asked++;
      return _refusal('meeting_access_invalid');
    };
    await expectLater(
        access.join(_meeting, 'me'), refused(AtomicCallRefusal.later));
    expect(asked, 2);
  });

  test('recording needs the right to edit, stopping your own nothing',
      () async {
    final recording = await access.record(_meeting, live: true);
    expect(recording?.egressId, 'EG_1');
    expect(lastBody()['live'], isTrue);
    expect(
        seen
            .firstWhere((r) => r.url.path == '/access-statement')
            .url
            .queryParameters['right'],
        'write');

    seen.clear();
    await access.stopRecording(_meeting, 'EG_1');
    expect(paths(), ['/api/meetings/recording/stop']);
    expect(lastBody(), {'egressId': 'EG_1'});

    // A colleague's: with a statement.
    seen.clear();
    answers['/api/meetings/recording/stop'] = (r) =>
        (jsonDecode(r.body) as Map).containsKey('access')
            ? _json({'ok': true})
            : _json({'error': 'Unknown recording.'}, 404);
    await access.stopRecording(_meeting, 'EG_1');
    expect(lastBody()['access'], isNotNull);
  });
}
