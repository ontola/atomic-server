import 'dart:async';
import 'dart:convert';

import 'package:atomic_chat/atomic_chat.dart' show TaskItem;
import 'package:flutter/foundation.dart';
import 'package:wear_sync/wear_sync.dart';

import 'atomic_client.dart';

/// Keeps the watch's copy of My tasks up to date and applies what was checked
/// off there. Enable with --dart-define=ATOMIC_WEAR=true.
class WatchTasks {
  WatchTasks({
    this.wear = const WearSync(),
    Future<String?> Function()? agent,
    this.tasks = AtomicClient.myTasks,
    this.checkOff = AtomicClient.checkOffTask,
    this.now = DateTime.now,
    bool? enabled,
  })  : agent = agent ??
            (() async => (await AtomicClient.getActiveAgent())?.subject),
        enabled = enabled ??
            (const bool.fromEnvironment('ATOMIC_WEAR') &&
                !kIsWeb &&
                defaultTargetPlatform == TargetPlatform.android);

  final WearSync wear;
  final Future<String?> Function() agent;
  final Future<List<TaskItem>> Function() tasks;
  final Future<bool> Function(String subject, String id, int at) checkOff;
  final DateTime Function() now;
  final bool enabled;

  static const _maxRows = 200;

  /// A data item holds 100 KB.
  static const _maxBytes = 90000;

  Future<void> _last = Future.value();
  Timer? _soon;
  Timer? _later;

  /// A drive that is syncing changes the store many times a second.
  static const _quiet = Duration(seconds: 15);
  bool _connected = false;

  /// At sign-in and at every resume.
  void connect() {
    if (!enabled) return;
    if (!_connected) {
      _connected = true;
      AtomicClient.storeRevision.addListener(_storeChanged);
      unawaited(_guarded(() => wear.listen(_syncSoon)));
    }
    unawaited(sync());
  }

  void disconnect() {
    if (!_connected) return;
    _connected = false;
    _soon?.cancel();
    _soon = null;
    _later?.cancel();
    _later = null;
    AtomicClient.storeRevision.removeListener(_storeChanged);
    unawaited(_guarded(() => wear.listen(null)));
  }

  /// Empties the watch, after any sync that is still running.
  Future<void> signOut() async {
    disconnect();
    if (enabled) await _enqueue(wear.clear);
  }

  void _syncSoon() => _soon ??= Timer(const Duration(seconds: 1), () {
        _soon = null;
        unawaited(sync());
      });

  /// The first change is shared soon, those right after it together.
  void _storeChanged() {
    if (_later != null) {
      _again = true;
      return;
    }
    _again = false;
    _syncSoon();
    _later = Timer(_quiet, () {
      _later = null;
      if (_again) _storeChanged();
    });
  }

  bool _again = false;

  /// Applies the checks of the watch, then publishes the list. Never throws.
  Future<void> sync() async {
    if (enabled) await _enqueue(_sync);
  }

  Future<void> _enqueue(Future<void> Function() run) =>
      _last = _last.then((_) => _guarded(run));

  Future<void> _guarded(Future<void> Function() run) async {
    try {
      await run();
    } catch (e) {
      debugPrint('[watch] $e');
    }
  }

  Future<void> _sync() async {
    // Counts and times only, never titles: the first question when the watch
    // stays empty is whether the phone shared a list.
    final clock = Stopwatch()..start();
    debugPrint('[watch] sync');
    final owner = await agent();
    if (owner == null || owner.isEmpty) {
      debugPrint('[watch] nothing shared: not signed in');
      return;
    }

    final expired =
        now().subtract(const Duration(days: 30)).millisecondsSinceEpoch;
    final handled = <String>[];
    final mine = <({String path, String check, String id, int at})>[];
    for (final MapEntry(key: path, :value) in (await wear.checks()).entries) {
      try {
        final item = jsonDecode(value) as Map;
        final at = item['at'] as int;
        if (item['owner'] == owner) {
          mine.add((
            path: path,
            check: item['check'] as String,
            id: item['id'] as String,
            at: at
          ));
        } else if (at < expired) {
          handled.add(path);
        }
      } catch (_) {
        handled.add(path); // Not a check: it would stay forever.
      }
    }
    mine.sort((a, b) => a.at.compareTo(b.at));
    var changed = false;
    for (final item in mine) {
      try {
        if (await checkOff(item.id, item.check, item.at)) changed = true;
        handled.add(item.path);
      } catch (e) {
        debugPrint('[watch] check failed: $e');
        if (item.at < expired) handled.add(item.path);
      }
    }
    if (changed) AtomicClient.notifyStoreChanged();

    final open = await tasks();
    // Another account signed in meanwhile: these are not its tasks.
    if (await agent() != owner) return;
    await wear.publish(listJson(owner, open));
    debugPrint('[watch] shared ${open.length} tasks, handled '
        '${handled.length} checks in ${clock.elapsedMilliseconds} ms');
    // Last, or the watch would briefly show a checked task as open again.
    for (final path in handled) {
      await wear.remove(path);
    }
  }

  @visibleForTesting
  static String listJson(String owner, List<TaskItem> tasks) {
    final rows = <Map<String, String>>[];
    var bytes = 0;
    for (final task in tasks.take(_maxRows)) {
      final row = {
        'id': task.subject,
        'title': String.fromCharCodes(task.title.runes.take(80)),
        'due': task.due,
        'progress': task.progress,
      };
      bytes += utf8.encode(jsonEncode(row)).length + 1;
      if (bytes > _maxBytes) break;
      rows.add(row);
    }
    return jsonEncode({'owner': owner, 'count': tasks.length, 'rows': rows});
  }
}
