import 'dart:io';

import 'package:atomic_chat/atomic_chat.dart';
import 'package:atomic_sync_flutter/bridge/api/simple/drive.dart' as native;
import 'package:atomic_sync_ui/atomic_sync_ui.dart';
import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:http/http.dart' as http;
import 'package:path_provider/path_provider.dart';

import 'account_store.dart';
import 'atomic_client.dart';

typedef ImportVaultDrive = Future<int> Function({
  required String agentSubject,
  required String driveSubject,
  required String drivePseudonym,
  required String envelope,
  required int keyEpoch,
  required String directory,
});

/// A row identifies the backup the person picked. It holds no session or
/// decryption material. Revalidate it against a fresh listing before use.
class _Backup extends AccountDrive {
  const _Backup({
    required super.subject,
    required super.name,
    super.emoji,
    super.bytes,
    required super.lastBackup,
    required this.agent,
    required this.portal,
    required this.pseudonym,
    required this.epoch,
  }) : super(canRestore: true);

  final String agent;
  final Uri portal;
  final String pseudonym;
  final int epoch;
}

String? _text(Object? value) =>
    value is String && value.trim().isNotEmpty ? value.trim() : null;

/// The portal has used both Unix seconds and milliseconds.
DateTime? vaultBackupTime(Object? value) {
  if (value is! num || !value.isFinite || value <= 0) return null;
  final ms = value > 100000000000 ? value : value * 1000;
  if (ms > 8640000000000000) return null;
  return DateTime.fromMillisecondsSinceEpoch(ms.toInt());
}

// Match atomic_lib::host::profiles::agent_key, including the two base64
// alphabets used by older and newer clients. Drive IDs are case sensitive.
String _agentKey(String subject) {
  final id = subject.trim().split(RegExp('[?#]')).first;
  final key = id.replaceFirst(
    RegExp(
        r'^(?:(?:atomic:|did:ad:)agent:|(?:https?://[^/]+|internal:(?:[^/]+:)?)/agents/)'),
    '',
  );
  if (key == id) return id;
  return key
      .replaceFirst(RegExp(r'=+$'), '')
      .replaceAll('-', '+')
      .replaceAll('_', '/');
}

/// Account membership is only a way to discover a drive. No account entry
/// becomes a local drive until the native store has read and verified it.
class AccountDrives {
  const AccountDrives({
    this.activeAgent = AtomicClient.activeAgentSubject,
    this.readSession = AccountStore.read,
    this.renewSession = AccountStore.renewExpired,
    this.importDrive = native.restoreVaultDrive,
    this.tempDirectory = getTemporaryDirectory,
    this.client,
  });

  final Future<String?> Function() activeAgent;
  final Future<String?> Function() readSession;
  final Future<bool> Function() renewSession;
  final ImportVaultDrive importDrive;
  final Future<Directory> Function() tempDirectory;
  final http.Client Function()? client;

  Future<List<AccountDrive>?> list() =>
      _withAccount((api, subject, _) => _catalog(api, subject));

  /// Renew once if the account session expired while the list was open.
  /// A renewed session must pass the same checks as a newly opened picker.
  Future<T?> _withAccount<T extends Object>(
    Future<T> Function(AtomicAccountClient, String agent, String session) run,
  ) async {
    for (var attempt = 0;; attempt++) {
      final session = await readSession();
      if (session == null) return null;
      final subject = await activeAgent();
      if (subject == null) return null;
      final origin = AtomicAccountClient.sessionOrigin(session);
      final api =
          AtomicAccountClient(origin.toString(), client: client?.call());
      try {
        api.restoreSession(session);
        final result = await run(api, subject, session);
        await _checkScope(session, subject);
        return result;
      } on StateError catch (e) {
        if (attempt != 0 || e.message != AtomicAccountClient.sessionExpired) {
          rethrow;
        }
        await _checkScope(session, subject);
        await renewSession();
      } finally {
        api.close();
      }
    }
  }

  Future<void> _checkScope(String session, String subject) async {
    if (await readSession() != session || await activeAgent() != subject) {
      throw const AccountDriveIdentityMismatch();
    }
  }

