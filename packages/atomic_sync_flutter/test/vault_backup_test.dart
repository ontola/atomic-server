import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';
import 'dart:ui' show AppExitResponse;

import 'package:atomic_sync_flutter/atomic_sync_flutter.dart';
import 'package:atomic_sync_flutter/bridge/api/error.dart';
import 'package:atomic_sync_flutter/bridge/api/vault.dart';
import 'package:atomic_sync_ui/atomic_sync_ui.dart';
import 'package:flutter/widgets.dart' show AppLifecycleState;
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

const me = 'did:ad:agent:me';
const home = 'did:ad:home';
const lane = 'lane-of-this-device';
final pseudonym = 'ab' * 32;

/// The portal and its storage, in memory: enough of `/api/cloud-vault` to hold
/// the service to its promises. Checks on the way that storage never sees the
/// account's credentials.
class FakePortal {
  final enrollments = <String, Map<String, dynamic>>{};
  final hosted = <Map<String, dynamic>>[];
  String? recoveryAgent = me;

  /// The identity the account was made with.
  String? linkedAgent;
  String? envelope;

  /// Confirmed objects by key, and reserved ones by id.
  final stored = <String, Uint8List>{};
  final _bucket = <String, Uint8List>{};
  final _reserved = <String, Map<String, dynamic>>{};
  final checkpoints = <int>[];
  final calls = <String>[];

  /// Answers instead of the portal for a path that contains the key.
  final broken = <String, http.Response Function()>{};
  Future<void> Function(String call)? before;

  /// When set, taken checkpoint numbers answer 409 this many times.
  int checkpointRaces = 0;
  bool canEnroll = true;

  Map<String, dynamic> enroll(String drive, {String status = 'active'}) =>
      enrollments[drive] = {
        'id': drive,
        'drive_subject': drive,
        'agent_subject': me,
        'drive_pseudonym': pseudonym,
        'status': status,
        'used_bytes': 0,
        'quota_bytes': 0,
        'key_epoch': 1,
        'last_backup_at': stored.isEmpty ? null : 1700000000,
      };

  http.Client get client => MockClient(_answer);

  http.Response _json(Object? body, [int status = 200]) =>
      http.Response(jsonEncode(body), status);

  Future<http.Response> _answer(http.Request request) async {
    final call = '${request.method} ${request.url.path}';
    calls.add(call);
    await before?.call(call);
    for (final MapEntry(:key, :value) in broken.entries) {
      if (call.contains(key)) return value();
    }
    if (request.url.host == 'storage.example') {
      expect(
        request.headers.keys.map((k) => k.toLowerCase()),
        isNot(anyOf(contains('cookie'), contains('authorization'))),
      );
      final id = request.url.pathSegments.last;
      if (request.method == 'PUT') {
        _bucket[id] = request.bodyBytes;
        return http.Response('', 200);
      }
      return http.Response.bytes(
        stored[utf8.decode(base64Url.decode(id))]!,
        200,
      );
    }
    expect(request.headers['authorization'], 'Bearer session');
    final body = request.body.isEmpty ? null : jsonDecode(request.body) as Map;
    final path = request.url.path.replaceFirst('/api/', '');
    final drive = enrollments.values.firstOrNull;
    switch (path.replaceFirst('cloud-vault/$pseudonym/', 'p/')) {
      case 'recovery-secret':
        return recoveryAgent == null
            ? http.Response('', 204)
            : _json({'agent_subject': recoveryAgent});
      case 'me':
        return _json({'email': 'me@example.com', 'linked_agent': linkedAgent});
      case 'sync-enrollments':
        return _json({'enrollments': hosted});
      case 'cloud-vault/drives':
        return _json([
          for (final e in enrollments.values)
            {...e, 'last_backup_at': stored.isEmpty ? null : 1700000000},
        ]);
      case 'cloud-vault/eligibility':
        return _json({'can_enroll': canEnroll});
      case 'cloud-vault/enroll':
        return _json({'enrollment': enroll(body!['drive_subject'] as String)});
      case 'p/key' when request.method == 'GET':
        return envelope == null
            ? http.Response('', 204)
            : _json({'envelope': envelope, 'key_epoch': 1});
      case 'p/key':
        if (envelope != null) return _json({'error': 'A key exists'}, 409);
        envelope = body!['envelope'] as String;
        return http.Response('', 204);
      case 'p/state':
        return _json({
          'enrollment': {
            ...drive!,
            'last_backup_at': stored.isEmpty ? null : 1700000000,
          },
          'lanes': {lane: stored.keys.where((k) => k.contains('/seg/')).length},
          'checkpoints': [
            for (final n in checkpoints) {'checkpoint_n': n},
          ],
          'confirmed_objects': stored.length,
          'max_object_parts': 32,
        });
      case 'p/objects':
        return _json([
          for (final key in stored.keys)
            {
              'object_id': key,
              'object_key': key,
              'kind': key.contains('/blobs/') ? 'blob' : 'pack',
            },
        ]);
      case 'p/upload-urls':
        return _json({
          'uploads': [
            for (final o in (body!['objects'] as List).cast<Map>())
              () {
                final key = switch (o['kind']) {
                  'blob' => 'vault/$pseudonym/blobs/${o['content_hash']}/'
                      '${'${o['chunk_index']}'.padLeft(6, '0')}',
                  'pack' => 'vault/$pseudonym/seg/${o['segment']}',
                  _ => 'vault/$pseudonym/check/${o['checkpoint_n']}',
                };
                final id = 'id${_reserved.length}';
                _reserved[id] = {'key': key, 'size': o['size_bytes']};
                final there = stored.containsKey(key);
                return {
                  'object_id': id,
                  'object_key': key,
                  'url': there ? '' : 'https://storage.example/$id?signature=s',
                  'method': 'PUT',
                  'headers': [
                    ['content-length', '1'],
                    ['x-amz-checksum', 'c'],
                  ],
                  'size_bytes': o['size_bytes'],
                  'already_stored': there,
                };
              }(),
          ],
        });
      case 'p/confirm-upload':
        for (final c in (body!['confirmations'] as List).cast<Map>()) {
          final bytes = _bucket[c['object_id']];
          if (bytes == null || bytes.length != c['size_bytes']) {
            return _json({'error': 'That object is not there'}, 400);
          }
          stored[_reserved[c['object_id']]!['key'] as String] = bytes;
        }
        return http.Response('', 204);
      case 'p/checkpoint':
        if (checkpointRaces > 0) {
          checkpointRaces--;
          checkpoints.add(body!['checkpoint_n'] as int);
          return _json({'error': 'That checkpoint exists'}, 409);
        }
        checkpoints.add(body!['checkpoint_n'] as int);
        return http.Response('', 204);
      case 'p/download-urls':
        return _json({
          'downloads': [
            for (final id in (body!['object_ids'] as List).cast<String>())
              {
                'object_id': id,
                'object_key': id,
                'url': 'https://storage.example/'
                    '${base64Url.encode(utf8.encode(id))}?signature=s',
              },
          ],
        });
    }
    return _json({'error': 'No route $call'}, 404);
  }
}

