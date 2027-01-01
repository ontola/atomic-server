import 'package:atomic_app/atomic/account_store.dart';
import 'package:atomic_app/atomic/atomic_client.dart';
import 'package:atomic_app/atomic/removed_drives.dart';
import 'package:atomic_sync_ui/atomic_sync_ui.dart'
    show MemoryAccountSessionStore;
import 'package:flutter_test/flutter_test.dart';

void main() {
  final told = <String>[];
  Future<bool> tell({required String session}) async {
    told.add(session);
    return true;
  }

  setUp(() {
    told.clear();
    AccountStore.store = MemoryAccountSessionStore();
  });

  test('asks nothing without an account', () async {
    await syncRemovedDrives(tell: tell);
    expect(told, isEmpty);
  });

  test('shows what the account said, and goes on after a failure', () async {
    await AccountStore.sessionStore.save('mine');
    final before = AtomicClient.storeRevision.value;
    await syncRemovedDrives(
        tell: ({required session}) async => throw StateError('offline'));
    expect(AtomicClient.storeRevision.value, before);
    await syncRemovedDrives(tell: tell);
    expect(told, ['mine']);
    expect(AtomicClient.storeRevision.value, greaterThan(before));
  });

  test('tells the account of one person nothing about another', () async {
    await AccountStore.sessionStore.save('theirs');
    final sync = syncRemovedDrives(tell: tell);
    AtomicClient.account = Object();
    await sync;
    expect(told, isEmpty);
  });
}
