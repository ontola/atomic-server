import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:flutter/foundation.dart';

import 'folder_access.dart';
import 'folder_reader.dart';

/// A folder the person linked. It is read where it is; nothing is copied.
class LinkedFolder {
  const LinkedFolder(
      {required this.id,
      required this.name,
      required this.path,
      required this.linkedAt,
      this.bookmark});

  final String id;

  /// What the person and the model call it; no two are the same.
  final String name;
  final String path;
  final DateTime linkedAt;

  /// Opens the folder after a restart (macOS).
  final Uint8List? bookmark;

  Map<String, Object?> toJson() => {
        'id': id,
        'name': name,
        'path': path,
        'linkedAt': linkedAt.toUtc().toIso8601String(),
        if (bookmark case final b?) 'bookmark': base64Encode(b),
      };

  static LinkedFolder fromJson(Map<String, dynamic> m) => LinkedFolder(
      id: m['id'] as String,
      name: m['name'] as String,
      path: m['path'] as String,
      linkedAt: DateTime.parse(m['linkedAt'] as String),
      bookmark: m['bookmark'] is String
          ? base64Decode(m['bookmark'] as String)
          : null);
}

/// The folders the person linked on this device, kept in [file]. Notifies when
/// the list changes. Everything is read-only.
class LinkedFolders extends ChangeNotifier {
  LinkedFolders(
      {required this.file,
      required this.access,
      this.limits = const FolderLimits()});

  /// Where the list is kept. It stays on this device: the paths mean nothing
  /// elsewhere.
  final File file;
  final FolderAccess access;
  final FolderLimits limits;

  List<LinkedFolder> _folders = const [];
  final _open = <String, Future<String>>{};
  Future<void>? _loading;
  Future<void> _tail = Future.value();
  bool _disposed = false;

  /// Being unlinked: no longer read, also before the list is saved.
  final _ending = <String>{};

  /// The linked folders; empty until [load] is done.
  List<LinkedFolder> get folders => List.unmodifiable(_folders);

  /// Reads the list. The other methods do this themselves.
  Future<void> load() => _loading ??= _load();

  Future<void> _load() async {
    if (!await file.exists()) return;
    try {
      final json = jsonDecode(await file.readAsString()) as Map;
      _folders = [
        for (final f in json['folders'] as List)
          LinkedFolder.fromJson(Map<String, dynamic>.from(f as Map)),
      ];
    } on Object catch (e) {
      // Kept aside, so the next link does not write over it.
      debugPrint('[folders] the list of linked folders is unreadable: $e');
      await file.rename('${file.path}.unreadable');
    }
    if (!_disposed) notifyListeners();
  }

  Future<T> _serial<T>(Future<T> Function() change) {
    final result = _tail.then((_) async {
      await load();
      return change();
    });
    _tail = result.then((_) {}, onError: (Object _) {});
    return result;
  }

  Future<void> _save(List<LinkedFolder> folders) async {
    await file.parent.create(recursive: true);
    final temp = File('${file.path}.new');
    await temp.writeAsString(
        jsonEncode({
          'version': 1,
          'folders': [for (final f in folders) f.toJson()],
        }),
        flush: true);
    await temp.rename(file.path);
    _folders = folders;
    if (!_disposed) notifyListeners();
  }

  /// Lets the person choose a folder and links it; null when they cancel.
  Future<LinkedFolder?> link() async {
    final granted = await access.pick();
    return granted == null ? null : add(granted);
  }

  /// Links [granted], a folder the person chose in some other way. One that is
  /// linked already is given back as it is.
  Future<LinkedFolder> add(GrantedFolder granted) => _serial(() async {
        final path = _withoutSlash(granted.path);
        if (_isWholeHome(path)) {
          throw const FolderException('Choose a folder inside this one. '
              'This would give the assistant all your files.');
        }
        for (final f in _folders) {
          if (f.path == path) return f;
        }
        final base = path.split(RegExp(r'[/\\]')).last;
        var name = base;
        for (var n = 2; _folders.any((f) => f.name == name); n++) {
          name = '$base ($n)';
        }
        final random = Random.secure();
        final folder = LinkedFolder(
            id: [
              for (var i = 0; i < 8; i++)
                random.nextInt(256).toRadixString(16).padLeft(2, '0'),
            ].join(),
            name: name,
            path: path,
            linkedAt: DateTime.now(),
            bookmark: granted.bookmark);
        await _save([..._folders, folder]);
        return folder;
      });