/// The native half in memory. What is "sealed" is the text of the edits.
class FakeVault implements AtomicVault {
  FakeVault(this.node, this.envelope);
  final FakeVaultNode node;
  final String envelope;
  SealedBackup? _pass;
  final _bytes = <String, Uint8List>{};
  final _down = <String, List<int>>{};

  @override
  Future<SealedBackup?> seal({
    required VaultHeads heads,
    required int checkpointN,
  }) async {
    node.seals++;
    if (node.edits.isEmpty) return null;
    final bytes = utf8.encode(node.edits.join(','));
    final checkpoint = heads.newestCheckpoint == 0;
    final segment = (heads.lanes[lane] ?? 0) + 1;
    final key = checkpoint
        ? 'vault/$pseudonym/check/$checkpointN'
        : 'vault/$pseudonym/seg/$segment';
    _bytes[key] = bytes;
    node.sealed = [...node.edits];
    return _pass = SealedBackup(
      checkpoint: checkpoint,
      lane: lane,
      segment: segment,
      checkpointN: checkpointN,
      objects: node.tooLarge
          ? const []
          : [SealedObject(key: key, size: bytes.length)],
      coverage: const {},
      contains: Uint32List(0),
      tooLarge: node.tooLarge,
    );
  }

  @override
  Future<Uint8List> takeSealed({required String key}) async =>
      _bytes.remove(key)!;

  @override
  Future<void> commit() async {
    if (_pass == null) throw StateError('nothing sealed');
    _pass = null;
    node.edits.removeWhere(node.sealed.contains);
    node.commits++;
  }

  @override
  Future<VaultPullPlan> planPull({
    required VaultHeads heads,
    required List<String> keys,
  }) async {
    final objects = [
      for (final key in keys)
        if (node.stuck || !node.imported.contains(key)) key,
    ];
    return VaultPullPlan(
      behind: node.behind,
      objects: objects,
      together: false,
    );
  }

  @override
  Future<void> addDownloaded({
    required String key,
    required List<int> sealed,
  }) async =>
      _down[key] = sealed;

  @override
  Future<void> discardDownloaded() async => _down.clear();

  @override
  Future<VaultImported> importDownloaded() async {
    if (node.importError != null) throw node.importError!;
    node.imported.addAll(_down.keys);
    node.behind = node.stuck;
    node.imports.add([..._down.keys]);
    node.onImport?.call();
    node.hasDrive = true;
    return VaultImported(
      resources: _down.length,
      deletions: 0,
      unreadable: node.unreadable,
    );
  }

  @override
  Future<void> finishPull() async => node.finished++;

  @override
  Future<bool> hasDrive() async => node.hasDrive;
  @override
  Future<List<String>> fileHashes() async => [
        ...node.files.keys,
        ...node.filesElsewhere,
      ];
  @override
  Future<List<String>> missingFiles() async => node.filesElsewhere;
  @override
  Future<VaultFile> planFile({required String hash}) async {
    final bytes = node.files[hash];
    return VaultFile(
      blobId: bytes == null ? null : 'blob-$hash',
      chunks: Uint32List.fromList(
        bytes == null ? const [] : [for (final c in bytes) c.length],
      ),
      tooLarge: false,
    );
  }

  @override
  Future<Uint8List> sealFileChunk({
    required String hash,
    required int index,
  }) async =>
      utf8.encode(node.files[hash]![index]);
  @override
  Future<void> closeFile() async {}
  @override
  Future<String?> importFile({required List<String> wanted}) async {
    final id = _down.keys.first.split('/')[3].replaceFirst('blob-', '');
    if (id == 'damaged') {
      throw const AtomicError(kind: ErrorKind.other, message: 'damaged');
    }
    if (!wanted.contains(id)) return null;
    node.filesElsewhere = [
      for (final file in node.filesElsewhere)
        if (file != id) file,
    ];
    return id;
  }

  @override
  int keyEpoch() => 1;
  @override
  void dispose() {}
  @override
  bool get isDisposed => false;
}

class FakeVaultNode implements VaultNode {
  @override
  String? agent = me;
  List<OwnVaultDrive> drives = [
    const OwnVaultDrive(
      subject: home,
      name: 'Home',
      choice: VaultChoice.undecided,
    ),
  ];
  final choices = <String, VaultChoice>{};
  final edits = <String>['first'];
  var sealed = <String>[];
  var seals = 0, commits = 0, opens = 0, finished = 0;
  var tooLarge = false, behind = false, hasDrive = true;
  var unreadable = 0;

  /// Another device's lane that cannot be followed: its objects are asked for
  /// again however often they were imported.
  var stuck = false;
  void Function()? onImport;
  final imports = <List<String>>[];
  Object? importError;
  final imported = <String>{};
  final files = <String, List<String>>{};
  var filesElsewhere = <String>[];
  final onServer = <String>{};
  var _change = Completer<bool>();

  void edit(String text) {
    edits.add(text);
    final change = _change;
    _change = Completer();
    change.complete(true);
  }

