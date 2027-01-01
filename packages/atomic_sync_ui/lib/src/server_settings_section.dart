/// Which server the open drive syncs with, and which devices this one syncs with.
///
/// The server belongs to the drive: every drive has its own. Paired devices
/// belong to this device, for all its drives. Hence the two groups.
///
/// A sync hub is optional here — the data lives locally and syncs peer-to-peer
/// just as well — so "no server" is a first-class state, not an error.
///
/// Mirrors the data-browser's Sync page: one stable list, the drive's server
/// marked rather than moved (a list that reorders under the finger that tapped
/// it is a bad list), URLs that do not demand a scheme, and the node's own
/// account of itself read from `/server`.
library;

import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import 'paired_device.dart';
import 'peer_details_sheet.dart';
import 'settings_backend.dart';
import 'device_stats.dart';
import 'server_info.dart';
import 'server_url.dart';
import 'error_texts.dart';
import 'strings.dart';
import 'sync_widgets.dart';
import 'theme.dart';

class ServerSettingsSection extends StatefulWidget {
  const ServerSettingsSection(
      {super.key,
      required this.backend,
      this.onServerChanged,
      this.openHostingProvider});

  final AtomicSettingsBackend backend;

  /// Called after the active server changes, so the host can reload whatever
  /// it read from the old one.
  final VoidCallback? onServerChanged;

  /// Opens the hosting provider's own page, where a drive that is not hosted
  /// yet can be. Null where the app may not link to purchases: no button.
  final Future<void> Function(Uri provider)? openHostingProvider;

  @override
  State<ServerSettingsSection> createState() => _ServerSettingsSectionState();
}

/// What the hosting provider's card says.
enum _ProviderState { none, checking, inUse, offer, notHosted }

class _ServerSettingsSectionState extends State<ServerSettingsSection> {
  Translate get t => tOf(context);

  List<String> _servers = [];

  /// The server of the open drive, and the one this device is connected to.
  /// The second can lag behind: the drive's own may not be reachable.
  String? _driveServer;
  String? _active;
  String? _driveName;

  /// Whether other drives of the person are on [_driveServer].
  bool _othersThere = false;
  ServerInfo _info = ServerInfo.unknown;
  DriveUsage? _usage;
  List<Map<String, String>> _peers = [];
  Set<String> _livePeerIds = {};
  List<Map<String, String>> _unsaved = [];
  String? _ownAgent;
  bool _loading = true;
  bool _busy = false;
  bool _showAdd = false;
  String? _error;
  final _addController = TextEditingController();

  /// What each listed server says about itself (`/server`), by URL: its node
  /// id is how a paired peer is recognised as that server.
  Map<String, ServerInfo> _infos = {};

  /// The device search, re-read while the section is shown.
  PeerSearchInfo? _search;
  Timer? _searchPoll;
  bool _showSearchDetail = false;
  bool _discovered = false;

  /// The recommended hosting service ([AtomicServerBackend.hostingProvider]).
  String? _provider;

  /// What its account says about the active drive; null while it is asked.
  DriveHosting? _hosting;
  int _hostingRequest = 0;
  Listenable? _changes;

  /// Servers that proved they hold the active drive, and whether that lookup
  /// ended: a drive somebody else keeps at the provider is in no account here.
  /// Kept only while the section is open: the person did not pick them.
  List<String> _holding = const [];
  bool _holdingKnown = false;

  /// The drive [_hosting] and [_holding] are about.
  String? _drive;
  /// The server the active drive is being moved to.
  String? _movingTo;

  @override
  void initState() {
    super.initState();
    _search = widget.backend.peerSearchStatus();
    if (_search != null) {
      _searchPoll = Timer.periodic(const Duration(seconds: 2), (_) {
        final next = widget.backend.peerSearchStatus();
        if (!mounted) return;
        final liveChanged = next?.connected != _search?.connected;
        setState(() => _search = next);
        // A device came or went: its card's Connected / Paired badge too.
        if (liveChanged) {
          _refreshPeers();
        } else {
          _refreshUnsaved();
        }
      });
    }
    _drive = _readDrive();
    _changes = widget.backend.servers?.changes?..addListener(_onChanges);
    _load();
  }

  void _onChanges() {
    if (!_followDrive() && !_busy) _load();
  }

  String? _readDrive() {
    try {
      return widget.backend.getActiveDrive();
    } catch (_) {
      return null; // The host's store is not open (yet).
    }
  }

  @override
  void didUpdateWidget(ServerSettingsSection old) {
    super.didUpdateWidget(old);
    _followDrive();
  }

  /// Reads everything again when another drive was opened.
  bool _followDrive() {
    final drive = _readDrive();
    if (drive == _drive) return false;
    _drive = drive;
    _driveName = null;
    _hosting = null;
    _holding = const [];
    _holdingKnown = false;
    _discovered = false;
    _load();
    return true;
  }

  @override
  void dispose() {
    _changes?.removeListener(_onChanges);
    _searchPoll?.cancel();
    _addController.dispose();
    super.dispose();
  }

