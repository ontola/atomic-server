import 'dart:async';

import 'package:atomic_sync_flutter/atomic_sync_flutter.dart'
    show VaultBackup, VaultBackupRows;
import 'package:atomic_sync_ui/atomic_sync_ui.dart' as shared;
import 'package:flutter/foundation.dart' show ValueListenable, listEquals;
import 'package:flutter/material.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:url_launcher/url_launcher.dart';
import 'package:webview_flutter/webview_flutter.dart' show WebViewCookie;

import 'package:atomic_chat/atomic_chat.dart'
    show
        AppTopBar,
        BlockedPeopleScreen,
        HomeSection,
        ProfileAvatar,
        ShellScope,
        readableHorizontalPadding,
        mayLinkToPurchases,
        openFromList,
        ResourceView,
        ResourceWebView,
        openResourceView,
        BackgroundActivity,
        BackgroundState,
        showFeedbackDialog,
        ToastScope;

import '../assistant/atomic_assistant_api.dart';
import '../atomic/account_store.dart';
import '../atomic/atomic_client.dart';
import '../atomic/background_sync.dart';
import '../atomic/device_data.dart';
import '../atomic/network_meter.dart';
import '../atomic/session.dart';
import '../atomic/settings_backend.dart';
import '../atomic/vault_backup_host.dart';
import '../atomic/watch_offer.dart';
import 'ai_settings_screen.dart';
import 'edit_profile_screen.dart';
import 'login_screen.dart';
import 'notifications_row.dart';

/// Where the Storage row's expanded state is kept.
const _storageExpandedKey = 'sync_storage_expanded';

/// What the app does in the background that no drive's status shows, and why
/// something failed. The text is a sentence that ends with what to do, so it
/// wraps; a tap copies a failure.
class _BackgroundActivityRow extends StatelessWidget {
  const _BackgroundActivityRow(this.text, {required this.problem});

  final String text;
  final bool problem;

  @override
  Widget build(BuildContext context) {
    final t = shared.tOf(context);
    return shared.KeyValueRow(
      key: const Key('background-activity-row'),
      label: problem ? t('Sync problem') : t('Background activity'),
      value: _shown(t),
      stacked: true,
      copy: problem ? text : null,
      copyLabel: t('Error'),
      icon: problem ? Icons.sync_problem : Icons.sync,
    );
  }

  /// [text] is kept in English (it is compared to see whether it changed).
  String _shown(shared.Translate t) => [
        for (final part in text.split(' · ')) shared.shownError(t, part),
      ].join(' · ');
}

/// In the system browser: it is where the emailed sign-in link will open, and
/// where a passkey lives.
Future<void> _openInBrowser(BuildContext context, Uri url) async {
  final opened = await launchUrl(url, mode: LaunchMode.externalApplication);
  if (!opened && context.mounted) {
    final t = shared.tOf(context);
    shared.showErrorSnack(
        context, '${t('Could not open the browser')}: ${url.host}');
  }
}

/// The circle for an identity: its picture, else emoji, else initial.
Widget agentAvatar(shared.AtomicIdentity? agent, {double radius = 16}) =>
    ProfileAvatar(
        name: agent?.name,
        imageUrl: agent?.imageUrl,
        imageBytes: agent?.imageBytes,
        emoji: agent?.emoji,
        radius: radius);

/// The editor of the signed-in person's profile, shown through [push].
Future<void> editOwnProfile(Future<void> Function(Widget page) push) async {
  final backend = AppSettingsBackend();
  final agent = await backend.getActiveAgent();
  if (agent == null) return;
  await push(EditProfileScreen(
      agent: agent,
      save: backend.saveProfile,
      pickPicture: backend.pickProfilePicture,
      editName: true));
}

