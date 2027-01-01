import 'dart:async';

import 'package:flutter/foundation.dart' show listEquals;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import 'copyable_error.dart';
import 'device_stats.dart';
import 'drive_sync_status.dart';
import 'error_snack.dart';
import 'server_settings_section.dart';
import 'account/secret_sign_in.dart';
import 'account_row.dart';
import 'settings_backend.dart';
import 'error_texts.dart';
import 'strings.dart';
import 'sync_widgets.dart';
import 'this_device_card.dart';
import 'theme.dart';

/// What the panel knows, for the sections a host adds ([AtomicUserPanel]'s
/// builders).
class AtomicUserInfo {
  const AtomicUserInfo({
    required this.agent,
    required this.deviceName,
    required this.peerId,
    required this.activeDrive,
    required this.driveNames,
    required this.loads,
    required this.rename,
  });

  final AtomicIdentity? agent;
  final String deviceName;

  /// This device's node id, null while it is not online.
  final String? peerId;
  final String? activeDrive;

  /// Drive names read so far; empty for one not received yet.
  final Map<String, String> driveNames;

  /// How often the panel has loaded: a section reloads what it read when this
  /// changes (a drive was switched, a server changed).
  final int loads;

  /// Asks for a new device name.
  final VoidCallback rename;

  String driveLabel(String drive, [Translate t = tEn]) =>
      (driveNames[drive]?.isNotEmpty ?? false)
          ? shownDriveName(t, driveNames[drive]!)
          : t('Drive');
}

/// Who you are and everything that syncs, after the web app's Sync page: your
/// identity, the drive, this device and the devices and servers it syncs
/// with. The app shows it as a page, other apps as a dialog
/// ([showAtomicUserDialog]).
///
/// It is driven by an [AtomicSettingsBackend]; what the backend cannot do is
/// not shown. The host adds what only it has through the optional hooks.
class AtomicUserPanel extends StatefulWidget {
  const AtomicUserPanel({
    super.key,
    required this.backend,
    this.syncingDrives = false,
    this.driveSync = const [],
    this.openDrives,
    this.onInviteOpened,
    this.avatarBuilder,
    this.openProfile,
    this.accountBuilder,
    this.thisDeviceBuilder,
    this.signInAsOther,
    this.addAccount,
    this.onAccountSwitched,
    this.onSignedOut,
    this.openDemo,
    this.onCopied,
    this.openHostingProvider,
  });

  final AtomicSettingsBackend backend;

  /// See [ServerSettingsSection.openHostingProvider].
  final Future<void> Function(Uri provider)? openHostingProvider;

  /// The host is syncing. Read the local drive list again when it finishes.
  final bool syncingDrives;

  /// How each drive's sync stands: on the row of the drive in use, and a row
  /// for each other drive. A host that cannot say leaves it empty.
  final List<DriveSyncStatus> driveSync;

  /// Opens the host's drive list. Standalone panels use their own picker.
  final VoidCallback? openDrives;

  /// An invite was opened here, and its drive may be the active one now. For
  /// an app that keeps the open drive itself.
  final VoidCallback? onInviteOpened;

  /// The circle for an identity; its picture, emoji or initial by default.
  final Widget Function(AtomicIdentity? agent, double radius)? avatarBuilder;

  /// The agent's profile page. Without it a backend that can save the profile
  /// gets a dialog for the name.
  final Future<void> Function(BuildContext context, AtomicIdentity agent)?
      openProfile;

  /// The account that hosts the data, between the drive and this device.
  final Widget Function(BuildContext context, AtomicUserInfo info)?
      accountBuilder;

  /// This device's section; the [ThisDeviceCard] by default.
  final Widget Function(BuildContext context, AtomicUserInfo info)?
      thisDeviceBuilder;

  /// Signing in as another account, after the backend's own way of signing in
  /// with a pasted secret. Resolves true when the panel has to reload.
  final Future<bool> Function(BuildContext context)? signInAsOther;

  /// "Add account", below the accounts of this device: signing in to another
  /// one next to this one. Resolves true when the panel has to reload.
  final Future<bool> Function(BuildContext context)? addAccount;

  /// Called after switching to another account of this device, for a host that
  /// starts over as that account.
  final VoidCallback? onAccountSwitched;

  /// Called after signing out. Without it the panel reloads.
  final VoidCallback? onSignedOut;

  /// Opens the app's demo, listed below the accounts of this device. Null: the
  /// app has none.
  final VoidCallback? openDemo;

  /// Says that something was copied; a SnackBar by default.
  final void Function(BuildContext context, String message)? onCopied;

  @override
  State<AtomicUserPanel> createState() => _AtomicUserPanelState();
}

class _AtomicUserPanelState extends State<AtomicUserPanel> {
  AtomicSettingsBackend get _backend => widget.backend;
  Translate get t => tOf(context);

