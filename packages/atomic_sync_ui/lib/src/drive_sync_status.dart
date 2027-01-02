import 'package:flutter/material.dart';

import 'device_stats.dart' show relativeTime;
import 'strings.dart';
import 'sync_widgets.dart';

/// How the sync of a drive stands. A failure is an attempt that really failed,
/// with nothing that succeeded since.
enum DriveSyncState {
  /// A first attempt is dialling the other side.
  connecting,

  /// Exchanging right now.
  syncing,

  /// The last exchange completed.
  done,

  /// Syncing live with a device that does not tell when it is up to date, such
  /// as a browser.
  connected,

  /// The last attempt got no connection.
  unreachable,

  /// The last attempt connected, but ended before it was complete.
  stopped,

  /// The other side has changes that this device did not take.
  notTaken,

  /// The account lists the drive, but it is not on this device.
  waiting;

  /// The state by the name that the host gives it.
  static DriveSyncState byHostName(String name) =>
      name == 'not_taken' ? notTaken : values.byName(name);
}

/// Where a drive that is [DriveSyncState.waiting] will come from.
enum DriveSource {
  /// Another device that has it.
  device,

  /// The person's Cloud Vault.
  vault,

  /// Cloud Vault, once this device is on wifi.
  vaultOnWifi,
}

/// What the host knows about the sync of one drive.
@immutable
class DriveSyncStatus {
  const DriveSyncStatus({
    required this.drive,
    required this.state,
    this.otherSide,
    this.connected = false,
    this.received = 0,
    this.expected,
    this.lastOkMs,
    this.retrying = false,
    this.connectToGet = false,
    this.devicesOnly = false,
    this.source = DriveSource.device,
  });

  final String drive;
  final DriveSyncState state;

  /// The device's name or the server's host; null when it has no name.
  final String? otherSide;

  /// The other side is connected now, so later changes arrive by themselves.
  final bool connected;

  /// Items that arrived, and how many the other side said it would send.
  final int received;
  final int? expected;

  /// When an exchange last completed (ms since the epoch).
  final int? lastOkMs;

  /// After a failure: it is tried again without anyone asking.
  final bool retrying;

  /// With [DriveSyncState.notTaken]: connecting to the device yourself gets its
  /// changes.
  final bool connectToGet;

  /// With [DriveSyncState.unreachable]: nothing but the person's other devices
  /// could not be reached, never a server and never one that stopped halfway.
  final bool devicesOnly;

  /// With [DriveSyncState.waiting]: where the drive comes from.
  final DriveSource source;

  DriveSyncStatus withSource(DriveSource source) => DriveSyncStatus(
        drive: drive,
        state: state,
        otherSide: otherSide,
        connected: connected,
        received: received,
        expected: expected,
        lastOkMs: lastOkMs,
        retrying: retrying,
        connectToGet: connectToGet,
        devicesOnly: devicesOnly,
        source: source,
      );

  bool get busy =>
      state == DriveSyncState.connecting || state == DriveSyncState.syncing;

  bool get stuck =>
      state == DriveSyncState.unreachable || state == DriveSyncState.stopped;

  /// Whether this is [subject], in either spelling, with or without a locator.
  bool isFor(String subject) => driveKey(drive) == driveKey(subject);

  /// The status in a line to show, for a person rather than a developer.
  String line(Translate t) {
    final name = otherSide ?? t('another device');
    final again = [
      if (retrying) t('trying again'),
      if (lastOkMs case final at?)
        t('last synced {when}', {'when': relativeTime(at, t)}),
    ];
    return switch (state) {
      DriveSyncState.connecting => t('Connecting to {name}', {'name': name}),
      DriveSyncState.syncing => [
          t('Syncing with {name}', {'name': name}),
          if (expected case final total? when total > 0)
            t('{n} of {total} items received', {
              // More can arrive than was announced.
              'n': received > total ? total : received,
              'total': total,
            })
          else if (received == 1)
            t('1 item received')
          else if (received > 1)
            t('{n} items received', {'n': received}),
        ].join(' · '),
      DriveSyncState.done => [
          t('Up to date'),
          if (connected || lastOkMs == null)
            name
          else
            '$name, ${relativeTime(lastOkMs!, t)}',
        ].join(' · '),
      DriveSyncState.connected => t('Connected to {name}', {'name': name}),
      DriveSyncState.unreachable => [
          t("Can't reach {name}", {'name': name}),
          ...again,
        ].join(' · '),
      DriveSyncState.stopped => [
          t('Syncing with {name} did not finish', {'name': name}),
          ...again,
        ].join(' · '),
      DriveSyncState.notTaken => [
          if (otherSide == null)
            t('Another device has changes that are not on this device')
          else
            t('{name} has changes that are not on this device', {'name': name}),
          if (connectToGet) t('connect to it to get them'),
        ].join(' · '),
      DriveSyncState.waiting => switch (source) {
          DriveSource.device => t('Waiting for a device that has this drive'),
          DriveSource.vault => t('Still to come from Cloud Vault'),
          DriveSource.vaultOnWifi =>
            t("Comes from Cloud Vault when you're on wifi"),
        },
    };
  }

