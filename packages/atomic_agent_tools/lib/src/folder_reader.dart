import 'dart:async';
import 'dart:convert';
import 'dart:ffi' as ffi;
import 'dart:io';
import 'dart:isolate';
import 'dart:math' as math;
import 'dart:typed_data';

import 'package:crypto/crypto.dart';
import 'package:ffi/ffi.dart';

/// Why a folder or file was not read, in words for the person.
class FolderException implements Exception {
  const FolderException(this.message);
  final String message;
  @override
  String toString() => message;
}

/// How much is read at once.
class FolderLimits {
  const FolderLimits({
    this.entries = 300,
    this.depth = 12,
    this.files = 20000,
    this.hits = 40,
    this.searchedFileBytes = 1024 * 1024,
    this.searchedBytes = 64 * 1024 * 1024,
    this.textBytes = 5 * 1024 * 1024,
    this.mediaBytes = 30 * 1024 * 1024,
    this.pageCharacters = 20000,
    this.time = const Duration(seconds: 15),
  });

  /// Entries in one answer of a listing.
  final int entries;

  /// Folders within folders that a search goes into.
  final int depth;

  /// Files a search looks at.
  final int files;

  /// Files a search returns.
  final int hits;

  /// The largest file whose text a search reads, and the most it reads in all.
  final int searchedFileBytes;
  final int searchedBytes;

  /// The largest text file, and image or PDF, that is read.
  final int textBytes;
  final int mediaBytes;

  /// Characters of text in one answer.
  final int pageCharacters;

  /// After this a search stops with what it has, and other work fails.
  final Duration time;
}

enum FolderFileKind { text, image, pdf }

/// A file that was read from a linked folder.
class FolderFile {
  const FolderFile({
    required this.folder,
    required this.path,
    required this.kind,
    required this.mediaType,
    required this.modified,
    required this.sha256,
    required this.bytes,
  });

  /// The linked folder's id.
  final String folder;

  /// Relative to the folder, with `/`.
  final String path;
  final FolderFileKind kind;
  final String mediaType;
  final DateTime modified;

  /// Of [bytes], in hex: differs from that of an earlier copy when the file
  /// was changed.
  final String sha256;

  /// The whole file.
  final Uint8List bytes;

  String get name => path.split('/').last;
}

/// Runs [job] on an isolate of its own, which is stopped after [time]: a file
/// on a network or cloud disk can keep a read waiting for ever.
Future<T> runFolderJob<T>(T Function() job, Duration time) async {
  final port = ReceivePort();
  Isolate? isolate;
  try {
    isolate = await Isolate.spawn(_run<T>, (port.sendPort, job),
        onError: port.sendPort, onExit: port.sendPort);
    final answer = await port.first.timeout(time);
    return switch (answer) {
      (true, final T value) => value,
      (false, final String message) => throw FolderException(message),
      _ => throw const FolderException('The folder could not be read.'),
    };
  } on TimeoutException {
    throw FolderException('This took longer than ${time.inSeconds} seconds '
        'and was stopped. The disk may be slow or offline.');
  } finally {
    isolate?.kill(priority: Isolate.immediate);
    port.close();
  }
}

void _run<T>((SendPort, T Function()) work) {
  final (port, job) = work;
  (bool, Object?) answer;
  try {
    answer = (true, job());
  } on FolderException catch (e) {
    answer = (false, e.message);
  } on FileSystemException catch (e) {
    answer = (
      false,
      'The system did not allow this: ${e.osError?.message ?? e.message}.'
    );
  }
  Isolate.exit(port, answer);
}

const _skippedFolders = {
  'node_modules',
  'bower_components',
  '__pycache__',
  'pods',
  'deriveddata',
  'venv',
  'keychains',
  r'$recycle.bin',
  'system volume information',
};

