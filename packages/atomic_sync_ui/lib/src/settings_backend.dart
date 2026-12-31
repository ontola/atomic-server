import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'device_stats.dart';
import 'server_info.dart';
import 'strings.dart';

/// Public identity only. Secrets are retrieved on explicit user action.
class AtomicIdentity {
  const AtomicIdentity({
    required this.subject,
    this.name,
    this.description,
    this.imageUrl,
    this.imageBytes,
    this.emoji,
  });
  final String subject;
  final String? name;
  final String? description;

  /// The agent's picture (the download URL of its `icon` File), if any.
  final String? imageUrl;

  /// The picture's bytes, when this device holds the picture's file.
  final Uint8List? imageBytes;

  /// The agent's emoji icon, if it has one and no picture.
  final String? emoji;
}

/// A picture the person picked for their profile.
class ProfilePicture {
  const ProfilePicture(
      {required this.name, required this.mimeType, required this.bytes});
  final String name;
  final String mimeType;
  final Uint8List bytes;
}

/// Host-owned persistence, authentication and transport for the settings UI.
/// Implementations must throw on failure; widgets only update after success.
/// No database, native bridge, global singleton or audio thread is owned here.
abstract class AtomicSettingsBackend {
  /// The language of the notes this backend writes itself (after a sign-in or
  /// an invite). The panel sets it from its locale each time it builds; a host
  /// that has no panel can set it too.
  Translate t = tEn;

  Future<AtomicIdentity?> getActiveAgent();
  Future<String> exportSecret();
  Future<List<String>> listDrives();
  String? getActiveDrive();
  Future<String> getDriveName(String drive);
  Future<void> createDrive(String name);

  /// Persist the selection and switch any application-specific data atomically.
  Future<void> switchDrive(String drive);
  Future<String?> getPeerId();
  Future<String> getDeviceName();
  Future<void> setDeviceName(String name);
  Future<List<Map<String, String>>> getKnownPeers();
  Future<Set<String>> livePeerIds();

  /// Devices connected right now that are not paired (they dialed us). Shown
  /// only; nothing about them is saved. Maps with `node_id` and `name`.
  Future<List<Map<String, String>>> liveUnsavedPeers() async => const [];
  Future<void> removeKnownPeer(String nodeId);
  Future<void> pair(BuildContext context);

  /// Syncs with one paired device now and says what moved, in a line to show
  /// ("Received 3 resources from Polle's iPhone"). Null: no "Sync now".
  Future<String> Function(String nodeId)? get syncPeer => null;

  /// Optional capabilities; unavailable actions are not displayed.
  AtomicServerBackend? get servers => null;

  /// Signs out. With [signOutAndKeep] this one also removes the account's secret key from
  /// the device, and the panel lets the person choose between the two.
  Future<void> Function()? get signOut => null;

  /// Signs out and keeps the account in [otherAccounts].
  Future<void> Function()? get signOutAndKeep => null;

  /// The accounts kept on this device that are not signed in, to switch to.
  Future<List<AtomicIdentity>> otherAccounts() async => const [];

  /// Signs out, keeping this account, and in as [otherAccounts]' `subject`.
  /// Null: no switching, and [otherAccounts] is not asked.
  Future<void> Function(String subject)? get switchAccount => null;

  /// Removes one of [otherAccounts] and its secret key from this device.
  Future<void> Function(String subject)? get forgetAccount => null;

  /// The secret key of one of [otherAccounts].
  Future<String> exportAccountSecret(String subject) =>
      throw UnsupportedError('This app keeps no other accounts');

  /// Starts a new account with this name and an empty drive. Offered while
  /// nobody is signed in.
  Future<void> Function(String name)? get createAccount => null;

  /// Signs in as the agent of a pasted secret and says what happened, in a
  /// line to show. Throws for a text that is no secret. Null: no such row.
  Future<String> Function(String secret)? get signInWithSecret => null;

  /// The hosted account provider this host can sign in with, as people know
  /// it (its host, or the app's label). Null: none, and no such row.
  String? get accountProviderName => null;

  /// Signs in with the provider's account in the system browser and says what
  /// happened, in a line to show. Null: no such row. Throws a sentence.
  Future<String?> Function(BuildContext context)? get signInWithAccount => null;

  /// Who is linked at the provider (an address, or its host when it cannot be
  /// read); null when nobody is. Only asked when [accountProviderName] is set.
  Future<String?> linkedAccount() async => null;

  /// Opens a pasted invite (a link or its token), makes the invited drive
  /// the active one and says what happened, in a line to show. Throws a
  /// sentence for a link that does not work. Null: no "Open an invite" row.
  Future<String> Function(String linkOrToken)? get openInvite => null;

  /// A link that invites someone to the active drive. Null: no invite row.
  Future<String> Function({required bool canEdit})? get inviteLink => null;

  /// The active agent now and after every change of it, here or on another
  /// device, so a renamed profile shows without a button. Null: no live
  /// updates. Asked again after every load (a sign-in is a new agent).
  Stream<AtomicIdentity?>? watchActiveAgent() => null;