/// Opens the portal already signed in as the agent, so the person does not
/// meet a second login; without a cookie it opens as it always did.
Future<void> _openPortal(
  BuildContext context,
  Uri portal, {
  Future<String?> Function(Uri portal)? portalCookie,
  Widget Function(ResourceWebView page)? portalPage,
}) async {
  final url = shared.AtomicAccountClient.portalDrivesUrl(portal);
  String? cookie;
  try {
    cookie = await (portalCookie ?? AccountStore.portalCookie)(url);
  } catch (_) {
    cookie = null;
  }
  if (!context.mounted) return;
  final page = ResourceWebView(
    api: AtomicAssistantApi(),
    subject: url.toString(),
    url: url.toString(),
    title: url.host,
    keepOnHost: true,
    injectCss: portalChromeCss,
    cookies: [
      if (cookie != null && cookie.isNotEmpty)
        WebViewCookie(name: 'session_token', value: cookie, domain: url.host),
    ],
  );
  await Navigator.of(context).push(MaterialPageRoute<void>(
    builder: (_) => portalPage?.call(page) ?? page,
  ));
}

/// Hides the portal's own top bar: the app already has its own.
const portalChromeCss = 'nav.topbar{display:none!important}';

/// The app's User page: the shared [shared.AtomicUserPanel] with what only the
/// app has: the account that hosts your data (and linking it), AI credits, the
/// web app's profile, storage and settings pages, and the full device card.
///
/// Pops with true when the person signed out.
class SyncScreen extends StatefulWidget {
  final shared.AtomicSettingsBackend? backend;
  final Future<AccountSummary?> Function(String? drive)? loadAccount;
  final Future<void> Function(BuildContext context, String portal)? linkAccount;

  /// The account's AI credits; [AccountStore.aiCredits] by default.
  final Future<shared.AtomicAiCredits?> Function()? loadCredits;

  /// The account's AI usage report; [AccountStore.aiUsage] by default.
  final Future<shared.AtomicAiUsage?> Function()? loadUsage;

  /// Every model that may be chosen; [AccountStore.aiModels] by default.
  final Future<List<shared.AtomicAiModel>?> Function()? loadModels;

  /// The portal sign-in cookie for the web view; [AccountStore.portalCookie]
  /// by default.
  final Future<String?> Function(Uri portal)? portalCookie;

  /// The running Cloud Vault backup; the app's own by default.
  @visibleForTesting
  final ValueListenable<VaultBackup?>? vaultBackup;

  /// The drives that will come from Cloud Vault; the app's own by default.
  @visibleForTesting
  final ValueListenable<VaultArrivals>? vaultArrivals;

  /// Test seam for the page the agent profile opens in.
  @visibleForTesting
  final Widget Function(String subject)? profilePage;

  /// Test seam for the page a drive's storage opens in: the drive subject and
  /// the page title.
  @visibleForTesting
  final Widget Function(String drive, String title)? storagePage;

  /// Test seam for the page the portal opens in.
  @visibleForTesting
  final Widget Function(ResourceWebView page)? portalPage;

  /// Test seam for the sign-in screen "Add account" opens.
  @visibleForTesting
  final WidgetBuilder? signInPage;

  /// Called once this device's identity and data are gone; the app then has
  /// nothing left to show.
  final VoidCallback? onDeviceDataRemoved;

  /// Removes them; [DeviceData.remove] by default.
  @visibleForTesting
  final Future<void> Function()? removeDeviceData;

  /// Asks for the mail that confirms deleting the account;
  /// [AccountStore.requestDeletion] by default.
  @visibleForTesting
  final Future<void> Function(String address)? requestDeletion;

  /// Finds a watch without the watch app; the app's own by default.
  @visibleForTesting
  final WatchOffer? watchOffer;

  const SyncScreen({
    super.key,
    this.watchOffer,
    this.onDeviceDataRemoved,
    this.removeDeviceData,
    this.requestDeletion,
    this.signInPage,
    this.backend,
    this.loadAccount,
    this.linkAccount,
    this.loadCredits,
    this.loadUsage,
    this.loadModels,
    this.portalCookie,
    this.vaultBackup,
    this.vaultArrivals,
    this.portalPage,
    this.profilePage,
    this.storagePage,
  });

