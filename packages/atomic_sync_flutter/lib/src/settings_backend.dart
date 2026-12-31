import 'dart:async';
import 'dart:convert';

import 'package:atomic_sync_ui/atomic_sync_ui.dart' as ui;
import 'package:atomic_sync/atomic_sync.dart';
import 'package:flutter/foundation.dart' show defaultTargetPlatform;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import 'package:url_launcher/url_launcher.dart';

import 'account_session.dart';
import 'atomic_flutter.dart';
import 'drives.dart';
import 'identity.dart';
import 'pairing.dart';
import 'peers.dart';
import 'sharing.dart';

/// An icon button for an `AppBar` that opens the user panel of [node]: name,
/// drives, secret, sign in, invite link, devices and sign out.
///
/// ```dart
/// AppBar(title: Text('Notes'), actions: [AtomicAccountButton(node: node)])
/// ```
///
/// With an [accountProvider] the panel also offers to sign in with the account
/// at that provider; see [AtomicNodeSettings].
class AtomicAccountButton extends StatelessWidget {
  const AtomicAccountButton(
      {super.key,
      required this.node,
      this.accountProvider,
      this.accountProviderLabel,
      this.accountSession,
      this.openDemo});

  final AtomicParts node;
  final Uri? accountProvider;
  final String? accountProviderLabel;
  final ui.AtomicAccountSessionStore? accountSession;

  /// Opens the app's demo; the panel then lists it with the accounts and
  /// closes first.
  final VoidCallback? openDemo;

  @override
  Widget build(BuildContext context) => IconButton(
        icon: const Icon(Icons.account_circle_outlined),
        tooltip: ui.tOf(context)('Account'),
        onPressed: () => ui.showAtomicUserDialog(context,
            openDemo: openDemo,
            backend: AtomicNodeSettings(node,
                accountProvider: accountProvider,
                accountProviderLabel: accountProviderLabel,
                accountSession: accountSession)),
      );
}

/// The shared user panel (`package:atomic_sync_ui`) over a node: who you are,
/// the drives, the paired devices, sign in with a secret, an invite link
/// and sign out.
///
/// The secret of the account you were signed in as before a sign-in is kept
/// by the node's `AgentSecretStore`; [onPreviousSecret] also gets it, if the
/// app wants to keep it elsewhere.
///
/// Signing in with an account provider is off unless [accountProvider] (an
/// HTTPS origin) is given. Then the panel offers "Sign in with <provider>"
/// (named by [accountProviderLabel], else the provider's host): the account's
/// identity comes back from the system browser and replaces the node's agent
/// like a pasted secret does. The account's session is kept in
/// [accountSession] (the keychain by default) and removed on sign-out.
class AtomicNodeSettings extends ui.AtomicSettingsBackend {
  AtomicNodeSettings(this.node,
      {this.onPreviousSecret,
      this.accountProvider,
      this.accountProviderLabel,
      ui.AtomicAccountSessionStore? accountSession,
      this.openUrl})
      : accountSession = accountSession ??
            (accountProvider == null ? null : SecureAccountSessionStore());

  final AtomicParts node;
  final Uri? accountProvider;
  final String? accountProviderLabel;
  final ui.AtomicAccountSessionStore? accountSession;

  /// Opens the provider's approval page; the system browser by default.
  final Future<void> Function(Uri url)? openUrl;
  final void Function(String secret)? onPreviousSecret;
  List<DriveInfo> _drives = const [];

  Identity get _identity => node.identity;

  ui.AtomicIdentity _agent(Profile p) => ui.AtomicIdentity(
      subject: p.subject,
      name: p.name,
      description: p.description,
      emoji: p.emoji,
      imageUrl: p.imageUrl);

  @override
  Future<ui.AtomicIdentity?> getActiveAgent() async {
    final subject = _identity.subject;
    if (subject == null) return null;
    try {
      return _agent(await _identity.profile());
    } on StoreException {
      return ui.AtomicIdentity(subject: subject);
    }
  }

