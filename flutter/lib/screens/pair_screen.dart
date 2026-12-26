import 'dart:async';
import 'dart:io';
import 'package:flutter/material.dart';
import 'package:atomic_chat/atomic_chat.dart' show AppTopBar;
import 'package:atomic_sync_ui/atomic_sync_ui.dart'
    show
        AtomicSpinner,
        SyncActionButton,
        SyncButtonKind,
        SyncGap,
        SyncText,
        SyncTone,
        SyncToneColors,
        Translate,
        shownDriveName,
        shownError,
        syncColors,
        tOf;
import 'package:flutter/services.dart';
import 'package:atomic_sync_flutter/atomic_sync_flutter.dart' show PairingCode;
import 'package:qr_flutter/qr_flutter.dart';
import 'package:mobile_scanner/mobile_scanner.dart';
import '../atomic/atomic_client.dart';
import '../atomic/session.dart';
import 'scanner_frame.dart';

enum _Step { loading, showQr, confirm, syncing, done, error }

/// Parsed result from a QR code or DID URI.
///
/// A pairing code is **routing only**: it says which node to reach, and
/// optionally where else to find it. It grants nothing — the node dialed still
/// proves it holds the same agent key before any resource crosses.
class PeerInfo {
  PeerInfo(this.nodeId, [this.name = '', this.serverUrl, this.drives]);

  final String nodeId;
  final String name;

  /// An http(s) server the code advertises — a routing hint, never identity.
  /// Set when the code came from a browser signed in to a reachable server.
  final String? serverUrl;

  /// Which drives to sync. Null means all of the agent's drives.
  final List<String>? drives;
}

/// What the pairing screen asks of the store. A seam, so a widget test can
/// see when the screen dials.
class PairBackend {
  const PairBackend();

  /// This device's node ID, starting the peer when it is not running yet.
  Future<String> startPeer() async =>
      await AtomicClient.getPeerId() ?? await AtomicClient.startPeer();

  /// Pairs with the device, which the person chose, and syncs with it.
  Future<PeerSyncResult> sync(String nodeId) {
    AtomicClient.choosePeer(nodeId);
    return AtomicClient.peerSync(nodeId);
  }

  Future<void> remember(String nodeId, String name) =>
      AtomicClient.addKnownPeer(nodeId, name);

  /// The persisted device name, else the one the OS gives.
  Future<String> deviceName() async {
    var name = await AtomicClient.getDeviceName();
    if (name.isEmpty) {
      name = await PairScreen.getDeviceName();
      if (name.isNotEmpty && name != 'localhost') {
        await AtomicClient.setDeviceName(name);
      }
    }
    return name;
  }

  /// The name of the drive a sync is of. Null when this device has no drive
  /// yet, empty when the drive has no name.
  Future<String?> activeDriveName() async {
    final drive = AtomicClient.getActiveDrive();
    if (drive == null) return null;
    try {
      return await AtomicClient.getProperty(
          drive, 'https://atomicdata.dev/properties/name');
    } catch (_) {
      return '';
    }
  }
}

class PairScreen extends StatefulWidget {
  /// A node ID the screen was opened with. Unless [nodeIdEntered], it only
  /// fills in a confirm step: nothing is dialed before the person presses
  /// "Pair".
  final String? initialNodeId;

  /// Whether the person entered [initialNodeId] in this app and pressed a
  /// button to connect to it (the "Paste node ID" dialog). Then that press
  /// was the confirmation. A node ID from a link, an intent or a code scanned
  /// outside the app is never entered by the person: leave this false.
  final bool nodeIdEntered;

  final PairBackend backend;

  const PairScreen({
    super.key,
    this.initialNodeId,
    this.nodeIdEntered = false,
    this.backend = const PairBackend(),
  });

  static Future<int?> show(
    BuildContext context, {
    String? nodeId,
    bool nodeIdEntered = false,
  }) {
    // A page, not a dialog: nothing of the screen it was opened from stays
    // visible behind the result.
    return Navigator.of(context).push<int>(MaterialPageRoute<int>(
      fullscreenDialog: true,
      builder: (_) =>
          PairScreen(initialNodeId: nodeId, nodeIdEntered: nodeIdEntered),
    ));
  }

  /// The start of a node ID, short enough to compare by eye.
  static String shortNodeId(String nodeId) =>
      nodeId.length <= 12 ? nodeId : '${nodeId.substring(0, 12)}…';

