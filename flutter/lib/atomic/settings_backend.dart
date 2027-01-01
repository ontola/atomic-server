import 'dart:async' show unawaited;
import 'dart:io' show Platform;
import 'dart:ui' show PlatformDispatcher;

import 'package:flutter/material.dart';
import 'package:atomic_sync_flutter/atomic_sync_flutter.dart'
    show InviteAcceptorVia, Sharing, acceptInviteOn, openInviteLink;
import 'package:atomic_sync_flutter/bridge/api/resources.dart' show AtomicStore;
import 'package:atomic_sync_ui/atomic_sync_ui.dart' as shared;
import 'account_store.dart';
import 'accounts.dart';
import 'agree_to_drive_server.dart';
import 'atomic_client.dart';
import 'drive_server.dart';
import 'own_profile.dart';
import 'peer_sync_host.dart';
import 'move_drive.dart' as move;
import 'profile_picture_picker.dart';
import 'atomic_auth.dart';
import 'server_info.dart';
import 'session.dart';
import 'vault_backup_host.dart';
import '../screens/pair_screen.dart';

/// The app keeps its existing native bridge, secure storage and transport.
/// Only the UI is shared with other Atomic applications.
class AppSettingsBackend extends shared.AtomicSettingsBackend {
  @override
  Future<shared.AtomicIdentity?> getActiveAgent() async {
    final agent = await AtomicClient.getActiveAgent();
    if (agent == null) return null;
    try {
      final p = await OwnProfile.load();
      return shared.AtomicIdentity(
        subject: agent.subject,
        name: shared.chosenAgentName(p.name ?? agent.name),
        description: p.description,
        imageUrl: p.imageUrl,
        imageBytes: p.imageBytes,
        emoji: p.emoji,
      );
    } catch (e) {
      debugPrint('Own profile not read: $e');
      return shared.AtomicIdentity(
          subject: agent.subject, name: shared.chosenAgentName(agent.name));
    }
  }

  @override
  Future<void> Function(
      {required String name,
      required String description,
      shared.ProfilePicture? picture,
      bool? removePicture}) get saveProfile => (
          {required name,
          required description,
          shared.ProfilePicture? picture,
          bool? removePicture}) async {
        // The picture first: the File must exist before the profile names it.
        final icon = picture != null
            ? await AtomicClient.uploadAgentPicture(
                picture.name, picture.mimeType, picture.bytes)
            : (removePicture == true ? '' : null);
        await AtomicClient.setAgentProfile(name, description, icon: icon);
      };

  @override
  Future<shared.ProfilePicture?> Function(BuildContext context) get pickProfilePicture =>
      pickProfileImage;

  @override
  Future<String> exportSecret() async {
    final agent = await AtomicClient.getActiveAgent();
    if (agent == null) throw StateError('No active identity');
    return agent.secret;
  }

  @override
  Future<List<String>> listDrives() async => [
        for (final drive in await AtomicClient.listDrivesWithNames())
          drive.subject,
      ];
  @override
  String? getActiveDrive() => AtomicClient.getActiveDrive();
  @override
  Future<String> getDriveName(String drive) =>
      AtomicClient.getProperty(drive, 'https://atomicdata.dev/properties/name');
  @override
  Future<void> createDrive(String name) async {
    final drive = await AtomicClient.createDrive(name);
    unawaited(VaultBackupHost.instance.driveMade(drive));
  }

  @override
  Future<void> switchDrive(String drive) async {
    await AtomicClient.setActiveDrive(drive);
    await AtomicSession.saveDrive(drive);
  }

  @override
  Future<String?> getPeerId() => AtomicClient.getPeerId();
  @override
  Future<String> getDeviceName() async {
    var name = await AtomicClient.getDeviceName();
    if (name.isEmpty) {
      name = await PairScreen.getDeviceName();
      if (name.isNotEmpty && name != 'localhost') {
        await AtomicClient.setDeviceName(name);
      }
    }
    return name;
  }