  @override
  State<SyncScreen> createState() => _SyncScreenState();
}

class _SyncScreenState extends State<SyncScreen> with WidgetsBindingObserver {
  shared.Translate get t => shared.tOf(context);

  late final shared.AtomicSettingsBackend _backend =
      widget.backend ?? AppSettingsBackend();
  final _activity = BackgroundActivity.instance;
  late bool _syncingDrives;
  late List<shared.DriveSyncStatus> _drives;

  late final _arrivals =
      widget.vaultArrivals ?? VaultBackupHost.instance.arrivals;

  /// With where the ones that are not here yet come from.
  List<shared.DriveSyncStatus> get _driveSync {
    final (drives: coming, :onWifi) = _arrivals.value;
    return [
      for (final s in _drives)
        s.state == shared.DriveSyncState.waiting &&
                coming.contains(AtomicClient.driveKey(s.drive))
            ? s.withSource(onWifi
                ? shared.DriveSource.vaultOnWifi
                : shared.DriveSource.vault)
            : s,
    ];
  }

  void _arrivalsChanged() => setState(() {});

  /// The Background activity row; null hides it.
  String? _work;
  bool _problem = false;
  Timer? _workTimer;

  late final _watchOffer = widget.watchOffer ?? WatchOffer();
  bool _watchNeedsApp = false;

  /// Whether the Play Store opened on the watch; null before a tap.
  bool? _watchOpened;

  Future<void> _lookForWatch() async {
    final needed = await _watchOffer.needsApp();
    if (!mounted) return;
    setState(() {
      _watchNeedsApp = needed;
      if (!needed) _watchOpened = null;
    });
  }

  Future<void> _installOnWatch() async {
    final opened = await _watchOffer.openStore();
    if (mounted) setState(() => _watchOpened = opened);
  }

