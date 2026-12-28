import 'dart:async';

import 'package:atomic_sync_flutter/bridge/api/simple/drive.dart' as ffi;
import 'package:flutter/foundation.dart';

import 'account_store.dart';
import 'atomic_client.dart';

Future<void> _queue = Future.value();

/// Tells the linked atomic.place account which drives the person took off
/// their list or put back, and hears what they did on other devices. The list
/// itself is right without it: this never has to be waited for, and what fails
/// goes along the next time. Asks nothing when no account is linked. Not while
/// `Accounts` switches: the saved session and the bridge then differ in whose
/// they are.
Future<void> syncRemovedDrives({
  @visibleForTesting
  Future<bool> Function({required String session}) tell = ffi.syncRemovedDrives,
}) {
  final account = AtomicClient.account;
  // One at a time: an older answer must not replace a newer one.
  return _queue = _queue.then((_) async {
    final session = await AccountStore.read();
    if (session == null || !identical(account, AtomicClient.account)) return;
    if (await tell(session: session)) {
      AtomicClient.notifyStoreChanged();
    }
  }).catchError((Object e) {
    debugPrint('[drives] $e');
  });
}