  @override
  Stream<ui.AtomicIdentity?>? watchActiveAgent() =>
      _identity.subject == null ? null : _identity.watchProfile().map(_agent);

  @override
  Future<void> Function(
      {required String name,
      required String description,
      ui.ProfilePicture? picture,
      bool? removePicture})? get saveProfile => (
          {required name, required description, picture, removePicture}) =>
      _identity.updateProfile(name: name, description: description);

  @override
  Future<String> exportSecret() async =>
      _identity.secret ?? (throw StateError(t('You are signed out.')));

  @override
  Future<List<String>> listDrives() async {
    _drives = _identity.subject == null ? const [] : await node.drives.list();
    return [for (final d in _drives) d.subject];
  }

  @override
  String? getActiveDrive() => node.store.drive;

  @override
  Future<String> getDriveName(String drive) async =>
      _drives.where((d) => d.subject == drive).firstOrNull?.name ?? '';

  @override
  Future<void> createDrive(String name) => node.drives.create(name);

  @override
  Future<void> switchDrive(String drive) => node.drives.switchTo(drive);

  @override
  Future<ui.StoreStats?> storeStats({bool refresh = false}) async =>
      ui.StoreStats.fromJson(jsonDecode(await node.storeStatsJson()));

  @override
  ui.DeviceInfo? deviceInfo() {
    final Object? info;
    try {
      info = jsonDecode(node.deviceInfoJson());
    } catch (_) {
      return null;
    }
    if (info is! Map) return null;
    return ui.DeviceInfo(
        platform: switch (defaultTargetPlatform) {
          TargetPlatform.android => 'Android',
          TargetPlatform.iOS => 'iOS',
          TargetPlatform.macOS => 'macOS',
          TargetPlatform.windows => 'Windows',
          TargetPlatform.linux => 'Linux',
          TargetPlatform.fuchsia => 'Fuchsia',
        },
        appVersion: info['version'] as String?,
        arch: info['arch'] as String?);
  }

  @override
  Future<String?> getPeerId() async => node.peers.nodeId;

  @override
  Future<String> getDeviceName() async => node.peers.deviceName;

  @override
  Future<void> setDeviceName(String name) async => node.peers.deviceName = name;

  @override
  Future<List<Map<String, String>>> getKnownPeers() async => [
        for (final p in node.peers.known)
          {
            'node_id': p.nodeId,
            'name': p.name,
            if (p.lastSynced != null)
              'last_synced': '${p.lastSynced!.millisecondsSinceEpoch}',
            if (p.lastSent != null) 'last_sent': '${p.lastSent}',
            if (p.lastReceived != null) 'last_received': '${p.lastReceived}',
          }
      ];

  /// Also what makes the devices list follow who is connected: the panel
  /// re-reads the live devices while a search status is shown.
  @override
  ui.PeerSearchInfo? peerSearchStatus() {
    final s = node.peers.searchStatus;
    if (s.state.isEmpty) return null;
    return ui.PeerSearchInfo(state: s.state, message: s.message);
  }

  @override
  Future<Set<String>> livePeerIds() async => node.peers.liveIds;

  @override
  Future<List<Map<String, String>>> liveUnsavedPeers() async => [
        for (final p in node.peers.livePeers)
          {'node_id': p.nodeId, 'name': p.name}
      ];

  @override
  Future<void> removeKnownPeer(String nodeId) async =>
      node.peers.remove(nodeId);

  @override
  Future<void> pair(BuildContext context) => showDialog<void>(
      context: context, builder: (_) => _PairDialog(node.peers));

  @override
  Future<String> Function(String nodeId)? get syncPeer => (nodeId) async {
        final r = await node.peers.syncWith(nodeId);
        return _synced(t, r);
      };

  @override
  void Function()? get searchAgain => node.peers.searchAgain;

  @override
  Future<void> Function()? get signOut => () async {
        final subject = _identity.subject;
        await _identity.signOut();
        // The person chose to remove it, so an earlier copy goes too.
        if (subject != null) await _identity.forget(subject);
        await accountSession?.clear();
      };