  /// Unpaired visitors, and a second device, come and go without the search
  /// state changing.
  Future<void> _refreshUnsaved() async {
    try {
      final live = await widget.backend.livePeerIds();
      final unsaved = await widget.backend.liveUnsavedPeers();
      if (!mounted) return;
      if (!setEquals(live, _livePeerIds)) setState(() => _livePeerIds = live);
      final same = unsaved.length == _unsaved.length &&
          [
            for (var i = 0; i < unsaved.length; i++)
              unsaved[i]['node_id'] == _unsaved[i]['node_id'] &&
                  unsaved[i]['name'] == _unsaved[i]['name']
          ].every((b) => b);
      if (!same) setState(() => _unsaved = unsaved);
    } catch (_) {}
  }

  Future<void> _refreshPeers() async {
    try {
      final peers = await widget.backend.getKnownPeers();
      final live = await widget.backend.livePeerIds();
      final unsaved = await widget.backend.liveUnsavedPeers();
      if (mounted) {
        setState(() {
          _peers = peers;
          _livePeerIds = live;
          _unsaved = unsaved;
        });
      }
    } catch (_) {}
  }

  /// Every listed server's own account of itself, in parallel; one that does
  /// not answer is simply unknown.
  Future<void> _loadServerInfos() async {
    final backend = widget.backend.servers;
    if (backend == null) return;
    final entries = await Future.wait(_servers.map((url) async {
      try {
        return MapEntry(url, await backend.serverInfo(url));
      } catch (_) {
        return MapEntry(url, ServerInfo.unknown);
      }
    }));
    if (mounted) setState(() => _infos = Map.fromEntries(entries));
  }

  /// Servers the active drive's pkarr record names (verified by the host),
  /// once per section: they are shown without being typed in.
  Future<void> _discoverServers() async {
    final backend = widget.backend.servers;
    if (backend == null || _discovered) return;
    _discovered = true;
    final drive = _drive;
    try {
      final found = await backend
          .discoverServers()
          .whenComplete(() => _holdingKnown |= drive == _drive);
      if (!mounted || drive != _drive) return;
      setState(() => _holding = found);
    } catch (_) {
      if (mounted) setState(() {});
    }
  }

  Future<String?> _readProvider() async {
    try {
      return await widget.backend.servers?.hostingProvider();
    } catch (_) {
      return null;
    }
  }

  /// What the provider's account says about the active drive. The last answer
  /// stays on screen while it is asked again.
  Future<void> _loadHosting() async {
    final request = ++_hostingRequest;
    final provider = await _readProvider();
    if (!mounted || request != _hostingRequest) return;
    if (provider != _provider) {
      setState(() {
        _provider = provider;
        _hosting = null;
      });
    }
    var hosting = const DriveHosting.unknown();
    if (provider != null) {
      try {
        hosting = await widget.backend.servers!.driveHosting();
      } catch (_) {}
    }
    if (!mounted || request != _hostingRequest) return;
    setState(() => _hosting = hosting);
  }

  Future<String?> _readDriveName() async {
    final drive = _drive;
    if (drive == null) return null;
    try {
      final name = (await widget.backend.getDriveName(drive)).trim();
      return name.isEmpty ? null : name;
    } catch (_) {
      return null;
    }
  }

  /// Which server the drive has, and which one this device is connected to.
  Future<void> _readServers() async {
    final backend = widget.backend.servers;
    if (backend == null) return;
    final drive = _drive;
    final active = await backend.activeServer();
    var own = active;
    var others = false;
    try {
      own = await backend.driveServer();
      others = own != null && await backend.hasOtherDrives(own);
    } catch (_) {
      // The host's store is not open (yet).
    }
    if (!mounted || drive != _drive) return;
    setState(() {
      _active = active;
      _driveServer = own;
      _othersThere = others;
    });
  }

  Future<void> _load() async {
    final drive = _drive;
    try {
      final servers =
          await widget.backend.servers?.knownServers() ?? <String>[];
      await _readServers();
      final driveName = await _readDriveName();

      // Peers come from the Rust side; tolerate its absence (widget tests, a
      // not-yet-initialized bridge) by showing the servers alone rather than
      // failing the whole list.
      List<Map<String, String>> peers = [];
      Set<String> livePeerIds = {};
      List<Map<String, String>> unsaved = [];
      try {
        peers = await widget.backend.getKnownPeers();
        livePeerIds = await widget.backend.livePeerIds();
        unsaved = await widget.backend.liveUnsavedPeers();
      } catch (_) {
        // no peers available
      }
      // Whose device a peer is, when the host recorded its agent.
      String? ownAgent;
      try {
        ownAgent = (await widget.backend.getActiveAgent())?.subject;
      } catch (_) {}

      if (!mounted || drive != _drive) return;

      final own = _driveServer;
      setState(() {
        _servers = [
          ...servers,
          if (own != null && !servers.any((s) => sameOrigin(s, own))) own,
        ];
        _driveName = driveName;
        _peers = peers;
        _livePeerIds = livePeerIds;
        _unsaved = unsaved;
        _ownAgent = ownAgent;
        _loading = false;
      });

      // Neither waits for the servers' own answers: one that is down can take
      // long. Nor does the list wait for these two.
      unawaited(_loadHosting());
      unawaited(_discoverServers());
      await _loadActiveDetails();
      await _loadServerInfos();
    } catch (e) {
      if (mounted) {
        setState(() {
          _loading = false;
          _error = shownError(t, e);
        });
      }
    }
  }