  @override
  Future<void> setDeviceName(String name) => AtomicClient.setDeviceName(name);
  @override
  Future<List<Map<String, String>>> getKnownPeers() =>
      AtomicClient.getKnownPeers();
  @override
  Future<Set<String>> livePeerIds() async => AtomicClient.livePeerIds();
  @override
  Future<List<Map<String, String>>> liveUnsavedPeers() async =>
      AtomicClient.liveUnsavedPeers();
  @override
  Future<void> removeKnownPeer(String nodeId) =>
      AtomicClient.removeKnownPeer(nodeId);
  @override
  Future<void> pair(BuildContext context) async {
    await PairScreen.show(context);
  }

  /// The active workspace, with that device; the same sync a scan runs.
  @override
  Future<String> Function(String nodeId) get syncPeer => (nodeId) async {
        if (await AtomicClient.getPeerId() == null) {
          await AtomicClient.startPeer();
        }
        final result = await AtomicClient.peerSync(nodeId)
            .timeout(const Duration(seconds: 30));
        return result.describe(null, _t);
      };

  static shared.Translate get _t => shared.tFor(shared.AtomicLocale.override ??
      PlatformDispatcher.instance.locale.languageCode);

  /// Replaced in tests.
  @visibleForTesting
  InviteAcceptorVia acceptInvite = (token, nodes) =>
      acceptInviteOn(AtomicStore.defaultStore(), token, nodes);

  @override
  Future<String> Function(String linkOrToken) get openInvite =>
      (linkOrToken) async {
        // The drive of a browser invite comes over browser sync.
        await PeerSyncHost.instance.start();
        final line = await openInviteLink(_t, () async {
          final joined =
              await Sharing.acceptInviteWith(acceptInvite, linkOrToken);
          // Open again after a restart of the app.
          if (getActiveDrive() == joined.drive) await switchDrive(joined.drive);
          return joined;
        }, openDrive: getActiveDrive, nameOf: getDriveName);
        AtomicClient.notifyStoreChanged();
        return line;
      };

  @override
  shared.PeerSearchInfo? peerSearchStatus() =>
      shared.PeerSearchInfo.fromJson(AtomicClient.peerSearchStatus());
  @override
  void Function() get searchAgain => AtomicClient.peerSearchAgain;

  static const _statsTtl = Duration(seconds: 30);
  static shared.StoreStats? _stats;
  static DateTime? _statsAt;
  static Future<shared.StoreStats?>? _statsRunning;

  /// Counted off the UI thread by the bridge, kept for 30 s, and one count at
  /// a time however often the card asks.
  @override
  Future<shared.StoreStats?> storeStats({bool refresh = false}) {
    final at = _statsAt;
    if (!refresh &&
        _stats != null &&
        at != null &&
        DateTime.now().difference(at) < _statsTtl) {
      return Future.value(_stats);
    }
    return _statsRunning ??= () async {
      try {
        final stats =
            shared.StoreStats.fromJson(await AtomicClient.storeStatsJson());
        _stats = stats;
        _statsAt = DateTime.now();
        return stats;
      } finally {
        _statsRunning = null;
      }
    }();
  }

  @override
  shared.DeviceInfo? deviceInfo() {
    final info = AtomicClient.deviceInfoJson();
    String? platform;
    try {
      platform = _platformName(Platform.operatingSystem);
    } catch (_) {
      // dart:io has no platform on the web.
    }
    return shared.DeviceInfo(
      platform: platform,
      appVersion: info['version'] as String?,
      arch: info['arch'] as String?,
    );
  }

  static String _platformName(String os) => switch (os) {
        'android' => 'Android',
        'ios' => 'iOS',
        'macos' => 'macOS',
        'windows' => 'Windows',
        'linux' => 'Linux',
        _ => os,
      };

