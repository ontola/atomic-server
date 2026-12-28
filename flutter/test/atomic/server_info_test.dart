import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:atomic_app/atomic/atomic_auth.dart';
import 'package:atomic_app/atomic/server_info.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

/// A secret in the shape `setup()` hands out: base64 of {privateKey, subject}.
String _secret(String privateKeyB64, String subject) => base64Encode(
      utf8.encode(jsonEncode({'privateKey': privateKeyB64, 'subject': subject})),
    );

void main() {
  group('ServerInfo.fromJsonAd', () {
    test('reads what a node says about itself', () {
      final info = ServerInfo.fromJsonAd({
        ServerProps.nodeId: 'did:ad:node:abc',
        ServerProps.version: '0.41.0-beta.0',
        ServerProps.managed: true,
        ServerProps.portalUrl: 'https://portal.example',
      });

      expect(info.nodeId, 'did:ad:node:abc');
      expect(info.version, '0.41.0-beta.0');
      expect(info.managed, isTrue);
      expect(info.portalUrl, 'https://portal.example');
    });

    test('a self-hosted node reports no portal and is not managed', () {
      final info = ServerInfo.fromJsonAd({
        ServerProps.version: '0.41.0-beta.0',
        ServerProps.managed: false,
      });

      expect(info.managed, isFalse);
      expect(info.portalUrl, isNull);
    });

    test('a node with no p2p transport has no node id, and that is not an error', () {
      final info = ServerInfo.fromJsonAd({ServerProps.version: '0.41.0-beta.0'});

      expect(info.nodeId, isNull);
      expect(info.version, '0.41.0-beta.0');
    });
  });

  group('signedHeaders', () {
    // Signing must match what atomic_lib's `get_authentication_headers` builds,
    // or the server rejects every request this client makes.
    final agent = AtomicAgent.fromSecret(
      _secret(base64Encode(List<int>.filled(32, 7)), 'did:ad:agent:test'),
    );

    test('sends the four headers the server checks', () {
      final headers = signedHeaders('http://localhost:9883/drive-usage', agent);

      expect(
        headers.keys.toSet(),
        {
          'x-atomic-public-key',
          'x-atomic-signature',
          'x-atomic-timestamp',
          'x-atomic-agent',
        },
      );
      expect(headers['x-atomic-agent'], 'did:ad:agent:test');
      expect(headers['x-atomic-public-key'], agent.publicKeyB64);
    });

    test('signs "<url> <timestamp>" — the message the server rebuilds', () {
      final headers = signedHeaders('http://localhost:9883/x', agent);
      final timestamp = headers['x-atomic-timestamp']!;
      final expected =
          signMessage('http://localhost:9883/x $timestamp', agent.privateKeyB64);

      expect(headers['x-atomic-signature'], expected);
    });

    test('a different url signs differently, so a signature cannot be reused', () {
      final a = signedHeaders('http://localhost:9883/a', agent);
      final b = signedHeaders('http://localhost:9883/b', agent);

      expect(a['x-atomic-signature'], isNot(b['x-atomic-signature']));
    });
  });

  group('fetchServerInfo', () {
    final agent = AtomicAgent.fromSecret(
      _secret(base64Encode(List<int>.filled(32, 7)), 'atomic:agent:owner'),
    );

    http.Response answer(String body) => http.Response(body, 200,
        headers: {'content-type': 'application/ad+json'});

    test('an unsigned probe carries no signature headers', () async {
      final requests = <http.Request>[];
      final info = await fetchServerInfo(
        'https://s.example',
        client: MockClient((request) async {
          requests.add(request);
          return answer(jsonEncode({ServerProps.version: '0.42.6'}));
        }),
      );

      expect(info.version, '0.42.6');
      expect(requests.single.url.toString(), 'https://s.example/server');
      expect(
        requests.single.headers.keys.where((h) => h.startsWith('x-atomic')),
        isEmpty,
      );
    });

    test('a probe with an agent is signed as that agent', () async {
      late http.Request seen;
      await fetchServerInfo(
        'https://s.example',
        agent: agent,
        client: MockClient((request) async {
          seen = request;
          return answer(jsonEncode({ServerProps.version: '1'}));
        }),
      );

      expect(seen.headers['x-atomic-agent'], agent.subject);
      expect(seen.headers['x-atomic-public-key'], agent.publicKeyB64);
      expect(seen.headers.containsKey('x-atomic-signature'), isTrue);
      expect(seen.headers.containsKey('x-atomic-timestamp'), isTrue);
    });

    test('a server that refuses the signature is asked again without it',
        () async {
      var asked = 0;
      final info = await fetchServerInfo(
        'https://s.example',
        agent: agent,
        client: MockClient((request) async {
          asked++;
          if (request.headers.containsKey('x-atomic-signature')) {
            return http.Response('', 401);
          }
          return answer(jsonEncode({ServerProps.version: '1'}));
        }),
      );

      expect(asked, 2);
      expect(info.version, '1');
    });

    test('a server that gives no answer is unknown', () async {
      final info = await fetchServerInfo(
        'https://s.example',
        client: MockClient((request) async => http.Response('no', 500)),
      );

      expect(info.version, isNull);
      expect(info.nodeId, isNull);
    });
  });

  group('formatBytes', () {
    test('reads the way a person reads sizes', () {
      expect(formatBytes(0), '0 B');
      expect(formatBytes(512), '512 B');
      expect(formatBytes(2048), '2.0 KB');
      expect(formatBytes(5 * 1024 * 1024), '5.0 MB');
      expect(formatBytes(20 * 1024 * 1024), '20 MB');
    });
  });
}
