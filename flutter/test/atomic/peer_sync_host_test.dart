import 'package:atomic_app/atomic/peer_sync_host.dart';
import 'package:flutter_test/flutter_test.dart';

import '../fake_browser_sync.dart';

void main() {
  test('on while somebody is signed in and the app is in front', () async {
    final sync = FakeBrowserSync();
    final host = PeerSyncHost.instance..sync = sync;

    await host.setForeground(false);
    await host.setForeground(true);
    expect(sync.portal, isNull, reason: 'nobody is signed in');

    await host.start();
    expect(sync.portal, 'https://atomic.place');
    await host.setForeground(false);
    expect(sync.portal, isNull);

    // Signed in behind the lock screen, say.
    await host.start();
    expect(sync.portal, isNull);
    await host.setForeground(true);
    expect(sync.portal, 'https://atomic.place');

    await host.stop();
    await host.setForeground(true);
    expect(sync.portal, isNull, reason: 'signed out stays off');

    sync.fails = true;
    await host.start();
    await host.stop();
  });
}