  @override
  shared.AtomicServerBackend get servers => AppServerBackend();
  @override
  Future<void> Function() get signOut =>
      () => Accounts.instance.signOut(keep: false);
  @override
  Future<void> Function() get signOutAndKeep =>
      () => Accounts.instance.signOut(keep: true);
  @override
  Future<List<shared.AtomicIdentity>> otherAccounts() =>
      Accounts.instance.others();
  @override
  Future<void> Function(String subject) get switchAccount =>
      Accounts.instance.switchTo;
  @override
  Future<void> Function(String subject) get forgetAccount =>
      Accounts.instance.forget;
  @override
  Future<String> exportAccountSecret(String subject) =>
      Accounts.instance.secretOf(subject);
}

class AppServerBackend extends shared.AtomicServerBackend {
  @override
  Future<List<String>> knownServers() => AtomicSession.knownServers();
  @override
  Future<String?> activeServer() => AtomicSession.activeServer();
  @override
  Future<String?> driveServer() async {
    final drive = AtomicClient.getActiveDrive();
    return drive == null ? activeServer() : AtomicClient.driveServer(drive);
  }

  @override
  Future<bool> hasOtherDrives(String url) async {
    final drive = AtomicClient.driveKey(AtomicClient.getActiveDrive() ?? '');
    return AtomicClient.drivesOnServer(url)
        .any((other) => AtomicClient.driveKey(other) != drive);
  }

  @override
  Future<shared.ServerInfo> serverInfo(String url) => fetchServerInfo(url);

  @override
  Future<shared.DriveUsage?> driveUsage(String url) async {
    final session = await AtomicSession.load();
    if (session == null) return null;
    final drive = AtomicClient.getActiveDrive() ?? session.drive;
    if (drive == null) return null;
    return fetchDriveUsage(url, drive, AtomicAgent.fromSecret(session.secret));
  }

  @override
  Future<void> switchTo(String url) {
    final drive = AtomicClient.getActiveDrive();
    return oneSessionAtATime(() async {
      if (AtomicClient.getActiveDrive() != drive) throw anotherDriveOpened;
      await AtomicClient.closeWsSync();
      // Picked by the person: never replaced by the account's answer.
      await AtomicSession.setActiveServer(url, chosen: true);
      await tellDeclinedServers();
      await AtomicClient.openWsSync(url, chosen: true);
    });
  }

  @override
  Future<String?> hostingProvider() async {
    try {
      return '${await AccountStore.portal() ?? AccountStore.defaultPortal}';
    } catch (_) {
      return AccountStore.defaultPortal;
    }
  }

  @override
  Future<shared.DriveHosting> driveHosting() async {
    final drive = AtomicClient.getActiveDrive();
    if (drive == null) return const shared.DriveHosting.unknown();
    return AccountStore.driveHosting(drive);
  }

  @override
  late final Listenable changes =
      Listenable.merge([AccountStore.sessionChanges, driveServerChanges]);

  @override
  Future<void> moveDriveTo(String url) => move.moveDriveTo(url);

  @override
  Future<void> add(String url) async {
    await AtomicSession.addKnownServer(url);
    await tellDeclinedServers();
  }

  @override
  Future<void> remove(String url) => oneSessionAtATime(() async {
        if (shared.sameOrigin(url, await AtomicSession.activeServer())) {
          await AtomicClient.closeWsSync();
        }
        await AtomicClient.forgetServer(url);
        await AtomicSession.removeKnownServer(url);
      });

  @override
  Future<int> pushWorkspace(String url) => AtomicClient.syncDriveToServer(url);

  /// The servers the active drive's pkarr record names and that prove they
  /// hold it, so one that hosts the drive (an atomic.place node, a self-hosted
  /// one) is listed without being typed in. Only shown: a known server is
  /// connected to without a question ([AtomicClient.connectKnownServer]), so
  /// it is remembered once the person switches to it.
  @override
  Future<List<String>> discoverServers() async {
    final drive = AtomicClient.getActiveDrive();
    if (drive == null) return const [];
    return AtomicClient.verifiedDriveOrigins(drive);
  }
}
