import 'dart:async';
import 'dart:convert';

import 'package:atomic_app/atomic/account_store.dart';
import 'package:atomic_app/atomic/network_meter.dart';
import 'package:atomic_app/atomic/sync_notice_policy.dart';
import 'package:atomic_app/atomic/vault_backup_host.dart';
import 'package:atomic_chat/atomic_chat.dart'
    show BackgroundActivity, BackgroundState;
import 'package:atomic_sync_flutter/atomic_sync_flutter.dart';
import 'package:atomic_sync_flutter/bridge/api/vault.dart';
import 'package:atomic_sync_ui/atomic_sync_ui.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart' show AppLifecycleState;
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
  var closed = false, madeFails = false;
  final made = <String, bool>{};
  VaultBackupStatus? says;
  @override
  Future<void> setMadeHere(String drive, bool yes) async {
    if (madeFails) throw StateError('no');
    made[drive] = yes;
  }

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

/// Says what a test tells it to.
class _Reports extends _Backup {
  _Reports()
      : super('did:ad:agent:me',
            MockClient((_) async => http.Response('[]', 200)));
  final said = StreamController<VaultBackupStatus>.broadcast();
  @override
  Stream<VaultBackupStatus> get watch => said.stream;
  @override
  void start() {}
}

/// Restores by name only.
class _Restores extends _Backup {
  _Restores(this.vaults)
      : super('did:ad:agent:me',
            MockClient((_) async => http.Response('[]', 200)));
  final Map<String, ({bool here, bool hosted})> vaults;
  final restored = <String>[], tried = <String>[];
  final cutOff = <String>{}, fails = <String>{}, unreachable = <String>{};

  /// How often the account was asked, and what it says instead of a list.
  var looks = 0;
  VaultBackupException? listing;

  /// Holds up every restore until it completes.
  Completer<void>? hold;

  @override
  Future<bool> isUnfinished(String drive) async => cutOff.contains(drive);
  @override
  Future<List<VaultRestorable>> restorable() async {
    looks++;
    if (listing case final problem?) throw problem;
    return [
      for (final MapEntry(:key, :value) in vaults.entries)
        VaultRestorable(
            drive: key,
            onDevice: value.here || restored.contains(key),
            hosted: value.hosted),
    ];
  }

  @override
  Future<VaultRestored> restore(String drive,
      {Future<bool> Function()? mayGetFiles,
      void Function(int done, int total)? onProgress}) async {
    final name = vaults.keys.firstWhere((v) => sameVaultDrive(v, drive));
    await hold?.future;
    tried.add(name);
    if (unreachable.contains(name)) throw _unreachable;
    if (fails.contains(name)) {
      throw const VaultBackupException(VaultBackupState.failed, 'no');
    }
    cutOff.remove(name);
    restored.add(name);
    return const VaultRestored(
        resources: 1, files: 0, filesMissing: 0, unreadable: 0);
  }
}