  /// Parse a QR code value into a PeerInfo. Null when it is not a pairing code
  /// this app understands. The formats are `PairingCode.parse`'s (the package
  /// owns them): `atomic://pair?…` from the web and desktop apps,
  /// `atomic:node:<id>`, `did:ad:node:<id>[:<name>]`, raw hex and `iroh:<id>`.
  static PeerInfo? parsePeerInfo(String input) {
    final code = PairingCode.parse(input);
    return code == null
        ? null
        : PeerInfo(code.nodeId, code.name, code.serverUrl, code.drives);
  }

  /// Format a QR code value with optional device name.
  static String formatQrValue(String nodeId, String deviceName) =>
      PairingCode.format(nodeId, deviceName);

  /// Get the local device name from the OS.
  static Future<String> getDeviceName() async {
    try {
      const channel = MethodChannel('app.atomicdata.app/deeplink');
      final name = await channel.invokeMethod<String>('getDeviceName');
      return name ?? Platform.localHostname;
    } catch (_) {
      return Platform.localHostname;
    }
  }

  @override
  State<PairScreen> createState() => _PairScreenState();
}

class _PairScreenState extends State<PairScreen> {
  Translate get t => tOf(context);

  _Step _step = _Step.loading;
  String? _myNodeId;
  String? _scannedNodeId;
  String? _scannedName;
  String? _error;
  PeerSyncResult? _syncResult;
  bool _scanned = false;
  MobileScannerController? _scanController;
  String _deviceName = '';

  /// Null: this device has no drive yet. Empty: the drive has no name.
  String? _driveName;

  @override
  void initState() {
    super.initState();
    _loadDeviceName();
    _ensurePeerStarted();
  }

  void _loadDeviceName() async {
    try {
      final name = await widget.backend.deviceName();
      if (mounted) setState(() => _deviceName = name);
    } catch (_) {}
  }

  @override
  void dispose() {
    _scanController?.dispose();
    super.dispose();
  }

  Future<void> _ensurePeerStarted() async {
    try {
      final nodeId = await widget.backend.startPeer();
      final given = widget.initialNodeId;
      if (!mounted) return;

      if (given == null) {
        // Start camera immediately
        _scanController = MobileScannerController();
        setState(() {
          _myNodeId = nodeId;
          _step = _Step.showQr;
        });
        return;
      }

      _myNodeId = nodeId;
      _scannedNodeId = given;

      if (widget.nodeIdEntered) {
        // Typed or pasted here and sent with a press: that was the choice.
        _doSync(given);
        return;
      }

      // The node ID came from outside the app (a link, an intent, a code
      // scanned elsewhere). Opening a link is not a choice to pair: show who
      // and what, and dial only after the press.
      final driveName = await widget.backend.activeDriveName();
      if (!mounted) return;
      setState(() {
        _driveName = driveName;
        _step = _Step.confirm;
      });
    } catch (e) {
      setState(() {
        _error = 'Could not start pairing: $e';
        _step = _Step.error;
      });
    }
  }

  void _onDetect(BarcodeCapture capture) {
    if (_scanned) return;
    final barcode = capture.barcodes.firstOrNull;
    if (barcode == null || barcode.rawValue == null) return;

    final peer = PairScreen.parsePeerInfo(barcode.rawValue!);
    if (peer == null) return;

    // No confirm step here: the person opened this screen and pointed the
    // camera at the other device's code, which is the choice to pair with it.
    _scanned = true;
    _scanController?.stop();
    _scannedNodeId = peer.nodeId;
    _scannedName = peer.name;

    // A code from a browser names the server its drives live on. Remember it,
    // so it shows up in settings — but don't switch to it: syncing with the
    // node is what was asked for, and where this device syncs through is a
    // choice that stays the owner's.
    if (peer.serverUrl != null && peer.serverUrl!.isNotEmpty) {
      unawaited(AtomicSession.addKnownServer(peer.serverUrl!));
    }

    _adoptDriveThenSync(peer);
  }