  bool _loading = true;
  String? _error;
  AtomicIdentity? _agent;
  String _deviceName = '';
  String? _peerId;
  String? _activeDrive;
  Map<String, String> _drives = {};
  final _driveChanges = ValueNotifier(0);

  /// Names of the drives in [AtomicUserPanel.driveSync], and those being read.
  final Map<String, String> _syncNames = {};
  final Set<String> _namesAsked = {};
  Timer? _agoTick;
  int _driveRead = 0;
  bool _readingDrives = false;
  String? _driveError;
  int _loads = 0;
  StreamSubscription<AtomicIdentity?>? _watch;

  String? _revealed;
  bool _secretOpen = false;
  bool _signInOpen = false;
  String? _linked;

  /// Until it is known whether an account is linked, nothing asks to sign in
  /// to one.
  bool _linkedKnown = false;
  String? _signInNote;
  bool _signInFailed = false;
  List<AtomicIdentity> _others = const [];

  /// The account being switched to.
  String? _switching;

  @override
  void initState() {
    super.initState();
    _readSyncNames();
    _load();
  }

  /// A name is asked again while it is unknown: a drive gets one when it
  /// arrives.
  void _readSyncNames() {
    for (final status in widget.driveSync) {
      final drive = status.drive;
      if (status.state == DriveSyncState.waiting ||
          (_syncNames[drive] ?? '').isNotEmpty ||
          !_namesAsked.add(drive)) {
        continue;
      }
      _backend.getDriveName(drive).then((name) {
        if (mounted && name.isNotEmpty) {
          setState(() => _syncNames[drive] = name);
        }
      }, onError: (Object _) {
        // Not on this device yet.
      }).whenComplete(() => _namesAsked.remove(drive));
    }
    // "2m ago" grows older without news from the host.
    if (widget.driveSync.isEmpty) {
      _agoTick?.cancel();
      _agoTick = null;
    } else {
      _agoTick ??= Timer.periodic(const Duration(seconds: 30), (_) {
        if (mounted) setState(() {});
      });
    }
  }