final _skippedNames = RegExp(
    r'(\.(env|pem|key|p12|pfx|p8|ppk|jks|keystore|kdbx?|agekey|ovpn'
    r'|keychain(-db)?|1pux|photoslibrary|app)$)'
    r'|^id_(rsa|dsa|ecdsa|ed25519)'
    r'|^(credentials|secrets?|client_secret.*|service[-_]?account.*)'
    r'\.(json|ya?ml|toml|txt|ini)$'
    r'|^env\.',
    caseSensitive: false);

/// Whether [name] is never shown or read: hidden, likely to hold secrets, or a
/// folder full of files nobody asks about.
bool isSkippedName(String name) =>
    name.startsWith('.') ||
    _skippedFolders.contains(name.toLowerCase()) ||
    _skippedNames.hasMatch(name);

/// The parts of [path], which must stay under its folder.
List<String> relativeParts(String path, {bool? windows}) {
  final win = windows ?? Platform.isWindows;
  if (path.contains('\u0000') ||
      path.startsWith('/') ||
      path.startsWith('~') ||
      (win && (path.contains(':') || path.startsWith(r'\')))) {
    throw const FolderException(
        'Use a path inside the linked folder, such as "plans/ground.pdf".');
  }
  final parts = [
    for (final p in path.split(win ? RegExp(r'[/\\]') : '/'))
      if (p.isNotEmpty && p != '.') p,
  ];
  if (parts.contains('..')) {
    throw const FolderException('A path cannot leave the linked folder.');
  }
  return parts;
}

final _sep = Platform.pathSeparator;

/// Where [path] under [root] really is. Throws when that is outside [root],
/// also through a symbolic link, or not to be read.
({String real, List<String> parts}) _locate(String root, String path) {
  final parts = relativeParts(path);
  void check(Iterable<String> names) {
    for (final name in names) {
      if (isSkippedName(name)) {
        throw FolderException('"$name" is not read: it is hidden, or may hold '
            'passwords or keys.');
      }
    }
  }

  check(parts);
  final base = _realRoot(root);
  final full = [base == _sep ? '' : base, ...parts].join(_sep);
  if (FileSystemEntity.typeSync(full) == FileSystemEntityType.notFound) {
    if (parts.isNotEmpty) {
      final placeholder = [
        ...full.split(_sep)..removeLast(),
        '.${parts.last}.icloud',
      ].join(_sep);
      if (File(placeholder).existsSync()) throw _notDownloaded(parts.last);
    }
    throw FolderException('There is no "${parts.join('/')}" in this folder.');
  }
  final real = File(full).resolveSymbolicLinksSync();
  if (real != base && !real.startsWith('$base$_sep')) {
    throw const FolderException(
        'This is a link to a place outside the linked folder.');
  }
  check(real.substring(base.length).split(_sep).where((p) => p.isNotEmpty));
  return (real: real, parts: parts);
}

String _realRoot(String root) {
  if (!Directory(root).existsSync()) {
    throw const FolderException('The linked folder is not there any more. It '
        'may have been moved, or its disk is not connected.');
  }
  return Directory(root).resolveSymbolicLinksSync();
}

FolderException _notDownloaded(String name) =>
    FolderException('"$name" is in the cloud but not on this computer yet. Ask '
        'the person to download it first, for example by opening it.');

typedef _LstatC = ffi.Int Function(ffi.Pointer<Utf8>, ffi.Pointer<ffi.Uint8>);
typedef _LstatDart = int Function(ffi.Pointer<Utf8>, ffi.Pointer<ffi.Uint8>);

final _LstatDart? _lstat = () {
  if (!Platform.isMacOS) return null;
  final process = ffi.DynamicLibrary.process();
  final name =
      ffi.Abi.current() == ffi.Abi.macosX64 ? r'lstat$INODE64' : 'lstat';
  return process.providesSymbol(name)
      ? process.lookupFunction<_LstatC, _LstatDart>(name)
      : null;
}();

/// `st_flags` of [path] on macOS, without opening it; 0 when unknown.
int macFileFlags(String path) {
  final lstat = _lstat;
  if (lstat == null) return 0;
  final name = path.toNativeUtf8();
  final stat = calloc<ffi.Uint8>(256);
  try {
    if (lstat(name, stat) != 0) return 0;
    // sys/stat.h: `st_flags` of the 64-bit inode struct.
    return (stat + 116).cast<ffi.Uint32>().value;
  } finally {
    calloc.free(stat);
    malloc.free(name);
  }
}

/// Whether [path] is only a placeholder of iCloud Drive, Dropbox or the like:
/// opening it would wait for a download (`SF_DATALESS`).
bool isInCloudOnly(String path) => macFileFlags(path) & 0x40000000 != 0;

String _iso(DateTime t) => t.toUtc().toIso8601String();

/// One entry of a folder, or null for one that is not shown.
({Map<String, Object?> json, bool folder})? _entry(
    FileSystemEntity e, String base) {
  final name = e.path.substring(e.path.lastIndexOf(_sep) + 1);
  if (name.startsWith('.') && name.endsWith('.icloud') && name.length > 8) {
    final real = name.substring(1, name.length - 7);
    return isSkippedName(real)
        ? null
        : (
            json: {'name': real, 'type': 'file', 'inCloudOnly': true},
            folder: false
          );
  }
  if (isSkippedName(name)) return null;
  if (e is Link) {
    try {
      final real = e.resolveSymbolicLinksSync();
      if (!real.startsWith('$base$_sep') ||
          real.substring(base.length + 1).split(_sep).any(isSkippedName)) {
        return null;
      }
    } on FileSystemException {
      return null;
    }
  }
  final stat = FileStat.statSync(e.path);
  if (stat.type == FileSystemEntityType.directory) {
    return (json: {'name': name, 'type': 'folder'}, folder: true);
  }
  if (stat.type != FileSystemEntityType.file) return null;
  return (
    json: {
      'name': name,
      'type': 'file',
      'size': stat.size,
      'modified': _iso(stat.modified),
      if (isInCloudOnly(e.path)) 'inCloudOnly': true,
    },
    folder: false
  );
}

/// The entries of [path] under [root], folders first, from [offset].
Map<String, Object?> listFolder(
    String root, String path, int offset, FolderLimits limits) {
  final at = _locate(root, path);
  final base = _realRoot(root);
  if (!FileSystemEntity.isDirectorySync(at.real)) {
    throw FolderException('"${at.parts.join('/')}" is a file, not a folder.');
  }
  if (isInCloudOnly(at.real)) {
    throw _notDownloaded(at.parts.isEmpty ? 'The folder' : at.parts.last);
  }
  var skipped = 0;
  final all = <({Map<String, Object?> json, bool folder})>[];
  for (final e in Directory(at.real).listSync(followLinks: false)) {
    final entry = _entry(e, base);
    entry == null ? skipped++ : all.add(entry);
  }
  all.sort((a, b) {
    if (a.folder != b.folder) return a.folder ? -1 : 1;
    return '${a.json['name']}'
        .toLowerCase()
        .compareTo('${b.json['name']}'.toLowerCase());
  });
  final from = offset.clamp(0, all.length);
  final to = math.min(from + limits.entries, all.length);
  return {
    'path': at.parts.join('/'),
    'entries': [for (final e in all.sublist(from, to)) e.json],
    'total': all.length,
    if (to < all.length) 'nextOffset': to,
    if (skipped > 0) 'notShown': skipped,
  };
}

/// Files under [path] whose name or text holds [query] (any case).
Map<String, Object?> searchFolder(
    String root, String path, String query, FolderLimits limits) {
  final clock = Stopwatch()..start();
  final at = _locate(root, path);
  final base = _realRoot(root);
  final wanted = query.toLowerCase();
  final hits = <Map<String, Object?>>[];
  var files = 0, bytes = 0, unread = 0;
  String? stopped;
  final todo = <(String, int)>[(at.real, 0)];
  walk:
  while (todo.isNotEmpty) {
    final (folder, depth) = todo.removeAt(0);
    if (isInCloudOnly(folder)) {
      unread++;
      continue;
    }
    final List<FileSystemEntity> entries;
    try {
      entries = FileSystemEntity.isDirectorySync(folder)
          ? (Directory(folder).listSync(followLinks: false)
            ..sort((a, b) => a.path.compareTo(b.path)))
          : [File(folder)];
    } on FileSystemException {
      unread++;
      continue;
    }
    for (final e in entries) {
      if (clock.elapsed > limits.time) {
        stopped = 'time';
        break walk;
      }
      // Links are not followed: they can go round in circles.
      if (e is Link) continue;
      final entry = _entry(e, base);
      if (entry == null) continue;
      if (entry.folder) {
        if (depth < limits.depth) {
          todo.add((e.path, depth + 1));
        } else {
          stopped ??= 'depth';
        }
        continue;
      }
      if (++files > limits.files) {
        stopped = 'files';
        break walk;
      }
      final name = '${entry.json['name']}';
      final matches = <Map<String, Object?>>[];
      final size = entry.json['size'] as int? ?? 0;
      if (entry.json['inCloudOnly'] == true) {
        unread++;
      } else if (_mayBeText(name)) {
        if (size > limits.searchedFileBytes ||
            bytes + size > limits.searchedBytes) {
          unread++;
        } else {
          try {
            bytes += size;
            final text = _decode(File(e.path).readAsBytesSync());
            if (text != null && text.toLowerCase().contains(wanted)) {
              final lines = const LineSplitter().convert(text);
              for (var i = 0; i < lines.length && matches.length < 3; i++) {
                final where = lines[i].toLowerCase().indexOf(wanted);
                if (where < 0) continue;
                final from = math.max(0, where - 80);
                matches.add({
                  'line': i + 1,
                  'text': lines[i]
                      .substring(from, math.min(lines[i].length, from + 240))
                      .trim(),
                });
              }
            }
          } on FileSystemException {
            unread++;
          }
        }
      }
      if (matches.isEmpty && !name.toLowerCase().contains(wanted)) continue;
      if (hits.length == limits.hits) {
        stopped = 'results';
        break walk;
      }
      final parent = e.parent.path;
      final under = parent == base ? '' : parent.substring(base.length + 1);
      hits.add({
        'path': [
          ...under.split(_sep).where((p) => p.isNotEmpty),
          name,
        ].join('/'),
        ...entry.json..remove('name'),
        if (matches.isNotEmpty) 'matches': matches,
      });
    }
  }
  return {
    'files': hits,
    'searched': math.min(files, limits.files),
    if (unread > 0) 'textNotSearched': unread,
    if (stopped != null)
      'incomplete': switch (stopped) {
        'time' => 'Stopped after ${limits.time.inSeconds} seconds.',
        'files' => 'Stopped after ${limits.files} files.',
        'depth' => 'Folders deeper than ${limits.depth} were left out.',
        _ => 'Only the first ${limits.hits} files are shown.',
      },
  };
}

/// Reads the file [path] under [root].
({
  String path,
  FolderFileKind kind,
  String mediaType,
  DateTime modified,
  String sha256,
  Uint8List bytes,
  String? text,
}) readFolderFile(String root, String path, FolderLimits limits) {
  final at = _locate(root, path);
  final name = at.parts.isEmpty ? '' : at.parts.last;
  // Not a pipe or a device, which would never end.
  if (FileSystemEntity.typeSync(at.real) != FileSystemEntityType.file) {
    throw FolderException(
        '"${at.parts.join('/')}" is not a file. Use list_folder for a folder.');
  }
  if (isInCloudOnly(at.real)) throw _notDownloaded(name);
  final file = File(at.real).openSync();
  try {
    final size = file.lengthSync();
    final head = file.readSync(math.min(size, 16));
    final media = _media(head, name);
    final limit = media == null ? limits.textBytes : limits.mediaBytes;
    if (size > limit) {
      throw FolderException('"$name" is too large to read '
          '(${(size / 1024 / 1024).toStringAsFixed(1)} MB; at most '
          '${limit ~/ (1024 * 1024)} MB).');
    }
    file.setPositionSync(0);
    final bytes = file.readSync(size);
    final text = media == null ? _decode(bytes) : null;
    if (media == null && text == null) {
      throw FolderException('"$name" is not text, an image or a PDF, so it '
          'cannot be read here.');
    }
    return (
      path: at.parts.join('/'),
      kind: media?.$1 ?? FolderFileKind.text,
      mediaType: media?.$2 ?? _textType(name),
      modified: File(at.real).lastModifiedSync(),
      sha256: '${sha256.convert(bytes)}',
      bytes: bytes,
      text: text,
    );
  } finally {
    file.closeSync();
  }
}

(FolderFileKind, String)? _media(Uint8List head, String name) {
  bool starts(List<int> magic, [int at = 0]) =>
      head.length >= at + magic.length &&
      [for (final (i, b) in magic.indexed) head[at + i] == b]
          .every((same) => same);
  final ascii = latin1.decode(head);
  if (ascii.startsWith('%PDF-')) return (FolderFileKind.pdf, 'application/pdf');
  final type = starts([0xff, 0xd8, 0xff])
      ? 'image/jpeg'
      : starts([0x89, 0x50, 0x4e, 0x47])
          ? 'image/png'
          : ascii.startsWith('GIF8')
              ? 'image/gif'
              : ascii.startsWith('RIFF') && ascii.startsWith('WEBP', 8)
                  ? 'image/webp'
                  : starts([0x49, 0x49, 0x2a, 0]) ||
                          starts([0x4d, 0x4d, 0, 0x2a])
                      ? 'image/tiff'
                      : ascii.length >= 12 &&
                              ascii.startsWith('ftyp', 4) &&
                              const {'heic', 'heix', 'mif1', 'msf1', 'heif'}
                                  .contains(ascii.substring(8, 12))
                          ? 'image/heic'
                          : null;
  return type == null ? null : (FolderFileKind.image, type);
}

String _ext(String name) {
  final dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.substring(dot + 1).toLowerCase();
}

String _textType(String name) => switch (_ext(name)) {
      'md' || 'markdown' => 'text/markdown',
      'csv' => 'text/csv',
      'json' || 'geojson' => 'application/json',
      'html' || 'htm' => 'text/html',
      'xml' => 'application/xml',
      'svg' => 'image/svg+xml',
      _ => 'text/plain',
    };

/// Not worth opening in a search: known not to be text.
bool _mayBeText(String name) => !const {
      'jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'heif', 'tif', 'tiff', //
      'bmp', 'ico', 'psd', 'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx',
      'pages', 'numbers', 'zip', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'dmg',
      'iso', 'mp3', 'm4a', 'wav', 'flac', 'mp4', 'mov', 'avi', 'mkv', 'webm',
      'exe', 'dll', 'so', 'dylib', 'o', 'a', 'class', 'jar', 'wasm', 'woff',
      'woff2', 'ttf', 'otf', 'sqlite', 'db', 'dwg', 'glb', 'skp', 'rvt', //
    }.contains(_ext(name));

/// [bytes] as text (UTF-8, UTF-16 with a mark, else Latin-1); null when they
/// are not text.
String? _decode(Uint8List bytes) {
  if (bytes.length >= 2 &&
      ((bytes[0] == 0xff && bytes[1] == 0xfe) ||
          (bytes[0] == 0xfe && bytes[1] == 0xff))) {
    final little = bytes[0] == 0xff;
    return String.fromCharCodes([
      for (var i = 2; i + 1 < bytes.length; i += 2)
        little ? bytes[i] | bytes[i + 1] << 8 : bytes[i] << 8 | bytes[i + 1],
    ]);
  }
  final start = math.min(bytes.length, 8192);
  var control = 0;
  for (var i = 0; i < start; i++) {
    final b = bytes[i];
    if (b == 0) return null;
    if (b < 32 && b != 9 && b != 10 && b != 13 && b != 12 && b != 27) control++;
  }
  if (control * 20 > start) return null;
  try {
    return utf8.decode(bytes);
  } on FormatException {
    return latin1.decode(bytes);
  }
}