  @override
  bool isSignedInAs(String agent) =>
      this.agent != null &&
      agent.split(':').last == this.agent!.split(':').last;
  @override
  bool isOnServer(String drive) => onServer.contains(drive);
  @override
  Future<List<OwnVaultDrive>> ownDrives() async => [
        for (final d in drives)
          OwnVaultDrive(
            subject: d.subject,
            name: d.name,
            choice: choices[d.subject] ?? d.choice,
          ),
      ];
  @override
  Future<void> setChoice(String drive, VaultChoice choice) async =>
      choices[drive] = choice;
  final confirmed = <(String, String)>{};
  @override
  Future<bool> accountConfirmed(String agent, String session) async =>
      confirmed.contains((agent, session));
  @override
  Future<void> setAccountConfirmed(
    String agent,
    String session,
    bool yes,
  ) async =>
      yes
          ? confirmed.add((agent, session))
          : confirmed.removeWhere((c) => c.$1 == agent);
  @override
  Future<String> newKey() async => 'wrapped-here';
  @override
  Future<AtomicVault> open(
    String drive,
    String pseudonym,
    String envelope,
    int keyEpoch,
  ) async {
    opens++;
    if (envelope == 'not mine') {
      throw const AtomicError(
        kind: ErrorKind.other,
        message: 'This identity cannot open the Cloud Vault of this drive.',
      );
    }
    return FakeVault(this, envelope);
  }

  @override
  Future<bool> nextChange(Duration timeout) => _change.future;
}

class MemoryRequests implements VaultRequests {
  Set<String> kept = {};
  @override
  Future<Set<String>> read() async => kept;
  @override
  Future<void> write(Set<String> drives) async => kept = drives;
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  late FakePortal portal;
  late FakeVaultNode node;
  late MemoryAccountSessionStore session;

  const timing = VaultBackupTiming(
    idle: Duration(milliseconds: 40),
    maxWait: Duration(milliseconds: 150),
    interval: Duration(milliseconds: 400),
    exit: Duration(milliseconds: 100),
  );

  VaultBackup service([
    VaultBackupTiming timing = timing,
    VaultRequests? requests,
    Future<bool> Function()? maySendFiles,
    VaultRequests? restoring,
    VaultRequests? madeHere,
  ]) {
    final backup = VaultBackup(
      node: node,
      session: session,
      timing: timing,
      startOnlyWhenAsked: requests,
      restoring: restoring,
      madeHere: madeHere,
      maySendFiles: maySendFiles,
      client: (saved) => AtomicVaultClient(
        AtomicAccountClient('https://portal.example', client: portal.client)
          ..restoreSession(saved),
      ),
    );
    addTearDown(backup.dispose);
    return backup;
  }

  Future<void> signIn([String token = 'session']) => session.save(
        jsonEncode({'origin': 'https://portal.example', 'token': token}),
      );

  setUp(() async {
    portal = FakePortal();
    node = FakeVaultNode();
    session = MemoryAccountSessionStore();
    await signIn();
  });

  test(
    'a new drive is enrolled, sealed, stored, and only then recorded',
    () async {
      portal.before = (call) async {
        if (call.contains('confirm') || call.contains('checkpoint')) {
          expect(node.commits, 0);
        }
      };
      final backup = service();
      final seen = <VaultBackupState>[];
      backup.watch.listen((s) => seen.add(s.state));
      final status = await backup.backUpNow();
      expect(status.state, VaultBackupState.backedUp, reason: '$status');
      expect(status.at, isNotNull);
      expect(status.pending, isFalse);
      expect(portal.envelope, 'wrapped-here');
      expect(portal.stored.values.map(utf8.decode), ['first']);
      expect(portal.checkpoints, [1]);
      expect(node.commits, 1);
      expect(node.choices[home], VaultChoice.enabled);
      await Future<void>.delayed(Duration.zero);
      expect(
        seen,
        containsAllInOrder([
          VaultBackupState.waiting,
          VaultBackupState.busy,
          VaultBackupState.backedUp,
        ]),
      );

      // Nothing new: nothing is sent, and it says when the last one was.
      final again = await backup.backUpNow();
      expect(again.state, VaultBackupState.backedUp);
      expect(
        again.at,
        DateTime.fromMillisecondsSinceEpoch(1700000000000, isUtc: true),
      );
      expect(node.commits, 1);
    },
  );

  for (final (name, path) in [
    ('the upload', 'PUT /id'),
    ('the confirmation', 'confirm-upload'),
    ('the checkpoint', '$pseudonym/checkpoint'),
  ]) {
    test('it is not a backup when $name fails, and it is sent again', () async {
      portal.broken[path] = () => http.Response('<html>', 503);
      final backup = service();
      final failed = await backup.backUpNow();
      expect(failed.state, VaultBackupState.failed);
      expect(failed.at, isNull);
      expect(failed.pending, isTrue);
      expect(failed.message, isNot(contains('signature')));
      expect(node.commits, 0);
      portal.broken.clear();
      expect((await backup.backUpNow()).state, VaultBackupState.backedUp);
      expect(node.commits, 1);
      expect(node.edits, isEmpty);
    });
  }

  test('another device that keeps writing does not hold up our own backup',
      () async {
    var n = 1;
    void grow() => portal.stored['vault/$pseudonym/seg/other-${n++}'] =
        Uint8List.fromList([n]);
    portal.envelope = 'wrapped-here';
    grow();
    node
      ..behind = true
      ..stuck = true
      ..unreadable = 1
      ..onImport = () {
        if (n < 4) grow();
      };
    final backup = service();
    final status = await backup.backUpNow();
    expect(status.state, VaultBackupState.backedUp);
    expect(status.message, contains('another device'));
    expect(node.commits, 1);
    expect(node.finished, 1, reason: 'what came is all there is');
    // Each object once, also the next time.
    await backup.backUpNow();
    expect(node.imports.map((i) => i.length), everyElement(1));
    expect(
        node.imports.expand((i) => i).toSet(), hasLength(node.imports.length));
  });

  test('losing the race for a checkpoint is no backup yet', () async {
    portal.checkpointRaces = 1;
    expect((await service().backUpNow()).state, VaultBackupState.backedUp);
    // The other device's checkpoint is there now; ours went in after it.
    expect(portal.checkpoints, [1]);
    expect(node.seals, 2);
    expect(node.commits, 1);
    expect(portal.stored.keys.last, contains('/seg/'));
  });

  test(
    'a full vault is a state, and keeps the time of the last backup',
    () async {
      final backup = service();
      final at = (await backup.backUpNow()).at;
      node.edits.add('second');
      portal.broken['upload-urls'] =
          () => http.Response('{"error":"Cloud Vault quota exceeded"}', 400);
      final full = await backup.backUpNow();
      expect(full.state, VaultBackupState.full);
      expect(full.at, at);
      expect(node.edits, ['second']);
    },
  );

