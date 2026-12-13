import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:atomic_app/atomic/account_drives.dart';
import 'package:atomic_app/atomic/account_store.dart';
import 'package:atomic_chat/atomic_chat.dart';
import 'package:atomic_sync_ui/atomic_sync_ui.dart' show MemoryAccountSessionStore;
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

const _me = 'atomic:agent:owner';
const _drive = 'atomic:remote';
final _id = 'a1' * 32;
final _vault = '/api/cloud-vault/$_id';
final _key = 'vault/$_id/checkpoints/ckpt-000001.loro';

http.Response _json(Object data) =>
    http.Response.bytes(utf8.encode(jsonEncode(data)), 200,
        headers: {'content-type': 'application/json'});

/// Real account client, simulated portal and object store. The import callback
/// only sees the complete on-disk ciphertext and the wrapped drive key.
class _Phone {
  _Phone(this.temp);
  final Directory temp;
  String? session = '{"origin":"https://account.example","token":"test"}';
  String agent = _me;
  String? linkedAgent = 'did:ad:agent:owner';
  int presigns = 0, imports = 0, renewals = 0, requests = 0;
  bool expired = false;
  int staleListings = 0;
  int objectEpoch = 2;
  final catalog = <Map<String, dynamic>>[
    {'drive_subject': 'did:ad:remote', 'drive_name': 'Project'},
    {'drive_subject': 'atomic:other', 'drive_name': 'Team'},
    {'drive_subject': 'atomic:hidden', 'drive_name': 'Removed'},
  ];
  final removed = ['did:ad:hidden'];
  final backups = <Map<String, dynamic>>[
    {
      'drive_subject': _drive,
      'agent_subject': _me,
      'status': 'active',
      'drive_name': 'Old',
      'drive_emoji': '📁',
      'last_backup_at': 1,
      'drive_pseudonym': _id,
      'key_epoch': 2,
      'used_bytes': 3
    },
  ];
  FutureOr<void> Function()? onDownload;
  int omitted = 0;
  bool invalid = false;

  Future<http.Response> serve(http.Request r) async {
    requests++;
    final row = {
      'object_id': 'one',
      'object_key': _key,
      'kind': 'checkpoint',
      'key_epoch': objectEpoch,
      'size_bytes': 3
    };
    final path = r.url.path;
    if (path == '/api/me') {
      if (expired) return http.Response('', 204);
      return _json({'linked_agent': linkedAgent});
    }
    if (path == '/api/drives/catalog') {
      return _json({'drives': catalog, 'removed': removed});
    }
    if (path == '/api/cloud-vault/drives') return _json(backups);
    if (path == '$_vault/key') {
      return _json({'envelope': 'wrapped', 'key_epoch': 2});
    }
    if (path == '$_vault/objects') return _json([row]);
    if (path == '$_vault/download-urls') {
      presigns++;
      if (presigns <= staleListings) return http.Response('', 404);
      return _json({
        'downloads': [
          {...row, 'url': 'https://bucket.example/checkpoint'}
        ]
      });
    }
    if (r.url.host == 'bucket.example') {
      expect(r.headers['Authorization'], isNull);
      await onDownload?.call();
      return http.Response.bytes([1, 2, 3], 200);
    }
    throw StateError('Unexpected request');
  }

  AccountDrives get service => AccountDrives(
        activeAgent: () async => agent,
        readSession: () async => session,
        renewSession: () async {
          renewals++;
          expired = false;
          return true;
        },
        client: () => MockClient(serve),
        tempDirectory: () async => temp,
        importDrive: (
            {required agentSubject,
            required driveSubject,
            required drivePseudonym,
            required envelope,
            required keyEpoch,
            required directory}) async {
          imports++;
          expect(agentSubject, _me);
          expect(driveSubject, _drive);
          expect(drivePseudonym, _id);
          expect(envelope, 'wrapped');
          expect(keyEpoch, 2);
          expect(await File('$directory/$_key').readAsBytes(), [1, 2, 3]);
          if (invalid) throw StateError('Invalid backup');
          return omitted;
        },
      );

