import 'package:atomic_app/atomic/peer_sync_host.dart';
import 'package:atomic_app/atomic/session.dart';
import 'package:atomic_app/atomic/settings_backend.dart';
import 'package:atomic_sync/atomic_sync.dart';
import 'package:atomic_sync_flutter/atomic_sync_flutter.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../fake_browser_sync.dart';

/// The app's backend on a store that has only a drive in use.
class _Backend extends AppSettingsBackend {
  String active = 'atomic:home';
  @override
  String? getActiveDrive() => active;
  @override
  Future<String> getDriveName(String drive) async => 'Household';
  @override
  Future<void> switchDrive(String drive) => AtomicSession.saveDrive(drive);
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const link = 'https://atomic.place/app/invite?token=a%2Bb%3D';
  late _Backend backend;
  late FakeBrowserSync sync;

  Future<String?> savedDrive() async =>
      (await SharedPreferences.getInstance()).getString(AtomicSession.driveKey);

  setUp(() {
    SharedPreferences.setMockInitialValues({});
    backend = _Backend();
    PeerSyncHost.instance.sync = sync = FakeBrowserSync();
  });
  tearDown(PeerSyncHost.instance.stop);

  test('a pasted browser invite opens the drive, also after a restart',
      () async {
    backend.acceptInvite = (token, nodes) async {
      expect(token, 'a+b=');
      expect(sync.portal, 'https://atomic.place',
          reason: 'the drive comes over browser sync');
      return AcceptedInvite(drive: backend.active = 'atomic:shared', write: true);
    };
    expect(await backend.openInvite(link),
        'You can now edit "Household", and it is open.');
    expect(await savedDrive(), 'atomic:shared');
  });

  test('says why it did not work, and keeps the drive that is open', () async {
    backend.acceptInvite = (_, __) async => throw const StoreException(
        StoreErrorKind.invalid, 'The device that made this invite is offline.');
    await expectLater(
        backend.openInvite(link),
        throwsA(isA<StateError>().having((e) => e.message, 'message',
            'The device that made this invite is offline.')));
    await expectLater(
        backend.openInvite('https://atomic.place/pricing'),
        throwsA(isA<StateError>().having((e) => e.message, 'message',
            contains('Paste the whole link'))));
    expect(await savedDrive(), isNull);
  });
}