  /// The app may have been installed on the watch meanwhile.
  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) _lookForWatch();
  }

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _lookForWatch();
    _activity.start();
    _syncingDrives = _activity.value.syncingDrives;
    _drives = _activity.value.drives;
    _activity.addListener(_syncChanged);
    _arrivals.addListener(_arrivalsChanged);
    _workChanged();
  }

  void _syncChanged() {
    final BackgroundState(:syncingDrives, :drives) = _activity.value;
    if (syncingDrives != _syncingDrives || !listEquals(drives, _drives)) {
      setState(() {
        _syncingDrives = syncingDrives;
        _drives = drives;
      });
    }
    _workChanged();
  }

  /// Most work takes a moment: a row that came and went with each picture
  /// would keep moving the page. It comes after two seconds of work.
  void _workChanged() {
    final work = _activity.value.otherWork;
    final problem = _activity.value.problem;
    if (work == null || problem || _work != null) {
      _workTimer?.cancel();
      _workTimer = null;
      if (work != _work || problem != _problem) {
        setState(() {
          _work = work;
          _problem = problem;
        });
      }
    } else {
      _workTimer ??= Timer(const Duration(seconds: 2), () {
        _workTimer = null;
        if (mounted) setState(() => _work = _activity.value.otherWork);
      });
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _workTimer?.cancel();
    _activity.removeListener(_syncChanged);
    _arrivals.removeListener(_arrivalsChanged);
    _activity.stop();
    super.dispose();
  }

  /// The agent's profile: the native editor when the backend can save it,
  /// else the agent's own page in the embedded web renderer.
  Future<void> _openProfile(BuildContext _, shared.AtomicIdentity agent) async {
    final drive = _backend.getActiveDrive();
    final save = _backend.saveProfile;
    if (save != null && widget.profilePage == null) {
      await Navigator.of(context).push(MaterialPageRoute<void>(
        builder: (_) => EditProfileScreen(
            agent: agent, save: save, pickPicture: _backend.pickProfilePicture),
      ));
    } else {
      if (drive == null) return;
      await Navigator.of(context).push(MaterialPageRoute<void>(
        builder: (_) =>
            widget.profilePage?.call(agent.subject) ??
            openResourceView(
              api: AtomicAssistantApi(),
              drive: drive,
              subject: agent.subject,
              title: (agent.name?.isNotEmpty ?? false) ? agent.name! : t('You'),
            ),
      ));
    }
  }

  Future<void> _removeDeviceData() async {
    final removed = await shared.showRemoveDeviceDataDialog(
      context,
      exportSecret: _backend.exportSecret,
      otherSecrets: AtomicSession.previousSecrets,
      remove: widget.removeDeviceData ?? DeviceData.remove,
    );
    if (removed) widget.onDeviceDataRemoved?.call();
  }

  Future<void> _deleteAccount(AccountSummary account) async {
    final alsoDevice = await shared.showDeleteAccountDialog(
      context,
      address: account.address,
      provider: account.portal.host,
      request: widget.requestDeletion ?? AccountStore.requestDeletion,
      // Delete account is at the bottom of the dashboard.
      openInBrowser: () =>
          _openInBrowser(context, account.portal.resolve('/dashboard')),
    );
    if (alsoDevice && mounted) await _removeDeviceData();
  }

  /// The web app's settings page, like the storage page: in the detail pane
  /// next to the list, else pushed.
  void _openSettings() {
    final drive = _backend.getActiveDrive() ?? '';
    Widget build(BuildContext _) => ResourceView(
        api: AtomicAssistantApi(),
        drive: drive,
        title: t('Settings'),
        path: '/app/settings');
    openFromList<void>(context, build, subject: '$drive#settings');
  }

  /// The web app's storage page for [drive], in the shell's detail pane next
  /// to the list, else pushed with the native app bar.
  void _openStorage(String drive, String name) {
    final title = '${t('Storage')} · $name';
    Widget build(BuildContext _) =>
        widget.storagePage?.call(drive, title) ??
        ResourceView(
            api: AtomicAssistantApi(),
            drive: drive,
            title: title,
            path: '/app/storage?drive=${Uri.encodeComponent(drive)}');
    openFromList<void>(context, build, subject: '$drive#storage');
  }

  Future<bool> _addAccount(BuildContext context) async {
    await addAccount(context, signInPage: widget.signInPage);
    return true;
  }

  @override
  Widget build(BuildContext context) {
    final c = shared.syncColors(context);
    final shell = ShellScope.maybeOf(context);
    return Scaffold(
      backgroundColor: c.bgBody,
      // The user panel: the page is about you and your devices; the web
      // app's settings are one tap away (and nowhere else in the app).
      appBar: AppTopBar(
        title: t('User'),
        actions: [
          IconButton(
            key: const ValueKey('sync-feedback'),
            tooltip: t('Send feedback'),
            onPressed: () => showFeedbackDialog(context,
                api: AtomicAssistantApi(), source: 'user-page'),
            icon: const Icon(Icons.feedback_outlined),
          ),
          TextButton.icon(
            key: const ValueKey('sync-open-settings'),
            onPressed: _openSettings,
            icon: const Icon(Icons.settings_outlined, size: 20),
            label: Text(t('Settings')),
          ),
          const SizedBox(width: 8),
        ],
      ),
      // A tablet's detail pane: a readable column, centred.
      body: LayoutBuilder(
        builder: (context, box) {
          Widget panel() => shared.AtomicUserPanel(
                key: ValueKey(shell?.drive.value),
                backend: _backend,
                syncingDrives: _syncingDrives,
                driveSync: _driveSync,
                openDrives: shell == null
                    ? null
                    : () => shell.openHomeSection(HomeSection.drives),
                // The home shows the drive of the shell.
                onInviteOpened: shell == null
                    ? null
                    : () => shell.drive.value =
                        _backend.getActiveDrive() ?? shell.drive.value,
                avatarBuilder: (agent, radius) =>
                    agentAvatar(agent, radius: radius),
                openProfile: _openProfile,
                addAccount: _addAccount,
                // The app starts over by itself (`Accounts.changes`).
                onSignedOut: () {},
                onCopied: _copied,
                openHostingProvider: mayLinkToPurchases
                    ? (provider) => _openPortal(context, provider,
                        portalCookie: widget.portalCookie,
                        portalPage: widget.portalPage)
                    : null,
                accountBuilder: (context, info) => Column(children: [
                  _AccountSection(
                    backend: _backend,
                    info: info,
                    loadAccount: widget.loadAccount,
                    linkAccount: widget.linkAccount,
                    loadCredits: widget.loadCredits,
                    loadUsage: widget.loadUsage,
                    loadModels: widget.loadModels,
                    portalCookie: widget.portalCookie,
                    portalPage: widget.portalPage,
                    vaultBackup: widget.vaultBackup ??
                        VaultBackupHost.instance.service,
                    deleteAccount: _deleteAccount,
                  ),
                  shared.SyncSection(title: t('Privacy'), children: [
                    shared.SyncRow(
                      key: const Key('blocked-people'),
                      icon: Icons.block,
                      title: t('Blocked people'),
                      onTap: () => Navigator.of(context).push(
                          MaterialPageRoute<void>(
                              builder: (_) => BlockedPeopleScreen(
                                  api: AtomicAssistantApi()))),
                    ),
                    // Also for the identity the app made by itself, without
                    // an account.
                    if (info.agent != null)
                      shared.SyncRow(
                        key: const Key('remove-device-data'),
                        icon: Icons.phonelink_erase,
                        destructive: true,
                        title: t("Remove this device's data"),
                        onTap: _removeDeviceData,
                      ),
                  ]),
                ]),
                thisDeviceBuilder: (context, info) => shared.ThisDeviceCard(
                  backend: _backend,
                  deviceName: info.deviceName,
                  peerId: info.peerId,
                  identity: info.agent?.subject,
                  driveNames: info.driveNames,
                  onRename: info.rename,
                  onOpenStorage: _openStorage,
                  extraRows: [
                    if (_work case final work?)
                      _BackgroundActivityRow(work, problem: _problem),
                    if (BackgroundSync.supported) const BackgroundRows(),
                    if (_watchNeedsApp)
                      shared.SyncRow(
                        key: const Key('install-on-watch'),
                        icon: Icons.watch_outlined,
                        title: t('Install on watch'),
                        subtitle: switch (_watchOpened) {
                          null => t('Tick off tasks on your watch'),
                          true => t('Look at your watch to finish installing.'),
                          false => t('That did not work: is your watch on?'),
                        },
                        onTap: _installOnWatch,
                      ),
                  ],
                  loadExpanded: () async =>
                      (await SharedPreferences.getInstance())
                          .getBool(_storageExpandedKey) ??
                      false,
                  saveExpanded: (v) async =>
                      (await SharedPreferences.getInstance())
                          .setBool(_storageExpandedKey, v),
                ),
              );
          // On a tablet the sidebar can change drives while User stays open.
          return Padding(
            padding: readableHorizontalPadding(box.maxWidth),
            child: shell == null
                ? panel()
                : ListenableBuilder(
                    listenable: shell.drive, builder: (context, _) => panel()),
          );
        },
      ),
    );
  }

  /// The app's toast, once: a SnackBar shows on every Scaffold of the
  /// messenger, so on a tablet both the sidebar and the page drew it.
  void _copied(BuildContext context, String message) {
    final toasts = ToastScope.maybeOf(context);
    if (toasts == null) {
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(message)));
      return;
    }
    toasts
      ..clearCooldown('copied')
      ..show('copied', message, icon: Icons.check);
  }
}

