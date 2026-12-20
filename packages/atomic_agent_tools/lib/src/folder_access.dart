import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

import 'folder_reader.dart' show FolderException;

/// A folder the person chose: its path, and on macOS the bookmark that opens
/// it again after a restart.
typedef GrantedFolder = ({String path, Uint8List? bookmark});

/// How the app gets at a folder outside its own.
abstract class FolderAccess {
  const FolderAccess();

  /// macOS through this package's plugin, plain paths on Windows and Linux,
  /// and null on phones and the web, where folders are not offered.
  /// [pickPath] is the folder dialog for Windows and Linux (for example
  /// `file_picker`'s `getDirectoryPath`); this package has none there.
  static FolderAccess? forPlatform({Future<String?> Function()? pickPath}) {
    if (kIsWeb) return null;
    if (Platform.isMacOS) return const MacFolderAccess();
    if (Platform.isWindows || Platform.isLinux) {
      return PathFolderAccess(pickPath);
    }
    return null;
  }

  /// Lets the person choose a folder; null when they cancel.
  Future<GrantedFolder?> pick();

  /// Opens a folder chosen before. The path may have changed (it was moved),
  /// and a new bookmark replaces the old one when there is one. Throws a
  /// [FolderException] when the folder cannot be opened any more.
  Future<GrantedFolder> open(String path, Uint8List? bookmark);

  /// Gives up the access that [open] got.
  Future<void> close(String path);
}

/// Folders by path, where the system does not guard them per app.
class PathFolderAccess extends FolderAccess {
  const PathFolderAccess([this.pickPath]);
  final Future<String?> Function()? pickPath;

  @override
  Future<GrantedFolder?> pick() async {
    final pickPath = this.pickPath;
    if (pickPath == null) {
      throw const FolderException('This app cannot open a folder dialog.');
    }
    final path = await pickPath();
    return path == null ? null : (path: path, bookmark: null);
  }

  @override
  Future<GrantedFolder> open(String path, Uint8List? bookmark) async =>
      (path: path, bookmark: null);

  @override
  Future<void> close(String path) async {}
}

/// Folders on macOS: the system's dialog gives the app access, and a
/// security-scoped bookmark keeps it, also in the sandbox. See the README for
/// the entitlements.
class MacFolderAccess extends FolderAccess {
  const MacFolderAccess();
  static const _channel = MethodChannel('place.atomic/agent_tools/folders');

  static GrantedFolder _granted(Map<Object?, Object?> m) =>
      (path: m['path']! as String, bookmark: m['bookmark'] as Uint8List?);

  Future<T?> _call<T>(String method, [Object? arguments]) async {
    try {
      return await _channel.invokeMethod<T>(method, arguments);
    } on PlatformException catch (e) {
      throw FolderException(e.message ?? 'macOS did not open the folder.');
    }
  }

  @override
  Future<GrantedFolder?> pick() async {
    final m = await _call<Map<Object?, Object?>>('pick');
    return m == null ? null : _granted(m);
  }

  @override
  Future<GrantedFolder> open(String path, Uint8List? bookmark) async {
    if (bookmark == null) return (path: path, bookmark: null);
    return _granted((await _call<Map<Object?, Object?>>('open', bookmark))!);
  }

  @override
  Future<void> close(String path) => _call<void>('close', path);
}
