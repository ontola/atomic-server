import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'package:atomic_sync_ui/atomic_sync_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

void main() {
  test('an unreachable provider says whether it timed out or failed to connect',
      () {
    expect(AtomicAccountClient.unreachable(TimeoutException('x')),
        'The account provider took too long to answer');
    expect(
        AtomicAccountClient.unreachable(
            const SocketException('https://p/?device_code=secret')),
        'Could not reach the account provider (SocketException)');
  });

  final fixture =
      jsonDecode(File('test/fixtures/account-envelope.json').readAsStringSync())
          as Map<String, dynamic>;
  final envelope = fixture['envelope'] as Map<String, dynamic>;
  test('decrypts browser-compatible AES-GCM and rejects tampering', () async {
    final wrapper =
        (envelope['wrappers'] as List).single as Map<String, dynamic>;
    expect(
        await AtomicAccountClient.openAssistedEnvelope(
            envelope, wrapper, fixture['key']),
        'synthetic-atomic-secret');
    final corrupt = base64Decode(envelope['encrypted_secret'] as String)
      ..[0] ^= 1;
    await expectLater(
        AtomicAccountClient.openAssistedEnvelope(
            {...envelope, 'encrypted_secret': base64Encode(corrupt)},
            wrapper,
            fixture['key']),
        throwsStateError);
  });
  group('requestAccountDeletion', () {
    AtomicAccountClient client(MockClient http) =>
        AtomicAccountClient('https://provider.example', client: http)
          ..restoreSession(jsonEncode(
              {'origin': 'https://provider.example/', 'cookie': 'c1'}));

    test('sends the address with the session cookie', () async {
      http.Request? sent;
      await client(MockClient((r) async {
        sent = r;
        return http.Response('', 202);
      })).requestAccountDeletion(' me@example.com ');
      expect(sent!.method, 'DELETE');
      expect(sent!.url.path, '/api/account');
      expect(jsonDecode(sent!.body), {'confirm_email': 'me@example.com'});
      expect(sent!.headers['Cookie'], 'session_token=c1');
      expect(sent!.headers['Origin'], 'https://provider.example');
    });

    test('names each refusal', () async {
      for (final (status, failure) in [
        (400, AtomicAccountDeletionFailure.wrongAddress),
        (401, AtomicAccountDeletionFailure.signedOut),
        (403, AtomicAccountDeletionFailure.browserOnly),
        (409, AtomicAccountDeletionFailure.inProgress),
        (502, AtomicAccountDeletionFailure.server),
      ]) {
        await expectLater(
            client(MockClient((_) async => http.Response('nope', status)))
                .requestAccountDeletion('me@example.com'),
            throwsA(isA<AtomicAccountDeletionError>()
                .having((e) => e.failure, '$status', failure)));
      }
      await expectLater(
          client(MockClient((_) async => throw const SocketException('off')))
              .requestAccountDeletion('me@example.com'),
          throwsA(isA<AtomicAccountDeletionError>().having((e) => e.failure,
              'failure', AtomicAccountDeletionFailure.offline)));
    });
  });

  test('link, recover and discover without exposing tokens to other origins',
      () async {
    final calls = <String>[];
    final client = AtomicAccountClient('https://provider.example',
        client: MockClient((request) async {
      expect(request.url.origin, 'https://provider.example');
      expect(request.followRedirects, isFalse);
      calls.add(request.url.path);
      if (request.url.path.startsWith('/api/device-link')) {
        expect(request.headers.containsKey('Authorization'), isFalse);
      } else {
        expect(request.headers['Authorization'], 'Bearer private-test-token');
      }
      switch (request.url.path) {
        case '/api/device-link':
          return http.Response(
              jsonEncode({
                'device_code': 'device-secret',
                'user_code': 'ABCD-EFGH',
                'expires_in': 300,
                'interval': 2
              }),
              200);
        case '/api/device-link/device-secret':
          return http.Response(
              '{"state":"approved","token":"private-test-token"}', 200);
        case '/api/me':
          return http.Response(
              '{"email":"acct_test","address":"person@example.invalid"}', 200);
        case '/api/recovery-secret':
          return http.Response(jsonEncode(envelope), 200);
        case '/api/recovery-secret/assisted-key':
          return http.Response(jsonEncode({'key': fixture['key']}), 200);
        case '/api/devices':
          return http.Response('{"devices":[]}', 200);
        case '/api/sync-enrollments':
          return http.Response('[]', 200);
      }
      throw StateError('Unexpected request');
    }));
    final link = await client.requestLink('Audio Mac');
    expect(link.approvalUrl.toString(),
        'https://provider.example/link?code=ABCD-EFGH');
    expect(link.approvalUrl.toString(), isNot(contains('device-secret')));
    expect(await client.pollLink(link), AtomicLinkProgress.approved);
    expect((await client.recoverIdentity()).secret, 'synthetic-atomic-secret');
    expect(await client.devices(), isEmpty);
    expect(await client.enrollments(), isEmpty);
    expect(
        () => AtomicAccountClient('https://other.example')
            .restoreSession(client.exportSession()),
        throwsStateError);
    expect(calls, hasLength(7));
    client.close();
  });
  test(
      'rejects unsafe origins, redirects, missing backups and account mismatch',
      () async {
    for (final url in [
      'http://provider.example',
      'https://user:pass@provider.example',
      'https://provider.example/path',
      'https://provider.example?query=secret'
    ]) {
      expect(() => AtomicAccountClient(url), throwsArgumentError);
    }
    final client = AtomicAccountClient('https://provider.example',
        client: MockClient((r) async => http.Response('', 302,
            headers: {'location': 'https://other.example'})));
    await expectLater(client.requestLink('test'), throwsStateError);
    final mismatch = AtomicAccountClient('https://provider.example',
        client: MockClient((r) async => http.Response(
            jsonEncode(r.url.path == '/api/me'
                ? {'email': 'another-account'}
                : envelope),
            200)))
      ..restoreSession('{"origin":"https://provider.example","token":"test"}');
    await expectLater(mismatch.recoverIdentity(), throwsStateError);
    client.close();
    mismatch.close();
  });
  test('a session the portal no longer knows asks to sign in again', () async {
    // GET /api/me answers 204 without a body for an unknown session.
    final client = AtomicAccountClient('https://provider.example',
        client: MockClient((r) async => http.Response('', 204)))
      ..restoreSession('{"origin":"https://provider.example","token":"old"}');
    await expectLater(
        client.account(),
        throwsA(isA<StateError>()
            .having((e) => e.message, 'message', 'Sign in again to continue')));
    client.close();
  });
  test('expired links and malformed replies never produce a linked session',
      () async {
    final client = AtomicAccountClient('https://provider.example',
        client: MockClient((r) async => http.Response('', 404)));
    final link = AtomicDeviceLink.fromJson({
      'device_code': 'private',
      'user_code': 'PUBLIC',
      'expires_in': 300,
      'interval': 120
    }, Uri.parse('https://provider.example'));
    expect(link.interval, const Duration(seconds: 120));
    expect(await client.pollLink(link), AtomicLinkProgress.expired);
    expect(client.linked, isFalse);
    final broken = AtomicAccountClient('https://provider.example',
        client: MockClient(
            (r) async => http.Response('secret response malformed', 200)));
    try {
      await broken.requestLink('test');
      fail('must reject malformed response');
    } catch (error) {
      expect(error.toString(), isNot(contains('secret response')));
    }
    client.close();
    broken.close();
  });

  group('agent sign-in', () {
    Future<String> fakeSign(String m) async => 'sig:$m';
    MockClient portal(int status, List<http.Request> seen) =>
        MockClient((request) async {
          seen.add(request);
          switch (request.url.path) {
            case '/api/auth/agent/challenge':
              return http.Response(
                jsonEncode({'nonce': 'n1', 'challenge': 'chal'}),
                200,
              );
            case '/api/auth/agent':
              return status == 204
                  ? http.Response(
                      '',
                      204,
                      headers: {
                        'set-cookie':
                            'session_token=abc123; Path=/; HttpOnly; Secure',
                      },
                    )
                  : http.Response(jsonEncode({'signed_in': false}), status);
            default:
              return http.Response(jsonEncode({'enabled': true}), 200);
          }
        });

    test('an agent spelled as a page of a server is the same agent', () async {
      final asked = <String>[];
      final client = AtomicAccountClient('https://provider.example',
          client: MockClient((request) async {
        asked.add((jsonDecode(request.body) as Map)['agent_subject'] as String);
        return http.Response('', 404);
      }));
      final key = '${'a' * 41}+/';
      await client.signInWithAgent(
          'https://atomicdata.dev/agents/$key=', (_) async => '');
      await client.signInWithAgent('atomic:agent:x', (_) async => '');
      expect(asked, ['atomic:agent:${'a' * 41}-_=', 'atomic:agent:x']);
    });

    test('204 makes a cookie session that is sent on later requests', () async {
      final seen = <http.Request>[];
      final client = AtomicAccountClient(
        'https://provider.example',
        client: portal(204, seen),
      );
      expect(await client.signInWithAgent('did:ad:agent:x', fakeSign), isTrue);
      expect(client.linked, isTrue);
      expect(client.sessionCookie, 'abc123');
      final body = jsonDecode(seen[1].body) as Map;
      expect(seen[1].url.query, 'if_linked=true');
      expect(body['nonce'], 'n1');
      expect(body['signature'], 'sig:chal ${body['timestamp']}');
      await client.aiStatus();
      expect(seen.last.headers['Cookie'], 'session_token=abc123');
      expect(seen.last.headers.containsKey('Authorization'), isFalse);
      expect(seen.last.headers['Origin'], 'https://provider.example');
      final restored = AtomicAccountClient('https://provider.example')
        ..restoreSession(client.exportSession());
      expect(restored.linked, isTrue);
    });

    test('200 signed_in:false leaves the client signed out', () async {
      final seen = <http.Request>[];
      final client = AtomicAccountClient(
        'https://provider.example',
        client: portal(200, seen),
      );
      expect(await client.signInWithAgent('did:ad:agent:x', fakeSign), isFalse);
      expect(client.linked, isFalse);
      expect(client.sessionCookie, isNull);
      await expectLater(client.aiStatus(), throwsStateError);
    });
  });

  group('sign-in link', () {
    test('redeems the token with a POST and keeps the session cookie',
        () async {
      final seen = <http.Request>[];
      final client = AtomicAccountClient('https://provider.example',
          client: MockClient((request) async {
        seen.add(request);
        return http.Response(jsonEncode({'email': 'me@example.com'}), 200,
            headers: {
              'set-cookie': 'session_token=sess9; Path=/; HttpOnly; Secure',
            });
      }));
      await client.loginWithLinkToken('link-token');
      expect(seen.single.method, 'POST');
      expect(seen.single.url.toString(), 'https://provider.example/api/login');
      expect(jsonDecode(seen.single.body), {'token': 'link-token'});
      expect(seen.single.url.query, isEmpty);
      expect(client.linked, isTrue);
      expect(client.sessionCookie, 'sess9');
    });

    test('a 401 says the link is spent and leaves the client signed out',
        () async {
      final client = AtomicAccountClient('https://provider.example',
          client: MockClient((_) async => http.Response(
              jsonEncode({'error': 'Invalid or expired token'}), 401)));
      await expectLater(
          client.loginWithLinkToken('old'),
          throwsA(isA<StateError>().having((e) => e.message, 'message',
              contains('expired or was already used'))));
      expect(client.linked, isFalse);
    });

    test('an answer without a session cookie is an error', () async {
      final client = AtomicAccountClient('https://provider.example',
          client: MockClient((_) async => http.Response('{}', 200)));
      await expectLater(client.loginWithLinkToken('t'), throwsStateError);
      expect(client.linked, isFalse);
    });
  });

  group('the code in the sign-in email', () {
    /// A portal that mails a code and answers the code with [status].
    AtomicAccountClient portal(List<http.Request> seen,
            {String signup = '{"code_request":"CR","code":"123456"}',
            int status = 200,
            String body = '{"email":"me@example.com"}'}) =>
        AtomicAccountClient('https://provider.example',
            client: MockClient((request) async {
          seen.add(request);
          return request.url.path == '/api/signup'
              ? http.Response(signup, 200)
              : http.Response(body, status, headers: {
                  if (status == 200)
                    'set-cookie': 'session_token=sess7; Path=/; HttpOnly',
                });
        }));

    test('is asked for, and keeps the session as the link does', () async {
      final seen = <http.Request>[];
      final client = portal(seen);
      final request = await client.requestEmailCode(' me@example.com ');
      expect(jsonDecode(seen.single.body),
          {'email': 'me@example.com', 'code': true});
      expect('$request', isNot(contains('CR')));

      await client.loginWithEmailCode(request!, '123456');
      expect(seen.last.url.toString(),
          'https://provider.example/api/login/code');
      expect(jsonDecode(seen.last.body),
          {'code_request': 'CR', 'code': '123456'});
      expect(client.sessionCookie, 'sess7');
    });

    test('is not asked for by an app without a field', () async {
      final seen = <http.Request>[];
      await portal(seen).requestEmailSignIn('me@example.com');
      expect(jsonDecode(seen.single.body), {'email': 'me@example.com'});
    });

    test('an older portal mails only the link', () async {
      for (final signup in ['{"status":"sent"}', '']) {
        expect(await portal([], signup: signup).requestEmailCode('a@b.c'),
            isNull);
      }
    });

    test('a wrong code can be tried again, a spent one cannot', () async {
      Future<Object> refusal(int status, String body) async {
        final client = portal([], status: status, body: body);
        final request = await client.requestEmailCode('a@b.c');
        try {
          await client.loginWithEmailCode(request!, '111111');
        } catch (e) {
          expect(client.linked, isFalse);
          return e;
        }
        return fail('accepted');
      }

      expect(
          await refusal(401, '{"error":"Wrong code."}'),
          isA<StateError>()
              .having((e) => e.message, 'message',
                  'That code is not right. Check the email and try again.')
              .having((e) => e is AtomicEmailCodeSpent, 'spent', isFalse));
      expect(
          await refusal(410, '{"error":"Too many tries."}'),
          isA<AtomicEmailCodeSpent>().having((e) => e.message, 'message',
              'This code no longer works. Ask for a new email.'));
      expect(
          await refusal(502, '<html>'),
          isA<StateError>().having((e) => e.message, 'message',
              'Could not sign in with the code'));
    });
  });

  group('livekit token', () {
    AtomicAccountClient signedIn(MockClient http) => AtomicAccountClient(
        'https://provider.example',
        client: http)
      ..restoreSession(
          jsonEncode({'origin': 'https://provider.example', 'token': 't1'}));
    final room = 'ab' * 32;

    test('posts the room and name with the bearer token', () async {
      final seen = <http.Request>[];
      final client = signedIn(MockClient((r) async {
        seen.add(r);
        return http.Response(
            jsonEncode({'url': 'wss://lk', 'token': 'jwt', 'identity': 'u_1'}),
            200);
      }));
      final grant = await client.livekitToken(room, name: 'did:ad:agent:x');
      expect(grant?.url, 'wss://lk');
      expect(grant?.token, 'jwt');
      expect(seen.single.method, 'POST');
      expect(seen.single.url.path, '/api/meetings/livekit-token');
      expect(seen.single.headers['Authorization'], 'Bearer t1');
      expect(jsonDecode(seen.single.body),
          {'room': room, 'name': 'did:ad:agent:x'});
    });

    test('no LiveKit on the portal, or no valid session, is null', () async {
      for (final status in [401, 404, 503]) {
        final client = signedIn(
            MockClient((r) async => http.Response('{"error":"x"}', status)));
        expect(await client.livekitToken(room), isNull, reason: '$status');
      }
    });

    test('other errors throw', () async {
      final client =
          signedIn(MockClient((r) async => http.Response('{}', 500)));
      await expectLater(client.livekitToken(room), throwsStateError);
    });

    test('signed out throws without a request', () async {
      final client = AtomicAccountClient('https://provider.example',
          client: MockClient((r) async => fail('no request')));
      await expectLater(client.livekitToken(room), throwsStateError);
    });
  });

  group('meeting broadcast', () {
    AtomicAccountClient signedIn(MockClient http) => AtomicAccountClient(
        'https://provider.example',
        client: http)
      ..restoreSession(
          jsonEncode({'origin': 'https://provider.example', 'token': 't1'}));
    final room = 'ab' * 32;

    test('asks for the room\'s ingress', () async {
      final seen = <http.Request>[];
      final client = signedIn(MockClient((r) async {
        seen.add(r);
        return http.Response(
            jsonEncode({
              'ingressId': 'IN_1',
              'url': 'rtmp://lk/live',
              'streamKey': 'k1',
              'streamUrl': 'rtmp://lk/live/k1',
            }),
            200);
      }));
      final ingress = await client.meetingIngress(room, name: 'Raadzaal');
      expect(ingress?.url, 'rtmp://lk/live');
      expect(ingress?.streamKey, 'k1');
      expect(ingress?.streamUrl, 'rtmp://lk/live/k1');
      expect(seen.single.url.path, '/api/meetings/ingress');
      expect(jsonDecode(seen.single.body),
          {'room': room, 'name': 'Raadzaal', 'reset': false});
    });

    test('joins url and key when the portal gives no stream url', () {
      final ingress = AtomicMeetingIngress.fromJson(
          {'url': 'rtmp://lk/live/', 'streamKey': 'k'});
      expect(ingress.streamUrl, 'rtmp://lk/live/k');
    });

    test('starts a live recording and reads the broadcast', () async {
      final seen = <http.Request>[];
      final client = signedIn(MockClient((r) async {
        seen.add(r);
        return http.Response(
            jsonEncode({
              'egressId': 'EG_1',
              'mediaUrl': 'https://lk/recordings/a.mp4',
              'transcriptUrl': 'https://lk/recordings/a.vtt',
              'liveUrl': 'https://lk/recordings/a/index.m3u8',
              'startedAt': 1766563200000,
            }),
            200);
      }));
      final rec = await client.startMeetingRecording(room, live: true);
      expect(rec?.egressId, 'EG_1');
      expect(rec?.liveUrl, 'https://lk/recordings/a/index.m3u8');
      expect(rec?.startedAt,
          DateTime.fromMillisecondsSinceEpoch(1766563200000, isUtc: true));
      expect(seen.single.url.path, '/api/meetings/recording/start');
      expect(jsonDecode(seen.single.body), {'room': room, 'live': true});
    });

    test('a plain recording has no live url', () async {
      final client = signedIn(MockClient((r) async => http.Response(
          jsonEncode({'egressId': 'EG_1', 'mediaUrl': 'https://lk/a.mp4'}),
          200)));
      final rec = await client.startMeetingRecording(room);
      expect(rec?.liveUrl, isNull);
      expect(rec?.transcriptUrl, '');
    });

    test('no broadcast on the portal is null', () async {
      for (final status in [401, 404, 503]) {
        final client = signedIn(
            MockClient((r) async => http.Response('{"error":"x"}', status)));
        expect(await client.meetingIngress(room), isNull, reason: '$status');
        expect(await client.startMeetingRecording(room, live: true), isNull,
            reason: '$status');
      }
    });

    test('a refusal throws with the portal\'s words', () async {
      final client = signedIn(MockClient((r) async => http.Response(
          jsonEncode({'error': 'This meeting is already being recorded.'}),
          409)));
      await expectLater(
          client.startMeetingRecording(room, live: true),
          throwsA(isA<StateError>().having((e) => e.message, 'message',
              contains('already being recorded'))));
    });

    test('stops by egress id', () async {
      final seen = <http.Request>[];
      final client = signedIn(MockClient((r) async {
        seen.add(r);
        return http.Response(jsonEncode({'mediaUrl': 'x'}), 200);
      }));
      await client.stopMeetingRecording('EG_1');
      expect(seen.single.url.path, '/api/meetings/recording/stop');
      expect(jsonDecode(seen.single.body), {'egressId': 'EG_1'});
    });
  });

  group('agent sign-up', () {
    Future<String> fakeSign(String m) async => 'sig:$m';
    MockClient portal(int status, Object body, List<http.Request> seen) =>
        MockClient((request) async {
          seen.add(request);
          if (request.url.path == '/api/auth/agent/challenge') {
            return http.Response(
                jsonEncode({'nonce': 'n1', 'challenge': 'chal'}), 200);
          }
          return http.Response(jsonEncode(body), status);
        });

    test('signs the challenge and posts email and proof', () async {
      final seen = <http.Request>[];
      final client = AtomicAccountClient('https://provider.example',
          client:
              portal(200, {'status': 'ok', 'magic_link': 'https://l'}, seen));
      final link = await client.signUpWithAgent(
          ' me@example.com ', 'did:ad:agent:x', fakeSign);
      expect(link, 'https://l');
      expect(seen[0].url.path, '/api/auth/agent/challenge');
      expect(jsonDecode(seen[0].body), {'agent_subject': 'did:ad:agent:x'});
      expect(seen[1].url.path, '/api/signup');
      final body = jsonDecode(seen[1].body) as Map;
      expect(body['email'], 'me@example.com');
      final agent = body['agent'] as Map;
      expect(agent['nonce'], 'n1');
      expect(agent['signature'], 'sig:chal ${agent['timestamp']}');
      expect(client.linked, isFalse);
    });

    test('no dev link is null', () async {
      final client = AtomicAccountClient('https://provider.example',
          client: portal(200, {'status': 'ok', 'magic_link': null}, []));
      expect(await client.signUpWithAgent('a@b.c', 'did:ad:agent:x', fakeSign),
          isNull);
    });

    test('a refusal throws the portal text', () async {
      final client = AtomicAccountClient('https://provider.example',
          client: portal(400, {'error': 'Enter a single valid email.'}, []));
      await expectLater(
          client.signUpWithAgent('nope', 'did:ad:agent:x', fakeSign),
          throwsA(isA<StateError>().having(
              (e) => e.message, 'message', 'Enter a single valid email.')));
    });

    test('a missing bot check has its own type, with the portal text',
        () async {
      AtomicAccountClient refusing(Map<String, String> body) =>
          AtomicAccountClient('https://provider.example',
              client: portal(429, body, []));
      final needsCheck = isA<AtomicBotCheckRequired>()
          .having((e) => e.message, 'message', 'Request one there.');
      final body = {
        'error': 'Request one there.',
        'code': 'bot_check_required',
      };
      await expectLater(
          refusing(body).signUpWithAgent('a@b.c', 'did:ad:agent:x', fakeSign),
          throwsA(needsCheck));
      await expectLater(
          refusing(body).requestEmailSignIn('a@b.c'), throwsA(needsCheck));

      for (final other in [
        {'error': 'Wait a minute.'},
        {'error': 'Wait a minute.', 'code': 'bot_check_failed'},
      ]) {
        await expectLater(
            refusing(other).requestEmailSignIn('a@b.c'),
            throwsA(allOf(
                isA<StateError>()
                    .having((e) => e.message, 'message', 'Wait a minute.'),
                isNot(isA<AtomicBotCheckRequired>()))));
      }
    });
  });

  group('AI credits', () {
    AtomicAccountClient linked(
            int status, Object body, List<http.Request> seen) =>
        AtomicAccountClient('https://provider.example',
            client: MockClient((request) async {
          seen.add(request);
          return http.Response(jsonEncode(body), status);
        }))
          ..restoreSession(jsonEncode(
              {'origin': 'https://provider.example/', 'token': 't'}));

    test('reads ai/status in whole credits', () async {
      final seen = <http.Request>[];
      final credits = await linked(
              200,
              {
                'enabled': true,
                'allowance_micros': 10000,
                'remaining_micros': 7500,
                'purchased_remaining_micros': 2000,
                'purchases_enabled': true,
                'resets_at': 1800000000,
              },
              seen)
          .aiCredits();
      expect(seen.single.url.path, '/api/ai/status');
      expect(seen.single.headers['Authorization'], 'Bearer t');
      expect(credits!.remaining, 7);
      expect(credits.allowance, 10);
      expect(credits.purchased, 2);
      expect(credits.purchasesEnabled, isTrue);
      expect(credits.resetsAt!.millisecondsSinceEpoch, 1800000000000);
    });

    test('null when AI is off, missing or the session is invalid', () async {
      expect(await linked(200, {'enabled': false}, []).aiCredits(), isNull);
      expect(await linked(404, {}, []).aiCredits(), isNull);
      expect(await linked(401, {}, []).aiCredits(), isNull);
    });

    test('a server error throws so callers keep the last known value',
        () async {
      await expectLater(linked(500, {}, []).aiCredits(), throwsStateError);
    });
  });

  test('portalDrivesUrl targets the portal Drives page in embed mode', () {
    expect(
        AtomicAccountClient.portalDrivesUrl(Uri.parse('https://atomic.place/'))
            .toString(),
        'https://atomic.place/dashboard');
    expect(
        AtomicAccountClient.portalDrivesUrl(Uri.parse('https://atomic.place'),
                drive: 'd1')
            .toString(),
        'https://atomic.place/dashboard?drive=d1');
    expect(
        () => AtomicAccountClient.portalDrivesUrl(Uri.parse('http://x.test')),
        throwsArgumentError);
  });
}