/// The account that hosts your data (only when one is linked, or can be): its
/// address, Cloud Vault, Cloud Server and AI credits for the active workspace,
/// and the way to the portal. Reloads when the panel does.
class _AccountSection extends StatefulWidget {
  final shared.AtomicSettingsBackend backend;
  final shared.AtomicUserInfo info;
  final Future<AccountSummary?> Function(String? drive)? loadAccount;
  final Future<void> Function(BuildContext context, String portal)? linkAccount;
  final Future<shared.AtomicAiCredits?> Function()? loadCredits;
  final Future<shared.AtomicAiUsage?> Function()? loadUsage;
  final Future<List<shared.AtomicAiModel>?> Function()? loadModels;
  final Future<String?> Function(Uri portal)? portalCookie;
  final Widget Function(ResourceWebView page)? portalPage;
  final void Function(AccountSummary account) deleteAccount;
  final ValueListenable<VaultBackup?> vaultBackup;

  const _AccountSection({
    required this.deleteAccount,
    required this.vaultBackup,
    required this.backend,
    required this.info,
    this.loadAccount,
    this.linkAccount,
    this.loadCredits,
    this.loadUsage,
    this.loadModels,
    this.portalCookie,
    this.portalPage,
  });

  @override
  State<_AccountSection> createState() => _AccountSectionState();
}