  /// A sync is of a drive, and a device holding only a secret has none — the
  /// key says who you are, never what you have. So the code's `drives` is what
  /// gets it unstuck: it names what to ask the other device for.
  ///
  /// Only when there is nothing here yet. A device that already has a workspace
  /// scanned this code to sync *that*, not to be handed a different one.
  Future<void> _adoptDriveThenSync(PeerInfo peer) async {
    final named = peer.drives?.firstOrNull;

    if (named != null && AtomicClient.getActiveDrive() == null) {
      try {
        await AtomicClient.setActiveDrive(named);
        await AtomicSession.saveDrive(named);
      } catch (e) {
        if (!mounted) return;

        setState(() {
          _error = 'Could not open the drive of that code: $e';
          _step = _Step.error;
        });

        return;
      }
    }

    await _doSync(peer.nodeId, peer.name);
  }

  Future<void> _doSync(String nodeId, [String name = '']) async {
    if (!mounted) return;
    setState(() {
      _step = _Step.syncing;
      _error = null;
    });
    try {
      final result = await widget.backend.sync(nodeId).timeout(
        const Duration(seconds: 25),
        onTimeout: () => throw Exception(
          'Sync timed out after 25s. Keep both devices open on Wi-Fi and try again.',
        ),
      );
      await widget.backend.remember(nodeId, name);
      if (!mounted) return;
      setState(() {
        _syncResult = result;
        _step = _Step.done;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e.toString();
        _step = _Step.error;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final actions = _buildActions(theme);
    return Scaffold(
      appBar: AppTopBar(title: t('Pair a device')),
      body: SafeArea(
        child: Center(
          child: SingleChildScrollView(
            padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 24),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 520),
              child: AnimatedSwitcher(
                duration: const Duration(milliseconds: 200),
                child: _buildStep(theme),
              ),
            ),
          ),
        ),
      ),
      bottomNavigationBar: actions.isEmpty
          ? null
          : SafeArea(
              child: Padding(
                padding: const EdgeInsets.fromLTRB(24, 8, 24, 16),
                child: Row(
                  mainAxisAlignment: MainAxisAlignment.end,
                  children: actions,
                ),
              ),
            ),
    );
  }

  List<Widget> _buildActions(ThemeData theme) {
    switch (_step) {
      case _Step.loading:
      case _Step.syncing:
        return [];
      case _Step.showQr:
        return [
          SyncActionButton(
            label: t('Cancel'),
            onPressed: () => Navigator.pop(context),
          ),
        ];
      case _Step.confirm:
        return [
          SyncActionButton(
            label: t('Cancel'),
            onPressed: () => Navigator.pop(context),
          ),
          const SizedBox(width: SyncGap.m),
          SyncActionButton(
            key: const ValueKey('pair-confirm'),
            label: t('Pair'),
            kind: SyncButtonKind.primary,
            onPressed: () => _doSync(_scannedNodeId!),
          ),
        ];
      case _Step.done:
        return [
          SyncActionButton(
            label: t('Done'),
            kind: SyncButtonKind.primary,
            onPressed: () => Navigator.pop(context, _syncResult?.imported ?? 0),
          ),
        ];
      case _Step.error:
        return [
          SyncActionButton(
            label: t('Cancel'),
            onPressed: () => Navigator.pop(context),
          ),
          const SizedBox(width: SyncGap.m),
          SyncActionButton(
            label: t('Retry'),
            kind: SyncButtonKind.primary,
            onPressed: () {
              if (_scannedNodeId != null) {
                _doSync(_scannedNodeId!, _scannedName ?? '');
              } else {
                _scanController ??= MobileScannerController();
                setState(() => _step = _Step.showQr);
              }
            },
          ),
        ];
    }
  }

  String get _shownProblem => _error == null
      ? t('Unknown error')
      : shownError(t, _error!);