  test('a drive that is too large says so', () async {
    node.tooLarge = true;
    expect((await service().backUpNow()).state, VaultBackupState.tooLarge);
    expect(portal.stored, isEmpty);
  });

  test('without an account nothing is sent', () async {
    await session.clear();
    final status = await service().backUpNow();
    expect(status.state, VaultBackupState.signedOut);
    expect(portal.calls, isEmpty);
  });

  test('an ended session is not used again until there is a new one', () async {
    portal.broken['/api/'] = () => http.Response('', 401);
    final backup = service();
    expect((await backup.backUpNow()).state, VaultBackupState.signedOut);
    final asked = portal.calls.length;
    await backup.flush();
    expect(portal.calls.length, asked);
    portal.broken.clear();
    await session.clear();
    await signIn();
    expect((await backup.backUpNow()).state, VaultBackupState.backedUp);
  });

  test('an account that was made with this identity belongs to it', () async {
    portal
      ..recoveryAgent = null
      ..linkedAgent = me;
    expect((await service().backUpNow()).state, VaultBackupState.backedUp);
    portal.linkedAgent = 'did:ad:agent:other';
    expect((await service().backUpNow()).state, VaultBackupState.otherIdentity);
  });

  test('an account of another identity gets nothing', () async {
    portal.recoveryAgent = 'did:ad:agent:other';
    expect((await service().backUpNow()).state, VaultBackupState.otherIdentity);
    portal.recoveryAgent = null;
    expect((await service().backUpNow()).state, VaultBackupState.otherIdentity);
    expect(portal.calls.where((c) => !c.startsWith('GET')), isEmpty);
    // It keeps a vault of this identity: that is proof enough.
    portal.enroll(home);
    expect((await service().backUpNow()).state, VaultBackupState.backedUp);
  });

  for (final (name, answer) in [
    ('may not be checked again yet', () => http.Response('{}', 429)),
    ('service is down', () => http.Response('', 503)),
    ('service does not answer', () => throw TimeoutException('slow')),
  ]) {
    test('another identity stays another when the account $name', () async {
      portal.recoveryAgent = 'did:ad:agent:other';
      portal.enroll(home);
      final backup = service();
      final known = await backup.backUpNow();
      expect(known.state, VaultBackupState.otherIdentity);

      portal.broken['recovery-secret'] = answer;
      expect((await backup.backUpNow()).state, VaultBackupState.failed);
      // Nor after a restart.
      expect((await service().backUpNow()).state, VaultBackupState.failed);
      await expectLater(
        service().restore(home),
        throwsA(isA<VaultBackupException>()),
      );
      expect(portal.calls.where((c) => !c.startsWith('GET')), isEmpty);
      expect(node.opens, 0);
    });
  }

  test('a "no" and a new sign-in both undo an earlier "yes"', () async {
    expect((await service().backUpNow()).state, VaultBackupState.backedUp);
    Future<VaultBackupState> unanswered() async {
      portal.broken['recovery-secret'] = () => http.Response('{}', 429);
      final status = await service().backUpNow();
      portal.broken.clear();
      return status.state;
    }

    expect(await unanswered(), VaultBackupState.backedUp);
    portal.recoveryAgent = 'did:ad:agent:other';
    expect((await service().backUpNow()).state, VaultBackupState.otherIdentity);
    expect(await unanswered(), VaultBackupState.failed);

    portal.recoveryAgent = me;
    expect((await service().backUpNow()).state, VaultBackupState.backedUp);
    final (agent, before) = node.confirmed.single;
    node.confirmed
      ..clear()
      ..add((agent, '$before of another account'));
    expect(await unanswered(), VaultBackupState.failed);
  });

  test(
    'the last answer stands in when the account may not be checked again yet',
    () async {
      portal.enroll(home);
      portal.broken['recovery-secret'] = () => http.Response('{}', 429);
      final refused = await service().backUpNow();
      expect(refused.state, VaultBackupState.failed);
      expect(refused.message, contains('within an hour'));
      expect(portal.calls.where((c) => !c.startsWith('GET')), isEmpty);

      portal.broken.clear();
      expect((await service().backUpNow()).state, VaultBackupState.backedUp);
      portal.broken['recovery-secret'] = () => http.Response('{}', 429);
      final backup = service();
      expect((await backup.backUpNow()).state, VaultBackupState.backedUp);
      int checks() =>
          portal.calls.where((c) => c.contains('recovery-secret')).length;
      final before = checks();
      await backup.backUpNow();
      expect(checks(), before, reason: 'asking again would use the limit up');
    },
  );

  test('signing out halfway stops it before anything more is sent', () async {
    portal.before = (call) async {
      if (call.contains('upload-urls')) node.agent = null;
    };
    final status = await service().backUpNow();
    expect(status.state, isNot(VaultBackupState.backedUp));
    expect(node.commits, 0);
    expect(portal.calls.where((c) => c.startsWith('PUT /id')), isEmpty);
  });

  test('the key another device stored first is the one that counts', () async {
    portal.before = (call) async {
      if (call.startsWith('PUT') && call.endsWith('/key')) {
        portal.envelope ??= 'from the other device';
      }
    };
    expect((await service().backUpNow()).state, VaultBackupState.backedUp);
    expect(portal.envelope, 'from the other device');
  });

  test('a missing key over stored objects is never replaced', () async {
    portal.enroll(home);
    portal.stored['vault/$pseudonym/check/1'] = Uint8List(1);
    final status = await service().backUpNow();
    expect(status.state, VaultBackupState.failed);
    expect(portal.envelope, isNull);
  });

  test('a key this identity cannot open is a failure', () async {
    portal
      ..enroll(home)
      ..envelope = 'not mine';
    final status = await service().backUpNow();
    expect(status.state, VaultBackupState.failed);
    expect(status.message, contains('cannot open'));
  });

