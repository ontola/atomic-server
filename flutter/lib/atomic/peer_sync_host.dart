/// Ties the node's browser sync to the app's life: on when the app is in front
/// and somebody is signed in, off in the background (the OS ends the
/// connections there anyway) and signed out.
library;

import 'package:atomic_sync_flutter/atomic_sync_flutter.dart' show BrowserSync;
import 'package:atomic_sync_flutter/bridge/api/resources.dart' show AtomicStore;
import 'package:flutter/foundation.dart';

class PeerSyncHost {
  PeerSyncHost._();
  static final instance = PeerSyncHost._();

  /// Where the browsers of this account look for its other devices.
  final portalUrl = 'https://atomic.place';

  /// Replaced in tests.
  @visibleForTesting
  late BrowserSync sync = BrowserSync(AtomicStore.defaultStore());

  bool _wanted = false;
  bool _foreground = true;

  /// Somebody signs in: also while their drive is still to be found, as it may
  /// be in a browser only. Already started: looks for devices again.
  Future<void> start() {
    _wanted = true;
    return _apply();
  }

  Future<void> stop() {
    _wanted = false;
    return _apply();
  }

  Future<void> setForeground(bool foreground) {
    _foreground = foreground;
    return _apply();
  }

  Future<void> _apply() async {
    // The page of a web build has no node that can do this.
    if (kIsWeb) return;
    try {
      await (_wanted && _foreground
          ? sync.start(portal: portalUrl)
          : sync.stop());
    } catch (e) {
      debugPrint('Browser sync: $e');
    }
  }
}
