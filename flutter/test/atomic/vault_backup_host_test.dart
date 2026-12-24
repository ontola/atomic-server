import 'dart:async';
import 'dart:convert';

import 'package:atomic_app/atomic/account_store.dart';
import 'package:atomic_app/atomic/vault_backup_host.dart';
import 'package:atomic_sync_flutter/atomic_sync_flutter.dart';
import 'package:atomic_sync_flutter/bridge/api/vault.dart';
import 'package:atomic_sync_ui/atomic_sync_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

/// A store with an agent and nothing to back up.
class _Node extends Fake implements VaultNode {
  _Node(this.agent);
  @override
  final String agent;
  @override
  bool isSignedInAs(String agent) => agent == this.agent;
  @override
  Future<List<OwnVaultDrive>> ownDrives() async => const [];
  @override
  Future<void> setAccountConfirmed(String a, String s, bool yes) async {}
  @override
  Future<bool> nextChange(Duration timeout) => Completer<bool>().future;
}

class _Backup extends VaultBackup {
  _Backup(String agent, http.Client portal)
      : super(
          node: _Node(agent),
          session: AccountStore.sessionStore,
          client: (session) => AtomicVaultClient(
            AtomicAccountClient('https://portal.example', client: portal)
              ..restoreSession(session),
          ),
        );
  var starts = 0;
  var closed = false;
  @override
  void start() {
    starts++;
    super.start();
  }

  @override
  Future<void> dispose() {
    closed = true;
    return super.dispose();
  }
}

String _session(String token) =>
    jsonEncode({'origin': 'https://portal.example', 'token': token});

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  late List<_Backup> opened;
  late List<String> calls;
  late String? agent;
  late VaultBackupHost host;
  var ended = <String>{};
  Future<bool> Function() renew = () async => false;

  Future<void> settle() =>
      Future<void>.delayed(const Duration(milliseconds: 30));

  setUp(() {
    AccountStore.store = MemoryAccountSessionStore();
    opened = [];
    calls = [];
    ended = {};
    agent = 'did:ad:agent:me';
    final portal = MockClient((request) async {
      calls.add('${request.method} ${request.url.path}');
      final token = request.headers['authorization']?.split(' ').last;
      if (ended.contains(token)) return http.Response('', 401);
      return switch (request.url.path) {
        '/api/recovery-secret' =>
          http.Response(jsonEncode({'agent_subject': agent}), 200),
        '/api/sync-enrollments' => http.Response('{"enrollments":[]}', 200),
        _ => http.Response('[]', 200),
      };
    });
    host = VaultBackupHost(
      delay: Duration.zero,
      supported: true,
      agent: () async =>
          agent == null ? null : (subject: agent!, secret: 'secret of $agent'),
      open: (secret) async {
        final backup =
            _Backup(secret.replaceFirst('secret of ', ''), portal);
        opened.add(backup);
        return backup;
      },
      renewSession: () => renew(),
    );
    addTearDown(() => host.stop());
  });

  test('it starts once, however often the app asks', () async {
    host
      ..start()
      ..start();
    await settle();
    host.start();
    await settle();
    expect(opened, hasLength(1));
    expect(opened.single.starts, 1);
    expect(host.service.value, opened.single);
  });

  test('without an account the network is left alone', () async {
    host.start();
    await settle();
    expect(host.service.value!.status.state, VaultBackupState.signedOut);
    expect(calls, isEmpty);
  });

  test('an account that is linked later is used at once', () async {
    host.start();
    await settle();
    await AccountStore.save(_session('one'));
    await settle();
    expect(calls, contains('GET /api/cloud-vault/drives'));
    expect(host.service.value!.status.state, VaultBackupState.off);
    await AccountStore.clear();
    await settle();
    expect(host.service.value!.status.state, VaultBackupState.signedOut);
  });

  test('signing out ends it, also right after signing in', () async {
    host.start();
    await settle();
    await host.stop();
    expect(opened.single.closed, isTrue);
    expect(host.service.value, isNull);
    calls.clear();
    await AccountStore.save(_session('one'));
    await settle();
    expect(calls, isEmpty);

    host.start();
    await host.stop();
    await settle();
    expect(opened, hasLength(1));
  });

  test('another account of this device gets a service of its own', () async {
    host.start();
    await settle();
    agent = 'did:ad:agent:other';
    host.start();
    await settle();
    expect(opened, hasLength(2));
    expect(opened.first.closed, isTrue);
    expect(host.service.value, opened.last);
    expect(opened.last.closed, isFalse);
  });

  test('a session that ended is renewed once, and then used', () async {
    var asked = 0;
    ended = {'old'};
    renew = () async {
      asked++;
      await AccountStore.save(_session('new'));
      return true;
    };
    await AccountStore.save(_session('old'));
    host.start();
    await settle();
    expect(asked, 1);
    expect(host.service.value!.status.state, VaultBackupState.off);
  });

  test('the web build has no service', () async {
    final web = VaultBackupHost(delay: Duration.zero, supported: false);
    web.start();
    await settle();
    expect(web.service.value, isNull);
  });
}