  test('drives on a server and drives switched off are left alone', () async {
    OwnVaultDrive drive(String id, [VaultChoice? choice]) => OwnVaultDrive(
          subject: 'did:ad:$id',
          name: id,
          choice: choice ?? VaultChoice.undecided,
        );
    node.drives = [
      drive('home', VaultChoice.disabled),
      drive('hosted'),
      drive('self-hosted'),
      drive('gone', VaultChoice.enabled),
    ];
    node.onServer.add('did:ad:self-hosted');
    portal.hosted.add({
      'status': 'Active',
      'drive_subject': 'atomic:hosted',
      'http_origin': 'https://node.example',
      'resource_count': 3,
    });
    final status = await service().backUpNow();
    expect(status.state, VaultBackupState.off);
    expect(portal.enrollments, isEmpty);
    expect(status.drives.keys, ['did:ad:home', 'did:ad:gone']);
    expect(status.drives['did:ad:gone']!.message, contains('elsewhere'));
  });

  test('a drive switched off elsewhere comes back only when asked', () async {
    node.drives = [
      const OwnVaultDrive(subject: home, name: '', choice: VaultChoice.enabled),
    ];
    final backup = service();
    await backup.backUpNow();
    expect(portal.enrollments, isEmpty);
    await backup.setEnabled(home, true);
    expect(portal.enrollments.keys, [home]);
    expect(backup.status.state, VaultBackupState.backedUp);
    await backup.setEnabled(home, false);
    expect(backup.status.state, VaultBackupState.off);
  });

  test('a drive the account does not back up by itself is off, not failed',
      () async {
    portal.canEnroll = false;
    expect((await service().backUpNow()).state, VaultBackupState.off);
    expect(portal.stored, isEmpty);
  });

  test('files are stored once, and the ones elsewhere are counted', () async {
    node.files['a'] = ['one', 'two'];
    node.filesElsewhere = ['b'];
    final backup = service();
    final status = await backup.backUpNow();
    expect(status.state, VaultBackupState.backedUp, reason: '$status');
    expect(status.filesNotHere, 1);
    final blobs = portal.stored.keys.where((k) => k.contains('/blobs/'));
    expect(blobs.length, 2);
    final puts = portal.calls.where((c) => c.startsWith('PUT /id')).length;
    await backup.backUpNow();
    expect(portal.calls.where((c) => c.startsWith('PUT /id')).length, puts);
  });

  test('a file that was half sent is continued', () async {
    node.files['a'] = ['one', 'two'];
    var puts = 0;
    portal.before = (call) async {
      // The history, the first chunk, and then the connection drops.
      if (call.startsWith('PUT /id') && ++puts == 3) {
        throw http.ClientException('gone');
      }
    };
    final backup = service();
    expect((await backup.backUpNow()).state, VaultBackupState.failed);
    expect((await backup.backUpNow()).state, VaultBackupState.backedUp);
    expect(puts, 4);
  });

  test(
    'changes are sent by themselves, together, one pass at a time',
    () async {
      final backup = service()..start();
      await backup.watch.firstWhere(
        (s) => s.state == VaultBackupState.backedUp,
      );
      final seals = node.seals;
      node.edit('two');
      await Future<void>.delayed(const Duration(milliseconds: 10));
      node.edit('three');
      await Future<void>.delayed(Duration.zero);
      expect(backup.status.pending, isTrue);
      await Future<void>.delayed(const Duration(milliseconds: 120));
      expect(node.seals, seals + 1);
      expect(utf8.decode(portal.stored.values.last), 'two,three');
      expect(backup.status.pending, isFalse);
    },
  );

  test('coming back to the app does not wait for the next retry', () async {
    portal.broken['drives'] = () => http.Response('', 502);
    final backup = service(
      const VaultBackupTiming(interval: Duration(hours: 1)),
    )..start();
    await backup.watch.firstWhere((s) => s.state == VaultBackupState.failed);
    portal.broken.clear();
    backup
      ..didChangeAppLifecycleState(AppLifecycleState.paused)
      ..didChangeAppLifecycleState(AppLifecycleState.resumed);
    await backup.watch
        .firstWhere((s) => s.state == VaultBackupState.backedUp)
        .timeout(const Duration(seconds: 3));
  });

  test('without a connection the drives and their last backup stay', () async {
    final backup = service();
    final at = (await backup.backUpNow()).drives[home]!.at;
    portal.broken['drives'] = () => http.Response('', 502);
    final status = await backup.backUpNow();
    expect(status.state, VaultBackupState.failed);
    expect(status.drives[home]!.state, VaultBackupState.failed);
    expect(status.drives[home]!.at, at);
  });

  test('asking for a backup also tries a download that failed again', () async {
    portal
      ..enroll(home)
      ..envelope = 'shared'
      ..checkpoints.add(1)
      ..stored['vault/$pseudonym/check/1'] = utf8.encode('theirs');
    node
      ..behind = true
      ..importError = const AtomicError(
        kind: ErrorKind.storage,
        message: 'disk full',
      );
    final backup = service(
      const VaultBackupTiming(interval: Duration(hours: 1)),
    );
    expect((await backup.backUpNow()).message, isNotNull);
    expect(node.finished, 0);
    node.importError = null;
    expect((await backup.backUpNow()).message, isNull);
    expect(node.finished, 1);
    expect(node.imports, hasLength(1));
  });

  test('a download that never catches up is not finished', () async {
    var n = 1;
    void grow() => portal.stored['vault/$pseudonym/seg/other-${n++}'] =
        Uint8List.fromList([n]);
    portal
      ..enroll(home)
      ..envelope = 'shared';
    grow();
    node
      ..behind = true
      ..stuck = true
      ..onImport = grow;
    final backup = service();
    await backup.backUpNow();
    expect((node.imports.length, node.finished), (8, 0));
    // The other device stopped writing.
    node.onImport = null;
    await backup.backUpNow();
    expect((node.imports.length, node.finished), (9, 1));
  });

  test('a paused vault still gives the work of other devices', () async {
    portal
      ..enroll(home, status: 'suspended')
      ..envelope = 'shared'
      ..checkpoints.add(1)
      ..stored['vault/$pseudonym/check/1'] = utf8.encode('theirs');
    node.behind = true;
    final status = await service().backUpNow();
    expect(status.state, VaultBackupState.paused);
    expect(node.imports, hasLength(1));
    expect(node.seals, 0);
    expect(portal.calls.where((c) => c.contains('upload-urls')), isEmpty);
  });

