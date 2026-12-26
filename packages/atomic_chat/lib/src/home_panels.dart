import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'assistant_api.dart';
import 'background_activity.dart';
import 'home_sections.dart';
import 'models.dart' show driveKey;

/// On the private drive: `{ [HomeSection.panel]: bool }`, true shows. Only
/// what the person turned on or off; the rest follows the app's default.
const sidebarPanelsProperty =
    'https://atomicdata.dev/preferences/v1/sidebar-panels';

/// SharedPreferences key: this device's copy of the choices of the account
/// whose private drive this is.
String homePanelsKey(String privateDrive) =>
    'home_panels_${driveKey(privateDrive)}';

/// Which Home sections the person turned on or off. They live on their private
/// drive, shared with the web sidebar; the copy on this device is for the
/// start, and for while the drive is not here or cannot be written.
class HomePanels {
  HomePanels(this._api, {required this.onChanged});

  final AssistantApi _api;

  /// The drive brought other choices: [apply] gives another layout.
  final VoidCallback onChanged;

  /// How long choices from before they were synced wait for a sync to bring
  /// the drive's value, which goes first.
  static const carryDelay = Duration(seconds: 30);

  /// Names the account; null: it has none, and the device keeps the choices.
  String? _drive;
  Map<String, bool> _saved = const {};

  /// [_saved] is what this device kept before the choices were on the drive
  /// (up to 0.42.5). Can go with [_waited] and [_carryLater] once nobody
  /// updates from there.
  bool _old = false;

  /// Turned on or off here and not written to the drive yet.
  Map<String, bool> _unsaved = const {};

  /// The copy as last kept on this device.
  String? _kept;
  bool _loaded = false;
  bool _read = false;
  bool _busy = false;
  bool _again = false;
  bool _closed = false;
  bool _waited = false;
  Timer? _carry;
  StreamSubscription<List<String>>? _changes;

  Map<String, bool> get _choices => {..._saved, ..._unsaved};

  /// [layout] with the sections that show according to the choices.
  HomeLayout apply(HomeLayout layout) =>
      _drive == null ? layout : layout.withPanels(_choices);

  /// The layout this device keeps, at once; then follows the drive.
  Future<HomeLayout> load() async {
    String? drive;
    try {
      drive = await _api.privateDriveSubject();
    } catch (e) {
      debugPrint('No private drive for the home sections: $e');
    }
    final layout = await HomeLayout.load();
    if (drive == null || _closed) {
      _loaded = true;
      return layout;
    }
    try {
      await _loadCopy(drive, layout);
    } catch (e) {
      debugPrint('Home sections not read: $e');
    }
    _drive = drive;
    _loaded = true;
    if (_closed) return layout;
    _changes = _api.resourceChanges?.listen((subjects) {
      if (subjects.any((s) => driveKey(s) == driveKey(drive!))) sync();
    });
    _api.storeChanges?.addListener(_storeChanged);
    unawaited(sync());
    return apply(layout);
  }

  Future<void> _loadCopy(String drive, HomeLayout layout) async {
    final p = await SharedPreferences.getInstance();
    final kept = p.getString(homePanelsKey(drive));
    if (kept != null) {
      final copy = jsonDecode(kept) as Map;
      _saved = _bools(copy['saved']);
      _old = copy['old'] == true;
      _unsaved = {..._bools(copy['unsaved']), ..._unsaved};
      _kept = kept;
      return;
    }
    // Kept per device before: they go to the account that is signed in now,
    // and to no other after it.
    _saved = layout.panels;
    _old = _saved.isNotEmpty;
    if (_old) await _keep(drive);
    await p.remove(homeHiddenKey);
    await p.remove(homeLegacyHiddenKey);
  }

  Future<void> _keep(String drive) async {
    final copy = jsonEncode(
        {'saved': _saved, 'unsaved': _unsaved, if (_old) 'old': true});
    if (copy == _kept) return;
    _kept = copy;
    try {
      await (await SharedPreferences.getInstance())
          .setString(homePanelsKey(drive), copy);
    } catch (e) {
      debugPrint('Home sections not kept: $e');
    }
  }

  /// The person changed the layout [from] into [to].
  void changed(HomeLayout from, HomeLayout to) {
    final now = {
      for (final s in HomeSection.values)
        if (from.hidden.contains(s) != to.hidden.contains(s))
          s.panel: !to.hidden.contains(s),
    };
    if (now.isNotEmpty) {
      _unsaved = {..._unsaved, ...now};
      final drive = _drive;
      if (drive != null) unawaited(_keep(drive));
      unawaited(sync());
    }
    to.save(hidden: _loaded && _drive == null);
  }

  /// Every store change, so only while something is still to be read or
  /// written.
  void _storeChanged() {
    if (!_read || _old || _unsaved.isNotEmpty) sync();
  }

  /// Reads the drive and writes to it what it does not have yet.
  Future<void> sync() async {
    final drive = _drive;
    if (drive == null) return;
    _again = true;
    if (_busy) return;
    _busy = true;
    while (_again && !_closed) {
      _again = false;
      try {
        await _syncOnce(drive);
      } catch (e) {
        // What was not written waits in [_unsaved] for the next store change.
        debugPrint('Home sections not synced: $e');
      }
    }
    _busy = false;
  }

  Future<void> _syncOnce(String drive) async {
    var res =
        jsonDecode(await _api.embedCall('getResource', jsonEncode([drive])));
    if (res is String) res = jsonDecode(res);
    // Not on this device yet.
    if (res is! Map || _closed) return;
    final value = res[sidebarPanelsProperty];
    if (value == null) {
      // A private drive made here before the real one arrived has no list of
      // drives (`Db::holds_private_drive`): it says nothing about the value,
      // and what is written to it could replace the real one's.
      if (res['https://atomicdata.dev/properties/drives'] == null) return;
      if (_old && !_waited) return _carryLater();
      if (_old) _unsaved = _choices;
      _read = true;
    } else {
      _read = true;
    }
    final before = _choices;
    _old = false;
    _saved = _bools(value);
    final sending = _unsaved;
    if (!mapEquals(before, _choices)) onChanged();
    await _keep(drive);
    if (sending.isEmpty || _closed) return;
    // Names and values this app does not know stay as they are.
    final onDrive = value is Map ? value.cast<String, Object?>() : const {};
    await _api.setJson(drive, sidebarPanelsProperty,
        <String, Object?>{...onDrive, ...sending});
    _saved = {..._saved, ...sending};
    _unsaved = {
      for (final e in _unsaved.entries)
        if (sending[e.key] != e.value) e.key: e.value,
    };
    await _keep(drive);
  }

  /// The web may have written its choices while this device was away: a sync
  /// gets the time to bring them before the old ones here are written.
  void _carryLater() {
    _carry ??= Timer(carryDelay, () {
      _carry = null;
      _waited = !BackgroundActivity.instance.value.syncingDrives;
      _waited ? sync() : _carryLater();
    });
  }

  static Map<String, bool> _bools(Object? value) => {
        if (value is Map)
          for (final e in value.entries)
            if (e.value is bool) '${e.key}': e.value as bool,
      };

  void dispose() {
    _closed = true;
    _carry?.cancel();
    _changes?.cancel();
    _api.storeChanges?.removeListener(_storeChanged);
  }
}
