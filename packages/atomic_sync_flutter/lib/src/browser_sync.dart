import '../bridge/api/browser_sync.dart' as bridge;
import '../bridge/api/error.dart' as bridge;
import '../bridge/api/resources.dart' as bridge;
import 'bridge_store_backend.dart';

/// Direct sync with web browsers, over WebRTC: a drive that is open in Atomic
/// in a browser and in this app syncs between the two, without a server that
/// holds it. `Peers` finds other apps; a browser cannot take part in that.
///
/// Off until [start], because two devices need a signalling service to find
/// each other. That service is told a hash of each drive and this device's
/// network address, never what is in a drive. Both devices have to use the
/// same one: for browsers on atomic.place that is `https://atomic.place`.
///
/// ```dart
/// await node.browserSync.start(portal: 'https://atomic.place');
/// node.browserSync.watch().listen((drives) {
///   final connected = drives.any((drive) => drive.connected > 0);
///   setState(() => _browser = connected ? 'Connected' : 'Looking…');
/// });
/// ```
///
/// Once started it follows the node by itself: drives that are added, a sign-in
/// or a sign-out. Only agents that may read a drive receive it. An agent that
/// just signed in gets its private drive this way too. Phones close connections
/// in the background, so [stop] when the app is paused and start again when it
/// resumes. What arrives is an ordinary change of the store. Native only.
class BrowserSync {
  BrowserSync(this._handle);

  final bridge.AtomicStore _handle;

  /// Starts and stops run one at a time, in the order they were asked for.
  Future<void> _queue = Future.value();

  Future<void> _enqueue(Future<void> Function() task) {
    final next = _queue.then((_) => task());
    _queue = next.catchError((Object _) {});
    return next;
  }

  /// Sync with browsers that use [portal]: the `https://` address of a site
  /// with the signalling service of atomic.place, or the `wss://` address of
  /// such a service. A drive with a `signalingUrl` of its own uses that.
  ///
  /// [maxDrives] is how many drives look for devices at the same time (24).
  /// [iceServers] replaces the STUN and TURN servers that the service names.
  /// Already started: looks for devices again now, or starts over when these
  /// options are different. Throws a `StoreException` for an address that
  /// cannot be used, and on the web.
  Future<void> start({
    required String portal,
    int? maxDrives,
    List<bridge.BrowserSyncIceServer>? iceServers,
  }) =>
      _enqueue(() async {
        try {
          await _handle.startBrowserSync(
              options: bridge.BrowserSyncOptions(
                  portal: portal, maxDrives: maxDrives, iceServers: iceServers));
        } on bridge.AtomicError catch (e) {
          throw storeExceptionFromBridge(e);
        }
      });

  /// Closes all connections; other devices no longer find this one.
  Future<void> stop() => _enqueue(_handle.stopBrowserSync);

  /// Look for devices now instead of at the next retry, for example when the
  /// network is back.
  void rescan() => _handle.rescanBrowserSync();

  /// How it stands, one per drive that looks for devices; empty while stopped.
  List<bridge.BrowserSyncStatus> get statuses => _handle.browserSyncStatuses();

  /// [statuses] now and after every change, also across [stop] and [start].
  Stream<List<bridge.BrowserSyncStatus>> watch() => _handle.watchBrowserSync();
}
