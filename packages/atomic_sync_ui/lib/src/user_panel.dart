import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import 'copyable_error.dart';
import 'device_stats.dart';
import 'error_snack.dart';
import 'server_settings_section.dart';
import 'settings_backend.dart';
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
    this.openDrives,
    this.driveAvatarBuilder,
    this.loadDriveStatus,
    this.avatarBuilder,
    this.openProfile,
    this.accountBuilder,
    this.thisDeviceBuilder,
    this.signInAsOther,
    this.onSignedOut,
    this.onCopied,
  });

  final AtomicSettingsBackend backend;

  /// The host is syncing. Read the local drive list again when it finishes.
  final bool syncingDrives;

  /// Opens the host's drive list. Standalone panels use their own picker.
  final VoidCallback? openDrives;

  /// Shows the same picture or emoji as the host's drive picker.
  final Widget Function(String drive, double size)? driveAvatarBuilder;

  /// Local sync summary for the current drive, in place of its generic label.
  /// Rechecked while the panel is open. Must not contact the server.
  final Future<String?> Function(String drive)? loadDriveStatus;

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

  /// Called after signing out. Without it the panel reloads.
  final VoidCallback? onSignedOut;

  /// Says that something was copied; a SnackBar by default.
  final void Function(BuildContext context, String message)? onCopied;

  @override
  State<AtomicUserPanel> createState() => _AtomicUserPanelState();
}

class _AtomicUserPanelState extends State<AtomicUserPanel> {
  AtomicSettingsBackend get _backend => widget.backend;
  Translate get t => tOf(context);

  final _secretField = TextEditingController();
  bool _loading = true;
  String? _error;
  AtomicIdentity? _agent;
  String _deviceName = '';
  String? _peerId;
  String? _activeDrive;
  Map<String, String> _drives = {};
  final _driveChanges = ValueNotifier(0);
  int _driveRead = 0;
  String? _driveStatus;
  Timer? _nextStatus;
  bool _readingDrives = false;
  String? _driveError;
  int _loads = 0;
  StreamSubscription<AtomicIdentity?>? _watch;

  String? _revealed;
  bool _signInOpen = false;
  String? _linked;
  String? _signInNote;
  bool _signInFailed = false;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void didUpdateWidget(AtomicUserPanel oldWidget) {
    super.didUpdateWidget(oldWidget);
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
    _nextStatus?.cancel();
    _watch?.cancel();
    _driveChanges.dispose();
    _secretField.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    try {
      final agent = await _backend.getActiveAgent();
      final deviceName = await _backend.getDeviceName();
      final peerId = await _backend.getPeerId();
      if (!mounted) return;
      final drive = _backend.getActiveDrive();
      // Show the panel now; a person with many drives must not wait for
      // every drive's name before seeing their own devices.
      setState(() {
        if (_agent?.subject != agent?.subject || _activeDrive != drive) {
          _driveStatus = null;
        }
        if (_agent?.subject != agent?.subject) _drives = {};
        _agent = agent;
        _deviceName = deviceName;
        _peerId = peerId;
        _activeDrive = drive;
        _error = null;
        _loading = false;
        _loads++;
      });
      _follow();
      if (_backend.accountProviderName != null) {
        _backend.linkedAccount().then((a) {
          if (mounted) setState(() => _linked = a);
        }, onError: (Object _) {});
      }
      await _readDrives();
    } catch (e) {
      if (mounted) {
        setState(() {
          _error = '$e';
          _loading = false;
          _loads++;
        });
      }
    }
  }

  // An acknowledgement can arrive after the host's sync job ends. Keep
  // this read independent of drive names and the linked account.
  Future<void> _readDriveStatus(int read) async {
    _nextStatus?.cancel();
    final drive = _activeDrive;
    final load = widget.loadDriveStatus;
    if (drive == null || load == null) return;
    String? status;
    try {
      status = await load(drive);
    } catch (_) {
      // The drive switcher remains usable without local history.
    }
    if (!mounted || read != _driveRead) return;
    if (_driveStatus != status) setState(() => _driveStatus = status);
    _nextStatus = Timer(const Duration(seconds: 15), () => _readDriveStatus(read));
  }

