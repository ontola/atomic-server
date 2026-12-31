import 'dart:async';
import 'dart:convert';

import 'package:atomic_app/atomic/atomic_auth.dart';
import 'package:atomic_app/atomic/drive_server.dart';
import 'package:atomic_app/atomic/new_drive_server.dart';
import 'package:atomic_app/atomic/server_info.dart';
import 'package:atomic_app/atomic/session.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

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
          info: (server, _) => infos[server]!,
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

    test('asks each server as the signed-in agent', () async {
      final asked = <String, AtomicAgent?>{};
      final agent = AtomicAgent.fromSecret(base64Encode(utf8.encode(
          jsonEncode({
        'privateKey': base64Encode(List<int>.filled(32, 7)),
        'subject': 'atomic:agent:me',
      }))));
      await newDriveServers(
        known: () async => ['https://owned.example'],
        active: () async => null,
        info: (server, asker) async {
          asked[server] = asker;
          return const ServerInfo(version: '1');
        },
        agentOf: () async => agent,
        timeout: const Duration(milliseconds: 20),
      );

      expect(asked['https://owned.example']?.subject, 'atomic:agent:me');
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
          connect: () async => connected.add('$active'),
          timeout: const Duration(milliseconds: 20),
        );

    test('copies the new drive, not the one that was open', () async {
      await put();
      expect(copied, ['$_drive to $_server']);
      expect(active, _drive);
      expect(connected, [_drive]);
    });

    test('moves the connection to its server, away from the one in use',
        () async {
      const other = 'https://other.example';
      SharedPreferences.setMockInitialValues({
        'atomic_server_url': other,
        'atomic_known_servers': [other, _server],
      });
      final servers = {_home: other};
      final opened = <String>[];
      late Future<void> moved;
      Future<void> connect() => connectDriveServer(
          activeDrive: () => active,
          driveServer: (drive) => servers[drive],
          account: () async => 'me',
          answers: (_) async => true,
          open: (url, {required chosen}) async => opened.add(url));

      await putDriveOnServer(
        _drive,
        _server,
        activeDrive: () => active,
        // The app connects at every switch of drive; nothing is recorded yet.
        setActiveDrive: (d) async {
          active = d;
          await connect();
          expect(opened, isEmpty);
        },
        copy: (to) async => servers[active!] = to,
        hosts: (_, __) async => true,
        connect: () => moved = connect(),
      );
      await moved.timeout(const Duration(seconds: 1));
      expect(opened, [_server]);
      expect(await AtomicSession.activeServer(), _server);
      expect(servers[_home], other);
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
