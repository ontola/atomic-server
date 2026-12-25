import 'package:atomic_sync/atomic_sync.dart';

import '../bridge/api/error.dart' as bridge;
import '../bridge/api/node.dart' as bridge;
import '../bridge/api/resources.dart' as bridge;
import 'bridge_store_backend.dart' show storeExceptionFromBridge;

/// A drive of the signed-in agent.
class DriveInfo {
  const DriveInfo({
    required this.subject,
    required this.name,
    this.emoji,
    this.unreadable = false,
    this.active = false,
  });

  final String subject;
  final String name;

  /// The drive's own icon, if it has one.
  final String? emoji;

  /// A server refused this agent the drive.
  final bool unreadable;

  /// The drive the store works in.
  final bool active;

  @override
  bool operator ==(Object other) =>
      other is DriveInfo &&
      other.subject == subject &&
      other.name == name &&
      other.emoji == emoji &&
      other.unreadable == unreadable &&
      other.active == active;

  @override
  int get hashCode => Object.hash(subject, name, emoji, unreadable, active);

  @override
  String toString() => 'DriveInfo($name, $subject${active ? ', active' : ''})';
}

/// The agent's drives: the top-level containers of its data. The node's
/// `store` works in one of them; switching follows everywhere.
///
/// ```dart
/// final drives = await node.drives.list();
/// final work = await node.drives.create('Work');   // now the current drive
/// await node.drives.switchTo(drives.first.subject);
/// node.drives.watchCurrent().listen((d) => print(d));
/// ```
abstract interface class Drives {
  /// The drive the store works in now.
  String? get current;

  /// [current] now and after each change, including a change of identity.
  Stream<String?> watchCurrent();

  /// The agent's drives, the current one and the recently used first.
  Future<List<DriveInfo>> list();

  /// Creates a private drive named [name] and makes it the current one.
  Future<DriveInfo> create(String name);

  /// Works in [subject] from now on, and remembers it for the next start.
  /// `node.store.drive` follows.
  Future<void> switchTo(String subject);

  /// Keeps only [subjects] on this device, besides [current] and the private
  /// drive (the list of the others), also after a restart. For an app that
  /// works in one drive: without this a device copies every drive of the
  /// agent, with its files.
  ///
  /// Copies of other drives that are already here are removed from this device
  /// only; other devices and servers keep theirs. A drive with edits that no
  /// server took yet stays, see [DroppedDrives.skipped].
  Future<DroppedDrives> keepOnly(List<String> subjects);

  /// Drives on this device that [keepOnly] left, because none of the agent's
  /// lists name them. This may be the last copy there is: show them to the
  /// person before passing them to [dropLocal].
  Future<List<DriveInfo>> unlisted();

  /// Removes the copies of [subjects] from this device only, as [keepOnly]
  /// does. Drives that are kept, or have unsent edits, stay.
  Future<DroppedDrives> dropLocal(List<String> subjects);

  /// Undoes [keepOnly]: every drive of the agent is fetched again.
  Future<void> keepAll();
}

/// What [Drives.keepOnly] removed from this device.
class DroppedDrives {
  const DroppedDrives({
    this.drives = 0,
    this.resources = 0,
    this.files = 0,
    this.fileKib = 0,
    this.skipped = const [],
  });

  final int drives;
  final int resources;
  final int files;

  /// Size of [files] together, in KiB. The database file itself gets smaller
  /// at a later start.
  final int fileKib;

  /// Drives that stayed.
  final List<String> skipped;
}

/// [Drives] over one node's handle and its [Store].
class BridgeDrives implements Drives {
  BridgeDrives(this._handle, this._store);

  final bridge.AtomicStore _handle;
  final Store _store;

  Future<T> _guard<T>(Future<T> Function() run) async {
    try {
      return await run();
    } on bridge.AtomicError catch (e) {
      throw storeExceptionFromBridge(e);
    }
  }

  @override
  String? get current => _store.drive;

  @override
  Stream<String?> watchCurrent() => _store.watchDrive();

  @override
  Future<List<DriveInfo>> list() async =>
      drivesFromBridge(await _guard(() => _handle.listDrivesInfo()));

  @override
  Future<DriveInfo> create(String name) async {
    final subject = await _guard(() => _handle.newDrive(name: name));
    _store.drive = _handle.drive();
    return DriveInfo(subject: subject, name: name, active: current == subject);
  }

  @override
  Future<void> switchTo(String subject) async {
    await _guard(() => _handle.switchDrive(drive: subject));
    _store.drive = _handle.drive();
  }

  @override
  Future<DroppedDrives> keepOnly(List<String> subjects) async =>
      _dropped(await _guard(() => _handle.keepOnlyDrives(drives: subjects)));

  @override
  Future<List<DriveInfo>> unlisted() async =>
      drivesFromBridge(await _guard(_handle.unlistedDrives));

  @override
  Future<DroppedDrives> dropLocal(List<String> subjects) async =>
      _dropped(await _guard(() => _handle.dropLocalDrives(drives: subjects)));

  static DroppedDrives _dropped(bridge.DroppedDrives d) => DroppedDrives(
      drives: d.drives,
      resources: d.resources,
      files: d.files,
      fileKib: d.fileKib,
      skipped: d.skipped);

  @override
  Future<void> keepAll() => _guard(() => _handle.keepOnlyDrives());
}

List<DriveInfo> drivesFromBridge(Iterable<bridge.DriveSummary> rows) => [
      for (final d in rows)
        DriveInfo(
            subject: d.subject,
            name: d.name,
            emoji: d.emoji,
            unreadable: d.unreadable,
            active: d.active)
    ];
