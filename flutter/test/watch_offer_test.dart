import 'package:atomic_app/assistant/atomic_assistant_api.dart';
import 'package:atomic_app/atomic/watch_offer.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:wear_sync/wear_sync.dart';

class _FakeWear extends WearSync {
  /// Without the app; null when Play services is missing.
  List<String>? watches = ['watch'];
  bool answers = true;
  final opened = <List<String>>[];

  @override
  Future<List<String>> watchesWithoutApp() async =>
      watches ?? (throw StateError('no Play services'));

  @override
  Future<void> openStore(List<String> watches) async {
    if (!answers) throw StateError('timeout');
    opened.add(watches);
  }
}

void main() {
  late _FakeWear wear;
  late AtomicAssistantApi api;

  setUp(() {
    SharedPreferences.setMockInitialValues({});
    wear = _FakeWear();
    api = AtomicAssistantApi(
        watchOffer: WatchOffer(wear: wear, enabled: true));
  });

  test('the page asks, and the app finds the watches itself', () async {
    expect(await api.embedCall('watchNeedsApp', '[]'), 'true');
    expect(await api.embedCall('openStoreOnWatch', '["other"]'), 'true');
    expect(wear.opened, [
      ['watch']
    ]);

    wear.answers = false;
    expect(await api.embedCall('openStoreOnWatch', '[]'), 'false');
    // Out of reach, or installed meanwhile.
    wear.watches = [];
    expect(await api.embedCall('watchNeedsApp', '[]'), 'false');
    expect(await api.embedCall('openStoreOnWatch', '[]'), 'false');
    wear.watches = null;
    expect(await api.embedCall('watchNeedsApp', '[]'), 'false');
    expect(await api.embedCall('openStoreOnWatch', '[]'), 'false');
    expect(wear.opened, hasLength(1));
  });

  test('stays hidden, also after a restart', () async {
    expect(await api.embedCall('hideWatchOffer', '[]'), 'true');
    expect(await api.embedCall('watchNeedsApp', '[]'), 'false');
    final restarted = WatchOffer(wear: wear, enabled: true);
    expect(await restarted.showsLine(), isFalse);
    // The row on the User page stays.
    expect(await restarted.needsApp(), isTrue);
  });

  test('is off without watch support', () async {
    final off = WatchOffer(wear: wear);
    expect(await off.needsApp(), isFalse);
    expect(await off.showsLine(), isFalse);
    expect(await off.openStore(), isFalse);
  });
}