  /// A browser keeps no other accounts: their keys would be readable there.
  bool get _keepsAccounts => _identity is KeptAccounts;

  @override
  Future<void> Function()? get signOutAndKeep => !_keepsAccounts
      ? null
      : () async {
          await _identity.signOut(keepOnDevice: true);
          await accountSession?.clear();
        };

  @override
  Future<List<ui.AtomicIdentity>> otherAccounts() async => [
        for (final a in await _identity.accounts())
          ui.AtomicIdentity(subject: a.subject, name: a.name)
      ];

  @override
  Future<void> Function(String subject)? get switchAccount => !_keepsAccounts
      ? null
      : (subject) async {
          await _identity.switchTo(subject);
          // The session belongs to the account that was just left.
          await accountSession?.clear();
        };

  @override
  Future<void> Function(String subject)? get forgetAccount => _identity.forget;

  @override
  Future<String> exportAccountSecret(String subject) =>
      _identity.secretOf(subject);

  @override
  Future<void> Function(String name)? get createAccount =>
      _identity.subject != null
          ? null
          : (name) async {
              await _identity.create(name);
            };

  @override
  String? get accountProviderName => accountProvider == null
      ? null
      : ui.accountProviderName(accountProvider!, accountProviderLabel);

  @override
  Future<String?> linkedAccount() async =>
      accountSession == null ? null : ui.linkedAccountLabel(accountSession!);

  @override
  Future<String?> Function(BuildContext context)? get signInWithAccount =>
      accountProvider == null
          ? null
          : (context) async {
              final found = await ui.signInWithAccountProvider(context,
                  provider: accountProvider!,
                  store: accountSession!,
                  deviceName: node.peers.deviceName,
                  // The panel has its own row for it.
                  offerSecret: false,
                  openUrl: openUrl ??
                      (url) async {
                        if (!await launchUrl(url,
                            mode: LaunchMode.externalApplication)) {
                          throw StateError(t('Could not open the browser.'));
                        }
                      });
              if (found == null) return null;
              try {
                return await _signInWithSecret(found.secret);
              } catch (_) {
                await accountSession!.clear();
                rethrow;
              }
            };

  @override
  Future<String> Function(String secret)? get signInWithSecret =>
      _signInWithSecret;

  /// "Notes", "Notes and Recipes", "Notes, Recipes and Cooking"; [names] are
  /// already quoted.
  String _joinNames(List<String> names) => names.length < 2
      ? names.join()
      : '${names.sublist(0, names.length - 1).join(', ')} '
          '${t('and')} ${names.last}';

  Future<String> _signInWithSecret(String secret) async {
    final found = await _identity.signIn(secret);
    final previous = found.previousSecret;
    if (previous != null) onPreviousSecret?.call(previous);
    final drives = await node.drives.list();
    final names = [
      for (final subject in found.broughtAlong)
        '"${ui.shownDriveName(t, drives.where((d) => d.subject == subject && d.name.isNotEmpty).map((d) => d.name).firstOrNull ?? t('Untitled drive'))}"'
    ];
    return [
      t('You are signed in.'),
      if (names.isNotEmpty)
        t('Added to your account: {names}.', {'names': _joinNames(names)}),
      if (found.needsSync) t('Your drive is not on this device yet. Connect to a server or add a device to get it.'),
    ].join(' ');
  }

  @override
  Future<String> Function({required bool canEdit})? get inviteLink =>
      ({required canEdit}) async {
        final drive = node.store.drive;
        if (drive == null) {
          throw StateError(t('There is no drive to invite to.'));
        }
        final status = node.sync.status;
        final origin = status.connected ? status.origin : null;
        if (origin == null) {
          // No server: the link is opened at one of this account's devices,
          // which must be findable, so this device starts announcing now.
          try {
            await node.peers.start();
          } on StoreException catch (e) {
            throw StateError(t('This device cannot be reached by others right now. {why}',
                {'why': ui.shownError(t, e.message)}));
          }
        }
        return node.sharing.createInviteLink(origin, drive,
            role: canEdit ? ShareRole.write : ShareRole.read);
      };