  Future<List<AccountDrive>> _catalog(
      AtomicAccountClient api, String subject) async {
    final me = await api.account();
    final linked = _text(me['linked_agent']);
    final agentKey = _agentKey(subject);
    bool mine(Object? owner) => owner is String && _agentKey(owner) == agentKey;
    if (linked != null && !mine(linked)) {
      throw const AccountDriveIdentityMismatch();
    }

    final getCatalog = api.driveCatalog();
    final getVault = api.vaultDrives();
    await Future.wait<Object>([getCatalog, getVault]);
    final catalog = await getCatalog;
    final vault = await getVault;
    final removed = {
      for (final id in (catalog['removed'] as List).cast<String>())
        driveKey(id): id,
    };
    final entries = <String, Map<String, dynamic>>{};
    final backups = <String, ({DateTime time, Map<String, dynamic> row})>{};
    void add(Map<String, dynamic> row, {bool fromVault = false}) {
      final id = row['drive_subject'] as String;
      final key = driveKey(id);
      if (key.isEmpty || removed.containsKey(key)) return;
      final entry = entries.putIfAbsent(key, () => {'drive_subject': id});
      entry['drive_name'] ??= _text(row['drive_name']);
      entry['drive_emoji'] ??= _text(row['drive_emoji']);
      final time = vaultBackupTime(row['last_backup_at']);
      if (fromVault &&
          !kIsWeb &&
          mine(row['agent_subject']) &&
          (id.startsWith('atomic:') || id.startsWith('did:ad:')) &&
          time != null &&
          _text(row['drive_pseudonym']) != null) {
        final previous = backups[key];
        if (previous == null || time.isAfter(previous.time)) {
          backups[key] = (time: time, row: row);
        }
      }
    }

    for (final row
        in (catalog['drives'] as List).cast<Map<String, dynamic>>()) {
      add(row);
    }
    for (final row in vault) {
      final status = (row['status'] as String).toLowerCase();
      if (status == 'active' || status == 'suspended') {
        add(row, fromVault: true);
      }
    }
    final rows = <AccountDrive>[
      for (final id in removed.values)
        AccountDrive(subject: id, name: '', canRestore: false, removed: true),
    ];
    for (final entry in entries.entries) {
      final row = entry.value;
      final backup = backups[entry.key]?.row;
      final name = _text(row['drive_name']) ?? '';
      final emoji = _text(row['drive_emoji']);
      if (backup == null) {
        rows.add(AccountDrive(
            subject: row['drive_subject'] as String,
            name: name,
            emoji: emoji,
            canRestore: false));
        continue;
      }
      rows.add(_Backup(
          subject: backup['drive_subject'] as String,
          name: name,
          emoji: emoji,
          bytes: backup['used_bytes'] as int?,
          lastBackup: backups[entry.key]!.time,
          portal: api.origin,
          agent: subject,
          pseudonym: backup['drive_pseudonym'] as String,
          epoch: backup['key_epoch'] as int? ?? 1));
    }
    return rows;
  }

  /// A dismissed and reopened picker must not start a second import into the
  /// same store. Only the picker which started this download may navigate.
  static bool _restoring = false;

  Future<int> restore(
      AccountDrive drive, void Function(int, int) progress) async {
    if (drive is! _Backup || _restoring) {
      throw StateError('Cannot restore this drive now.');
    }
    _restoring = true;
    try {
      final missing = await _withAccount((api, subject, session) async {
        if (api.origin != drive.portal || subject != drive.agent) {
          throw const AccountDriveIdentityMismatch();
        }
        final rows = await _catalog(api, subject);
        final fresh = rows.whereType<_Backup>().firstWhere(
              (b) =>
                  b.subject == drive.subject && b.pseudonym == drive.pseudonym,
              orElse: () =>
                  throw StateError('This backup is no longer available.'),
            );
        await _checkScope(session, subject);
        return _download(api, session, fresh, progress);
      });
      if (missing == null) throw const AccountDriveIdentityMismatch();
      return missing;
    } finally {
      _restoring = false;
    }
  }

  Future<int> _download(AtomicAccountClient api, String session, _Backup drive,
      void Function(int, int) progress) async {
    final id = drive.pseudonym;
    final key = await api.vaultKey(id);
    if (key.keyEpoch != drive.epoch) {
      throw StateError('The backup key changed.');
    }
    final temp = await tempDirectory();
    for (var attempt = 0;; attempt++) {
      final objects = await api.vaultObjects(id);
      // After a key rotation a checkpoint may cover an old segment. Only
      // the native importer can determine which history is still necessary.
      if (objects.isEmpty || objects.any((o) => o.keyEpoch > key.keyEpoch)) {
        throw StateError('The backup is incomplete.');
      }
      final dir = await temp.createTemp('atomic-vault-');
      try {
        progress(0, objects.length);
        // Only ciphertext reaches disk. The client validates each relative
        // object path and length before a completed batch can be imported.
        await api.downloadVaultObjects(id, objects, (object, bytes) async {
          final file = File('${dir.path}/${object.key}');
          await file.parent.create(recursive: true);
          final sink = file.openWrite();
          try {
            await sink.addStream(bytes);
          } finally {
            await sink.close();
          }
        }, onProgress: progress);
        await _checkScope(session, drive.agent);
        return await importDrive(
            agentSubject: drive.agent,
            driveSubject: drive.subject,
            drivePseudonym: id,
            envelope: key.envelope,
            keyEpoch: key.keyEpoch,
            directory: dir.path);
      } on StateError catch (e) {
        // The service can discard covered history between listing and
        // signing. Re-list once and never mix two listings in one directory.
        if (attempt != 0 ||
            e.message != AtomicAccountClient.vaultListingChanged) {
          rethrow;
        }
        await _checkScope(session, drive.agent);
      } finally {
        await dir.delete(recursive: true);
      }
    }
  }
}
