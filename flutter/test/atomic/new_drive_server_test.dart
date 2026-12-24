import 'dart:async';

import 'package:atomic_app/atomic/new_drive_server.dart';
import 'package:atomic_app/atomic/server_info.dart';
import 'package:flutter_test/flutter_test.dart';

const _drive = 'atomic:new';
const _home = 'atomic:home';
const _server = 'https://a.example';

void main() {
  group('the servers a new drive can go to', () {
    Future<Map<String, Object?>> ask(Map<String, Future<ServerInfo>> infos,
            {String? active}) =>
        newDriveServers(
          known: () async => infos.keys.toList(),
          active: () async => active,
          info: (server) => infos[server]!,
          timeout: const Duration(milliseconds: 20),
        );

    test('say whether each takes one', () async {
      expect(
          await ask({
            'https://open.example':
                Future.value(const ServerInfo(version: '0.42.2')),
            'https://managed.example':
                Future.value(const ServerInfo(version: '1', managed: true)),
            'https://owned.example': Future.value(ServerInfo.fromJsonAd({
              ServerProps.version: '1',
              ServerProps.acceptsNewDrives: false,
            })),
            'https://gone.example': Future.value(ServerInfo.unknown),
            'https://slow.example': Completer<ServerInfo>().future,
          }, active: 'https://open.example'),
          {
            'servers': [
              {'url': 'https://open.example', 'answer': 'open'},
              {'url': 'https://managed.example', 'answer': 'closed'},
              {'url': 'https://owned.example', 'answer': 'closed'},
              {'url': 'https://gone.example', 'answer': 'silent'},
              {'url': 'https://slow.example', 'answer': 'silent'},
            ],
            'inUse': 'https://open.example',
          });
    });

    test('an older server that says nothing about new drives takes them', () {
      expect(
          ServerInfo.fromJsonAd({ServerProps.version: '1'}).acceptsNewDrives,
          isTrue);
    });
  });

  group('putting the drive there', () {
    late String? active;
    late List<String> copied;
    late List<String> connected;

    setUp(() {
      active = _home;
      copied = [];
      connected = [];
    });

    Future<void> put({
      String server = _server,
      Future<void> Function()? copy,
      bool hosted = true,
    }) =>
        putDriveOnServer(
          _drive,
          server,
          known: () async => [_server],
          activeDrive: () => active,
          setActiveDrive: (d) async => active = d,
          copy: (to) async {
            // What the bridge does: it copies the active drive.
            copied.add('$active to $to');
            await copy?.call();
          },
          hosts: (to, drive) async => hosted && drive == _drive,
          connect: (to, drive) async => connected.add('$drive on $to'),
          timeout: const Duration(milliseconds: 20),
        );

    test('copies the new drive, not the one that was open', () async {
      await put();
      expect(copied, ['$_drive to $_server']);
      expect(active, _drive);
      expect(connected, ['$_drive on $_server']);
    });

    Future<void> fails(Future<void> Function() put, Matcher why) async {
      await expectLater(put, throwsA(why));
      // The drive that was open is the active one again.
      expect(active, _home);
      expect(connected, isEmpty);
    }

    test('fails with the reason of a server that refuses', () => fails(
        () => put(copy: () async => throw 'Not allowed to write here'),
        equals('Not allowed to write here')));

    test('fails when the server cannot be reached', () => fails(
        () => put(copy: () => Completer<void>().future),
        isA<NewDriveServerException>()));

    test('fails when the server turns out not to have the drive', () => fails(
        () => put(hosted: false), isA<NewDriveServerException>()));

    test('copies nothing to a server the app does not know', () async {
      await fails(() => put(server: 'https://other.example'),
          isA<NewDriveServerException>());
      expect(copied, isEmpty);
    });
  });
}
