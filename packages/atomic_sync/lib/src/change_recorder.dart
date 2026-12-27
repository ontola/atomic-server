import 'dart:async';

import 'backend.dart';
import 'exceptions.dart';
import 'resource.dart';
import 'store.dart';
import 'urls.dart';
import 'value.dart';

enum ChangeKind { added, changed, removed }

/// What was done to one resource inside [ChangeRecorder.run].
class RecordedChange {
  const RecordedChange(
    this.subject,
    this.title,
    this.kind, [
    this.properties = const {},
  ]);
  final String subject;

  /// The resource's name, or its subject.
  final String title;
  final ChangeKind kind;

  /// The properties of a [ChangeKind.changed] resource.
  final Set<String> properties;

  @override
  String toString() => 'RecordedChange(${kind.name} $title)';
}

/// What [ChangeRecorder.undo] did besides taking changes back.
class UndoResult {
  const UndoResult({this.left = const [], this.restored = const {}});

  /// What it left alone, since somebody changed it afterwards: a changed
  /// resource with those properties, or a whole added one.
  final List<RecordedChange> left;

  /// The new subjects of destroyed resources that were made again, by their
  /// old ones.
  final Map<String, String> restored;
}

/// Remembers what a piece of code writes through a [Store], to undo it later:
/// for an assistant whose edits are saved at once.
///
/// ```dart
/// final recorder = ChangeRecorder(store);
/// await recorder.run(() => tool.execute(input)); // its saves are recorded
/// final result = await recorder.undo();          // signed edits, like any other
/// ```
///
/// Only what runs inside [run] is recorded ([Resource.save],
/// [Resource.destroy], [Resource.editList]), also after an `await`; what the
/// person does at that moment is not. Several edits of one resource count as
/// one change. It is kept in memory only.
///
/// Undo never overwrites a later edit by somebody else: a property that no
/// longer has the recorded value stays, and so does an added resource that was
/// edited or got children since ([UndoResult.left]).
///
/// Not covered: what is written past [Resource] (an uploaded file, a comment, a
/// script in the Rust store) and what is no property (the text of a document).
class ChangeRecorder {
  /// [takeOut] undoes an added resource; it is destroyed when null. An app that
  /// marks things as removed does that here.
  ChangeRecorder(this.store, {Future<void> Function(Resource added)? takeOut})
      : _takeOut = takeOut ?? ((added) => added.destroy());

  final Store store;
  final Future<void> Function(Resource added) _takeOut;

  static final _zoneKey = Object();
  final _entries = <String, _Entry>{};
  final _restored = <String, String>{};
  Future<void> _undoing = Future.value();

  /// Runs [body] and records what it writes to [store].
  Future<T> run<T>(Future<T> Function() body) =>
      runZoned(body, zoneValues: {_zoneKey: this});

  /// The recorder of the running code for [store], if any (used by [Resource]).
  static ChangeRecorder? of(Store store) {
    final recorder = Zone.current[_zoneKey];
    return recorder is ChangeRecorder && identical(recorder.store, store)
        ? recorder
        : null;
  }

  /// The changes that can be undone, oldest first.
  List<RecordedChange> get changes => [
        for (final e in _entries.values) e.change(),
      ];

  /// Ends the undo of [subject], or of everything: the changes stay.
  void keep([String? subject]) =>
      subject == null ? _entries.clear() : _entries.remove(subject);

  /// Takes back the change of [subject], or all of them. An added resource goes
  /// with what was added under it; a destroyed one is made again, with its
  /// children, under a new subject (a destroyed subject cannot come back), and
  /// links to it from elsewhere are not repaired. When a write fails the rest is still
  /// undone, the failed change stays in [changes] and the error is thrown.
  Future<UndoResult> undo([String? subject]) {
    final done = _undoing.then(
      (_) => runZoned(() => _undo(subject), zoneValues: {_zoneKey: null}),
    );
    _undoing = done.then((_) {}, onError: (_) {});
    return done;
  }