class _AccountSectionState extends State<_AccountSection> {
  shared.Translate get t => shared.tOf(context);

  AccountSummary? _account;
  String? _accountError;

  /// Where the active server is administered, when it is a managed one: the
  /// only place an account can be linked from.
  String? _portal;
  bool _openingPortal = false;

  @override
  void initState() {
    super.initState();
    _loadAccount();
  }

  @override
  void didUpdateWidget(_AccountSection old) {
    super.didUpdateWidget(old);
    if (old.info.activeDrive != widget.info.activeDrive) {
      _account = null;
      _accountError = null;
      _loadAccount();
    } else if (old.info.loads != widget.info.loads) {
      _loadAccount();
    }
  }

  /// Where an account can be linked: the portal a known server reports for
  /// itself (the active one first). A self-hosted server names none, so a
  /// person who never used a hosted account is never offered one.
  Future<String?> _findPortal() async {
    final servers = widget.backend.servers;
    if (servers == null) return null;
    try {
      final active = await servers.activeServer();
      final known = await servers.knownServers();
      final order = [
        if (active != null) active,
        ...known.where((k) => k != active),
      ];
      final infos = await Future.wait([
        for (final url in order)
          servers
              .serverInfo(url)
              .timeout(const Duration(seconds: 6))
              .then<String?>((i) => i.managed ? i.portalUrl : null)
              .catchError((Object _) => null),
      ]);
      return infos.whereType<String>().firstOrNull;
    } catch (_) {
      return null;
    }
  }

  int _accountRequest = 0;

  Future<void> _loadAccount() async {
    final request = ++_accountRequest;
    AccountSummary? account;
    String? accountError;
    String? portal;
    try {
      account = await (widget.loadAccount ??
          AccountStore.summary)(widget.info.activeDrive);
    } catch (e) {
      accountError = '$e';
    }
    if (account == null) portal = await _findPortal();
    if (!mounted || request != _accountRequest) return;
    setState(() {
      _account = account;
      _accountError = accountError;
      _portal = portal;
    });
  }

  void _openAiSettings() => Navigator.of(context).push(MaterialPageRoute<void>(
        builder: (_) => AiSettingsScreen(
            loadCredits: widget.loadCredits,
            loadUsage: widget.loadUsage,
            loadModels: widget.loadModels),
      ));

  Widget get _aiSettingsRow => shared.SyncRow(
        key: const Key('ai-settings-row'),
        icon: Icons.auto_awesome_outlined,
        title: t('AI settings'),
        subtitle: t('Provider, credits, model and usage'),
        onTap: _openAiSettings,
      );