  test('switching a drive off stops the pass that is sending it', () async {
    final backup = service();
    Future<void>? off;
    portal.before = (call) async {
      if (call.contains('upload-urls')) off ??= backup.setEnabled(home, false);
    };
    await backup.backUpNow();
    await off;
    expect(portal.calls.where((c) => c.startsWith('PUT /id')), isEmpty);
    expect(node.commits, 0);
    expect(node.choices[home], VaultChoice.disabled);
    expect(backup.status.drives[home]!.state, VaultBackupState.off);
    portal.before = null;
    await backup.setEnabled(home, true);
    expect(backup.status.state, VaultBackupState.backedUp);
  });

  test('switching off while it is being enrolled is not undone', () async {
    final backup = service();
    Future<void>? off;
    portal.before = (call) async {
      if (call.endsWith('/key')) off ??= backup.setEnabled(home, false);
    };
    await backup.backUpNow();
    await off;
    expect(node.choices[home], VaultChoice.disabled);
    expect(portal.stored, isEmpty);
  });

  test('a failure is tried again by itself', () async {
    portal.broken['drives'] = () => http.Response('', 502);
    final backup = service(
      const VaultBackupTiming(interval: Duration(milliseconds: 60)),
    )..start();
    await backup.watch.firstWhere((s) => s.state == VaultBackupState.failed);
    portal.broken.clear();
    await backup.watch
        .firstWhere((s) => s.state == VaultBackupState.backedUp)
        .timeout(const Duration(seconds: 3));
  });

  test('putting the app away and quitting send what is left', () async {
    final backup = service(
      const VaultBackupTiming(
        idle: Duration(hours: 1),
        maxWait: Duration(hours: 1),
      ),
    )..start();
    await backup.watch.firstWhere((s) => s.state == VaultBackupState.backedUp);
    node.edit('away');
    await Future<void>.delayed(Duration.zero);
    backup.didChangeAppLifecycleState(AppLifecycleState.hidden);
    await Future<void>.delayed(const Duration(milliseconds: 50));
    expect(utf8.decode(portal.stored.values.last), 'away');
    node.edit('quit');
    await Future<void>.delayed(Duration.zero);
    expect(await backup.didRequestAppExit(), AppExitResponse.exit);
    expect(utf8.decode(portal.stored.values.last), 'quit');
  });

  test('quitting does not wait for a portal that hangs', () async {
    portal.before = (_) => Completer<void>().future;
    final backup = service();
    expect(
      await backup.didRequestAppExit().timeout(const Duration(seconds: 2)),
      AppExitResponse.exit,
    );
  });

  test(
    'work of other devices is fetched first; failing that, it still saves',
    () async {
      portal
        ..enroll(home)
        ..envelope = 'shared'
        ..checkpoints.add(1)
        ..stored['vault/$pseudonym/check/1'] = utf8.encode('theirs');
      node
        ..behind = true
        ..importError = const AtomicError(
          kind: ErrorKind.storage,
          message: 'disk full',
        );
      final backup = service();
      var status = await backup.backUpNow();
      expect(status.state, VaultBackupState.backedUp);
      expect(status.message, 'disk full');
      expect(node.commits, 1);
      node.importError = null;
      status = await service().backUpNow();
      expect(status.message, isNull);
      expect(node.imported, contains('vault/$pseudonym/check/1'));
    },
  );

  group('only backups that are on already', () {
    late MemoryRequests requests;
    setUp(() => requests = MemoryRequests());
    VaultBackup joining([VaultBackupTiming t = timing]) => service(t, requests);
    Iterable<String> starting() => portal.calls
        .where((c) => c.contains('enroll') && c.startsWith('POST'))
        .followedBy(portal.calls.where((c) => c.contains('eligibility')));

    test('a vault of the account is used without asking', () async {
      portal.enroll(home);
      expect((await joining().backUpNow()).state, VaultBackupState.backedUp);
      expect(portal.stored, isNotEmpty);
      expect(starting(), isEmpty);
      expect(node.choices[home], VaultChoice.enabled);
    });

    test('without one it is off, and that is no failure', () async {
      final backup = joining(
        const VaultBackupTiming(
          idle: Duration(milliseconds: 10),
          interval: Duration(milliseconds: 50),
        ),
      )..start();
      final seen = <VaultBackupState>{};
      backup.watch.listen((s) => seen.add(s.state));
      await Future<void>.delayed(const Duration(milliseconds: 180));
      node.edit('more');
      await Future<void>.delayed(const Duration(milliseconds: 60));
      final off = backup.status.drives[home]!;
      expect((off.state, off.message, off.inVault),
          (VaultBackupState.off, null, false));
      expect(seen, {VaultBackupState.waiting, VaultBackupState.off});
      expect(portal.calls.where((c) => !c.startsWith('GET')), isEmpty);

      // Nor is it one without a connection.
      portal.broken['/api/'] = () => http.Response('', 502);
      await backup.backUpNow();
      expect(backup.status.state, VaultBackupState.off);
      expect(backup.status.drives[home]!.state, VaultBackupState.off);
      portal.broken.clear();

      // Another device starts one: from then on this one takes part.
      portal.enroll(home);
      await backup.watch
          .firstWhere((s) => s.state == VaultBackupState.backedUp)
          .timeout(const Duration(seconds: 3));
      expect(starting(), isEmpty);
    });

    test('a drive that is off does not hide the state of the others', () async {
      node.drives.add(const OwnVaultDrive(
        subject: 'did:ad:other',
        name: 'Other',
        choice: VaultChoice.undecided,
      ));
      portal.enroll(home);
      final status = await joining().backUpNow();
      expect(status.state, VaultBackupState.backedUp);
      expect(status.drives['did:ad:other']!.state, VaultBackupState.off);
    });

    test('an account that names nobody has it off too, until asked', () async {
      portal.recoveryAgent = null;
      final backup = joining();
      await backup.backUpNow();
      await backup.flush();
      expect(backup.status.state, VaultBackupState.off);
      expect(backup.status.drives.keys, [home]);
      await backup.setEnabled(home, true);
      expect(backup.status.state, VaultBackupState.otherIdentity);
      expect(starting(), isEmpty);
    });

    test('switched off here or ended in the account, it stays off', () async {
      portal.enroll(home);
      final backup = joining();
      await backup.setEnabled(home, false);
      expect(backup.status.drives[home]!.inVault, isTrue);
      expect((await joining().backUpNow()).state, VaultBackupState.off);

      node.choices.clear();
      portal.enroll(home, status: 'disabled');
      final again = joining();
      expect((await again.backUpNow()).state, VaultBackupState.off);
      expect(starting(), isEmpty);
      expect(portal.stored, isEmpty);
      await again.setEnabled(home, true);
      expect(again.status.state, VaultBackupState.backedUp);
      expect(starting(), hasLength(2));
    });

    test('the switch counts without a connection, also after a restart',
        () async {
      final backup = joining();
      await backup.backUpNow();
      portal.broken['/api/'] = () => http.Response('', 502);
      await backup.setEnabled(home, true);
      expect(backup.status.drives[home]!.state, VaultBackupState.failed);
      expect(portal.enrollments, isEmpty);
      await backup.dispose();

      portal.broken.clear();
      expect((await joining().backUpNow()).state, VaultBackupState.backedUp);
      expect(portal.enrollments.keys, [home]);
      expect(requests.kept, isEmpty);

      // Answered once: what the account does with it later is not undone.
      portal.enrollments.clear();
      final ended = await joining().backUpNow();
      expect(ended.state, VaultBackupState.off);
      expect(ended.message, contains('elsewhere'));
      expect(portal.enrollments, isEmpty);
    });

    test('switching off again takes the request back', () async {
      portal.broken['/api/'] = () => http.Response('', 502);
      final backup = joining();
      await backup.setEnabled(home, true);
      expect(requests.kept, isNotEmpty);
      await backup.setEnabled(home, false);
      portal.broken.clear();
      expect((await joining().backUpNow()).state, VaultBackupState.off);
      expect(starting(), isEmpty);
    });
  });

