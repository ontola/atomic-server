import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:atomic_app/atomic/invite_link.dart';

void main() {
  final signed = <List<Object?>>[];
  Future<String> link(List<String?> servers, Set<String> hosting) {
    signed.clear();
    return createInviteLink(
      target: 'did:ad:doc',
      drive: 'did:ad:drive',
      write: true,
      maxUsages: 3,
      servers: (_) async => servers,
      hosts: (server, drive) async =>
          drive == 'did:ad:drive' && hosting.contains(server),
      sign: (method, args) async {
        expect(method, 'createInviteToken');
        signed.add(jsonDecode(args) as List);
        return jsonEncode('a+b=');
      },
    );
  }

  test('points at the server that has the drive', () async {
    expect(
        await link([null, 'https://a.example/', 'https://b.example'],
            {'https://b.example'}),
        'https://b.example/app/invite?token=a%2Bb%3D');
    expect(signed, [
      ['did:ad:doc', true, 'https://b.example', 3]
    ]);
  });

  group('a drive on no server', () {
    late int listening;
    Future<String> peerLink({String target = 'atomic:drive', int? max}) =>
        createInviteLink(
          target: target,
          drive: 'did:ad:drive',
          write: true,
          maxUsages: max,
          servers: (_) async => [null, 'https://a.example'],
          hosts: (_, __) async => false,
          listen: () async => listening++,
          sign: (_, args) async {
            signed.add(jsonDecode(args) as List);
            return jsonEncode('tok');
          },
        );

    setUp(() {
      listening = 0;
      signed.clear();
    });

    test('gets a link that meets this device', () async {
      expect(await peerLink(), 'https://atomic.place/app/invite?token=tok');
      expect(signed, [
        ['atomic:drive', true, null, null]
      ]);
      expect(listening, 1);
    });

    test('signs nothing for a part of it, or with a limit', () async {
      await expectLater(
          peerLink(target: 'atomic:doc'), throwsA(isA<InviteLinkException>()));
      await expectLater(peerLink(max: 1), throwsA(isA<InviteLinkException>()));
      expect(signed, isEmpty);
      expect(listening, 0);
    });
  });
}