  /// At a row's end: a spinner while it syncs, a mark when it is stuck.
  Widget? mark(BuildContext context) => busy
      ? const ExcludeSemantics(child: SyncSpinner())
      : stuck
          ? Icon(Icons.sync_problem,
              size: 20, color: SyncTone.warning.color(syncColors(context)))
          : null;

  @override
  bool operator ==(Object other) =>
      other is DriveSyncStatus &&
      other.drive == drive &&
      other.state == state &&
      other.otherSide == otherSide &&
      other.connected == connected &&
      other.received == received &&
      other.expected == expected &&
      other.lastOkMs == lastOkMs &&
      other.retrying == retrying &&
      other.connectToGet == connectToGet &&
      other.devicesOnly == devicesOnly &&
      other.source == source;

  @override
  int get hashCode => Object.hash(drive, state, otherSide, connected, received,
      expected, lastOkMs, retrying, connectToGet, devicesOnly, source);
}

/// A drive's subject without its scheme and locator: the same for every
/// spelling.
String driveKey(String drive) =>
    drive.replaceFirst(RegExp(r'^(did:ad:|atomic:)'), '').split('?').first;

/// The rows of the drives other than the one in use: first what moves, then
/// what the person can do something about or is stuck, then what waits, then what is up to date. Drives that are
/// not here share a row (they have no name yet), and only the first
/// [_doneShown] that are up to date show until "more" is tapped.
class OtherDrivesSync extends StatefulWidget {
  const OtherDrivesSync(
      {super.key, required this.statuses, required this.nameOf});

  final List<DriveSyncStatus> statuses;

  /// The drive's name, empty when unknown.
  final String Function(String drive) nameOf;

  @override
  State<OtherDrivesSync> createState() => _OtherDrivesSyncState();
}

class _OtherDrivesSyncState extends State<OtherDrivesSync> {
  static const _doneShown = 3;
  bool _all = false;

  Widget _row(BuildContext context, Translate t, DriveSyncStatus s) {
    final name = widget.nameOf(s.drive);
    return SyncRow(
      key: ValueKey('drive-sync-${s.drive}'),
      icon: Icons.folder_outlined,
      title: name.isEmpty ? t('Drive') : shownDriveName(t, name),
      subtitle: s.line(t),
      trailing: s.mark(context),
    );
  }

  static String _waitingFor(Translate t, List<DriveSyncStatus> waiting) {
    final vault = waiting.where((s) => s.source != DriveSource.device);
    if (vault.length == waiting.length || waiting.length == 1) {
      return waiting.first.line(t);
    }
    return vault.isEmpty
        ? t('Waiting for a device that has these drives')
        : t('Some come from Cloud Vault, the others from a device that has them');
  }

  @override
  Widget build(BuildContext context) {
    if (widget.statuses.isEmpty) return const SizedBox.shrink();
    final t = tOf(context);
    List<DriveSyncStatus> where(bool Function(DriveSyncStatus) test) =>
        widget.statuses.where(test).toList();
    final waiting = where((s) => s.state == DriveSyncState.waiting);
    final done = where((s) =>
        s.state == DriveSyncState.done || s.state == DriveSyncState.connected);
    // One hidden row would take as much space as the row that says so.
    final cut = !_all && done.length > _doneShown + 1;
    return SyncSection(
      title: t('Other drives'),
      children: [
        for (final s in where((s) => s.busy)) _row(context, t, s),
        for (final s in where((s) => s.state == DriveSyncState.notTaken))
          _row(context, t, s),
        for (final s in where((s) => s.stuck)) _row(context, t, s),
        if (waiting.isNotEmpty)
          SyncRow(
            key: const ValueKey('drive-sync-waiting'),
            icon: Icons.cloud_download_outlined,
            iconColor: syncColors(context).textSecondary,
            title: waiting.length == 1
                ? t('1 more drive not on this device yet')
                : t('{n} more drives not on this device yet',
                    {'n': waiting.length}),
            subtitle: _waitingFor(t, waiting),
          ),
        for (final s in cut ? done.take(_doneShown) : done) _row(context, t, s),
        if (cut)
          SyncRow(
            key: const ValueKey('drive-sync-more'),
            icon: Icons.expand_more,
            iconColor: syncColors(context).textSecondary,
            title: t('{n} more drives up to date',
                {'n': done.length - _doneShown}),
            onTap: () => setState(() => _all = true),
          ),
      ],
    );
  }
}