  @override
  void didUpdateWidget(AtomicUserPanel oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!listEquals(oldWidget.driveSync, widget.driveSync)) _readSyncNames();
    if (oldWidget.syncingDrives == widget.syncingDrives) return;
    // The picker is on a separate route. Notify it after the panel rebuilds.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || _loading) return;
      if (widget.syncingDrives) {
        _driveChanges.value++;
      } else {
        _readDrives();
      }
    });
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    // The notes the backend writes (after a sign-in, an invite) use the
    // language of the panel.
    _backend.t = tOf(context);
  }

  @override
  void dispose() {
    _watch?.cancel();
    _agoTick?.cancel();
    _driveChanges.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    try {
      final agent = await _backend.getActiveAgent();
      final deviceName = await _backend.getDeviceName();
      final peerId = await _backend.getPeerId();
      // A locked keychain is said, but does not hide the rest of the page.
      var others = const <AtomicIdentity>[];
      String? othersError;
      try {
        if (_backend.switchAccount != null) {
          others = await _backend.otherAccounts();
        }
      } catch (e) {
        debugPrint('The accounts were not read: $e');
        if (mounted) {
          othersError = t('Could not read the accounts on this device');
        }
      }
      if (!mounted) return;
      // Show the panel now; a person with many drives must not wait for
      // every drive's name before seeing their own devices.
      setState(() {
        if (_agent?.subject != agent?.subject) _drives = {};
        _agent = agent;
        _others = others;
        _deviceName = deviceName;
        _peerId = peerId;
        _activeDrive = _backend.getActiveDrive();
        _error = othersError;
        _loading = false;
        _loads++;
      });
      _follow();
      if (_backend.accountProviderName != null) {
        _backend.linkedAccount().then((a) {
          if (mounted) setState(() => _linked = a);
        }, onError: (Object _) {}).whenComplete(() {
          if (mounted) setState(() => _linkedKnown = true);
        });
      }
      await _readDrives();
    } catch (e) {
      if (mounted) {
        setState(() {
          _error = shownError(t, e);
          _loading = false;
          _loads++;
        });
      }
    }
  }

  /// Keep the panel and an already open picker in step. A switch or sync
  /// can start another read while names from the previous one are arriving.
  Future<void> _readDrives() async {
    final read = ++_driveRead;
    void update(VoidCallback change) {
      if (!mounted || read != _driveRead) return;
      setState(change);
      _driveChanges.value++;
    }

    update(() {
      _readingDrives = true;
      _driveError = null;
    });
    try {
      // When the host owns the picker, only the current drive needs a label.
      final drives = widget.openDrives == null
          ? await _backend.listDrives().timeout(const Duration(seconds: 30))
          : [if (_activeDrive case final drive?) drive];
      if (!mounted || read != _driveRead) return;
      update(() => _drives = {for (final d in drives) d: _drives[d] ?? ''});
      await Future.wait(drives.map((d) async {
        try {
          final name = await _backend
              .getDriveName(d)
              .timeout(const Duration(seconds: 5));
          update(() => _drives[d] = name);
        } catch (_) {
          // A listed drive might not be on this device yet.
        }
      }));
    } catch (e) {
      update(() => _driveError = shownError(t, e));
    } finally {
      update(() => _readingDrives = false);
    }
  }

  /// Follows the agent, so a name changed on another device shows without a
  /// button. Again after every load: a sign-in is a new agent.
  void _follow() {
    _watch?.cancel();
    _watch = _backend.watchActiveAgent()?.listen((agent) {
      if (mounted) setState(() => _agent = agent);
    }, onError: (Object _) {});
  }

  void _copy(String text, String what) {
    Clipboard.setData(ClipboardData(text: text));
    final onCopied = widget.onCopied;
    if (onCopied != null) return onCopied(context, t('{what} copied', {'what': what}));
    ScaffoldMessenger.of(context)
        .showSnackBar(SnackBar(content: Text(t('{what} copied', {'what': what}))));
  }

  void _fail(String what, Object e) => showErrorSnack(context, '$what: $e');

  Future<String?> _ask(String title, String hint,
      {String initial = '', String? action}) {
    final controller = TextEditingController(text: initial);
    return showDialog<String>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(title),
        content: TextField(
          controller: controller,
          autofocus: true,
          decoration: InputDecoration(hintText: hint),
          onSubmitted: (v) => Navigator.pop(ctx, v.trim()),
        ),
        actions: [
          TextButton(
              onPressed: () => Navigator.pop(ctx), child: Text(t('Cancel'))),
          TextButton(
              onPressed: () => Navigator.pop(ctx, controller.text.trim()),
              child: Text(action ?? t('Save'))),
        ],
      ),
    );
  }

  Future<void> _rename() async {
    final name =
        await _ask(t('Device name'), t('Only on this device'), initial: _deviceName);
    if (name == null || name.isEmpty) return;
    try {
      await _backend.setDeviceName(name);
      if (mounted) setState(() => _deviceName = name);
    } catch (e) {
      if (mounted) _fail(t('Could not rename the device'), e);
    }
  }

  bool get _canEditProfile =>
      widget.openProfile != null || _backend.saveProfile != null;

  Future<void> _openProfile() async {
    final agent = _agent;
    if (agent == null || !_canEditProfile) return;
    final open = widget.openProfile;
    if (open != null) {
      await open(context, agent);
    } else {
      final name =
          await _ask(t('Your name'), t('Name, seen on all your devices'), initial: agent.name ?? '');
      if (name == null || name.isEmpty) return;
      try {
        await _backend.saveProfile!(
            name: name, description: agent.description ?? '');
      } catch (e) {
        if (mounted) _fail(t('Could not save the name'), e);
      }
    }
    if (mounted) await _load();
  }

  Future<void> _newWorkspace() async {
    final name = await _ask(t('New drive'), t('Name'));
    if (name == null || name.isEmpty) return;
    try {
      await _backend.createDrive(name);
      await _load();
    } catch (e) {
      if (mounted) _fail(t('Could not create the drive'), e);
    }
  }

  Future<void> _switch(String drive) async {
    try {
      await _backend.switchDrive(drive);
      await _load();
    } catch (e) {
      if (mounted) _fail(t('Could not switch drive'), e);
    }
  }

  /// Copies the key of [account], or of who is signed in. A [dialog] closes, so
  /// the line that says so is not behind it.
  Future<void> _copySecret([BuildContext? dialog, AtomicIdentity? account]) async {
    if (dialog != null) Navigator.pop(dialog);
    try {
      final secret = account == null
          ? await _backend.exportSecret()
          : await _backend.exportAccountSecret(account.subject);
      if (mounted) _copy(secret, t('Secret key'));
    } catch (e) {
      if (mounted) _fail(t('Could not copy the secret key'), e);
    }
  }

  Future<void> _toggleSecret() async {
    if (_revealed != null) return setState(() => _revealed = null);
    try {
      final secret = await _backend.exportSecret();
      if (mounted) setState(() => _revealed = secret);
    } catch (e) {
      if (mounted) _fail(t('Could not show the secret key'), e);
    }
  }

  void _signedInWithSecret(String note) {
    setState(() {
      _signInNote = note;
      _signInFailed = false;
      _signInOpen = false;
      _revealed = null;
      _secretOpen = false;
    });
    unawaited(_load());
  }

  Future<void> _signInWithAccount() async {
    final t = this.t;
    String? note;
    var failed = false;
    try {
      note = await _backend.signInWithAccount!(context);
    } catch (e) {
      note = shownError(t, e);
      failed = true;
    }
    if (!mounted || note == null) return;
    setState(() {
      _signInNote = note;
      _signInFailed = failed;
      _revealed = null;
    });
    if (!failed) await _load();
  }

  Future<void> _signInAsOther() async {
    if (await widget.signInAsOther!(context) && mounted) await _load();
  }

  Future<void> _addAccount() async {
    if (await widget.addAccount!(context) && mounted) await _load();
  }

  Future<void> _signOut() async {
    final keep = _backend.signOutAndKeep;
    final signOut = await showDialog<Future<void> Function()>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(t('Sign out?')),
        content: Text(keep == null
            ? t("Your data stays on this device, but you'll need your secret key to sign back in.")
            : t('Keep this account on this device to switch back to it later. Anyone who can open this app can then do that too. If you remove it, only your secret key opens your data again, so save a copy of the key first.')),
        actions: [
          TextButton(
              onPressed: () => Navigator.pop(ctx), child: Text(t('Cancel'))),
          if (keep == null)
            TextButton(
                onPressed: () => Navigator.pop(ctx, _backend.signOut),
                child: Text(t('Sign out')))
          else ...[
            TextButton(
                onPressed: () => _copySecret(ctx), child: Text(t('Copy secret key'))),
            TextButton(
                style: TextButton.styleFrom(
                    foregroundColor: Theme.of(ctx).colorScheme.error),
                onPressed: () => Navigator.pop(ctx, _backend.signOut),
                child: Text(t('Sign out and remove'))),
            FilledButton(
                onPressed: () => Navigator.pop(ctx, keep),
                child: Text(t('Sign out and keep'))),
          ],
        ],
      ),
    );
    if (signOut == null) return;
    try {
      await signOut();
      final done = widget.onSignedOut;
      if (done != null) return done();
      _revealed = null;
      if (mounted) await _load();
    } catch (e) {
      if (mounted) _fail(t('Could not sign out'), e);
    }
  }

  Future<void> _switchAccount(AtomicIdentity account) async {
    if (_switching != null) return;
    setState(() => _switching = account.subject);
    final switched = widget.onAccountSwitched;
    try {
      await _backend.switchAccount!(account.subject);
      switched?.call();
    } catch (e) {
      if (mounted) _fail(t('Could not switch account'), e);
    }
    if (!mounted) return;
    setState(() {
      _switching = null;
      _revealed = null;
      _signInNote = null;
    });
    await _load();
  }

  Future<void> _newAccount() async {
    final name = await _ask(
        t('New account'), t('Name, seen on all your devices'));
    if (name == null || name.isEmpty) return;
    try {
      await _backend.createAccount!(name);
      await _load();
    } catch (e) {
      if (mounted) _fail(t('Could not make the account'), e);
    }
  }

  Future<void> _forgetAccount(AtomicIdentity account) async {
    final sure = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(t('Remove {name} from this device?',
            {'name': accountName(t, account)})),
        content: Text([
          t('This removes the secret key of this account from this device. Without a copy of the key nobody can open its data here any more, so save the key first.'),
          t('The data itself stays on this device.'),
        ].join(' ')),
        actions: [
          TextButton(
              onPressed: () => Navigator.pop(ctx), child: Text(t('Cancel'))),
          TextButton(
              onPressed: () => _copySecret(ctx, account),
              child: Text(t('Copy secret key'))),
          TextButton(
              style: TextButton.styleFrom(
                  foregroundColor: Theme.of(ctx).colorScheme.error),
              onPressed: () => Navigator.pop(ctx, true),
              child: Text(t('Remove'))),
        ],
      ),
    );
    if (sure != true) return;
    try {
      await _backend.forgetAccount!(account.subject);
      if (mounted) await _load();
    } catch (e) {
      if (mounted) _fail(t('Could not remove the account'), e);
    }
  }

  /// The other accounts of this device, a new one while signed out, and the
  /// app's demo.
  Widget _accounts(AppColors c) => Padding(
        padding: const EdgeInsets.only(top: SyncGap.l),
        child: SyncCard(divided: true, children: [
          for (final account in _others)
            AccountRow(
              account: account,
              avatar: _avatar(account, 16),
              switching: _switching == account.subject,
              onTap: () => _switchAccount(account),
              trailing: _backend.forgetAccount == null
                  ? null
                  : IconButton(
                      icon: const Icon(Icons.close),
                      color: c.textSecondary,
                      tooltip: t('Remove from this device'),
                      onPressed: () => _forgetAccount(account),
                    ),
            ),
          if (_agent != null && widget.addAccount != null)
            SyncRow(
              // As wide as the pictures above it.
              leading: SizedBox(
                  width: 32,
                  child: Icon(Icons.person_add_outlined, color: c.main)),
              title: t('Add account'),
              onTap: _switching == null ? _addAccount : null,
            ),
          if (_agent == null && _backend.createAccount != null)
            SyncRow(
              icon: Icons.person_add_outlined,
              title: t('New account'),
              subtitle: t('Starts with an empty drive'),
              onTap: _newAccount,
            ),
          if (widget.openDemo != null)
            SyncRow(
              icon: Icons.science_outlined,
              title: t('View the demo'),
              subtitle: t('Made-up data, apart from your own'),
              onTap: widget.openDemo,
            ),
        ]),
      );

  Future<void> _openInvite() async {
    final link = await _ask(
        t('Open an invite'), t('Paste the invite link'),
        action: t('Open'));
    if (link == null || link.isEmpty || !mounted) return;
    // Finding the other device can take half a minute. Whoever leaves this page
    // meanwhile still hears how it went, and the host opens the drive.
    final messenger = ScaffoldMessenger.of(context);
    final (translate, opened) = (t, widget.onInviteOpened);
    final failed = t('Could not open the invite');
    void say(String line) {
      if (!messenger.mounted) return;
      messenger.clearSnackBars();
      messenger.showSnackBar(SnackBar(content: Text(line)));
    }

    messenger.clearSnackBars();
    messenger.showSnackBar(SnackBar(
        duration: const Duration(minutes: 10),
        content: Text(t('Opening the invite…'))));
    try {
      final line = await _backend.openInvite!(link);
      say(line);
      opened?.call();
      if (mounted) await _load();
    } catch (e) {
      mounted ? _fail(failed, e) : say('$failed: ${shownError(translate, e)}');
    }
  }

  Future<void> _invite() async {
    final link = _backend.inviteLink!;
    await showDialog<void>(
      context: context,
      builder: (ctx) {
        var canEdit = false;
        String? copied;
        String? failed;
        return StatefulBuilder(
          builder: (ctx, setInner) => AlertDialog(
            title: Text(t('Invite to this drive')),
            content: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                SegmentedButton<bool>(
                  segments: [
                    ButtonSegment(value: false, label: Text(t('Can read'))),
                    ButtonSegment(value: true, label: Text(t('Can edit'))),
                  ],
                  selected: {canEdit},
                  onSelectionChanged: (s) => setInner(() {
                    canEdit = s.first;
                    copied = null;
                  }),
                ),
                if (copied != null) ...[
                  const SizedBox(height: SyncGap.m),
                  SelectableText(copied!),
                  const SizedBox(height: SyncGap.s),
                  Text(copied!.startsWith('atomic:')
                      // No server: the invite is redeemed by this device.
                      ? t('Link copied. Whoever has it can open this drive in their Atomic app, while this device is online.')
                      : t('Link copied. Anyone with it can open this drive.')),
                ],
                // Inline: this dialog sits above the panel's own messenger.
                if (failed != null) ...[
                  const SizedBox(height: SyncGap.m),
                  ErrorText(t('Could not make the link: {why}', {'why': failed!})),
                ],
              ],
            ),
            actions: [
              TextButton(
                  onPressed: () => Navigator.pop(ctx), child: Text(t('Close'))),
              TextButton(
                onPressed: () async {
                  try {
                    final url = await link(canEdit: canEdit);
                    await Clipboard.setData(ClipboardData(text: url));
                    if (!ctx.mounted) return;
                    setInner(() {
                      copied = url;
                      failed = null;
                    });
                  } catch (e) {
                    if (ctx.mounted) setInner(() => failed = shownError(t, e));
                  }
                },
                child: Text(t('Copy invite link')),
              ),
            ],
          ),
        );
      },
    );
  }

  String _driveLabel(String drive) => (_drives[drive]?.isNotEmpty ?? false)
      ? shownDriveName(t, _drives[drive]!)
      : t('Drive');

  AtomicUserInfo get _info => AtomicUserInfo(
      agent: _agent,
      deviceName: _deviceName,
      peerId: _peerId,
      activeDrive: _activeDrive,
      driveNames: _drives,
      loads: _loads,
      rename: _rename);

  @override
  Widget build(BuildContext context) {
    if (_loading) return const Center(child: AtomicSpinner());
    final c = syncColors(context);
    final info = _info;
    final error = _error ?? _driveError;
    return ListView(
      // Own padding, so the list does not add the system bar's by itself.
      padding: EdgeInsets.fromLTRB(SyncGap.l, SyncGap.xs, SyncGap.l,
          32 + MediaQuery.paddingOf(context).bottom),
      children: [
        if (error != null)
          Padding(
            padding: const EdgeInsets.only(bottom: SyncGap.m),
            child: SyncNote(error,
                tone: SyncTone.error, icon: Icons.error_outline),
          ),
        _identity(c),
        _account(c),
        if (_others.isNotEmpty ||
            (_agent != null && widget.addAccount != null) ||
            (_agent == null && _backend.createAccount != null) ||
            widget.openDemo != null)
          _accounts(c),
        _workspaceSwitcher(c),
        OtherDrivesSync(
          statuses: [
            for (final s in widget.driveSync)
              if (_activeDrive == null || !s.isFor(_activeDrive!)) s,
          ],
          nameOf: (drive) => _syncNames[drive] ?? _drives[drive] ?? '',
        ),
        if (widget.accountBuilder != null)
          widget.accountBuilder!(context, info),
        widget.thisDeviceBuilder?.call(context, info) ??
            ThisDeviceCard(
              backend: _backend,
              deviceName: _deviceName,
              peerId: _peerId,
              identity: _agent?.subject,
              driveNames: _drives,
              onRename: _rename,
            ),
        // Servers, paired devices and the pairing code: the browser's
        // Devices list.
        ServerSettingsSection(
          backend: _backend,
          onServerChanged: _load,
          openHostingProvider: widget.openHostingProvider,
        ),
      ],
    );
  }

  Widget _avatar(AtomicIdentity? agent, double radius) {
    final custom = widget.avatarBuilder;
    if (custom != null) return custom(agent, radius);
    final bytes = agent?.imageBytes;
    final emoji = agent?.emoji;
    final name = chosenAgentName(agent?.name);
    return CircleAvatar(
      radius: radius,
      backgroundImage: bytes == null ? null : MemoryImage(bytes),
      child: bytes != null
          ? null
          : emoji != null
              ? Text(emoji)
              : name != null
                  ? Text(name.characters.first.toUpperCase())
                  : Icon(Icons.person, size: radius * 1.1),
    );
  }

  Widget _identity(AppColors c) {
    final agent = _agent;
    final canEdit = agent != null && _canEditProfile;
    return InkWell(
      mouseCursor: WidgetStateMouseCursor.clickable,
      onTap: canEdit ? _openProfile : null,
      borderRadius: BorderRadius.circular(12),
      child: Row(children: [
        _avatar(agent, 28),
        const SizedBox(width: SyncGap.l),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                (agent?.name?.isNotEmpty ?? false)
                    ? shownAgentName(t, agent!.name!)
                    : t('You'),
                style: SyncText.title(c),
              ),
              if (agent != null)
                // The ID with a copy mark: a bare line of grey text gave
                // no hint that a tap copies it.
                Tooltip(
                  message: t('Copy ID'),
                  child: InkWell(
                    mouseCursor: WidgetStateMouseCursor.clickable,
                    key: const Key('copy-agent-id'),
                    onTap: () => _copy(agent.subject, t('Agent ID')),
                    borderRadius: BorderRadius.circular(6),
                    child: Padding(
                      padding:
                          const EdgeInsets.symmetric(vertical: SyncGap.s),
                      child: Row(mainAxisSize: MainAxisSize.min, children: [
                        Flexible(
                          child: Text(shortId(agent.subject),
                              overflow: TextOverflow.ellipsis,
                              style: SyncText.caption(c)),
                        ),
                        const SizedBox(width: SyncGap.s),
                        Icon(Icons.copy, size: 20, color: c.textSecondary),
                      ]),
                    ),
                  ),
                ),
            ],
          ),
        ),
        if (canEdit)
          // Names what a tap on the whole block does.
          Tooltip(
            message: widget.openProfile != null
                ? t('Edit profile')
                : t('Edit your name'),
            child: Icon(Icons.chevron_right,
                size: 24, color: c.textSecondary),
          ),
      ]),
    );
  }

  /// The one way to an account of the provider while there is none.
  Widget _signInCard(AppColors c) => Padding(
        padding: const EdgeInsets.only(top: SyncGap.l),
        child: SyncCard(padding: const EdgeInsets.all(SyncGap.l), children: [
          Text(
              t('Sign in to {provider}',
                  {'provider': _backend.accountProviderName!}),
              style: SyncText.bodyStrong(c)),
          const SizedBox(height: SyncGap.xs),
          Text(t('Open the drives of your account on this device too.'),
              style: SyncText.caption(c)),
          const SizedBox(height: SyncGap.m),
          SizedBox(
            width: double.infinity,
            child: SyncActionButton(
              key: const ValueKey('user-signin-account'),
              kind: SyncButtonKind.primary,
              label: t('Sign in'),
              onPressed: _signInWithAccount,
            ),
          ),
        ]),
      );

  /// Your account on this device: where it is linked, its key, and signing in
  /// and out. What opens is closed until tapped.
  Widget _account(AppColors c) {
    final signedIn = _agent != null;
    Widget expander(bool open) => Icon(
        open ? Icons.expand_less : Icons.expand_more,
        size: 24,
        color: c.textSecondary);
    final rows = [
      if (_backend.signInWithAccount != null && _linked != null)
        SyncRow(
          key: const ValueKey('user-signin-account'),
          icon: Icons.cloud_outlined,
          title: _linked!,
          subtitle: t('Linked to {provider}',
              {'provider': _backend.accountProviderName!}),
          onTap: _signInWithAccount,
        ),
      if (signedIn)
        Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          SyncRow(
            icon: Icons.key,
            title: t('Secret key'),
            trailing: expander(_secretOpen),
            onTap: () => setState(() {
              _secretOpen = !_secretOpen;
              _revealed = null;
            }),
          ),
          if (_secretOpen) ...[
            if (_revealed != null)
              Padding(
                padding: const EdgeInsets.fromLTRB(
                    SyncGap.l + SyncGap.xl + SyncGap.m, 0, SyncGap.l, 0),
                child: SelectableText(_revealed!, style: SyncText.mono(c)),
              ),
            Padding(
              // Their text lines up with the row's title.
              padding: const EdgeInsets.only(
                  left: SyncGap.l + SyncGap.xl, bottom: SyncGap.s),
              child: Wrap(children: [
                SyncTextAction(
                    label: _revealed == null
                        ? t('Show secret key')
                        : t('Hide secret key'),
                    onPressed: _toggleSecret),
                SyncTextAction(
                    label: t('Copy secret key'), onPressed: _copySecret),
              ]),
            ),
          ],
        ]),
      if (_backend.signInWithSecret != null)
        Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          SyncRow(
            icon: Icons.login,
            title: t('Sign in with a secret key'),
            trailing: expander(_signInOpen),
            onTap: () => setState(() => _signInOpen = !_signInOpen),
          ),
          if (_signInOpen)
            Padding(
              padding: const EdgeInsets.fromLTRB(
                  SyncGap.l, SyncGap.s, SyncGap.l, SyncGap.l),
              child: AtomicSecretSignIn(
                signIn: _backend.signInWithSecret!,
                onSignedIn: _signedInWithSecret,
                helperText: t('What you made on this device is added to it.'),
              ),
            ),
        ]),
      if (_backend.signOut != null && widget.signInAsOther != null)
        SyncRow(
          icon: Icons.swap_horiz,
          title: t('Sign in to another account'),
          onTap: _signInAsOther,
        ),
      if (_backend.signOut != null && signedIn)
        SyncRow(
          icon: Icons.logout,
          title: t('Sign out'),
          onTap: _signOut,
        ),
    ];
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      if (_backend.signInWithAccount != null && _linkedKnown && _linked == null)
        _signInCard(c),
      if (_signInNote != null)
        Padding(
          padding: const EdgeInsets.only(top: SyncGap.m),
          child: SyncNote(_signInNote!,
              tone: _signInFailed ? SyncTone.error : SyncTone.success),
        ),
      if (rows.isNotEmpty)
        Padding(
          padding: const EdgeInsets.only(top: SyncGap.l),
          child: SyncCard(divided: true, children: rows),
        ),
    ]);
  }

  String? get _driveProgress => widget.syncingDrives
      ? t('Syncing…')
      : _readingDrives
          ? t('Loading')
          : null;

  /// Open the drive list from the current drive.
  Widget _workspaceSwitcher(AppColors c) {
    final active = _activeDrive;
    final sync = active == null
        ? null
        : widget.driveSync.where((s) => s.isFor(active)).firstOrNull;
    // The host may be busy with another drive: that one's row spins then.
    final progress = sync != null || widget.driveSync.any((s) => s.busy)
        ? (_readingDrives ? t('Loading') : null)
        : _driveProgress;
    final mark = progress == null ? sync?.mark(context) : null;
    final title = active != null
        ? _driveLabel(active)
        : progress ??
            (_driveError == null ? t('No drive') : t('Could not load drives'));
    return Padding(
      padding: const EdgeInsets.only(top: SyncGap.l),
      child: SyncCard(divided: true, children: [
        SyncRow(
          icon: Icons.folder_outlined,
          title: title,
          subtitle: sync?.line(t) ??
              (active != null && progress != null && widget.syncingDrives
                  ? t('Looking for your devices')
                  : t('Drive')),
          trailing: Row(mainAxisSize: MainAxisSize.min, children: [
            if (mark != null) mark,
            if (progress != null)
              ExcludeSemantics(
                excluding: active == null,
                child: AtomicSpinner(size: 20, semanticsLabel: progress),
              ),
            // The same mark as the switcher on the drive's own page.
            Icon(
              Icons.unfold_more,
              size: 24,
              color: c.textSecondary,
            ),
          ]),
          onTap: widget.openDrives ?? _pickWorkspace,
        ),
        if (_backend.inviteLink != null && active != null)
          SyncRow(
            icon: Icons.person_add_alt_outlined,
            title: t('Invite someone'),
            onTap: _invite,
          ),
        if (_backend.openInvite != null)
          SyncRow(
            icon: Icons.link,
            title: t('Open an invite'),
            onTap: _openInvite,
          ),
      ]),
    );
  }

  Future<void> _pickWorkspace() async {
    final picked = await showModalBottomSheet<String>(
      context: context,
      isScrollControlled: true,
      backgroundColor: syncColors(context).bgBody,
      shape: const RoundedRectangleBorder(
          borderRadius: BorderRadius.vertical(top: Radius.circular(12))),
      builder: (ctx) => SafeArea(
        child: ListenableBuilder(
          listenable: _driveChanges,
          builder: (ctx, _) => _driveChoices(ctx),
        ),
      ),
    );
    if (!mounted || picked == null) return;
    if (picked.isEmpty) {
      await _newWorkspace();
    } else if (picked != _activeDrive) {
      await _switch(picked);
    }
  }

  /// Wait for all names before counting drives still missing on this device.
  Widget _driveChoices(BuildContext ctx) {
    final progress = _driveProgress;
    final seen = <String>{};
    final shown = <String>[];
    var elsewhere = 0;
    for (final d in _drives.keys) {
      if (!seen.add(driveKey(d))) continue;
      final named = (_drives[d] ?? '').isNotEmpty;
      if (named || d == _activeDrive) {
        shown.add(d);
      } else {
        elsewhere++;
      }
    }
    return ListView(
      shrinkWrap: true,
      children: [
        if (progress != null)
          Semantics(
            liveRegion: true,
            child: SyncRow(
              title: progress,
              trailing: const ExcludeSemantics(child: AtomicSpinner(size: 20)),
            ),
          )
        else if (_driveError != null)
          SyncRow(
            icon: Icons.error_outline,
            title: t('Could not load drives'),
            trailing: TextButton(
              onPressed: _readDrives,
              child: Text(t('Try again')),
            ),
          )
        else if (_drives.isEmpty)
          SyncRow(icon: Icons.folder_outlined, title: t('No drive')),
        for (final d in shown)
          SyncRow(
            icon: d == _activeDrive
                ? Icons.radio_button_checked
                : Icons.radio_button_off,
            title: _driveLabel(d),
            onTap: () => Navigator.pop(ctx, d),
          ),
        if (elsewhere > 0 && progress == null && _driveError == null)
          SyncRow(
            icon: Icons.cloud_download_outlined,
            iconColor: syncColors(ctx).textSecondary,
            title: elsewhere == 1
                ? t('1 more drive not on this device yet')
                : t('{n} more drives not on this device yet', {'n': elsewhere}),
          ),
        SyncRow(
          icon: Icons.add,
          title: t('New drive'),
          onTap: () => Navigator.pop(ctx, ''),
        ),
      ],
    );
  }
}