  void _fail(String what, Object e) =>
      shared.showErrorSnack(context, '$what: $e');

  Future<void> _manage(Uri portal) async {
    if (_openingPortal) return;
    setState(() => _openingPortal = true);
    await _openPortal(context, portal,
        portalCookie: widget.portalCookie, portalPage: widget.portalPage);
    if (mounted) setState(() => _openingPortal = false);
  }

  Future<void> _link(String portal) async {
    try {
      if (widget.linkAccount != null) {
        await widget.linkAccount!(context, portal);
      } else {
        final agent = await AccountStore.agentSigner();
        if (!mounted) return;
        await shared.showAtomicDialog<bool>(
          context: context,
          barrierDismissible: false,
          builder: (_) => shared.AtomicAccountLinkDialog(
            agent: agent,
            client: shared.AtomicAccountClient(portal),
            deviceName: widget.info.deviceName.isEmpty
                ? 'atomic.place'
                : widget.info.deviceName,
            save: AccountStore.save,
            // The dialog itself says that it did not open.
            openInBrowser: (url) async {
              if (!await launchUrl(url,
                  mode: LaunchMode.externalApplication)) {
                throw StateError('The browser did not open');
              }
            },
          ),
        );
      }
      await _loadAccount();
    } catch (e) {
      if (mounted) _fail(t('Could not link the account'), e);
    }
  }

  Future<void> _unlink() async {
    await AccountStore.clear();
    await _loadAccount();
  }

  String _driveLabel() => widget.info.driveLabel(widget.info.activeDrive ?? '');

  @override
  Widget build(BuildContext context) {
    final c = shared.syncColors(context);
    if (_account != null || _accountError != null) return _account_(c);
    final portal = _portal;
    return portal == null ? const SizedBox.shrink() : _linkRow(c, portal);
  }

  /// Only for a linked account: address, Cloud Vault and Cloud Server for the
  /// active workspace, and the way to the portal.
  Widget _account_(shared.AppColors c) {
    final account = _account;
    if (account == null) {
      return shared.SyncSection(title: t('Account'), children: [
        shared.SyncRow(
          icon: Icons.error_outline,
          iconColor: c.alert,
          title: t('Could not read your account'),
          subtitle: '',
          trailing:
              shared.SyncTextAction(label: t('Retry'), onPressed: _loadAccount),
        ),
        if (_accountError != null)
          Padding(
            padding: const EdgeInsets.fromLTRB(
                shared.SyncGap.l, 0, shared.SyncGap.l, shared.SyncGap.m),
            child: shared.ErrorText(_accountError!, color: c.alert),
          ),
      ]);
    }
    final vault = account.vault;
    final server = account.server;
    return shared.SyncSection(title: t('Account'), children: [
      shared.SyncRow(
        icon: Icons.alternate_email,
        title: account.address,
        subtitle: account.portal.host,
      ),
      ValueListenableBuilder<VaultBackup?>(
        valueListenable: widget.vaultBackup,
        builder: (context, backup, _) {
          final line = !account.vaultKnown
              ? t('Status unavailable')
              : vault == null
                  ? t('Off for {drive}', {'drive': _driveLabel()})
                  : _vaultLine(vault);
          final drive = widget.info.activeDrive;
          return backup == null || drive == null
              ? shared.SyncRow(
                  icon: Icons.shield_outlined,
                  title: 'Cloud Vault',
                  subtitle: line,
                )
              : VaultBackupRows(
                  backup: backup,
                  drive: drive,
                  otherwise: line,
                  filesOnlyOnWifi: networkCanBeMetered
                      ? VaultBackupHost.instance.filesOnlyOnWifi
                      : null,
                  onFilesOnlyOnWifi:
                      VaultBackupHost.instance.setFilesOnlyOnWifi,
                );
        },
      ),
      shared.SyncRow(
        icon: Icons.cloud_outlined,
        title: 'Cloud Server',
        subtitle: !account.serverKnown
            ? t('Status unavailable')
            : server == null
                ? t('Off for {drive}', {'drive': _driveLabel()})
                : _serverLine(server),
      ),
      _aiSettingsRow,
      // The portal's dashboard sells credits and servers.
      if (mayLinkToPurchases)
        shared.SyncRow(
          icon: Icons.open_in_new,
          title: t('Manage in the portal'),
          trailing: _openingPortal ? const shared.SyncSpinner() : null,
          onTap: () => _manage(account.portal),
        ),
      shared.SyncRow(
        icon: Icons.link_off,
        iconColor: c.textSecondary,
        title: t('Unlink this device'),
        onTap: _unlink,
      ),
      // On every platform: on iOS there is no link to the portal.
      shared.SyncRow(
        key: const Key('delete-account'),
        icon: Icons.delete_outline,
        destructive: true,
        title: t('Delete account'),
        onTap: () => widget.deleteAccount(account),
      ),
    ]);
  }

