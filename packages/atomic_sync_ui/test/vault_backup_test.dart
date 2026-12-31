import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:atomic_sync_ui/atomic_sync_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

final pseudonym = 'cd' * 32;

AtomicVaultClient vault(Future<http.Response> Function(http.Request) answer) =>
    AtomicVaultClient(AtomicAccountClient('https://portal.example',
        client: MockClient(answer))
      ..restoreSession(
          jsonEncode({'origin': 'https://portal.example', 'cookie': 'c'})));

Matcher fails(AtomicVaultFailure failure) => throwsA(
    isA<AtomicVaultException>().having((e) => e.failure, 'failure', failure));

AtomicVaultUpload part(int size) => AtomicVaultUpload.pass(
    key: 'k', size: size, keyEpoch: 2, lane: 'l', segment: 3, chunk: 0);

void main() {
  test('what the portal refuses is told apart', () async {
    for (final (status, body, failure) in [
      (401, '', AtomicVaultFailure.signedOut),
      (409, '{"error":"taken"}', AtomicVaultFailure.taken),
      (400, '{"error":"Storage quota exceeded"}', AtomicVaultFailure.full),
      (
        400,
        '{"error":"over the per-object limit of 5"}',
        AtomicVaultFailure.tooLarge
      ),
      (403, '{"error":"no"}', AtomicVaultFailure.refused),
      (502, '<html>', AtomicVaultFailure.unreachable),
      (429, '{"error":"slow down"}', AtomicVaultFailure.unreachable),
    ]) {
      await expectLater(
          vault((_) async => http.Response(body, status)).state(pseudonym),
          fails(failure),
          reason: '$status');
    }
    await expectLater(
        vault((_) async => throw http.ClientException('https://secret'))
            .vaults(),
        throwsA(isA<AtomicVaultException>()
            .having((e) => e.message, 'message', isNot(contains('secret')))));
    // A portal without Cloud Vault serves its web page for unknown paths.
    await expectLater(vault((_) async => http.Response('<html>', 200)).vaults(),
        fails(AtomicVaultFailure.refused));
  });

  test('a stored key that cannot be read is not "no key"', () async {
    expect(await vault((_) async => http.Response('', 204)).key(pseudonym),
        isNull);
    await expectLater(
        vault((_) async => http.Response('{}', 200)).key(pseudonym),
        fails(AtomicVaultFailure.refused));
    expect(() => vault((_) async => http.Response('', 204)).key('../drives'),
        throwsFormatException);
  });

  test('objects go where the portal says, without the account session',
      () async {
    late Map<String, dynamic> asked;
    http.Request? put;
    final client = vault((request) async {
      if (request.method == 'PUT') {
        put = request;
        return http.Response('', 200);
      }
      asked = jsonDecode(request.body) as Map<String, dynamic>;
      return http.Response(
          jsonEncode({
            'uploads': [
              {
                'object_id': 'o',
                'object_key': 'k',
                'url': 'https://storage.example/o?sig=1',
                'headers': [
                  ['Content-Length', '3'],
                  ['x-amz-checksum', 's']
                ],
              }
            ]
          }),
          200);
    });
    final slot = (await client.reserve(pseudonym, [part(3)])).single;
    expect((asked['objects'] as List).single, {
      'kind': 'pack',
      'size_bytes': 3,
      'key_epoch': 2,
      'lane_device_pubkey': 'l',
      'segment': 3,
      'chunk_index': 0,
    });
    await client.put(slot, Uint8List(3));
    expect(put!.headers['x-amz-checksum'], 's');
    expect(put!.headers.containsKey('Cookie'), isFalse);
    expect(put!.followRedirects, isFalse);
    await expectLater(
        client.put(slot, Uint8List(4)), fails(AtomicVaultFailure.refused));
  });

  test('small pieces come eight at a time, and are handed over in order',
      () async {
    final now = <int>[];
    var most = 0, asked = 0;
    AtomicVaultClient client({int? broken}) => vault((request) async {
          if (request.method == 'POST') {
            final ids = (jsonDecode(request.body) as Map)['object_ids'] as List;
            return http.Response(
                jsonEncode({
                  'downloads': [
                    for (final id in ids)
                      {'object_key': 'k$id', 'url': 'https://store.example/$id'}
                  ],
                }),
                200);
          }
          final n = int.parse(request.url.pathSegments.single);
          asked++;
          now.add(n);
          if (now.length > most) most = now.length;
          // The first ones are the slowest.
          await Future<void>.delayed(
              Duration(milliseconds: n % 8 == 0 ? 9 : 2));
          now.remove(n);
          return http.Response('$n', n == broken ? 500 : 200);
        });
    List<AtomicVaultObject> objects(String kind) => [
          for (var i = 0; i < 100; i++)
            AtomicVaultObject(id: '$i', key: 'k$i', kind: kind),
        ];
    final got = <int>[];
    Future<void> keep(AtomicVaultObject o, Uint8List bytes) async {
      expect(o.id, utf8.decode(bytes));
      got.add(int.parse(o.id));
    }

    await client().download(pseudonym, objects('segment'), keep);
    expect(got, [for (var i = 0; i < 100; i++) i]);
    expect(most, 8);

    // Chunks of files are large.
    most = 0;
    await client().download(pseudonym, objects('blob'), keep);
    expect(most, 1);

    got.clear();
    asked = 0;
    await expectLater(
        client(broken: 20).download(pseudonym, objects('segment'), keep),
        fails(AtomicVaultFailure.unreachable));
    expect(got, [for (var i = 0; i < 20; i++) i]);
    expect(asked, lessThanOrEqualTo(28));
  });

  test('a download may take long, but not bring nothing', () async {
    const silence = Duration(milliseconds: 200);
    late StreamController<List<int>> body;
    var ended = false;
    final client = AtomicVaultClient(silence: silence, AtomicAccountClient(
        'https://portal.example',
        client: MockClient.streaming((request, _) async {
          if (request.method == 'POST') {
            return http.StreamedResponse(
                Stream.value(utf8.encode(jsonEncode({
                  'downloads': [
                    {'object_key': 'k', 'url': 'https://store.example/k'}
                  ],
                }))),
                200);
          }
          body = StreamController(onCancel: () => ended = true);
          return http.StreamedResponse(body.stream, 200);
        }))
      ..restoreSession(
          jsonEncode({'origin': 'https://portal.example', 'cookie': 'c'})));
    const objects = [AtomicVaultObject(id: '1', key: 'k', kind: 'blob')];
    var got = 0;
    Future<void> start() => client.download(
        pseudonym, objects, (_, bytes) async => got = bytes.length);

    final long = start();
    for (var i = 0; i < 8; i++) {
      await Future<void>.delayed(silence ~/ 4);
      body.add([i]);
    }
    await body.close();
    await long;
    expect(got, 8);

    ended = false;
    final hangs = expectLater(start(), fails(AtomicVaultFailure.unreachable));
    await Future<void>.delayed(silence ~/ 4);
    body.add([1]);
    await hangs;
    expect(ended, isTrue);
  });

  test('another place, an insecure one or a redirect is refused', () async {
    AtomicVaultClient answering(String key, String url) =>
        vault((request) async => request.method == 'PUT'
            ? http.Response('', 302, headers: {'location': 'https://x'})
            : http.Response(
                jsonEncode({
                  'uploads': [
                    {'object_id': 'o', 'object_key': key, 'url': url}
                  ]
                }),
                200));
    await expectLater(
        answering('other', 'https://s.example/o').reserve(pseudonym, [part(1)]),
        fails(AtomicVaultFailure.refused));
    await expectLater(
        answering('k', 'http://s.example/o').reserve(pseudonym, [part(1)]),
        fails(AtomicVaultFailure.refused));
    final client = answering('k', 'https://s.example/o?sig=secret');
    final slot = (await client.reserve(pseudonym, [part(1)])).single;
    await expectLater(
        client.put(slot, Uint8List(1)),
        throwsA(isA<AtomicVaultException>()
            .having((e) => '$e', 'text', isNot(contains('sig')))));
  });

  test('the account names its identity, or nothing at all', () async {
    AtomicVaultClient account(http.Response recovery) =>
        vault((request) async => request.url.path.endsWith('recovery-secret')
            ? recovery
            : http.Response(
                jsonEncode({
                  'enrollments': [
                    {'agent_subject': 'a', 'status': 'Active'},
                    {'agent_subject': 'b', 'status': 'Disabled'},
                  ]
                }),
                200));
    expect(
        await account(http.Response('{"agent_subject":"r"}', 200))
            .accountAgents(),
        ['r']);
    expect(await account(http.Response('', 404)).accountAgents(), ['a']);
    // Not knowing is not the same as there being none.
    await expectLater(account(http.Response('', 500)).accountAgents(),
        fails(AtomicVaultFailure.unreachable));
    await expectLater(account(http.Response('', 401)).accountAgents(),
        fails(AtomicVaultFailure.signedOut));
  });
}