/// Opens [AtomicUserPanel] over [backend]: a dialog on a wide screen, a full
/// screen page on a narrow one. Takes the panel's hooks like the panel does.
/// It closes after signing out and before [openDemo].
Future<void> showAtomicUserDialog(
  BuildContext context, {
  required AtomicSettingsBackend backend,
  Widget Function(AtomicIdentity? agent, double radius)? avatarBuilder,
  Future<void> Function(BuildContext context, AtomicIdentity agent)?
      openProfile,
  VoidCallback? openDemo,
}) {
  // Its own messenger: the panel's snacks stay in this route, above its
  // barrier, and never reach the host app's scaffold behind it.
  Widget page(BuildContext ctx) => ScaffoldMessenger(
        child: Scaffold(
          backgroundColor: syncColors(ctx).bgBody,
          appBar: AppBar(
            title: Text(tOf(ctx)('User')),
            backgroundColor: syncColors(ctx).bgBody,
          ),
          body: AtomicUserPanel(
            backend: backend,
            avatarBuilder: avatarBuilder,
            openProfile: openProfile,
            onSignedOut: () => Navigator.of(ctx).pop(),
            openDemo: openDemo == null
                ? null
                : () {
                    Navigator.of(ctx).pop();
                    openDemo();
                  },
          ),
        ),
      );
  if (MediaQuery.sizeOf(context).width < 700) {
    return Navigator.of(context)
        .push(MaterialPageRoute<void>(fullscreenDialog: true, builder: page));
  }
  return showDialog<void>(
    context: context,
    builder: (ctx) => Dialog(
      clipBehavior: Clip.antiAlias,
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 560, maxHeight: 760),
        child: page(ctx),
      ),
    ),
  );
}