  String _enrollmentStatus(Map<String, dynamic> row) => switch (row['status']) {
        'Active' || null => t('On'),
        String status => status,
        _ => t('Status unavailable'),
      };

  String _vaultLine(Map<String, dynamic> vault) {
    final last = vault['last_backup_at'];
    final used = vault['used_bytes'];
    return [
      _enrollmentStatus(vault),
      if (last is num && last > 0)
        t('last backup {ago}', {
          'ago': shared.relativeTime(
              last.toInt() > 100000000000 ? last.toInt() : last.toInt() * 1000,
              t),
        }),
      if (used is num) shared.formatBytes(used.toInt()),
    ].join(' · ');
  }

  String _serverLine(Map<String, dynamic> server) {
    final origin = server['http_origin'];
    final count = server['resource_count'];
    final bytes = ((server['blob_bytes'] as num?) ?? 0) +
        ((server['loro_bytes'] as num?) ?? 0);
    return [
      _enrollmentStatus(server),
      if (origin is String && origin.isNotEmpty) Uri.parse(origin).host,
      if (count is num)
        count.toInt() == 1
            ? t('1 resource')
            : t('{n} resources', {'n': count.toInt()}),
      if (bytes > 0) shared.formatBytes(bytes.toInt()),
    ].join(' · ');
  }

  Widget _linkRow(shared.AppColors c, String portal) =>
      shared.SyncSection(title: t('Account'), children: [
        shared.SyncRow(
          icon: Icons.link,
          title: t('Link your account'),
          subtitle: t('Show Cloud Vault and Cloud Server from {provider}',
              {'provider': Uri.tryParse(portal)?.host ?? portal}),
          onTap: () => _link(portal),
        ),
        _aiSettingsRow,
      ]);
}

/// The line after a guest signed in to their account: which of the guest's
/// drives are in this account now.
String broughtAlongMessage(List<String> names,
    [shared.Translate t = shared.tEn]) {
  final quoted = [for (final n in names) '"${shared.shownDriveName(t, n)}"'];
  final list = quoted.length == 1
      ? quoted.single
      : '${quoted.sublist(0, quoted.length - 1).join(', ')} ${t('and')} '
          '${quoted.last}';
  return t('Added to your account: {names}.', {'names': list});
}

/// "Add account": the login screen's sign-in options, over the whole app.
/// With another account the app starts over ([Accounts.changes]), but only once
/// its drive is here: until then the shell, bottom bar included, is still that
/// of the account before and must stay out of reach.
Future<void> addAccount(BuildContext context, {WidgetBuilder? signInPage}) =>
    Navigator.of(context, rootNavigator: true).push(MaterialPageRoute<void>(
      builder: signInPage ??
          (_) => LoginScreen(addAccount: true, onLoggedIn: () {}),
    ));
