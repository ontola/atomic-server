import 'dart:async';
import 'dart:convert';

import 'package:atomic_app/atomic/account_store.dart';
import 'package:atomic_app/atomic/network_meter.dart';
import 'package:atomic_app/atomic/vault_backup_host.dart';
import 'package:atomic_sync_flutter/atomic_sync_flutter.dart';
import 'package:atomic_sync_flutter/bridge/api/vault.dart';
import 'package:atomic_sync_ui/atomic_sync_ui.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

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
  var starts = 0, again = 0;
  var closed = false;
  VaultBackupStatus? says;
  @override
  VaultBackupStatus get status => says ?? super.status;
  @override
  void tryAgain() => again++;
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

/// Restores by name only.
class _Restores extends _Backup {
  _Restores(this.vaults)
      : super('did:ad:agent:me',
            MockClient((_) async => http.Response('[]', 200)));
  final Map<String, ({bool here, bool hosted})> vaults;
  final restored = <String>[];
  final cutOff = <String>{}, fails = <String>{};

  /// Holds up every restore until it completes.
  Completer<void>? hold;

  @override
  Future<bool> isUnfinished(String drive) async => cutOff.contains(drive);
  @override
  Future<List<VaultRestorable>> restorable() async => [
        for (final MapEntry(:key, :value) in vaults.entries)
          VaultRestorable(
              drive: key,
              onDevice: value.here || restored.contains(key),
              hosted: value.hosted),
      ];
  @override
  Future<VaultRestored> restore(String drive,
      {Future<bool> Function()? mayGetFiles,
      void Function(int done, int total)? onProgress}) async {
    final name = vaults.keys.firstWhere((v) => sameVaultDrive(v, drive));
    await hold?.future;
    if (fails.contains(name)) {
      throw const VaultBackupException(VaultBackupState.failed, 'no');
    }
    cutOff.remove(name);
    restored.add(name);
    return const VaultRestored(
        resources: 1, files: 0, filesMissing: 0, unreadable: 0);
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
  late bool metered;
  late Future<bool> Function() maySendFiles;
  var ended = <String>{};
  Future<bool> Function() renew = () async => false;

  Future<void> settle() =>
      Future<void>.delayed(const Duration(milliseconds: 30));

  setUp(() {
    AccountStore.store = MemoryAccountSessionStore();
    SharedPreferences.setMockInitialValues({});
    metered = true;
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
      isMetered: () async => metered,
      open: (secret, may) async {
        maySendFiles = may;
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

  test('files go on wifi only, until the person changes that', () async {
    host.start();
    await settle();
    final backup = opened.single
      ..says = const VaultBackupStatus(VaultBackupState.backedUp,
          filesWaiting: 2);
    expect(host.filesOnlyOnWifi.value, isTrue);
    expect(await maySendFiles(), isFalse);
    await host.networkChanged();
    expect(backup.again, 0);
    metered = false;
    await host.networkChanged();
    expect((backup.again, await maySendFiles()), (1, true));

    metered = true;
    await host.setFilesOnlyOnWifi(false);
    expect((backup.again, await maySendFiles()), (2, true));

    // After a restart.
    final next = VaultBackupHost(
      delay: Duration.zero,
      supported: true,
      agent: () async => (subject: agent!, secret: ''),
      isMetered: () async => true,
      open: (_, may) async {
        maySendFiles = may;
        return backup;
      },
    )..start();
    addTearDown(next.stop);
    await settle();
    expect(next.filesOnlyOnWifi.value, isFalse);
    expect(await maySendFiles(), isTrue);
  });

  test('a phone that does not say is metered, a computer is not', () async {
    final messenger =
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
    addTearDown(() {
      debugDefaultTargetPlatformOverride = null;
      messenger.setMockMethodCallHandler(networkChannel, null);
    });
    for (final (platform, answer, expected) in [
      (TargetPlatform.android, null, true),
      (TargetPlatform.android, false, false),
      (TargetPlatform.iOS, true, true),
      (TargetPlatform.linux, true, false),
    ]) {
      debugDefaultTargetPlatformOverride = platform;
      messenger.setMockMethodCallHandler(networkChannel, (call) async {
        expect(call.method, 'isMetered');
        return answer;
      });
      expect(await networkIsMetered(), expected, reason: '$platform $answer');
    }
    debugDefaultTargetPlatformOverride = TargetPlatform.iOS;
    messenger.setMockMethodCallHandler(networkChannel, null);
    expect(await networkIsMetered(), isTrue);
  });

  test('requests are kept', () async {
    const kept = VaultRequestPrefs(vaultRequestsKey);
    await kept.write({'a', 'b'});
    expect(await kept.read(), {'a', 'b'});
    expect(await const VaultRequestPrefs(vaultRestoringKey).read(), isEmpty);
  });

  group('drives that are only in the vault', () {
    late _Restores backup;
    late VaultBackupHost host;
    late String listed;
    late bool signsIn;
    late String agent;

    setUp(() async {
      agent = 'did:ad:agent:me';
      backup = _Restores({
        'did:ad:home': (here: false, hosted: false),
        'did:ad:work': (here: false, hosted: false),
        'did:ad:hosted': (here: false, hosted: true),
        'did:ad:removed': (here: false, hosted: false),
        'did:ad:here': (here: true, hosted: false),
      });
      listed = 'atomic:work,did:ad:hosted,did:ad:here';
      metered = false;
      signsIn = true;
      host = VaultBackupHost(
        delay: Duration.zero,
        supported: true,
        agent: () async => (subject: agent, secret: 's'),
        isMetered: () async => metered,
        open: (_, __) async => backup,
        renewSession: () async => false,
        signIn: () async {
          if (signsIn) await AccountStore.save(_session('agent'));
          return signsIn;
        },
        // The list is on the private drive.
        ownList: () async => (
          home: 'did:ad:home',
          listed: backup.restored.contains('did:ad:home') ? listed : '',
        ),
      );
      addTearDown(() => host.stop());
    });

    test('the one that is asked for comes first, then those on the list',
        () async {
      expect(await host.restore('atomic:work'), isNotNull);
      expect(backup.restored, ['did:ad:work']);
      await settle();
      expect(backup.restored, ['did:ad:work', 'did:ad:home']);
    });

    test('without an account or a backup there is nothing', () async {
      expect(await host.restore('did:ad:unknown'), isNull);
      await AccountStore.clear();
      signsIn = false;
      expect(await host.restore('did:ad:work'), isNull);
      expect(backup.restored, isNot(contains('did:ad:work')));
    });

    test('the others wait for a network that is not metered', () async {
      metered = true;
      await host.restore('did:ad:home');
      await settle();
      expect(backup.restored, ['did:ad:home']);
      metered = false;
      await host.networkChanged();
      await settle();
      expect(backup.restored, ['did:ad:home', 'did:ad:work']);
    });

    test('and come when the person lets files go over any network', () async {
      metered = true;
      await host.restore('did:ad:home');
      await settle();
      await host.setFilesOnlyOnWifi(false);
      await settle();
      expect(backup.restored, ['did:ad:home', 'did:ad:work']);
    });

    test('someone who signs in during a long restore gets theirs too',
        () async {
      await AccountStore.save(_session('one'));
      final first = backup..hold = Completer();
      host.start();
      await settle();
      agent = 'did:ad:agent:other';
      backup = _Restores({'did:ad:home': (here: false, hosted: false)});
      host.start();
      await settle();
      expect(host.service.value, backup);
      expect(backup.restored, isEmpty);
      first.hold!.complete();
      await settle();
      expect(first.restored, ['did:ad:home']);
      expect(backup.restored, ['did:ad:home']);
    });

    test('asked twice at once, a drive comes once', () async {
      await AccountStore.save(_session('one'));
      metered = true;
      host.start();
      await settle();
      metered = false;
      await Future.wait([host.networkChanged(), host.networkChanged()]);
      await settle();
      expect(backup.restored, ['did:ad:home', 'did:ad:work']);
    });

    test('one that was cut off goes on, also on mobile data', () async {
      metered = true;
      backup.cutOff.add('did:ad:here');
      await AccountStore.save(_session('one'));
      host.start();
      await settle();
      expect(backup.restored, ['did:ad:here']);
    });

    test('one that fails does not hold up the next', () async {
      backup.fails.add('did:ad:work');
      await expectLater(host.restore('did:ad:work'),
          throwsA(isA<VaultBackupException>()));
      await settle();
      expect(backup.restored, ['did:ad:home']);
    });
  });

  test('the web build has no service', () async {
    final web = VaultBackupHost(delay: Duration.zero, supported: false);
    web.start();
    await settle();
    expect(web.service.value, isNull);
  });
}