  group('a drive made in this app', () {
    const other = 'did:ad:other';
    late MemoryRequests made;
    setUp(() {
      made = MemoryRequests();
      node.drives.add(const OwnVaultDrive(
        subject: other,
        name: 'Other',
        choice: VaultChoice.undecided,
      ));
    });
    VaultBackup joining() =>
        service(timing, MemoryRequests(), null, null, made);
    VaultBackupState? stateOf(VaultBackup b) => b.status.drives[other]?.state;

    test('goes along when the private drive is backed up', () async {
      portal.enroll(home);
      final backup = joining();
      await backup.setMadeHere('atomic:other?drive=x', true);
      expect(made.kept, {'other'});
      await backup.backUpNow();
      expect(stateOf(backup), VaultBackupState.backedUp);
      expect(portal.enrollments.keys, [home, other]);
      expect(made.kept, isEmpty);

      // What the account does with it later is not undone.
      portal.enrollments.remove(other);
      final next = joining();
      await next.backUpNow();
      expect(stateOf(next), VaultBackupState.off);
    });

    for (final MapEntry(key: name, value: prepare) in {
      'has no backup': () {},
      'was ended in the account': () {
        portal.enroll(home, status: 'disabled');
      },
      'was switched off here': () {
        portal.enroll(home);
        node.choices[home] = VaultChoice.disabled;
      },
    }.entries) {
      test('stays off when the private drive $name, also later', () async {
        prepare();
        final backup = joining();
        await backup.setMadeHere(other, true);
        await backup.backUpNow();
        expect(stateOf(backup), VaultBackupState.off);
        expect(made.kept, isEmpty);
        node.choices.clear();
        portal.enroll(home);
        await backup.backUpNow();
        expect(stateOf(backup), VaultBackupState.off);
        expect(portal.enrollments.keys, [home]);
      });
    }

    test('without a connection it waits, also over a restart', () async {
      portal.enroll(home);
      portal.broken['/api/'] = () => http.Response('', 502);
      final offline = joining();
      await offline.setMadeHere(other, true);
      await offline.backUpNow();
      expect(made.kept, {'other'});
      await offline.dispose();

      portal.broken.clear();
      portal.broken['cloud-vault/enroll'] = () => http.Response('', 502);
      final backup = joining();
      await backup.backUpNow();
      expect(stateOf(backup), VaultBackupState.failed);
      expect(made.kept, {'other'});
      portal.broken.clear();
      await backup.backUpNow();
      expect(stateOf(backup), VaultBackupState.backedUp);
    });

    test('waits while the backup of the private drive is paused', () async {
      portal.enroll(home, status: 'suspended');
      final backup = joining();
      await backup.setMadeHere(other, true);
      await backup.backUpNow();
      expect(stateOf(backup), VaultBackupState.off);
      expect(made.kept, {'other'});
      portal.enroll(home);
      await backup.backUpNow();
      expect(stateOf(backup), VaultBackupState.backedUp);
    });

    test('one from elsewhere stays off', () async {
      portal.enroll(home);
      final backup = joining();
      await backup.setMadeHere('did:ad:another', true);
      await backup.backUpNow();
      expect(stateOf(backup), VaultBackupState.off);
      expect(portal.enrollments.keys, [home]);
      // It is not on the list yet.
      expect(made.kept, {'another'});
    });

    test('switched off, it stays off', () async {
      portal.enroll(home);
      final backup = joining();
      await backup.setMadeHere(other, true);
      // Also without a connection.
      portal.broken['/api/'] = () => http.Response('', 502);
      await backup.setEnabled(other, false);
      expect(made.kept, isEmpty);
      portal.broken.clear();
      await backup.backUpNow();
      expect(stateOf(backup), VaultBackupState.off);
      expect(portal.enrollments.keys, [home]);

      // Or in the account, before this device had asked it.
      node.choices.clear();
      portal.enroll(other, status: 'disabled');
      final next = joining();
      await next.setMadeHere(other, true);
      await next.backUpNow();
      expect(stateOf(next), VaultBackupState.off);
      expect(portal.enrollments[other]!['status'], 'disabled');
      expect(made.kept, isEmpty);
    });

    test('a server keeps it, or the account cannot back it up', () async {
      portal.enroll(home);
      node.onServer.add(other);
      final backup = joining();
      await backup.setMadeHere(other, true);
      await backup.backUpNow();
      expect(stateOf(backup), isNull);
      expect(made.kept, isEmpty);

      node.onServer.clear();
      portal.canEnroll = false;
      await backup.setMadeHere(other, true);
      await backup.backUpNow();
      expect(stateOf(backup), VaultBackupState.off);
      expect(backup.status.state, VaultBackupState.backedUp);
      expect(made.kept, isEmpty);
      expect(portal.enrollments.keys, [home]);
    });
  });