  @override
  Future<String> Function(String linkOrToken)? get openInvite =>
      !node.sharing.canAccept
          ? null
          : (linkOrToken) => openInviteLink(
                t,
                () => node.sharing.acceptInvite(linkOrToken),
                openDrive: () => node.drives.current,
                nameOf: (drive) async => (await node.drives.list())
                    .where((d) => d.subject == drive)
                    .map((d) => d.name)
                    .firstOrNull,
              );
}

/// Opens an invite with [accept] and says what happened, for
/// [ui.AtomicSettingsBackend.openInvite]. What goes wrong is thrown as a
/// sentence for the person.
Future<String> openInviteLink(
  ui.Translate t,
  Future<AcceptedInvite> Function() accept, {
  required String? Function() openDrive,
  required Future<String?> Function(String drive) nameOf,
}) async {
  final AcceptedInvite joined;
  try {
    joined = await accept();
  } on StoreException catch (e) {
    throw StateError(e.message);
  }
  final loading = [
    if (joined.syncPending) t('It is still loading from the other device.'),
  ];
  // The native acceptor selects drives. An invitation may also point to a
  // document or to a drive that is still loading.
  if (openDrive() != joined.drive) {
    return [t('Invitation accepted.'), ...loading].join(' ');
  }
  final name = await nameOf(joined.drive);
  final what = name == null || name.isEmpty
      ? t('the drive')
      : '"${ui.shownDriveName(t, name)}"';
  return [
    joined.write
        ? t('You can now edit {what}, and it is open.', {'what': what})
        : t('You can now read {what}, and it is open.', {'what': what}),
    ...loading,
  ].join(' ');
}

String _synced(ui.Translate t, PeerSyncResult r) => r.inSync
    ? t('Everything was already in sync.')
    : t('Received {received} and sent {sent} items.',
        {'received': r.imported, 'sent': r.pushed});

/// Adding a device: the code to type on the other one, or the other one's.
class _PairDialog extends StatefulWidget {
  const _PairDialog(this.peers);

  final Peers peers;

  @override
  State<_PairDialog> createState() => _PairDialogState();
}

class _PairDialogState extends State<_PairDialog> {
  ui.Translate get t => ui.tOf(context);

  final _field = TextEditingController();
  String? _note;

  @override
  void initState() {
    super.initState();
    widget.peers.start().then((_) {
      if (mounted) setState(() {});
    }, onError: (Object e) {
      if (mounted) setState(() => _note = ui.shownError(t, e));
    });
  }

  @override
  void dispose() {
    _field.dispose();
    super.dispose();
  }

  Future<void> _add() async {
    final t = this.t;
    String note;
    try {
      if (PairingCode.parse(_field.text) == null) {
        throw FormatException(t('That is not a code from another device.'));
      }
      note = t('Device added. {detail}',
          {'detail': _synced(t, await widget.peers.pair(_field.text))});
      _field.clear();
    } on FormatException catch (e) {
      note = ui.shownError(t, e.message);
    } on StoreException catch (e) {
      note = ui.shownError(t, e.message);
    }
    if (mounted) setState(() => _note = note);
  }

  @override
  Widget build(BuildContext context) {
    final code = widget.peers.pairingCode;
    return AlertDialog(
      title: Text(t('Add a device')),
      content: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(t('Type this code on your other device, or scan it, to sync without a server.')),
            if (code != null) ...[
              const SizedBox(height: 8),
              SelectableText(code),
              TextButton(
                  onPressed: () => Clipboard.setData(ClipboardData(text: code)),
                  child: Text(t('Copy code'))),
            ],
            TextField(
              controller: _field,
              decoration: InputDecoration(labelText: t('Code from another device')),
            ),
            if (_note != null)
              Padding(
                padding: const EdgeInsets.only(top: 8),
                child: Text(_note!),
              ),
          ],
        ),
      ),
      actions: [
        TextButton(
            onPressed: () => Navigator.pop(context), child: Text(t('Close'))),
        FilledButton(onPressed: _add, child: Text(t('Add device'))),
      ],
    );
  }
}