const _unreachable =
    VaultBackupException(VaultBackupState.failed, 'gone', unreachable: true);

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

  group('no other device was found', () {
    const drive = 'did:ad:home', why = 'No other device answered.';
    late _Reports backup;
    late VaultBackupHost host;
    late BackgroundActivity activity;
    var native = BackgroundState.idle;

    setUp(() async {
      backup = _Reports();
      host = VaultBackupHost(
        delay: Duration.zero,
        supported: true,
        agent: () async => (subject: 'did:ad:agent:me', secret: 'secret'),
        open: (_, __) async => backup,
      );
      addTearDown(host.stop);
      host.start();
      await settle();
      native = const BackgroundState(lastError: why, devicesOnly: true);
      activity = BackgroundActivity()
        ..hostPoller = () => host.shown(native, drive);
      addTearDown(activity.dispose);
    });

    /// Whether the toast shows after an hour of failures.
    bool toast() {
      var now = DateTime(2027);
      final policy = SyncNoticePolicy(now: () => now);
      now = now.add(const Duration(hours: 1));
      return [
        for (var i = 0; i < 3; i++)
          policy.failed(
              inForeground: true, synced: host.makesUpFor(native, drive)),
      ].last;
    }

    /// Whether the icon and the row show. The toast has to agree.
    Future<bool> problem() async {
      await settle();
      activity.poll();
      final shown = activity.value.problem;
      expect(activity.value.otherWork, shown ? native.lastError : null);
      expect(toast(), shown);
      return shown;
    }

    void say(VaultBackupState state,
            {String? message, String of = 'atomic:home?drive=x'}) =>
        backup.said.add(VaultBackupStatus(state, drives: {
          of: VaultBackupStatus(state, at: DateTime(2027), message: message),
        }));

    test('is no problem while Cloud Vault is up to date', () async {
      expect(await problem(), isTrue);
      say(VaultBackupState.backedUp);
      expect(await problem(), isFalse);
      say(VaultBackupState.busy);
      expect(await problem(), isFalse);
    });

    test('is one as soon as Cloud Vault is not', () async {
      for (final state in VaultBackupState.values) {
        if (state == VaultBackupState.backedUp ||
            state == VaultBackupState.busy) {
          continue;
        }
        say(VaultBackupState.backedUp);
        expect(await problem(), isFalse);
        say(state);
        expect(await problem(), isTrue, reason: state.name);
        // Trying again does not make it good yet.
        say(VaultBackupState.busy);
        expect(await problem(), isTrue, reason: state.name);
      }
      say(VaultBackupState.backedUp);
      expect(await problem(), isFalse);
      backup.said.add(const VaultBackupStatus(VaultBackupState.signedOut));
      expect(await problem(), isTrue);
      say(VaultBackupState.backedUp, of: 'did:ad:other');
      expect(await problem(), isTrue);
      say(VaultBackupState.backedUp, message: 'A part could not be read');
      expect(await problem(), isTrue);
    });

    test('edits that cannot be sent stay a problem', () async {
      say(VaultBackupState.backedUp);
      native = const BackgroundState(lastError: '1 change is waiting');
      expect(await problem(), isTrue);
    });

    group('the row of a drive', () {
      DriveSyncStatus row(DriveSyncState state,
              {String of = drive, bool devicesOnly = true}) =>
          DriveSyncStatus(
              drive: of,
              state: state,
              lastOkMs: 1,
              retrying: true,
              devicesOnly: devicesOnly);

      DriveSyncStatus backedUp(String of) => DriveSyncStatus(
          drive: of,
          state: DriveSyncState.done,
          otherSide: 'Cloud Vault',
          lastOkMs: DateTime(2027).millisecondsSinceEpoch);

      Future<List<DriveSyncStatus>> rows(List<DriveSyncStatus> drives) async {
        await settle();
        native = BackgroundState(drives: drives);
        activity.poll();
        return activity.value.drives;
      }

      test('tells of the backup when no other device was found', () async {
        final gone = row(DriveSyncState.unreachable);
        say(VaultBackupState.backedUp);
        expect(await rows([gone]), [backedUp(drive)]);
        say(VaultBackupState.busy);
        expect(await rows([gone]), [backedUp(drive)]);
      });

      test('also of a drive that is not in use, in either spelling', () async {
        for (final (vault, here) in [
          ('did:ad:other', 'atomic:other?drive=x'),
          ('atomic:other', 'did:ad:other'),
        ]) {
          say(VaultBackupState.backedUp, of: vault);
          final mine = row(DriveSyncState.unreachable);
          expect(
              await rows([mine, row(DriveSyncState.unreachable, of: here)]),
              [mine, backedUp(here)]);
        }
      });

      test('keeps its warning without a good backup', () async {
        final gone = [row(DriveSyncState.unreachable)];
        for (final state in VaultBackupState.values) {
          if (state == VaultBackupState.backedUp ||
              state == VaultBackupState.busy) {
            continue;
          }
          say(VaultBackupState.backedUp);
          say(state);
          expect(await rows(gone), gone, reason: state.name);
        }
        say(VaultBackupState.backedUp, message: 'A part could not be read');
        expect(await rows(gone), gone);
      });

      test('keeps its warning when a server could not be reached', () async {
        final gone = [row(DriveSyncState.unreachable, devicesOnly: false)];
        say(VaultBackupState.backedUp);
        expect(await rows(gone), gone);
      });

      test('keeps every other state', () async {
        say(VaultBackupState.backedUp);
        await settle();
        for (final state in DriveSyncState.values) {
          if (state == DriveSyncState.unreachable) continue;
          native = BackgroundState(drives: [row(state)]);
          expect(host.shown(native, drive), same(native), reason: state.name);
        }
      });
    });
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

  group('a drive made in the app', () {
    const kept = VaultRequestPrefs(vaultMadeHereKey);

    test('is remembered without a service, and then asked about', () async {
      await host.driveMade('atomic:new?drive=x');
      await host.driveMade('did:ad:server');
      await host.driveMade('atomic:server', here: false);
      expect(await kept.read(), {'new'});
    });

    test('is told to the service that runs', () async {
      host.start();
      await settle();
      await host.driveMade('did:ad:new');
      expect(opened.single.made, {'did:ad:new': true});
      await host.driveMade('did:ad:new', here: false);
      expect(opened.single.made, {'did:ad:new': false});
    });

    test('a failure does not reach who made it', () async {
      host.start();
      await settle();
      opened.single.madeFails = true;
      await host.driveMade('did:ad:new');
    });

    test('by a page is one too, and nothing else is', () async {
      const p = 'https://atomicdata.dev/properties';
      final classes = {
        'atomic:drive': 'https://atomicdata.dev/classes/Drive',
        'atomic:doc': 'https://atomicdata.dev/classes/DocumentV2',
      };
      final asked = <String>[];
      final host = VaultBackupHost(
        supported: true,
        classesOf: (subject) async {
          asked.add(subject);
          return classes[subject] ?? (throw StateError('not here'));
        },
      );
      String commit(String subject, {bool genesis = true}) => jsonEncode([
            jsonEncode({
              '$p/subject': subject,
              if (genesis) '$p/isGenesis': true,
            })
          ]);
      await host.commitMade(commit('atomic:doc'));
      await host.commitMade(commit('atomic:gone'));
      await host.commitMade('["isGenesis"]');
      expect(await kept.read(), isEmpty);
      asked.clear();
      await host.commitMade(commit('atomic:drive', genesis: false));
      expect(asked, isEmpty);
      await host.commitMade(commit('atomic:drive'));
      expect(await kept.read(), {'drive'});
    });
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
        retryDelays: const [
          Duration(milliseconds: 60),
          Duration(milliseconds: 180),
        ],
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

    group('after a failure', () {
      Future<void> wait(int ms) =>
          Future<void>.delayed(Duration(milliseconds: ms));
      setUp(() => AccountStore.save(_session('one')));

      test('an account that was unreachable is asked again, less often',
          () async {
        backup.listing = _unreachable;
        host.start();
        await settle();
        expect(backup.looks, 1);
        await wait(80);
        expect(backup.looks, 2);
        await wait(80);
        expect(backup.looks, 2);
        backup.listing = null;
        await wait(150);
        expect(backup.restored, ['did:ad:home', 'did:ad:work']);

        // Everything is here: no more looks.
        final looks = backup.looks;
        await wait(250);
        expect(backup.looks, looks);
      });

      test('a restore that was cut off is done again, a refused one not',
          () async {
        listed = 'work removed';
        backup
          ..unreachable.add('did:ad:work')
          ..fails.add('did:ad:removed');
        host.start();
        await settle();
        expect(backup.tried, ['did:ad:home', 'did:ad:work', 'did:ad:removed']);
        backup.unreachable.clear();
        await wait(80);
        expect(backup.tried.skip(3), ['did:ad:work']);
        await wait(250);
        expect(backup.tried, hasLength(4));

        // A network that came back is a reason to try everything.
        backup.fails.clear();
        await host.networkChanged();
        await settle();
        expect(backup.restored.last, 'did:ad:removed');
      });

      test('a refusal is final', () async {
        backup.listing =
            const VaultBackupException(VaultBackupState.otherIdentity, 'no');
        host.start();
        await wait(300);
        expect(backup.looks, 1);
      });

      test('another reason to look starts the waiting over', () async {
        backup.listing = _unreachable;
        host.start();
        await wait(110);
        expect(backup.looks, 2);
        await host.networkChanged();
        await wait(20);
        expect(backup.looks, 3);
        // The first wait again, and only one timer.
        await wait(90);
        expect(backup.looks, 4);
      });

      test('it ends with the service', () async {
        backup.listing = _unreachable;
        host.start();
        await settle();
        await host.stop();
        await wait(250);
        expect(backup.looks, 1);

        // Also when it stops during a look.
        backup
          ..listing = null
          ..unreachable.add('did:ad:home')
          ..hold = Completer();
        host.start();
        await settle();
        await host.stop();
        final looks = backup.looks;
        backup.hold!.complete();
        await wait(250);
        expect(backup.looks, looks);
      });

      test('it leaves no timer behind', () async {
        backup.listing = _unreachable;
        final timers = <Timer>[];
        await runZoned(() async {
          host.start();
          await settle();
          expect(backup.looks, 1);
          expect(timers.where((t) => t.isActive), isNotEmpty);
          await host.stop();
        }, zoneSpecification: ZoneSpecification(
          createTimer: (self, parent, zone, duration, f) {
            final timer = parent.createTimer(zone, duration, f);
            timers.add(timer);
            return timer;
          },
        ));
        expect(timers.where((t) => t.isActive), isEmpty);
      });

      testWidgets('it does not look while the app is away', (tester) async {
        backup.listing = _unreachable;
        await tester.runAsync(() async {
          host.start();
          await settle();
          tester.binding
              .handleAppLifecycleStateChanged(AppLifecycleState.paused);
          await wait(250);
          expect(backup.looks, 1);
          tester.binding
              .handleAppLifecycleStateChanged(AppLifecycleState.resumed);
          // The app does this when it comes back.
          host.start();
          await settle();
          expect(backup.looks, 2);
          await host.stop();
        });
      });
    });

    test('it tells which drives still come, and what they wait for', () async {
      metered = true;
      backup.restored.add('did:ad:home');
      await AccountStore.save(_session('one'));
      host.start();
      await settle();
      void expectComing(Set<String> drives, {bool? onWifi, String? reason}) {
        expect(host.arrivals.value.drives, drives, reason: reason);
        if (onWifi != null) expect(host.arrivals.value.onWifi, onWifi);
      }

      // Not the one with a server, nor the one that was taken off the list.
      expectComing({'work'}, onWifi: true);

      backup.unreachable.add('did:ad:work');
      await host.setFilesOnlyOnWifi(false);
      await settle();
      expectComing({'work'}, onWifi: false);
      // The account cannot be asked: what it said still holds.
      backup.listing = _unreachable;
      await host.setFilesOnlyOnWifi(true);
      await settle();
      expectComing({'work'}, onWifi: true);

      metered = false;
      backup
        ..listing = null
        ..unreachable.clear()
        ..fails.add('did:ad:work');
      await host.networkChanged();
      await settle();
      expectComing({}, reason: 'it cannot be read');

      backup
        ..fails.clear()
        ..hold = Completer();
      await host.networkChanged();
      await settle();
      expectComing({'work'});
      backup.hold!.complete();
      await settle();
      expectComing({});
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