  /// The active node's own account of itself, plus what this drive costs there.
  /// Both are best-effort: an unreachable server is a normal state to be in.
  Future<void> _loadActiveDetails() async {
    final active = _active;

    if (active == null) {
      if (mounted) setState(() => _info = ServerInfo.unknown);

      return;
    }

    final info = await widget.backend.servers!.serverInfo(active);

    if (!mounted) return;

    setState(() => _info = info);

    final usage = await widget.backend.servers!.driveUsage(active);

    if (mounted) setState(() => _usage = usage);
  }

  Future<void> _switchTo(String url) async {
    setState(() {
      _busy = true;
      _error = null;
      _usage = null;
      _info = ServerInfo.unknown;
    });

    try {
      await widget.backend.servers!.switchTo(url);

      if (!mounted) return;

      await _readServers();
      widget.onServerChanged?.call();
      await _loadActiveDetails();
    } catch (e) {
      // The device stays connected to it, also when it only lacks the drive,
      // which "Sync drive here" on its card solves. Until then the drive keeps
      // the server it had.
      await _readServers();
      if (!mounted) return;
      setState(() =>
          _error = t('Connecting did not finish: {why}', {'why': shownError(t, e)}));
      // Best effort: the card must not call a server that answers unreachable.
      await _loadActiveDetails().catchError((_) {});
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  /// Makes [url], shown as [name], the server of the active drive.
  Future<void> _moveDriveTo(String url, String name) async {
    if (_busy) return;
    final before = _driveServer;
    final wasActive = _active;
    setState(() {
      _busy = true;
      _movingTo = url;
      _error = null;
    });
    Object? failure;
    try {
      await widget.backend.servers!.moveDriveTo(url);
    } catch (e) {
      failure = e;
    }
    try {
      await _readServers();
    } catch (_) {}
    if (!mounted) return;
    final own = _driveServer;
    setState(() {
      _busy = false;
      _movingTo = null;
      if (failure != null) {
        _error = own != null && sameOrigin(own, before)
            ? t(
                'Switching to {provider} did not work. {server} stays in use. {why}',
                {
                    'provider': name,
                    'server': serverLabel(own),
                    'why': shownError(t, failure)
                  })
            : t('Switching to {provider} did not work. {why}',
                {'provider': name, 'why': shownError(t, failure)});
      }
    });
    if (_active != wasActive) widget.onServerChanged?.call();
    await _load();
  }

  Future<void> _add() async {
    final url = normalizeServerUrl(_addController.text);

    if (url.isEmpty) return;

    await widget.backend.servers!.add(url);
    _addController.clear();

    if (!mounted) return;

    setState(() => _showAdd = false);

    // First server added is the one to use — nothing to choose between.
    if (_active == null) {
      await _switchTo(url);
      await _load();

      return;
    }

    await _load();
  }

  /// Offer this device's drive to the active server.
  ///
  /// Connecting alone does not do this: a drive made here before any server was
  /// connected has never been pushed, so it exists nowhere else — and a browser
  /// signed in as the same account still sees nothing, because a browser reads
  /// from a server rather than syncing with devices.
  Future<void> _pushWorkspace() async {
    final active = _active;

    if (active == null || _busy) return;

    setState(() {
      _busy = true;
      _error = null;
    });

    try {
      final pushed = await widget.backend.servers!.pushWorkspace(active);

      if (!mounted) return;

      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            pushed == 0
                ? t('Already up to date')
                : pushed == 1
                    ? t('Synced 1 resource to {server}',
                        {'server': serverLabel(active)})
                    : t('Synced {n} resources to {server}',
                        {'n': pushed, 'server': serverLabel(active)}),
          ),
        ),
      );

      // This is the drive's server from now on.
      await _readServers();
      await _loadActiveDetails();
    } catch (e) {
      if (mounted) setState(() => _error = shownError(t, e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _runAction(Future<void> Function() action) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await action();
    } catch (e) {
      if (mounted) setState(() => _error = shownError(t, e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _remove(String url) async {
    final wasActive = sameOrigin(url, _active);

    await widget.backend.servers!.remove(url);

    if (wasActive) widget.onServerChanged?.call();

    await _load();
  }

  void _copy(String text, String label) {
    Clipboard.setData(ClipboardData(text: text));
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
          content: Text(t('{what} copied', {'what': label})),
          duration: const Duration(seconds: 2)),
    );
  }

  /// The raw id is long and unreadable, so it is not shown: a compact button
  /// copies it (the tooltip shows it).
  Widget _copyIdButton(String id, String label) => Tooltip(
        message: id,
        child: SyncTextAction(
          label: t('Copy ID'),
          icon: Icons.copy,
          onPressed: () => _copy(id, t('ID')),
        ),
      );

  @override
  Widget build(BuildContext context) {
    final c = syncColors(context);
    final provider = _providerState;

    if (_loading) {
      return const Padding(
        padding: EdgeInsets.symmetric(vertical: SyncGap.l),
        child: Center(child: AtomicSpinner()),
      );
    }

    final devices = [
      for (final peer in _peers)
        if (![..._servers, ..._found].any((s) => _isServerPeer(s, peer)) &&
            !(provider != _ProviderState.none && _isProviderPeer(peer)))
          peer,
    ];
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        const SizedBox(height: SyncGap.m),
        if (_error != null)
          Padding(
            padding: const EdgeInsets.only(bottom: SyncGap.s),
            child: SyncNote(_error!,
                tone: SyncTone.error, icon: Icons.error_outline),
          ),
        if (widget.backend.servers != null) ...[
          SyncHeader(t('Server for {drive}',
              {
                'drive': _driveName == null
                    ? t('this drive')
                    : shownDriveName(t, _driveName!)
              })),
          _groupNote(
              c,
              _driveServer == null
                  ? t('This drive has no server yet. Every drive has its own.')
                  : '${t('Changes to this drive go to the server in use. Every drive has its own.')} '
                      '${t('Switching copies this drive to the new server.')}'),
          if (provider != _ProviderState.none) _providerCard(c, provider),
          for (final server in _servers)
            if (!_ofProvider(server)) _serverCard(c, server),
          for (final server in _found)
            if (!_ofProvider(server)) _serverCard(c, server, found: true),
          const SizedBox(height: SyncGap.xs),
          if (_showAdd)
            _addField(c)
          else
            SyncActionButton(
              label: t('Connect by address'),
              icon: Icons.add,
              onPressed: () => setState(() => _showAdd = true),
            ),
          const SizedBox(height: SyncGap.l),
        ],
        SyncHeader(t('Your devices')),
        _groupNote(c, t('Paired with this device, for all your drives.')),
        if (_search != null)
          _searchStatus(c, _search!)
        else if (devices.isEmpty && _unsaved.isEmpty)
          Padding(
            padding: const EdgeInsets.only(bottom: SyncGap.s),
            child: SyncNote(t('No other devices yet. Pair one below.')),
          ),
        for (final peer in devices) _peerCard(c, peer),
        if (_unsaved.isNotEmpty) ...[
          const SizedBox(height: SyncGap.s),
          SyncHeader(t('Connected now')),
          for (final peer in _unsaved) _unsavedCard(c, peer),
        ],
        const SizedBox(height: SyncGap.xs),
        SyncActionButton(
          label: t('Pair with QR code'),
          icon: Icons.qr_code_2,
          kind: SyncButtonKind.primary,
          onPressed: _pairWithQr,
        ),
      ],
    );
  }

  /// The muted line under a group's header.
  Widget _groupNote(AppColors c, String text) => Padding(
        padding: const EdgeInsets.only(bottom: SyncGap.m),
        child: Text(text, style: SyncText.caption(c)),
      );

  /// Whether a paired device *is* this server: the same always-on device
  /// reached two ways, over https and over Iroh. Pairing with a server's code
  /// names the peer after it (`atomic.place (node1.example.org)`), and the
  /// active server reports its own node id. One device is listed once.
  ///
  /// A server introduces itself (HELLO) by its configured name, often its
  /// host's first label (`staging` for staging.atomicdata.dev), and its
  /// `/server` names its node id — when it tells this device (a node may
  /// hide it from a visitor). Any of those makes the peer that server.
  bool _isServerPeer(String server, Map<String, String> peer) {
    final host = Uri.tryParse(server)?.host.toLowerCase() ?? '';
    final name = (peer['name'] ?? '').trim().toLowerCase();
    if (host.isNotEmpty && name.isNotEmpty) {
      if (name.contains(host) || name == host.split('.').first) return true;
    }
    final nodeId = _infos[server]?.nodeId ??
        (sameOrigin(server, _active) ? _info.nodeId : null);
    return nodeId != null && isLiveAtomicPeer(peer['node_id'] ?? '', {nodeId});
  }

  /// Whether `server` is the hosting provider's: by its address, or because the
  /// provider's own account names it. Never by what the server says.
  bool _ofProvider(String server) {
    final provider = _provider;
    return provider != null &&
        (belongsToProvider(server, provider) ||
            sameOrigin(server, _hosting?.server));
  }

  /// The servers that only the public record of the drive names.
  List<String> get _found => [
        for (final url in _holding)
          if (!_servers.any((s) => sameOrigin(s, url))) url,
      ];

  List<String> get _providerServers => _servers.where(_ofProvider).toList();

  /// Whether a paired device is the hosting provider's server: as for any
  /// server ([_isServerPeer]), or by its name (`example.org (node1...)`), which
  /// can hold an older address. The name only counts while the provider's
  /// servers do not tell their node id.
  bool _isProviderPeer(Map<String, String> peer) {
    final servers = _providerServers;
    if (servers.any((s) => _isServerPeer(s, peer))) return true;
    final host = Uri.tryParse(_provider ?? '')?.host ?? '';
    return host.isNotEmpty &&
        servers.every((s) => _infos[s]?.nodeId == null) &&
        (peer['name'] ?? '').trim().toLowerCase().startsWith('$host (');
  }

  /// The provider's server that holds the active drive, or has a place for it;
  /// while the account cannot say, one this device knows.
  String? get _offered =>
      _hosting?.server ??
      _holding.where(_ofProvider).firstOrNull ??
      (_hosting?.state == DriveHostingState.unknown
          ? _providerServers.firstOrNull
          : null);

  _ProviderState get _providerState {
    if (_provider == null) return _ProviderState.none;
    final own = _driveServer;
    if (own != null && _ofProvider(own)) return _ProviderState.inUse;
    if (_offered != null) return _ProviderState.offer;
    final notHosted = _hosting?.state == DriveHostingState.notHosted;
    // Not said before the drive's record was read as well.
    if (notHosted && _holdingKnown) return _ProviderState.notHosted;
    return notHosted || (_hosting == null && _providerServers.isNotEmpty)
        ? _ProviderState.checking
        : _ProviderState.none;
  }

  /// The one card of the hosting provider, however many of its addresses this
  /// device knows. It stands out while there is something to do.
  Widget _providerCard(AppColors c, _ProviderState state) {
    final provider = Uri.parse(_provider!);
    final name = provider.host;
    if (state == _ProviderState.inUse) {
      return _serverCard(c, _driveServer!, provider: name);
    }
    final own = _driveServer;
    final offered = state == _ProviderState.offer ? _offered : null;
    final open = widget.openHostingProvider;
    final peer = _peers.where(_isProviderPeer).firstOrNull;
    final known = _providerServers;
    // Hosted there, the card stays whatever this device forgets.
    final removable =
        known.isNotEmpty && _hosting?.state != DriveHostingState.hosted;
    return Padding(
      key: const ValueKey('hosting-provider-card'),
      padding: const EdgeInsets.only(bottom: SyncGap.m),
      child: SyncCard(
        accent: offered != null,
        padding: const EdgeInsets.all(SyncGap.l),
        children: [
          Row(
            children: [
              Icon(Icons.cloud_outlined,
                  size: 24, color: offered != null ? c.main : c.textSecondary),
              const SizedBox(width: SyncGap.m),
              Expanded(
                child: Text(name,
                    style: SyncText.bodyStrong(c),
                    overflow: TextOverflow.ellipsis),
              ),
              if (state == _ProviderState.checking) const SyncSpinner(),
              if (offered != null)
                StatusChip(t('Recommended'), tone: SyncTone.info),
            ],
          ),
          if (offered != null)
            Text(serverLabel(offered), style: SyncText.caption(c)),
          if (offered != null && peer != null) _pairedLine(c, peer),
          const SizedBox(height: SyncGap.s),
          Text(
            switch (state) {
              _ProviderState.checking => t(
                  'Checking whether this drive is on {provider}',
                  {'provider': name}),
              _ProviderState.offer when sameOrigin(offered!, _movingTo) => t(
                  'Moving this drive to {provider}. Keep the app open.',
                  {'provider': name}),
              _ProviderState.offer when own != null => [
                  t('This drive will sync with {provider}. The copy on {server} stays there.',
                      {'provider': name, 'server': serverLabel(own)}),
                  if (_othersThere)
                    t('Your other drives on {server} sync again when you open them.',
                        {'server': serverLabel(own)}),
                ].join(' '),
              _ProviderState.offer =>
                t('This drive will sync with {provider}.', {'provider': name}),
              _ => t(
                  'This drive is not on {provider} yet. That needs Cloud Server.',
                  {'provider': name}),
            },
            style: SyncText.body(c),
          ),
          if (offered != null) ...[
            const SizedBox(height: SyncGap.m),
            if (sameOrigin(offered, _movingTo))
              const Padding(
                padding: EdgeInsets.only(bottom: SyncGap.m),
                child: SizedBox(height: 2, child: LinearProgressIndicator()),
              ),
            SizedBox(
              width: double.infinity,
              child: SyncActionButton(
                label: t('Switch to {provider}', {'provider': name}),
                kind: SyncButtonKind.primary,
                onPressed:
                    _busy ? null : () => _moveDriveTo(offered, name),
              ),
            ),
          ],
          if (state == _ProviderState.notHosted && open != null) ...[
            const SizedBox(height: SyncGap.m),
            SizedBox(
              width: double.infinity,
              child: SyncActionButton(
                label: t('Set up on {provider}', {'provider': name}),
                icon: Icons.open_in_new,
                onPressed: _busy
                    ? null
                    : () => _runAction(() async {
                          await open(provider);
                          if (mounted) await _loadHosting();
                        }),
              ),
            ),
          ],
          if (removable)
            Align(
              alignment: Alignment.centerRight,
              child: _removeButton(known),
            ),
        ],
      ),
    );
  }

  Widget _removeButton(List<String> servers) => SyncActionButton(
        label: t('Remove'),
        kind: SyncButtonKind.destructive,
        onPressed: _busy
            ? null
            : () => _runAction(() async {
                  for (final server in servers) {
                    await _remove(server);
                  }
                }),
      );

  /// The state of the paired device that is this same server.
  Widget _pairedLine(AppColors c, Map<String, String> peer) {
    final synced = int.tryParse(peer['last_synced'] ?? '');
    return Padding(
      padding: const EdgeInsets.only(top: SyncGap.xs),
      child: Text(
        [
          if (isLiveAtomicPeer(peer['node_id'] ?? '', _livePeerIds))
            t('Connected')
          else
            t('Paired'),
          if (synced != null)
            t('last synced {ago}', {'ago': relativeTime(synced, t)}),
        ].join(' · '),
        style: SyncText.caption(c),
      ),
    );
  }

  /// A peer that is a server whose address this device does not know: an
  /// atomic-server names itself `…atomic-server` unless configured otherwise.
  /// Shown as a server, not as a phone.
  static bool _looksLikeServer(Map<String, String> peer) =>
      (peer['name'] ?? '').trim().toLowerCase().endsWith('atomic-server');

  /// The status comes from the Rust node, in English (`message_for` in
  /// `lib/src/host/peer_search.rs`).
  static String _searchMessage(Translate t, PeerSearchInfo search) {
    final devices =
        RegExp(r'^Connected to (\d+) devices?$').firstMatch(search.message)?[1];
    if (devices == '1') return t('Connected to 1 device');
    if (devices != null) {
      return t('Connected to {count} devices', {'count': devices});
    }
    return switch (search.message) {
      'Getting ready to look for devices…' =>
        t('Getting ready to look for devices…'),
      'Looking for devices…' => t('Looking for devices…'),
      'No other device found yet' => t('No other device found yet'),
      final text when text.startsWith("Can't look for devices: ") =>
        '${t("Can't look for devices")}${text.substring(22)}',
      final text => text,
    };
  }

  /// The search's line ("Looking for devices…", "No other device found yet"),
  /// a "Search again" button and, on tap, why.
  Widget _searchStatus(AppColors c, PeerSearchInfo search) {
    final style = search.failed
        ? SyncText.caption(c).copyWith(color: SyncTone.warning.color(c))
        : SyncText.caption(c);
    final again = widget.backend.searchAgain;
    final detail = search.detail;
    return Padding(
      key: const ValueKey('peer-search-status'),
      padding: const EdgeInsets.only(bottom: SyncGap.s),
      child: SyncCard(
        padding: const EdgeInsets.symmetric(
            horizontal: SyncGap.l, vertical: SyncGap.xs),
        children: [
          ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 48),
            child: Row(
              children: [
                if (search.busy)
                  const Padding(
                    padding: EdgeInsets.only(right: SyncGap.m),
                    child: SyncSpinner(),
                  ),
                Expanded(
                  child: InkWell(
                    mouseCursor: WidgetStateMouseCursor.clickable,
                    onTap: detail == null
                        ? null
                        : () => setState(
                            () => _showSearchDetail = !_showSearchDetail),
                    child: Padding(
                      padding: const EdgeInsets.symmetric(vertical: SyncGap.s),
                      child: Text(
                        [
                          _searchMessage(t, search),
                          if (!search.busy &&
                              !search.connected &&
                              (search.retryInSecs ?? 0) > 0)
                            '${t('trying again in')} ${search.retryInSecs} s',
                        ].join(' · '),
                        style: style,
                      ),
                    ),
                  ),
                ),
                if (again != null && !search.busy)
                  SyncTextAction(
                    label: t('Search again'),
                    onPressed: () {
                      again();
                      setState(
                          () => _search = widget.backend.peerSearchStatus());
                    },
                  ),
              ],
            ),
          ),
          if (detail != null && (_showSearchDetail || search.failed))
            Padding(
              padding: const EdgeInsets.only(bottom: SyncGap.s),
              child: Text(detail, style: style),
            ),
        ],
      ),
    );
  }

  /// [provider]: this is the hosting provider's card, titled with that name.
  /// [found]: one of [_found].
  Widget _serverCard(AppColors c, String server,
      {String? provider, bool found = false}) {
    final peer = _peers
        .where((p) =>
            provider == null ? _isServerPeer(server, p) : _isProviderPeer(p))
        .firstOrNull;
    final isActive = sameOrigin(server, _active);
    final isOwn = sameOrigin(server, _driveServer);

    return Padding(
      padding: const EdgeInsets.only(bottom: SyncGap.s),
      child: SyncCard(
        padding: const EdgeInsets.all(SyncGap.l),
        children: [
          Row(
            children: [
              Icon(
                  isOwn && isActive ? Icons.cloud_done : Icons.cloud_outlined,
                  size: 24,
                  color: isOwn ? c.main : c.textSecondary),
              const SizedBox(width: SyncGap.m),
              Expanded(
                child: Text(
                  provider ?? serverLabel(server),
                  style: isOwn ? SyncText.bodyStrong(c) : SyncText.body(c),
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              if (isOwn) StatusChip(t('In use'), tone: SyncTone.info),
            ],
          ),
          _serverAddressLine(
              c,
              server,
              provider != null
                  ? serverLabel(server)
                  : _provider != null
                      ? t('Self-hosted')
                      : server,
              peer,
              showId: !isActive),
          if (found)
            Text(t('Named in the public record of this drive, not in use'),
                style: SyncText.caption(c)),
          if (isActive) ..._activeDetails(c),
          if (isOwn && !isActive)
            Text(t('Not connected'),
                style: SyncText.caption(c)
                    .copyWith(color: SyncTone.warning.color(c))),
          if (peer != null) _pairedLine(c, peer),
          if (sameOrigin(server, _movingTo)) ...[
            Text(
                t('Moving this drive to {provider}. Keep the app open.',
                    {'provider': serverLabel(server)}),
                style: SyncText.caption(c)),
            const SizedBox(height: SyncGap.s),
            const SizedBox(height: 2, child: LinearProgressIndicator()),
          ],
          Align(
            alignment: Alignment.centerRight,
            child: Wrap(
              alignment: WrapAlignment.end,
              children: [
                if (isActive)
                  SyncTextAction(
                    label: t('Sync drive here'),
                    onPressed: _busy ? null : _pushWorkspace,
                  ),
                if (!isActive)
                  SyncTextAction(
                    label: isOwn ? t('Connect') : t('Switch to this'),
                    onPressed: _busy
                        ? null
                        : () => isOwn
                            ? _switchTo(server)
                            : _moveDriveTo(server, serverLabel(server)),
                  ),
                // This device does not remember a server it only found.
                if (!found)
                  _removeButton(provider == null ? [server] : _providerServers),
              ],
            ),
          ),
        ],
      ),
    );
  }

  /// Where the server is known ([address], its https URL by default), with a Copy ID button for its
  /// node id (from its `/server`, else from the paired peer that is it). The
  /// active server's id is shown in its details below instead.
  Widget _serverAddressLine(
      AppColors c, String server, String address, Map<String, String>? peer,
      {required bool showId}) {
    final nodeId = _infos[server]?.nodeId ?? peer?['node_id'];
    return Row(
      children: [
        Expanded(
          child: Text(address,
              style: SyncText.caption(c), overflow: TextOverflow.ellipsis),
        ),
        if (showId && nodeId != null && nodeId.isNotEmpty)
          _copyIdButton(nodeId, t('ID')),
      ],
    );
  }

  /// What the active node says about itself. Absent facts are simply not shown:
  /// a node with no peer-to-peer transport has no node id, which is not a fault.
  List<Widget> _activeDetails(AppColors c) {
    final labelStyle = SyncText.caption(c);

    if (_busy && _movingTo == null) {
      return const [
        SizedBox(height: SyncGap.s),
        SizedBox(height: 2, child: LinearProgressIndicator()),
      ];
    }

    return [
      const SizedBox(height: SyncGap.xs),
      Row(
        children: [
          Expanded(
            child: _info.version != null
                ? Text('atomic-server ${_info.version}', style: labelStyle)
                : Text(t('Not reachable'),
                    style:
                        labelStyle.copyWith(color: SyncTone.warning.color(c))),
          ),
          if (_info.nodeId != null) _copyIdButton(_info.nodeId!, t('ID')),
        ],
      ),
      if (_usage != null) ...[
        const SizedBox(height: SyncGap.xs),
        Text(
          '${t('{n} resources', {
                'n': _usage!.resourceCount
              })} · ${formatBytes(_usage!.totalBytes)}',
          style: labelStyle,
        ),
        if (_usage!.blobBytes > 0)
          Text(
            t('files {files} · edits {edits}', {
              'files': formatBytes(_usage!.blobBytes),
              'edits': formatBytes(_usage!.loroBytes),
            }),
            style: labelStyle,
          ),
      ],
    ];
  }

  /// A device that is connected to us but not paired (it scanned our QR).
  /// Display only: no actions, and nothing is saved about it. One without an ID
  /// is connected by browser sync: a browser, or an app that does the same.
  Widget _unsavedCard(AppColors c, Map<String, String> peer) {
    final nodeId = peer['node_id'] ?? '';
    final shortId = nodeId.isEmpty
        ? null
        : '${nodeId.substring(0, nodeId.length.clamp(0, 12))}…';
    final name = (peer['name'] ?? '').trim();

    return Padding(
      padding: const EdgeInsets.only(bottom: SyncGap.s),
      child: SyncCard(
        padding: const EdgeInsets.all(SyncGap.l),
        children: [
          Row(
            children: [
              Icon(shortId == null ? Icons.devices : Icons.phone_android,
                  size: 24, color: c.textSecondary),
              const SizedBox(width: SyncGap.m),
              Expanded(
                child: Text(
                    name.isNotEmpty ? name : shortId ?? t('Another device'),
                    style: SyncText.body(c), overflow: TextOverflow.ellipsis),
              ),
            ],
          ),
          Text(
              [
                if (shortId != null) shortId,
                t('Connected to you · not saved'),
              ].join(' · '),
              key: const ValueKey('unsaved-peer-caption'),
              style: SyncText.caption(c)),
        ],
      ),
    );
  }

  /// A paired device (Iroh peer), shown alongside the always-on ones. Live
  /// means it holds a connection right now. Below the name we show when we
  /// last synced and, because no peer reports how much of the data it holds
  /// yet, say so rather than guess.
  Widget _peerCard(AppColors c, Map<String, String> peer) {
    final device = PairedDevice.fromRow(peer, ownAgent: _ownAgent);
    final nodeId = device.nodeId;
    final isLive = isLiveAtomicPeer(nodeId, _livePeerIds);
    final lastSynced = device.lastSynced;
    final isServer = _looksLikeServer(peer);
    final relay = Uri.tryParse(device.relayUrl ?? '')?.host ?? '';
    final relation = device.relationText(t);

    return Padding(
      padding: const EdgeInsets.only(bottom: SyncGap.s),
      child: InkWell(
        mouseCursor: WidgetStateMouseCursor.clickable,
        key: ValueKey('peer-card-$nodeId'),
        borderRadius: BorderRadius.circular(12),
        onTap: () => _openPeer(device),
        child: SyncCard(
          padding: const EdgeInsets.all(SyncGap.l),
          children: [
            Row(
              children: [
                _peerAvatar(c, device, isServer: isServer),
                const SizedBox(width: SyncGap.m),
                Expanded(
                  child: Text(device.label,
                      style: SyncText.body(c), overflow: TextOverflow.ellipsis),
                ),
                StatusChip(isLive ? t('Connected') : t('Paired'),
                    tone: isLive ? SyncTone.success : SyncTone.neutral),
                IconButton(
                  icon: const Icon(Icons.close, size: 20),
                  color: c.textSecondary,
                  constraints:
                      const BoxConstraints(minWidth: 48, minHeight: 48),
                  tooltip: t('Remove'),
                  onPressed: _busy ? null : () => _forgetPeer(nodeId),
                ),
              ],
            ),
            if (relation != null)
              Padding(
                padding: const EdgeInsets.only(bottom: SyncGap.xs),
                child: Align(
                  alignment: Alignment.centerLeft,
                  child: StatusChip(relation,
                      icon: device.isOtherPerson
                          ? Icons.people_outline
                          : Icons.devices_outlined),
                ),
              ),
            Row(
              children: [
                Expanded(
                  child: Text(
                    [
                      if (isServer) t('Server, address unknown'),
                      // Connected devices exchange every change as it is
                      // made; a stamp only comes from a full sync round.
                      if (isLive)
                        t('Up to date, syncing live')
                      else if (lastSynced != null)
                        '${t('Last synced')} ${relativeTime(lastSynced, t)}'
                      else
                        t('Not synced yet'),
                      if (relay.isNotEmpty)
                        t('via {relay}',
                            {'relay': relay.replaceAll(RegExp(r'\.$'), '')}),
                    ].join(' · '),
                    style: SyncText.caption(c),
                  ),
                ),
                if (nodeId.isNotEmpty) _copyIdButton(nodeId, t('Device ID')),
              ],
            ),
            if (!isServer)
              Padding(
                padding: const EdgeInsets.only(bottom: SyncGap.xs),
                child: Text(t('Data size unknown'),
                    key: const ValueKey('peer-data-size-unknown'),
                    style: SyncText.caption(c)),
              ),
          ],
        ),
      ),
    );
  }

  /// A person's initials for someone else's device; a device icon for yours.
  Widget _peerAvatar(AppColors c, PairedDevice device,
      {required bool isServer}) {
    if (device.isOtherPerson) {
      return CircleAvatar(
        key: const ValueKey('peer-person-avatar'),
        radius: 14,
        backgroundColor: c.bg2,
        child: Text(device.initials,
            style: SyncText.chip(c.textPrimary).copyWith(fontSize: 11)),
      );
    }
    return Icon(isServer ? Icons.cloud_outlined : Icons.phone_android,
        size: 24, color: c.textSecondary);
  }

  Future<void> _forgetPeer(String nodeId) => _runAction(() async {
        await widget.backend.removeKnownPeer(nodeId);
        if (!mounted) return;
        setState(() => _peers.removeWhere((p) => p['node_id'] == nodeId));
      });

  /// The device's details: who, its id, the last sync, and what to do.
  Future<void> _openPeer(PairedDevice device) async {
    final forget = await showModalBottomSheet<bool>(
      context: context,
      showDragHandle: true,
      isScrollControlled: true,
      builder: (_) => PeerDetailsSheet(
        device: device,
        live: isLiveAtomicPeer(device.nodeId, _livePeerIds),
        syncPeer: widget.backend.syncPeer,
      ),
    );
    if (forget == true) {
      await _forgetPeer(device.nodeId);
    } else {
      await _refreshPeers();
    }
  }

  /// Show a QR code for another device to scan, then reload so the freshly
  /// paired device appears in the list above.
  Future<void> _pairWithQr() async {
    try {
      await widget.backend.pair(context);
      if (mounted) await _load();
    } catch (e) {
      if (mounted) setState(() => _error = shownError(t, e));
    }
  }

  Widget _addField(AppColors c) {
    return Row(
      children: [
        Expanded(
          child: TextField(
            controller: _addController,
            autofocus: true,
            style: SyncText.body(c),
            decoration: InputDecoration(
              hintText: 'localhost:9883',
              hintStyle: SyncText.caption(c),
              isDense: true,
              contentPadding: const EdgeInsets.symmetric(
                  horizontal: SyncGap.m, vertical: SyncGap.m),
              border: OutlineInputBorder(
                borderRadius: BorderRadius.circular(12),
                borderSide: BorderSide(color: c.bg2),
              ),
            ),
            keyboardType: TextInputType.url,
            autocorrect: false,
            onSubmitted: (_) => _runAction(_add),
          ),
        ),
        const SizedBox(width: SyncGap.s),
        SyncTextAction(
          label: t('Add'),
          onPressed: _busy ? null : () => _runAction(_add),
        ),
        SyncTextAction(
          label: t('Cancel'),
          onPressed: () => setState(() {
            _showAdd = false;
            _addController.clear();
          }),
        ),
      ],
    );
  }
}