  Future<UndoResult> _undo(String? subject) async {
    final chosen = [
      for (final e in _entries.values)
        if (subject == null || e.subject == subject || _addedUnder(e, subject))
          e,
    ];
    final left = <RecordedChange>[];
    final before = Set.of(_restored.keys);
    (Object, StackTrace)? failure;
    Future<void> each(
      ChangeKind kind,
      Future<RecordedChange?> Function(_Entry) undo,
    ) async {
      final entries = chosen.where((e) => e.kind == kind).toList();
      // Children were added after their parent, or moved: deepest first.
      if (kind == ChangeKind.added) {
        entries.sort((a, b) => _depth(b).compareTo(_depth(a)));
      }
      for (final e in entries) {
        try {
          final stays = await undo(e);
          if (stays != null) left.add(stays);
          if (identical(_entries[e.subject], e)) _entries.remove(e.subject);
        } catch (error, stack) {
          failure ??= (error, stack);
        }
      }
    }

    // Links to a resource made again need its new subject; a resource moved
    // under an added one has to be out before that goes.
    await each(ChangeKind.removed, _makeAgain);
    await each(ChangeKind.changed, _changeBack);
    final out = <String>{};
    await each(ChangeKind.added, (e) => _takeAway(e, out));
    if (failure case (final error, final stack)) {
      Error.throwWithStackTrace(error, stack);
    }
    return UndoResult(
      left: left,
      restored: {
        for (final e in _restored.entries)
          if (!before.contains(e.key)) e.key: e.value,
      },
    );
  }

  _Entry? _addedParent(_Entry e) {
    final parent = e.after[Props.parent];
    final entry = parent is LinkValue ? _entries[parent.subject] : null;
    return entry?.kind == ChangeKind.added ? entry : null;
  }

  int _depth(_Entry e) {
    final seen = {e.subject};
    for (var p = _addedParent(e); p != null && seen.add(p.subject);) {
      p = _addedParent(p);
    }
    return seen.length;
  }

  bool _addedUnder(_Entry e, String subject) {
    if (e.kind != ChangeKind.added) return false;
    final seen = {e.subject};
    for (var p = _addedParent(e); p != null && seen.add(p.subject);) {
      if (p.subject == subject) return true;
      p = _addedParent(p);
    }
    return false;
  }

  Future<RecordedChange?> _makeAgain(_Entry e) async {
    for (final old in e.tree) {
      if (_restored.containsKey(old.subject)) continue; // an earlier try
      _restored[old.subject] = await store.backend.createResource({
        for (final p in old.props.entries)
          if (!_managed.contains(p.key) && p.value is! UnsupportedValue)
            p.key: _relink(p.value),
      });
    }
    // Links to what was made after it.
    for (final old in e.tree) {
      final subject = _restored[old.subject]!;
      final now = (await store.backend.getResource(subject)).props;
      final links = {
        for (final p in old.props.entries)
          if (now[p.key] == p.value && _relink(p.value) != p.value)
            p.key: _relink(p.value),
      };
      if (links.isNotEmpty) {
        await store.backend.saveChanges(subject, links, const []);
      }
    }
    return null;
  }

  Value _relink(Value value) => switch (value) {
        LinkValue(:final subject) when _restored.containsKey(subject) =>
          LinkValue(
            _restored[subject]!,
          ),
        ArrayValue(:final items) =>
          ArrayValue([for (final i in items) _relink(i)]),
        NestedValue(:final props) => NestedValue({
            for (final p in props.entries) p.key: _relink(p.value),
          }),
        _ => value,
      };

  Future<RecordedChange?> _changeBack(_Entry e) async {
    final now = await _read(e.subject);
    if (now == null) return e.change();
    final set = <String, Value>{};
    final remove = <String>[];
    final left = <String>{};
    for (final MapEntry(key: property, value: old) in e.before.entries) {
      final current = now[property];
      if (current == old) continue;
      if (current != e.after[property] || old is UnsupportedValue) {
        left.add(property);
      } else if (old == null) {
        remove.add(property);
      } else {
        set[property] = _relink(old);
      }
    }
    if (set.isNotEmpty || remove.isNotEmpty) {
      await store.backend.saveChanges(e.subject, set, remove);
      await store.getResource(e.subject, fresh: true);
    }
    return left.isEmpty ? null : e.change(left);
  }

