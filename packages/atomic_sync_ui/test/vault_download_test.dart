import 'dart:async';
import 'dart:convert';

import 'package:atomic_sync_ui/atomic_sync_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

const _origin = 'https://account.example';
final _pseudo = 'de' * 32;
final _base = 'vault/$_pseudo';
final _path = '/api/cloud-vault/$_pseudo';

AtomicAccountClient _linked(http.Client transport, {bool cookie = false}) {
  final client = AtomicAccountClient(_origin, client: transport)
    ..restoreSession(jsonEncode({
      'origin': _origin,
      if (cookie) 'cookie': 'test-session' else 'token': 'test-token'
    }));
  addTearDown(client.close);
  return client;
}

http.Response _json(Object data) =>
    http.Response.bytes(utf8.encode(jsonEncode(data)), 200,
        headers: {'content-type': 'application/json'});

Map<String, dynamic> _object(int i) => {
      'object_id': 'object-$i',
      'object_key':
          '$_base/checkpoints/ckpt-${i.toString().padLeft(6, '0')}.loro',
      'size_bytes': 2,
      'key_epoch': 4,
      'kind': 'checkpoint',
    };

Map<String, dynamic> _signed(int i) => {
      ..._object(i),
      'url': 'https://bucket.example/$i?signature=private',
      'method': 'GET',
      'headers': [],
    };

Future<void> _consume(AtomicVaultObject _, Stream<List<int>> data) =>
    data.drain<void>();