  group('files wait for a network that may carry them', () {
    late bool wifi;
    setUp(() {
      wifi = false;
      node.files.addAll({
        'a': ['one', 'two'],
        'b': ['three'],
      });
    });
    VaultBackup waiting([VaultBackupTiming t = timing]) =>
        service(t, null, () async => wifi);
    int blobs() =>
        portal.stored.keys.where((k) => k.contains('/blobs/')).length;
    int reservations() =>
        portal.calls.where((c) => c.contains('upload-urls')).length;

    test('the rest goes, and it says how many wait', () async {
      final backup = waiting();
      final status = await backup.backUpNow();
      expect((status.state, status.filesWaiting, status.pending),
          (VaultBackupState.backedUp, 2, false));
      expect(status.at, isNotNull);
      expect(status.drives[home]!.filesWaiting, 2);
      expect(node.commits, 1);
      expect((blobs(), reservations()), (0, 1));
      expect(await backup.flush(), isTrue);

      wifi = true;
      backup.start();
      backup.tryAgain();
      await backup.watch
          .firstWhere((s) =>
              s.state == VaultBackupState.backedUp && s.filesWaiting == 0)
          .timeout(const Duration(seconds: 3));
      expect(blobs(), 3);

      // What is in the vault does not wait, also after a restart.
      wifi = false;
      expect((await waiting().backUpNow()).filesWaiting, 0);
    });

    test('it stops between two pieces when the network changes', () async {
      wifi = true;
      var puts = 0;
      portal.before = (call) async {
        // The history, then the first piece.
        if (call.startsWith('PUT /id') && ++puts == 2) wifi = false;
      };
      final backup = waiting();
      final status = await backup.backUpNow();
      expect((status.state, status.message, status.filesWaiting),
          (VaultBackupState.backedUp, null, 2));
      expect(blobs(), 1);
      portal.before = null;
      wifi = true;
      expect((await backup.backUpNow()).filesWaiting, 0);
      expect(blobs(), 3);
    });

    test('an answer that fails is a no', () async {
      final status =
          await service(timing, null, () => throw StateError('?')).backUpNow();
      expect(
          (status.state, status.filesWaiting), (VaultBackupState.backedUp, 2));
    });
  });

  group('restore', () {
    setUp(() {
      portal
        ..enroll(home, status: 'suspended')
        ..envelope = 'shared'
        ..checkpoints.add(1)
        ..stored['vault/$pseudonym/check/1'] = utf8.encode('history');
      for (final file in ['x', 'damaged', 'other']) {
        portal.stored['vault/$pseudonym/blobs/blob-$file/000000'] = utf8.encode(
          file,
        );
      }
      node
        ..drives = []
        ..edits.clear()
        ..behind = true
        ..hasDrive = false
        ..filesElsewhere = ['x', 'nowhere'];
    });

    test(
      'brings the history and the files back, and says what is missing',
      () async {
        final backup = service();
        final found = (await backup.restorable()).single;
        expect((found.drive, found.onDevice), (home, false));
        final got = await backup.restore('atomic:home');
        expect((got.resources, got.files), (1, 1));
        expect((got.filesMissing, got.unreadable), (1, 1));
        expect(got.complete, isFalse);
        expect(node.finished, 1);
      },
    );

    test('files wait while they may not come, and come later', () async {
      final kept = MemoryRequests();
      final backup = service(timing, null, null, kept);
      final got = await backup.restore(home, mayGetFiles: () async => false);
      expect((got.resources, got.files, got.filesMissing), (1, 0, 2));
      expect(kept.kept, {'home'});
      expect((await backup.restore(home)).files, 1);
      expect(kept.kept, isEmpty);
    });

    test('nothing is sent for a drive whose restore was cut off', () async {
      portal.enroll(home);
      final kept = MemoryRequests();
      portal.broken['storage.example'] = () => http.Response('', 500);
      portal.broken['download-urls'] = () => http.Response('', 500);
      await expectLater(
        service(timing, null, null, kept).restore(home),
        throwsA(isA<VaultBackupException>()),
      );
      expect(kept.kept, {'home'});

      // The app starts again, with a part of the drive here.
      node
        ..drives = [
          const OwnVaultDrive(
            subject: home,
            name: 'Home',
            choice: VaultChoice.undecided,
          ),
        ]
        ..hasDrive = true
        ..edits.add('made here');
      final backup = service(timing, null, null, kept);
      expect((await backup.backUpNow()).state, VaultBackupState.failed);
      expect(node.seals, 0);
      expect(portal.checkpoints, [1]);

      portal.broken.clear();
      expect((await backup.backUpNow()).state, VaultBackupState.backedUp);
      expect(node.imports, isNotEmpty);
      expect(node.seals, greaterThan(0));
    });

    test('says whether trying again can help', () async {
      Matcher fails({required bool unreachable}) => throwsA(
            isA<VaultBackupException>()
                .having((e) => e.unreachable, 'unreachable', unreachable),
          );
      final backup = service();
      portal.broken['cloud-vault/drives'] = () => http.Response('', 502);
      await expectLater(backup.restorable(), fails(unreachable: true));
      portal.broken['cloud-vault/drives'] =
          () => http.Response('{"error":"No"}', 403);
      await expectLater(backup.restorable(), fails(unreachable: false));
      portal.broken['cloud-vault/drives'] = () => http.Response('', 401);
      await expectLater(backup.restorable(), fails(unreachable: false));
    });

    test('fails when the drive could not be read, or there is none', () async {
      node.importError = const AtomicError(
        kind: ErrorKind.other,
        message: 'wrong key',
      );
      await expectLater(
        service().restore(home),
        throwsA(
          isA<VaultBackupException>().having(
            (e) => e.message,
            'message',
            'wrong key',
          ),
        ),
      );
      await expectLater(
        service().restore('did:ad:unknown'),
        throwsA(isA<VaultBackupException>()),
      );
      await session.clear();
      await expectLater(
        service().restore(home),
        throwsA(
          isA<VaultBackupException>().having(
            (e) => e.state,
            'state',
            VaultBackupState.signedOut,
          ),
        ),
      );
    });
  });
}