  Future<RecordedChange?> _takeAway(_Entry e, Set<String> out) async {
    final now = await _read(e.subject);
    if (now == null) return null;
    final edited = {
      ...now.keys,
      ...e.after.keys,
    }.any((p) => !_managed.contains(p) && now[p] != e.after[p]);
    if (edited ||
        (await store.backend.childSubjects(e.subject))
            .any((child) => !out.contains(child))) {
      return e.change();
    }
    await _takeOut(await store.getResource(e.subject, fresh: true));
    out.add(e.subject);
    return null;
  }

  Future<Map<String, Value>?> _read(String subject) async {
    try {
      return (await store.backend.getResource(subject)).props;
    } on StoreException catch (e) {
      if (e.kind == StoreErrorKind.notFound) return null;
      rethrow;
    }
  }

  // ── Called by Resource ───────────────────────────────────────────────────

  /// [subject] was made and now holds [props].
  void added(String subject, Map<String, Value> props) => _entries[subject] =
      _Entry(subject, ChangeKind.added, _title(props))..after.addAll(props);

  /// The [properties] of [subject] went from [before] to [after].
  void changed(
    String subject,
    Iterable<String> properties,
    Map<String, Value> before,
    Map<String, Value> after,
  ) {
    final entry = _entries[subject] ??= _Entry(
      subject,
      ChangeKind.changed,
      _title(before),
    );
    for (final p in properties) {
      if (entry.kind == ChangeKind.changed) {
        // Somebody else's value in between is what undo goes back to.
        if (!entry.before.containsKey(p) || entry.after[p] != before[p]) {
          entry.before[p] = before[p];
        }
        if (entry.before[p] == after[p]) {
          entry.before.remove(p);
          entry.after.remove(p);
          continue;
        }
      }
      entry.after[p] = after[p];
    }
    if (entry.kind == ChangeKind.changed && entry.before.isEmpty) {
      _entries.remove(subject);
    }
  }

  /// [subject] and everything under it, parents first, as it is now.
  Future<List<ResourceSnapshot>> snapshot(String subject) async {
    final tree = <ResourceSnapshot>[];
    final seen = <String>{};
    Future<void> visit(String s) async {
      if (!seen.add(s)) return;
      final props = await _read(s);
      if (props == null) return;
      tree.add(ResourceSnapshot(s, props));
      for (final child in await store.backend.childSubjects(s)) {
        await visit(child);
      }
    }

    await visit(subject);
    return tree;
  }

  /// The resources of [tree] were destroyed. What was added here is simply gone;
  /// the rest is remembered as it was before the changes recorded so far.
  void removed(List<ResourceSnapshot> tree) {
    final gone = <ResourceSnapshot>[];
    for (final s in tree) {
      final entry = _entries.remove(s.subject);
      if (entry?.kind == ChangeKind.added) continue;
      final props = Map.of(s.props);
      entry?.before.forEach((p, old) {
        if (props[p] != entry.after[p]) return;
        old == null ? props.remove(p) : props[p] = old;
      });
      gone.add(ResourceSnapshot(s.subject, props));
    }
    if (gone.isEmpty) return;
    final top = gone.first;
    _entries[top.subject] = _Entry(
      top.subject,
      ChangeKind.removed,
      _title(top.props),
    )..tree = gone;
  }

  static String? _title(Map<String, Value> props) {
    for (final p in const [Props.name, Props.shortname, Props.filename]) {
      if (props[p] case StringValue(:final value) || SlugValue(:final value)
          when value.isNotEmpty) {
        return value;
      }
    }
    return null;
  }

  /// Written by the store itself.
  static const _managed = {
    Props.createdAt,
    'https://atomicdata.dev/properties/createdBy',
    'https://atomicdata.dev/properties/lastCommit',
    'https://atomicdata.dev/properties/genesis',
  };
}

class _Entry {
  _Entry(this.subject, this.kind, this.title);
  final String subject;
  final ChangeKind kind;
  final String? title;

  /// Of a changed resource: the properties as they were (null: not there).
  final before = <String, Value?>{};

  /// The properties as the recorded code left them: the changed ones, or all of
  /// an added resource.
  final after = <String, Value?>{};

  /// Of a removed resource: it and what was under it, parents first.
  List<ResourceSnapshot> tree = const [];

  RecordedChange change([Set<String>? properties]) => RecordedChange(
        subject,
        title ?? subject,
        kind,
        properties ?? before.keys.toSet(),
      );
}