void main() {
  test(
      'reads bookmarks, removed drives and the original wrapped key without writes',
      () async {
    const envelope = '{"wrappers":[{"type":"agent"}]}';
    final methods = <String>[];
    final client = _linked(MockClient((request) async {
      methods.add(request.method);
      expect(request.url.origin, _origin);
      expect(request.headers['Authorization'], 'Bearer test-token');
      expect(request.followRedirects, isFalse);
      if (request.url.path == '/api/drives/catalog') {
        return _json({
          'drives': [
            {
              'drive_subject': 'atomic:a',
              'drive_name': 'Café',
              'drive_emoji': '☕'
            }
          ],
          'removed': ['atomic:b']
        });
      }
      expect(request.url.path, '$_path/key');
      return _json(
          {'envelope': envelope, 'key_epoch': 4, 'drive_pseudonym': _pseudo});
    }));
    final catalog = await client.driveCatalog();
    expect(catalog['drives'].single['drive_name'], 'Café');
    expect(catalog['removed'], ['atomic:b']);
    expect(await client.vaultKey(_pseudo), (envelope: envelope, keyEpoch: 4));
    expect(methods, ['GET', 'GET']);
  });

  test('missing key, stale session and invalid key are distinct failures',
      () async {
    var answer = http.Response('', 204);
    final client = _linked(MockClient((_) async => answer));
    await expectLater(client.vaultKey(_pseudo), throwsStateError);
    answer = http.Response('', 401);
    await expectLater(
        client.vaultKey(_pseudo),
        throwsA(isA<StateError>().having(
            (e) => e.message, 'message', AtomicAccountClient.sessionExpired)));
    answer = _json({'envelope': 'other drive', 'drive_pseudonym': 'ef' * 32});
    await expectLater(client.vaultKey(_pseudo), throwsFormatException);
    answer = _json({'envelope': ''});
    await expectLater(client.vaultKey(_pseudo), throwsFormatException);
    answer = _json({'envelope': 'old record'});
    expect((await client.vaultKey(_pseudo)).keyEpoch, 1);
  });

  test('binds unordered signed URLs to both identifiers in batches of 64',
      () async {
    final batches = <int>[], progress = <int>[];
    final written = <String, List<int>>{};
    final client = _linked(MockClient((request) async {
      expect(request.followRedirects, isFalse);
      if (request.url.origin != _origin) {
        expect(request.url.host, 'bucket.example');
        expect(request.method, 'GET');
        for (final name in ['Authorization', 'Cookie', 'Origin']) {
          expect(request.headers.containsKey(name), isFalse);
        }
        final i = int.parse(request.url.pathSegments.single);
        return http.Response.bytes([1, i], 200);
      }
      expect(request.headers['Cookie'], 'session_token=test-session');
      expect(request.headers['Origin'], _origin);
      if (request.url.path == '$_path/objects') {
        return _json(List.generate(65, _object));
      }
      expect(request.url.path, '$_path/download-urls');
      expect(request.method, 'POST');
      final ids =
          (jsonDecode(request.body)['object_ids'] as List).cast<String>();
      batches.add(ids.length);
      expect(written.length, batches.length == 1 ? 0 : 64);
      return _json({
        'downloads': [
          for (final id in ids.reversed) _signed(int.parse(id.split('-').last))
        ]
      });
    }), cookie: true);
    final objects = await client.vaultObjects(_pseudo);
    var workers = 0, peak = 0;
    await client.downloadVaultObjects(_pseudo, objects, (object, bytes) async {
      if (++workers > peak) peak = workers;
      written[object.key] = await bytes.expand((s) => s).toList();
      workers--;
    }, onProgress: (done, total) {
      expect(total, 65);
      progress.add(done);
    });
    expect(peak, 4);
    expect(batches, [64, 1]);
    expect(progress, List.generate(65, (i) => i + 1));
    for (var i = 0; i < 65; i++) {
      expect(written[_object(i)['object_key']], [1, i]);
    }
  });

  test('two confirmed records for one pack are downloaded and counted once',
      () async {
    final path = '$_base/lanes/${'aa' * 32}/seg-000001.pack';
    final pack = {..._object(1), 'kind': 'pack', 'object_key': path};
    final duplicate = {...pack, 'object_id': 'object-2'};
    final progress = <(int, int)>[];
    var reads = 0;
    final client = _linked(MockClient((request) async {
      if (request.url.path == '$_path/objects') {
        return _json([pack, duplicate]);
      }
      if (request.url.path == '$_path/download-urls') {
        expect(jsonDecode(request.body)['object_ids'], ['object-1']);
        return _json({
          'downloads': [
            {..._signed(1), ...pack}
          ]
        });
      }
      reads++;
      return http.Response.bytes([1, 2], 200);
    }));
    final objects = await client.vaultObjects(_pseudo);
    expect(objects.single.key, path);
    await client.downloadVaultObjects(_pseudo, objects, _consume,
        onProgress: (done, total) => progress.add((done, total)));
    expect(reads, 1);
    expect(progress, [(1, 1)]);
  });

  test(
      'checks listing namespace, size, key format and ID uniqueness before saving',
      () async {
    var listing = [
      _object(1),
      {
        ..._object(2),
        'object_key': '$_base/checkpoints/ckpt-000001.image/000000',
        'kind': 'checkpoint_image'
      },
      {
        ..._object(3),
        'object_key': '$_base/lanes/${'aa' * 32}/seg-000001.part/000000',
        'kind': 'pack'
      },
      {
        ..._object(4),
        'object_key': '$_base/blobs/${'bb' * 32}/000000',
        'kind': 'blob'
      },
    ];
    var calls = 0;
    final client = _linked(MockClient((request) async {
      calls++;
      return _json(listing);
    }));
    await expectLater(
        client.vaultObjects('$_pseudo/../other'), throwsFormatException);
    expect(calls, 0);
    expect(await client.vaultObjects(_pseudo), hasLength(4));
    for (final invalid in [
      {'object_key': 'vault/${'ab' * 32}/checkpoints/ckpt-000002.loro'},
      {'object_key': '$_base/checkpoints/../ckpt-000002.loro'},
      {'object_key': _object(1)['object_key'], 'size_bytes': 3},
      {'object_key': _object(1)['object_key'], 'key_epoch': 5},
      {'object_id': 'object-1'},
      {'size_bytes': 64 * 1024 * 1024 + 1},
      {'key_epoch': 0},
      {'kind': 'blob'},
    ]) {
      listing = [
        _object(1),
        {..._object(2), ...invalid}
      ];
      await expectLater(client.vaultObjects(_pseudo), throwsFormatException);
    }
  });

  test('rejects mismatched, unsafe or incomplete presigns before a GET',
      () async {
    var signed = <Map<String, dynamic>>[];
    var reads = 0;
    final client = _linked(MockClient((r) async {
      if (r.url.path == '$_path/objects') {
        return _json([_object(1), _object(2)]);
      }
      if (r.url.origin != _origin) reads++;
      return _json({'downloads': signed});
    }));
    final objects = await client.vaultObjects(_pseudo);
    for (final first in [
      _signed(2),
      {..._signed(1), 'object_key': _object(2)['object_key']},
      {..._signed(1), 'url': 'http://bucket.example/key'},
      {..._signed(1), 'url': 'https://user:pass@bucket.example/key'},
      {..._signed(1), 'method': 'PUT'},
      {..._signed(1), 'size_bytes': 14},
    ]) {
      signed = [first, _signed(2)];
      await expectLater(client.downloadVaultObjects(_pseudo, objects, _consume),
          throwsFormatException);
    }
    signed = [_signed(1)];
    await expectLater(client.downloadVaultObjects(_pseudo, objects, _consume),
        throwsFormatException);
    expect(reads, 0);
  });

  test('a failed save stops new work and waits for pending writers', () async {
    final client = _linked(MockClient((request) async {
      if (request.url.path == '$_path/objects') {
        return _json(List.generate(8, _object));
      }
      if (request.url.origin == _origin) {
        return _json({'downloads': List.generate(8, _signed)});
      }
      return http.Response.bytes([1, 2], 200);
    }));
    final objects = await client.vaultObjects(_pseudo);
    var started = 0, finished = 0;
    await expectLater(
        client.downloadVaultObjects(_pseudo, objects, (object, bytes) async {
          started++;
          if (object == objects.first) throw StateError('disk full');
          await bytes.drain<void>();
          await Future<void>.delayed(Duration.zero);
          finished++;
        }),
        throwsStateError);
    expect(started, 4);
    expect(finished, 3);
  });

  test(
      'distinguishes a pruned listing, hides signed URLs, and rejects partial downloads',
      () async {
    var sign = http.Response('', 404);
    var answer = http.Response('', 410);
    var fail = false;
    final client = _linked(MockClient((r) async {
      if (r.url.path == '$_path/objects') return _json([_object(1)]);
      if (r.url.origin == _origin) return sign;
      if (fail) throw http.ClientException('broken', r.url);
      return answer;
    }));
    final objects = await client.vaultObjects(_pseudo);
    Future<void> run() =>
        client.downloadVaultObjects(_pseudo, objects, _consume);
    final stale = throwsA(isA<StateError>().having(
        (e) => e.message, 'message', AtomicAccountClient.vaultListingChanged));
    await expectLater(run(), stale);
    sign = _json({
      'downloads': [_signed(1)]
    });
    await expectLater(run(), stale);
    for (answer in [
      http.Response('', 302),
      http.Response('a', 200),
      http.Response('abc', 200)
    ]) {
      await expectLater(run(), throwsStateError);
    }
    fail = true;
    await expectLater(
        run(),
        throwsA(isA<StateError>().having(
            (e) => e.message, 'message', isNot(contains('signature')))));
  });
}
