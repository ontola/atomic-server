import 'dart:async';
import 'dart:convert';

import 'package:atomic_chat/atomic_chat.dart' show TaskItem;
import 'package:flutter/foundation.dart';
import 'package:wear_sync/wear_sync.dart';

import 'atomic_client.dart';
import 'new_task_ai.dart';

/// Keeps the watch's copy of My tasks up to date and applies what was checked
/// off, reopened, snoozed, skipped or added there. Enable with --dart-define=ATOMIC_WEAR=true.
class WatchTasks {
  WatchTasks({
    this.wear = const WearSync(),
    Future<String?> Function()? agent,
    this.tasks = AtomicClient.myTasks,
    this.checkOff = AtomicClient.checkOffTask,
    this.reopen = AtomicClient.reopenTask,
    this.snooze = AtomicClient.snoozeTask,
    this.skip = AtomicClient.skipTask,
    this.add = AtomicClient.addTask,
    this.flush = AtomicClient.flushDb,
    this.now = DateTime.now,
    NewTaskAi? ai,
    bool? enabled,
  })  : ai = ai ?? NewTaskAi(),
        agent = agent ??
            (() async => (await AtomicClient.getActiveAgent())?.subject),
        enabled = enabled ?? supported;

  /// Whether this build has a watch app to share the tasks with.
  static bool get supported =>
      const bool.fromEnvironment('ATOMIC_WEAR') &&
      !kIsWeb &&
      defaultTargetPlatform == TargetPlatform.android;

  final WearSync wear;
  final Future<String?> Function() agent;
  final Future<List<TaskItem>> Function() tasks;
  final Future<bool> Function(String subject, String id, int at) checkOff;
  final Future<bool> Function(String subject, int at) reopen;
  final Future<bool> Function(String subject, String from, String to) snooze;
  final Future<bool> Function(String subject, String id, int at) skip;
  final Future<bool> Function(String text, String id, int at) add;
  final Future<void> Function() flush;
  final DateTime Function() now;
  final NewTaskAi ai;
  final bool enabled;

  static const _maxRows = 200;

  /// A data item holds 100 KB.
  static const _maxBytes = 90000;

  /// Of one task. The watch says how many more there are.
  static const _maxSubtasks = 20;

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

  /// Empties the watch and drops the words that wait for the AI, after any
  /// sync that is still running.
  Future<void> signOut() async {
    disconnect();
    if (!enabled) return;
    await _enqueue(wear.clear);
    await _enqueue(ai.forget);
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
  /// The AI comes after that and outside the queue: it may be slow.
  Future<void> sync() async {
    if (!enabled) return;
    final listening = _connected;
    await _enqueue(_sync);
    if (!await ai.improve(agent)) return;
    AtomicClient.notifyStoreChanged();
    // In the background nobody listens for that change.
    if (!listening) await _enqueue(_sync);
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
    final added = <String>[];
    final mine = <_Item>[];
    for (final MapEntry(key: path, :value) in (await wear.checks()).entries) {
      try {
        final item = jsonDecode(value) as Map;
        final at = item['at'] as int;
        if (item['owner'] == owner) {
          final id = item['id'] as String;
          if (item['action'] == 'add') {
            final text = item['text'] as String;
            mine.add((
              path: path,
              at: at,
              added: id,
              apply: () async {
                final isNew = await add(text, id, at);
                if (isNew) await ai.remember(owner, id, text, at);
                return isNew;
              }
            ));
            continue;
          }
          final check = item['check'] as String;
          final from = item['due'] as String;
          final to = item['date'] as String? ?? '';
          // A watch app from before snoozing says nothing: done.
          final apply = switch (item['action'] ?? 'done') {
            'done' => () => checkOff(id, check, at),
            'reopen' => () => reopen(id, at),
            'skip' => () => skip(id, check, at),
            // Only when the date is still the one the watch showed.
            'snooze' => () => snooze(id, from, to),
            final other => throw FormatException('Unknown action $other'),
          };
          mine.add((path: path, at: at, added: null, apply: apply));
        } else if (at < expired && item['action'] != 'add') {
          handled.add(path);
        }
      } catch (_) {
        // Not a check: it would stay forever. What someone said may.
        if (!path.contains('/tasks/add/')) handled.add(path);
      }
    }
    mine.sort((a, b) => a.at.compareTo(b.at));
    var changed = false;
    for (final item in mine) {
      // Another account signed in meanwhile, and would sign these.
      if (await agent() != owner) return;
      try {
        if (await item.apply()) changed = true;
        handled.add(item.path);
        if (item.added case final id?) added.add(id);
      } catch (e) {
        debugPrint('[watch] check failed: $e');
        // A new task waits for as long as it takes: only the watch has it.
        if (item.at < expired && item.added == null) handled.add(item.path);
      }
    }
    if (changed) AtomicClient.notifyStoreChanged();

    final open = await tasks();
    // Another account signed in meanwhile: these are not its tasks.
    if (await agent() != owner) return;
    await wear.publish(listJson(owner, open, added: added));
    debugPrint('[watch] shared ${open.length} tasks, handled '
        '${handled.length} checks in ${clock.elapsedMilliseconds} ms');
    // The store writes to disk later, and by then only it has the new tasks.
    if (handled.isNotEmpty) await flush();
    // Last, or the watch would briefly show a checked task as open again.
    for (final path in handled) {
      await wear.remove(path);
    }
  }

  /// [added]: the ids of new tasks that this list has for the first time, so
  /// that the watch does not show them twice until their items are removed.
  /// Subtasks take the room that the tasks leave, first those at the top.
  /// `cut` counts the ones left out and `cutDone` those of them that are done.
  @visibleForTesting
  static String listJson(String owner, List<TaskItem> tasks,
      {List<String> added = const []}) {
    final rows = <Map<String, Object>>[];
    var bytes = 0;
    for (final task in tasks.take(_maxRows)) {
      final row = {
        'id': task.subject,
        'title': _short(task.title),
        'due': task.due,
        'progress': task.progress,
        // Without it the watch offers no way to put the task off.
        if (task.onboarding == null) 'repeat': task.repeat,
      };
      bytes += utf8.encode(jsonEncode(row)).length + 1;
      // The names around its subtasks, and how many are cut.
      if (task.subtasks.isNotEmpty) bytes += 45;
      if (bytes > _maxBytes) break;
      rows.add(row);
    }
    var full = false;
    for (final (i, row) in rows.indexed) {
      final all = tasks[i].subtasks;
      if (all.isEmpty) continue;
      final shown = <Map<String, Object>>[];
      for (final s in all.take(_maxSubtasks)) {
        final sub = {'id': s.subject, 'title': _short(s.title), 'done': s.done};
        final size = utf8.encode(jsonEncode(sub)).length + 1;
        full = full || bytes + size > _maxBytes;
        if (full) break;
        bytes += size;
        shown.add(sub);
      }
      row['subtasks'] = shown;
      if (shown.length < all.length) {
        row['cut'] = all.length - shown.length;
        row['cutDone'] = all.skip(shown.length).where((s) => s.done).length;
      }
    }
    return jsonEncode({
      'owner': owner,
      'count': tasks.length,
      'rows': rows,
      if (added.isNotEmpty) 'added': added,
    });
  }
}

String _short(String title) => String.fromCharCodes(title.runes.take(80));

/// Something done on the watch. [added]: the id of a new task.
typedef _Item = ({
  String path,
  int at,
  String? added,
  Future<bool> Function() apply
});