  Future<AccountDrive> remote() async =>
      (await service.list())!.firstWhere((d) => d.subject == _drive);
}

void _progress(int done, int total) {}

void main() {
  late _Phone phone;
  setUp(() async {
    phone = _Phone(await Directory.systemTemp.createTemp('atomic-drive-test-'));
  });
  tearDown(() async {
    final files = await phone.temp.list().toList();
    await phone.temp.delete(recursive: true);
    expect(files, isEmpty, reason: 'Remove partial and complete downloads');
  });

  test('unlinked shows a link action and never contacts the portal', () async {
    phone.session = null;
    expect(await phone.service.list(), isNull);
    expect(phone.requests, 0);
  });

  test('the picker and Sync page use the newest eligible backup across aliases',
      () async {
    phone.backups.first['last_backup_at'] = 1750000001000;
    phone.backups.addAll([
      {
        ...phone.backups.first,
        'drive_subject': 'did:ad:remote',
        'last_backup_at': 1750000002
      },
      {
        ...phone.backups.first,
        'last_backup_at': 1750000003000,
        'agent_subject': 'atomic:agent:other'
      },
      {
        ...phone.backups.first,
        'last_backup_at': 1750000004000,
        'status': 'disabled'
      },
    ]);
    final drive =
        (await phone.service.list())!.singleWhere((d) => d.canRestore);
    expect(drive.name, 'Project');
    expect(drive.lastBackup!.millisecondsSinceEpoch, 1750000002000);
    expect(drive.subject, 'did:ad:remote');
    expect(phone.presigns, 0);

    final previous = AccountStore.sessionStore;
    addTearDown(() => AccountStore.store = previous);
    AccountStore.store = MemoryAccountSessionStore();
    await AccountStore.save(phone.session!);
    final summary = await http.runWithClient(
      () => AccountStore.summary(_drive, agent: 'did:ad:agent:owner'),
      () => MockClient((request) async {
        if (request.url.path == '/api/me') {
          return _json({'address': 'demo@example.org'});
        }
        if (request.url.path == '/api/sync-enrollments') {
          return _json([
            {'drive_subject': _drive, 'status': 'Disabled'},
            {'drive_subject': 'did:ad:remote', 'status': 'Active'},
          ]);
        }
        return phone.serve(request);
      }),
    );
    expect(summary!.vault?['last_backup_at'], 1750000002);
    expect(summary.server?['status'], 'Active');
    expect(phone.presigns, 0);

    final partial = await http.runWithClient(
      () => AccountStore.summary(_drive, agent: _me),
      () => MockClient((request) async => switch (request.url.path) {
            '/api/me' => _json({'address': 'demo@example.org'}),
            '/api/sync-enrollments' => _json([]),
            _ => http.Response('', 503),
          }),
    );
    expect(partial!.vaultKnown, isFalse);
    expect(partial.serverKnown, isTrue);
    expect(partial.server, isNull);
  });

  test('an enrollment without a valid backup time stays unavailable', () async {
    for (final value in [null, 0, -1, 'yesterday', 1e20]) {
      phone.backups.first['last_backup_at'] = value;
      final drive =
          (await phone.service.list())!.firstWhere((d) => d.name == 'Project');
      expect(drive.lastBackup, isNull);
      expect(drive.canRestore, isFalse);
    }
  });

  test('merges aliases with account labels and honors removal across spellings',
      () async {
    phone.backups.addAll([
      {...phone.backups.first, 'drive_subject': 'atomic:hidden'},
      {
        ...phone.backups.first,
        'drive_subject': 'atomic:only',
        'status': 'suspended'
      },
      {
        ...phone.backups.first,
        'drive_subject': 'atomic:inactive',
        'status': 'disabled'
      },
      {
        ...phone.backups.first,
        'drive_subject': 'atomic:waiting',
        'last_backup_at': null
      },
      {
        ...phone.backups.first,
        'drive_subject': 'atomic:different',
        'agent_subject': 'atomic:agent:b'
      },
    ]);
    final all = (await phone.service.list())!;
    expect(all.singleWhere((d) => d.removed).subject, 'did:ad:hidden');
    final rows = all.where((d) => !d.removed);
    expect(rows.map((d) => d.subject), [
      _drive,
      'atomic:other',
      'atomic:only',
      'atomic:waiting',
      'atomic:different'
    ]);
    expect(rows.first.name, 'Project');
    expect(rows.first.emoji, '📁');
    expect(rows.where((d) => d.canRestore).map((d) => d.subject),
        [_drive, 'atomic:only']);
    expect(phone.presigns, 0);
  });

  test('resolves old identity spellings and labels on a later alias', () async {
    phone.catalog.insert(0, {'drive_subject': _drive});
    phone.agent = 'atomic:agent:X-Y_Z';
    phone.linkedAgent = 'https://server.example/agents/X+Y/Z=';
    phone.backups.first['agent_subject'] = 'did:ad:agent:X+Y/Z=';
    final row = await phone.remote();
    expect(row.canRestore, isTrue);
    expect(row.name, 'Project');
  });

  test('renews an expired link once and rejects a different signed-in identity',
      () async {
    phone.expired = true;
    expect((await phone.remote()).canRestore, isTrue);
    expect(phone.renewals, 1);
    phone.linkedAgent = 'atomic:agent:someone-else';
    await expectLater(
        phone.service.list(), throwsA(isA<AccountDriveIdentityMismatch>()));
  });

  test(
      'restore original backup with progress and warn about absent attachments',
      () async {
    final remote = await phone.remote();
    final progress = <(int, int)>[];
    phone.omitted = 2;
    expect(
        await phone.service
            .restore(remote, (n, total) => progress.add((n, total))),
        2);
    expect(progress, [(0, 1), (1, 1)]);
    expect(phone.imports, 1);
  });

  test('fresh removal and changed epoch prevent an import', () async {
    final remote = await phone.remote();
    phone.removed.add(_drive);
    await expectLater(
        phone.service.restore(remote, _progress), throwsStateError);
    phone.removed.clear();
    phone.objectEpoch++;
    await expectLater(
        phone.service.restore(remote, _progress), throwsStateError);
    expect(phone.presigns, 0);
    expect(phone.imports, 0);
  });

  test('renews once if a link expires between listing and downloading',
      () async {
    final remote = await phone.remote();
    phone.expired = true;
    await phone.service.restore(remote, _progress);
    expect(phone.renewals, 1);
    expect(phone.imports, 1);
  });

  test('a pruned listing gets one clean retry', () async {
    final remote = await phone.remote();
    phone.staleListings = 1;
    await phone.service.restore(remote, _progress);
    expect(phone.presigns, 2);
    expect(phone.imports, 1);
    phone.staleListings = 10;
    await expectLater(
        phone.service.restore(remote, _progress), throwsStateError);
    expect(phone.presigns, 4);
    expect(phone.imports, 1);
  });

  test(
      'changing identity or signing out during the transfer discards ciphertext',
      () async {
    final remote = await phone.remote();
    final mismatch = throwsA(isA<AccountDriveIdentityMismatch>());
    phone.onDownload = () {
      phone.agent = 'atomic:agent:other';
    };
    await expectLater(phone.service.restore(remote, _progress), mismatch);
    phone.agent = _me;
    phone.onDownload = () {
      phone.session = null;
    };
    await expectLater(phone.service.restore(remote, _progress), mismatch);
    expect(phone.imports, 0);
  });

  test('reopening the picker cannot start a second restore, failures can retry',
      () async {
    final remote = await phone.remote();
    final fetching = Completer<void>(), resume = Completer<void>();
    phone.onDownload = () {
      fetching.complete();
      return resume.future;
    };
    phone.invalid = true;
    final first = phone.service.restore(remote, _progress);
    await fetching.future;
    await expectLater(
        phone.service.restore(remote, _progress), throwsStateError);
    resume.complete();
    await expectLater(first, throwsStateError);
    phone.onDownload = null;
    phone.invalid = false;
    await phone.service.restore(remote, _progress);
    expect(phone.imports, 2);
  });
}