  Widget _buildStep(ThemeData theme) {
    final c = syncColors(context);
    switch (_step) {
      case _Step.loading:
        return const SizedBox(
          key: ValueKey('loading'),
          height: 200,
          child: Center(child: AtomicSpinner()),
        );

      case _Step.showQr:
        final qrData = PairScreen.formatQrValue(_myNodeId!, _deviceName);
        return Column(
          key: const ValueKey('qr'),
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(t('Pair Device'), style: SyncText.header(c)),
            const SizedBox(height: 8),
            Text(
              t('Show your QR or scan theirs'),
              style: SyncText.caption(c),
              textAlign: TextAlign.center,
            ),
            const SizedBox(height: 12),
            // QR code
            Container(
              padding: const EdgeInsets.all(10),
              decoration: BoxDecoration(
                color: Colors.white,
                borderRadius: BorderRadius.circular(10),
              ),
              child: QrImageView(
                data: qrData,
                version: QrVersions.auto,
                size: 180,
                backgroundColor: Colors.white,
              ),
            ),
            const SizedBox(height: 6),
            if (_deviceName.isNotEmpty)
              Text(_deviceName, style: SyncText.bodyStrong(c)),
            const SizedBox(height: 8),
            // Camera scanner, at the camera's own shape.
            if (_scanController != null) ...[
              const SizedBox(height: SyncGap.m),
              ValueListenableBuilder<MobileScannerState>(
                valueListenable: _scanController!,
                builder: (context, state, _) => ScannerFrame(
                  cameraSize: state.size,
                  onTorch: () =>
                      _scanController?.toggleTorch().catchError((_) {}),
                  onFlip: () =>
                      _scanController?.switchCamera().catchError((_) {}),
                  child: MobileScanner(
                    controller: _scanController!,
                    onDetect: _onDetect,
                  ),
                ),
              ),
            ],
          ],
        );

      case _Step.confirm:
        final shortId = PairScreen.shortNodeId(_scannedNodeId!);
        final driveName = _driveName;
        return Column(
          key: const ValueKey('confirm'),
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(
              t('Pair with {name}?', {'name': shortId}),
              style: SyncText.header(c),
              textAlign: TextAlign.center,
            ),
            const SizedBox(height: 8),
            Text(
              driveName == null
                  ? t('It can add its drive to this device.')
                  : driveName.isEmpty
                      ? t('It can read and change the drive on this device.')
                      : t('It can read and change {drive}.',
                          {'drive': shownDriveName(t, driveName)}),
              key: const ValueKey('pair-confirm-scope'),
              style: SyncText.body(c),
              textAlign: TextAlign.center,
            ),
            const SizedBox(height: 8),
            Text(
              t('Only pair with a device that is yours. Check that its node ID '
              'starts with the same characters.'),
              style: SyncText.caption(c),
              textAlign: TextAlign.center,
            ),
          ],
        );

      case _Step.syncing:
        final label = (_scannedName != null && _scannedName!.isNotEmpty)
            ? _scannedName!
            : PairScreen.shortNodeId(_scannedNodeId!);
        return SizedBox(
          key: const ValueKey('syncing'),
          height: 200,
          child: Column(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              const AtomicSpinner(),
              const SizedBox(height: 16),
              Text(
                t('Connecting to {name}', {'name': label}),
                style: SyncText.caption(c),
              ),
            ],
          ),
        );

      case _Step.done:
        // The name the code carried, else the one the device introduced
        // itself by when it answered.
        final helloName = _syncResult?.peerName ?? '';
        final label = (_scannedName != null && _scannedName!.isNotEmpty)
            ? _scannedName!
            : helloName.isNotEmpty
                ? helloName
                : t('device');
        return Column(
          key: const ValueKey('done'),
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(Icons.check_circle,
                color: SyncTone.success.color(c), size: 48),
            const SizedBox(height: 12),
            Text(t('Paired with {name}', {'name': label}), style: SyncText.header(c)),
            const SizedBox(height: 8),
            // What happened, both directions. "Synced 0 resources" was true of
            // a workspace sent somewhere that had none, and of two devices
            // already holding the same thing — and read as failure for both.
            Text(
              _syncResult?.counts(t) ?? t('Nothing to sync'),
              key: const ValueKey('pair-result-counts'),
              style: SyncText.caption(c),
            ),
          ],
        );

      case _Step.error:
        return Column(
          key: const ValueKey('error'),
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(Icons.error_outline, color: SyncTone.error.color(c), size: 48),
            const SizedBox(height: 12),
            Text(t('Connection Failed'), style: SyncText.header(c)),
            const SizedBox(height: 8),
            SelectableText(
              _shownProblem,
              style:
                  SyncText.caption(c).copyWith(color: SyncTone.error.color(c)),
              textAlign: TextAlign.center,
            ),
            const SizedBox(height: 12),
            SyncActionButton(
              icon: Icons.copy,
              label: t('Copy error'),
              onPressed: () {
                Clipboard.setData(
                    ClipboardData(text: _shownProblem));
                ScaffoldMessenger.of(context).showSnackBar(
                  SnackBar(
                    content: Text(t('Error copied')),
                    duration: const Duration(seconds: 2),
                  ),
                );
              },
            ),
          ],
        );
    }
  }
}
