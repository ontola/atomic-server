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

  test('a drive on no server gets no link, and nothing is signed', () async {
    for (final servers in [
      <String?>[null, null],
      ['https://a.example']
    ]) {
      await expectLater(link(servers, {}), throwsA(isA<InviteLinkException>()));
      expect(signed, isEmpty);
    }
  });
}
