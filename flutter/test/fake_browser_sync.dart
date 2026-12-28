import 'package:atomic_sync_flutter/atomic_sync_flutter.dart';

/// Remembers what it was asked for; contacts nobody.
class FakeBrowserSync implements BrowserSync {
  /// Null while stopped.
  String? portal;
  bool fails = false;

  @override
  Future<void> start({
    required String portal,
    int? maxDrives,
    List<BrowserSyncIceServer>? iceServers,
  }) async {
    if (fails) throw StateError('no');
    this.portal = portal;
  }

  @override
  Future<void> stop() async => portal = null;

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}
