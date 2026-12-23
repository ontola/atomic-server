import 'dart:math';

/// [progress] is how far a routine of several check-ins is ("1/2"). A list from
/// before a check no longer matches it, so its buttons are refused.
typedef WearItem = ({
  String subject,
  String title,
  String due,
  String progress
});

/// The watch receives titles and one-use handles, never database identifiers,
/// agent secrets or a general-purpose edit API. No delayed offline writes.
class WatchTaskSession {
  WatchTaskSession({
    required this.agent,
    required this.list,
    required this.complete,
    DateTime Function()? clock,
  }) : now = clock ?? DateTime.now;

  final Future<String?> Function() agent;
  final Future<List<WearItem>> Function() list;
  final Future<void> Function(String) complete;
  final DateTime Function() now;
  static const _pageSize = 24;
  final _random = Random.secure();
  final _actions = <String,
      ({String node, String owner, WearItem item, int offset, DateTime at})>{};
  final _pending = <String>{};
  int _generation = 0;

  void reset() {
    _generation++;
    _actions.clear();
  }

  String _token() => List.generate(
          4, (_) => _random.nextInt(1 << 32).toRadixString(16).padLeft(8, '0'))
      .join();

  Future<Map<String, Object>> request(String node, String action) async {
    final generation = _generation;
    final owner = await agent();
    if (owner == null || owner.isEmpty || generation != _generation) {
      return {'state': 'signedOut'};
    }
    final time = now();
    _actions.removeWhere((_, entry) =>
        entry.owner != owner ||
        time.isBefore(entry.at) ||
        time.difference(entry.at) >= const Duration(minutes: 5) ||
        time.day != entry.at.day);
    final entry = _actions[action];
    final offset = action == 'list'
        ? 0
        : action.startsWith('list/')
            ? int.tryParse(action.substring(5), radix: 10)
            : null;
    if (offset != null && (offset < 0 || offset % _pageSize != 0)) {
      return {'state': 'stale'};
    }
    if (offset == null &&
        (entry == null || entry.node != node || entry.owner != owner)) {
      return {'state': 'stale'};
    }
    var tasks = await list();
    if (await agent() != owner || generation != _generation) {
      return {'state': 'signedOut'};
    }
    if (entry != null) {
      final item = entry.item;
      if (_actions[action] != entry ||
          !tasks.contains(item) ||
          !_pending.add(item.subject)) {
        return {'state': 'stale'};
      }
      // An older copy of this list must not advance a routine twice.
      _actions.removeWhere((_, value) => value.item.subject == item.subject);
      try {
        await complete(item.subject);
      } finally {
        _pending.remove(item.subject);
      }
      if (generation != _generation || await agent() != owner) {
        return {'state': 'signedOut'};
      }
      tasks = await list();
      if (generation != _generation || await agent() != owner) {
        return {'state': 'signedOut'};
      }
    }

    final rows = <Map<String, String>>[];
    // A check returns the same page, unless its last item just disappeared.
    var start = offset ?? entry!.offset;
    if (start >= tasks.length) {
      start = tasks.isEmpty ? 0 : (tasks.length - 1) ~/ _pageSize * _pageSize;
    }
    for (final item in tasks.skip(start).take(_pageSize)) {
      if (_pending.contains(item.subject)) continue;
      final id = _token();
      _actions[id] =
          (node: node, owner: owner, item: item, offset: start, at: time);
      rows.add({
        'action': id,
        'title': String.fromCharCodes(item.title.runes.take(80)),
        'due': item.due,
        'progress': item.progress,
      });
    }
    while (_actions.length > 240) {
      _actions.remove(_actions.keys.first);
    }
    return {
      'state': 'ok',
      'count': tasks.length,
      'rows': rows,
      if (start > 0) 'previous': 'list/${start - _pageSize}',
      if (start + _pageSize < tasks.length) 'next': 'list/${start + _pageSize}',
    };
  }
}