  /// Ends the access to the folder [id]. The folder itself is left alone.
  Future<void> unlink(String id) async {
    _ending.add(id);
    try {
      await _serial(() async {
        if (!_folders.any((f) => f.id == id)) return;
        await _save([
          for (final f in _folders)
            if (f.id != id) f,
        ]);
      });
    } finally {
      _ending.remove(id);
    }
    // Not within [_serial]: a folder being opened waits for that itself.
    await _close(id);
  }

  Future<void> _close(String id) async {
    try {
      final path = await _open.remove(id);
      if (path != null) await access.close(path);
    } on FolderException {
      // It was not open.
    }
  }

  @override
  void dispose() {
    _disposed = true;
    for (final id in _open.keys.toList()) {
      unawaited(_close(id));
    }
    super.dispose();
  }

  static String _withoutSlash(String path) =>
      path.length > 1 && (path.endsWith('/') || path.endsWith(r'\'))
          ? path.substring(0, path.length - 1)
          : path;

  static bool _isWholeHome(String path) => RegExp(
          r'^(/|/Volumes|/(Users|home|root)(/[^/]+)?|[A-Za-z]:(\\(Users(\\[^\\]+)?)?)?)$')
      .hasMatch(path);

  LinkedFolder _folder(String id) => _folders.firstWhere(
      (f) => f.id == id && !_ending.contains(id),
      orElse: () =>
          throw const FolderException('This folder is not linked any more.'));

  /// The path of folder [id], with access to it.
  Future<String> _root(String id) async {
    await load();
    final folder = _folder(id);
    final opening = _open[id] ??=
        access.open(folder.path, folder.bookmark).then((granted) async {
      final path = _withoutSlash(granted.path);
      if (path != folder.path || granted.bookmark != null) {
        await _serial(() => _save([
              for (final f in _folders)
                f.id == id
                    ? LinkedFolder(
                        id: f.id,
                        name: f.name,
                        path: path,
                        linkedAt: f.linkedAt,
                        bookmark: granted.bookmark ?? f.bookmark)
                    : f,
            ]));
      }
      return granted.path;
    });
    try {
      return await opening;
    } on Object {
      if (identical(_open[id], opening)) unawaited(_open.remove(id));
      rethrow;
    }
  }

  /// [job] with the path of folder [id]. Its answer is dropped when the folder
  /// was unlinked meanwhile.
  Future<T> _read<T>(String id, T Function() Function(String root) job) async {
    final root = await _root(id);
    final answer =
        await runFolderJob(job(root), limits.time + const Duration(seconds: 5));
    _folder(id);
    return answer;
  }

  /// What is in [path] of folder [id]: `{path, entries, total, nextOffset?}`.
  Future<Map<String, Object?>> list(String id,
      {String path = '', int offset = 0}) {
    final limits = this.limits;
    return _read(id, (root) => () => listFolder(root, path, offset, limits));
  }

  /// Files of folder [id] with [query] in their name or text.
  Future<Map<String, Object?>> search(String id, String query,
      {String path = ''}) {
    final limits = this.limits;
    return _read(id, (root) => () => searchFolder(root, path, query, limits));
  }

  /// The file [path] of folder [id], and its text when it is text.
  Future<(FolderFile, String?)> read(String id, String path) async {
    final limits = this.limits;
    final f =
        await _read(id, (root) => () => readFolderFile(root, path, limits));
    return (
      FolderFile(
          folder: id,
          path: f.path,
          kind: f.kind,
          mediaType: f.mediaType,
          modified: f.modified,
          sha256: f.sha256,
          bytes: f.bytes),
      f.text
    );
  }
}