  /// Keep the panel and an already open picker in step. A switch or sync
  /// can start another read while names from the previous one are arriving.
  Future<void> _readDrives() async {
    final read = ++_driveRead;
    unawaited(_readDriveStatus(read));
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
      update(() => _driveError = '$e');
    } finally {
      update(() => _readingDrives = false);
    }
  }

  /// Follows the agent, so a name changed on another device shows without a
  /// button. Again after every load: a sign-in is a new agent.
  void _follow() {
    _watch?.cancel();
    _watch = _backend.watchActiveAgent()?.listen((agent) {
      if (!mounted) return;
      final changed = _agent?.subject != agent?.subject;
      setState(() {
        _agent = agent;
        if (changed) _driveStatus = null;
      });
      if (changed) _readDrives();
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

  Future<String?> _ask(String title, String hint, {String initial = ''}) {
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
              child: Text(t('Save'))),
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

  Future<void> _copySecret() async {
    try {
      _copy(await _backend.exportSecret(), t('Secret key'));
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

  Future<void> _signInWithSecret() async {
    String note;
    var failed = false;
    try {
      note = await _backend.signInWithSecret!(_secretField.text.trim());
      _secretField.clear();
    } catch (e) {
      note = '$e';
      failed = true;
    }
    if (!mounted) return;
    setState(() {
      _signInNote = note;
      _signInFailed = failed;
      _signInOpen = failed;
      _revealed = null;
    });
    if (!failed) await _load();
  }

  Future<void> _signInWithAccount() async {
    String? note;
    var failed = false;
    try {
      note = await _backend.signInWithAccount!(context);
    } catch (e) {
      note = '$e'.replaceFirst('Bad state: ', '');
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

  Future<void> _signOut() async {
    final confirm = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(t('Sign out?')),
        content: Text(t("Your data stays on this device, but you'll need your secret key to sign back in.")),
        actions: [
          TextButton(
              onPressed: () => Navigator.pop(ctx, false),
              child: Text(t('Cancel'))),
          TextButton(
              onPressed: () => Navigator.pop(ctx, true),
              child: Text(t('Sign out'))),
        ],
      ),
    );
    if (confirm != true) return;
    try {
      await _backend.signOut!();
      final done = widget.onSignedOut;
      if (done != null) return done();
      _revealed = null;
      if (mounted) await _load();
    } catch (e) {
      if (mounted) _fail(t('Could not sign out'), e);
    }
  }

  Future<void> _openInvite() async {
    final link = await _ask(t('Open an invite'), t('Paste the invite link'));
    if (link == null || link.isEmpty) return;
    try {
      final line = await _backend.openInvite!(link);
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(line)));
      await _load();
    } catch (e) {
      if (mounted) _fail(t('Could not open the invite'), e);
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
                    if (ctx.mounted) setInner(() => failed = '$e');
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
      padding: const EdgeInsets.fromLTRB(SyncGap.l, SyncGap.xs, SyncGap.l, 32),
      children: [
        if (error != null)
          Padding(
            padding: const EdgeInsets.only(bottom: SyncGap.m),
            child: SyncNote(error,
                tone: SyncTone.error, icon: Icons.error_outline),
          ),
        _identity(c),
        if (_backend.signInWithSecret != null ||
            _backend.signInWithAccount != null)
          _secrets(c),
        _workspaceSwitcher(c),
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
        ServerSettingsSection(backend: _backend, onServerChanged: _load),
      ],
    );
  }

  Widget _avatar(AtomicIdentity? agent, double radius) {
    final custom = widget.avatarBuilder;
    if (custom != null) return custom(agent, radius);
    final bytes = agent?.imageBytes;
    final name = shownAgentName(t, agent?.name ?? '');
    return CircleAvatar(
      radius: radius,
      backgroundImage: bytes == null ? null : MemoryImage(bytes),
      child: bytes != null
          ? null
          : Text(agent?.emoji ??
              (name.isEmpty ? '?' : name.substring(0, 1).toUpperCase())),
    );
  }

  Widget _identity(AppColors c) {
    final agent = _agent;
    final canEdit = agent != null && _canEditProfile;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        InkWell(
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
              Icon(Icons.chevron_right, size: 24, color: c.textSecondary),
          ]),
        ),
        const SizedBox(height: SyncGap.m),
        Wrap(spacing: SyncGap.s, runSpacing: SyncGap.s, children: [
          if (canEdit)
            SyncActionButton(
              icon: Icons.edit_outlined,
              label:
                  widget.openProfile != null ? t('Edit profile') : t('Edit your name'),
              onPressed: _openProfile,
            ),
          if (agent != null)
            SyncActionButton(
              icon: Icons.key,
              label: t('Copy secret key'),
              onPressed: _copySecret,
            ),
          if (_backend.signOut != null && widget.signInAsOther != null)
            SyncActionButton(
              icon: Icons.swap_horiz,
              label: t('Sign in to another account'),
              onPressed: _signInAsOther,
            ),
          if (_backend.signOut != null && agent != null)
            SyncActionButton(
              icon: Icons.logout,
              label: t('Sign out'),
              onPressed: _signOut,
            ),
        ]),
      ],
    );
  }

  /// Showing the secret and signing in with one: a row each, closed until
  /// tapped.
  Widget _secrets(AppColors c) => Padding(
        padding: const EdgeInsets.only(top: SyncGap.l),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          SyncCard(divided: true, children: [
            if (_agent != null)
              SyncRow(
                icon: Icons.visibility_outlined,
                title: _revealed == null ? t('Show secret key') : t('Hide secret key'),
                onTap: _toggleSecret,
              ),
            if (_revealed != null)
              Padding(
                padding: const EdgeInsets.all(SyncGap.l),
                child: SelectableText(_revealed!, style: SyncText.mono(c)),
              ),
            if (_backend.signInWithAccount != null)
              SyncRow(
                key: const ValueKey('user-signin-account'),
                icon: Icons.cloud_outlined,
                title: _linked == null
                    ? t('Sign in with {provider}',
                        {'provider': _backend.accountProviderName!})
                    : t('Linked to {provider}',
                        {'provider': _backend.accountProviderName!}),
                subtitle: _linked,
                onTap: _signInWithAccount,
              ),
            if (_backend.signInWithSecret != null)
              SyncRow(
                icon: Icons.login,
                title: t('Sign in with a secret key'),
                trailing: Icon(
                    _signInOpen ? Icons.expand_less : Icons.expand_more,
                    size: 24,
                    color: c.textSecondary),
                onTap: () => setState(() => _signInOpen = !_signInOpen),
              ),
            if (_signInOpen && _backend.signInWithSecret != null)
              Padding(
                padding: const EdgeInsets.all(SyncGap.l),
                child: Column(children: [
                  TextField(
                    key: const ValueKey('user-signin-secret'),
                    controller: _secretField,
                    obscureText: true,
                    decoration: InputDecoration(
                        labelText: t('Secret key'), helperText: t('What you made on this device is added to it.')),
                  ),
                  const SizedBox(height: SyncGap.m),
                  SyncActionButton(
                    kind: SyncButtonKind.primary,
                    label: t('Sign in'),
                    onPressed: _signInWithSecret,
                  ),
                ]),
              ),
          ]),
          if (_signInNote != null)
            Padding(
              padding: const EdgeInsets.only(top: SyncGap.s),
              child: SyncNote(_signInNote!,
                  tone: _signInFailed ? SyncTone.error : SyncTone.success),
            ),
        ]),
      );

  String? get _driveProgress => widget.syncingDrives
      ? t('Syncing…')
      : _readingDrives
          ? t('Loading')
          : null;

  /// Open the drive list from the current drive.
  Widget _workspaceSwitcher(AppColors c) {
    final active = _activeDrive;
    final progress = _driveProgress;
    final title = active != null
        ? _driveLabel(active)
        : progress ??
            (_driveError == null ? t('No drive') : t('Could not load drives'));
    return Padding(
      padding: const EdgeInsets.only(top: SyncGap.l),
      child: SyncCard(divided: true, children: [
        SyncRow(
          leading: active == null || widget.driveAvatarBuilder == null
              ? null
              : ExcludeSemantics(child: widget.driveAvatarBuilder!(active, 24)),
          icon: Icons.folder_outlined,
          title: title,
          subtitle: _driveStatus ?? t('Drive'),
          trailing: Row(mainAxisSize: MainAxisSize.min, children: [
            if (progress != null)
              ExcludeSemantics(
                excluding: active == null,
                child: AtomicSpinner(size: 20, semanticsLabel: progress),
              ),
            Icon(
              widget.openDrives == null ? Icons.expand_more : Icons.chevron_right,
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
    String key(String drive) =>
        drive.replaceFirst(RegExp(r'^(did:ad:|atomic:)'), '').split('?').first;
    final progress = _driveProgress;
    final seen = <String>{};
    final shown = <String>[];
    var elsewhere = 0;
    for (final d in _drives.keys) {
      if (!seen.add(key(d))) continue;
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
Future<void> showAtomicUserDialog(
  BuildContext context, {
  required AtomicSettingsBackend backend,
  Widget Function(AtomicIdentity? agent, double radius)? avatarBuilder,
  Future<void> Function(BuildContext context, AtomicIdentity agent)?
      openProfile,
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