  /// Saves the agent's own profile (a commit by the agent, synced like any
  /// edit). Without it the profile is only shown, not edited natively.
  ///
  /// [picture] replaces the profile picture; [removePicture] takes it away.
  /// With neither the picture stays as it is.
  Future<void> Function(
      {required String name,
      required String description,
      ProfilePicture? picture,
      bool? removePicture})? get saveProfile => null;

  /// Lets the person pick a picture (null when they cancel). Without it the
  /// profile editor does not offer to change the picture. The context is where
  /// the host may first ask where to pick it from.
  Future<ProfilePicture?> Function(BuildContext context)? get pickProfilePicture => null;

  /// What the search for this account's other devices is doing, or null when
  /// the host does not search (then nothing is shown).
  PeerSearchInfo? peerSearchStatus() => null;

  /// Look for the other devices now. Null: no "Search again" button.
  void Function()? get searchAgain => null;

  /// How much of the person's data this device holds. Slow on a big store: the
  /// card asks lazily; the host may cache, and [refresh] asks for a fresh count. Null: the host cannot say (nothing shown).
  Future<StoreStats?> storeStats({bool refresh = false}) async => null;

  /// What this build and platform are; null when unknown.
  DeviceInfo? deviceInfo() => null;
}

/// The device search's state (`peer_search_status` in the bridge): what it is
/// doing, in a line to show, and why, for a details line.
class PeerSearchInfo {
  const PeerSearchInfo({
    required this.state,
    required this.message,
    this.detail,
    this.retryInSecs,
    this.lastCheckedMs,
  });

  /// `starting`, `searching`, `no_peers_yet`, `connected` or `failed`.
  final String state;
  final String message;
  final String? detail;
  final int? retryInSecs;
  final int? lastCheckedMs;

  bool get busy => state == 'starting' || state == 'searching';
  bool get connected => state == 'connected';
  bool get failed => state == 'failed';

  static PeerSearchInfo? fromJson(Map<String, dynamic> json) {
    final state = json['state'];
    if (state is! String) return null;
    return PeerSearchInfo(
      state: state,
      message: json['message'] as String? ?? '',
      detail: json['detail'] as String?,
      retryInSecs: (json['retry_in_secs'] as num?)?.toInt(),
      lastCheckedMs: (json['last_checked_ms'] as num?)?.toInt(),
    );
  }
}

/// Whether the hosting provider's account hosts the active drive.
enum DriveHostingState { hosted, notHosted, unknown }

/// What the account at the hosting provider says about the active drive.
class DriveHosting {
  /// The provider keeps the drive on [server], or has a place there for it.
  const DriveHosting.hosted(String this.server)
      : state = DriveHostingState.hosted;

  /// The account was read, and has no server for this drive.
  const DriveHosting.notHosted()
      : state = DriveHostingState.notHosted,
        server = null;

  /// No account is linked, or it could not be read.
  const DriveHosting.unknown()
      : state = DriveHostingState.unknown,
        server = null;

  final DriveHostingState state;

  /// The origin of the server, when [state] is hosted.
  final String? server;
}

/// Optional always-on server support. The host keeps credentials and signed
/// HTTP reads; the shared widgets receive only public server/usage data.
abstract class AtomicServerBackend {
  Future<List<String>> knownServers();

  /// The server this device is connected to.
  Future<String?> activeServer();

  /// The server the edits of the active drive go to; null when it has none. An
  /// app that keeps one server for everything leaves this as it is.
  Future<String?> driveServer() => activeServer();

  /// Whether drives other than the active one are kept on [url].
  Future<bool> hasOtherDrives(String url) async => false;
  Future<ServerInfo> serverInfo(String url);
  Future<DriveUsage?> driveUsage(String url);
  /// Connects to [url]. Copies nothing there.
  Future<void> switchTo(String url);
  Future<void> add(String url);
  Future<void> remove(String url);
  Future<int> pushWorkspace(String url);

  /// Servers found for the active drive without being typed in (its pkarr
  /// record's https origins whose genesis verified). The host does not remember
  /// or use them: the section shows them while it is open, and choosing one is
  /// [moveDriveTo].
  Future<List<String>> discoverServers() async => const [];

  /// The https origin of the hosting service this app recommends. Its servers
  /// ([belongsToProvider]) then show as one card, first in the list, and every
  /// other server is called self-hosted. Null: no server stands out.
  Future<String?> hostingProvider() async => null;

  /// What the account at [hostingProvider] says about the active drive.
  Future<DriveHosting> driveHosting() async => const DriveHosting.unknown();

  /// Fires when the answers above may be different (an account was linked, a
  /// connection was made for another drive).
  Listenable? get changes => null;

  /// Makes [url] the server of the active drive, and puts the drive there when
  /// it is missing. Done only when this returns; when it throws, the server
  /// that was in use has to be in use again.
  Future<void> moveDriveTo(String url) => switchTo(url);
}

bool isLiveAtomicPeer(String known, Set<String> live) {
  String normalize(String id) {
    var value = id.trim().toLowerCase();
    if (value.startsWith('atomic:node:')) {
      value = 'did:ad:node:${value.substring(12)}';
    }
    if (value.startsWith('did:ad:node:')) {
      value = value.substring(12);
      if (value.length > 64) value = value.substring(0, 64);
    }
    if (value.startsWith('iroh:')) value = value.substring(5);
    return value;
  }

  return live.any((id) => normalize(id) == normalize(known));
}
