import 'package:atomic_app/atomic/atomic_client.dart';
import 'package:flutter_test/flutter_test.dart';

/// The owner's tablet: the app had connected to atomicdata.dev by itself (the
/// first server pkarr named for the drive that answered), while the account's
/// Cloud Server enrollments say the drives live on node1.atomic.place.
void main() {
  const drive = 'did:ad:ontola';
  const guessed = 'https://atomicdata.dev';
  const hosted = 'https://node1.atomic.place';

  test('a server the app found by itself gives way to the account answer',
      () async {
    String? connected, remembered;
    final origin = await AtomicClient.adoptAccountServer(
      drive,
      activeDrive: () => drive,
      serverChosen: () async => false,
      activeServer: () async => guessed,
      hostedServer: (d) async => d == drive ? hosted : null,
      connect: (o) async => connected = o,
      remember: (o) async => remembered = o,
    );
    expect(origin, hosted);
    expect(connected, hosted);
    expect(remembered, hosted);
  });

  test('a server the person picked is never replaced, nor asked about',
      () async {
    var asked = false;
    final origin = await AtomicClient.adoptAccountServer(
      drive,
      activeDrive: () => drive,
      serverChosen: () async => true,
      activeServer: () async => 'https://my.server',
      hostedServer: (_) async {
        asked = true;
        return hosted;
      },
      connect: (_) async => fail('must not connect'),
      remember: (_) async => fail('must not remember'),
    );
    expect(origin, isNull);
    expect(asked, isFalse);
  });

  test('no server yet: the account answer is the server', () async {
    String? remembered;
    final origin = await AtomicClient.adoptAccountServer(
      drive,
      activeDrive: () => drive,
      serverChosen: () async => false,
      activeServer: () async => null,
      hostedServer: (_) async => hosted,
      connect: (_) async {},
      remember: (o) async => remembered = o,
    );
    expect(origin, hosted);
    expect(remembered, hosted);
  });

  test('already there, or no answer: nothing changes', () async {
    for (final answer in [hosted, null]) {
      final origin = await AtomicClient.adoptAccountServer(
        drive,
        activeDrive: () => drive,
        serverChosen: () async => false,
        activeServer: () async => hosted,
        hostedServer: (_) async => answer,
        connect: (_) async => fail('must not connect'),
        remember: (_) async => fail('must not remember'),
      );
      expect(origin, isNull);
    }
  });

  test(
      'a server that does not send the drive is not saved; the old one is '
      'opened again', () async {
    String? reopened;
    final origin = await AtomicClient.adoptAccountServer(
      drive,
      activeDrive: () => drive,
      serverChosen: () async => false,
      activeServer: () async => guessed,
      hostedServer: (_) async => hosted,
      connect: (o) async => throw StateError('$o did not send the drive'),
      reconnect: (o) async => reopened = o,
      remember: (_) async => fail('must not remember'),
    );
    expect(origin, isNull);
    expect(reopened, guessed);
  });

  test('a server the person picks while the account is asked stays', () async {
    var chosen = false;
    final origin = await AtomicClient.adoptAccountServer(
      drive,
      activeDrive: () => drive,
      serverChosen: () async => chosen,
      activeServer: () async => chosen ? 'https://my.server' : guessed,
      hostedServer: (_) async {
        chosen = true;
        return hosted;
      },
      connect: (_) async => fail('must not connect'),
      remember: (_) async => fail('must not remember'),
    );
    expect(origin, isNull);
  });

  test('the answer does not count for a drive opened in the meantime',
      () async {
    var open = drive;
    final origin = await AtomicClient.adoptAccountServer(
      drive,
      activeDrive: () => open,
      serverChosen: () async => false,
      activeServer: () async => guessed,
      hostedServer: (_) async {
        open = 'did:ad:other';
        return hosted;
      },
      connect: (_) async => fail('must not connect'),
      remember: (_) async => fail('must not remember'),
    );
    expect(origin, isNull);
  });

  test('a server the person picks during the connect stays', () async {
    for (final replaced in [true, false]) {
      var chosen = false, reopened = false;
      final origin = await AtomicClient.adoptAccountServer(
        drive,
        activeDrive: () => drive,
        serverChosen: () async => chosen,
        activeServer: () async => chosen ? 'https://my.server' : guessed,
        hostedServer: (_) async => hosted,
        connect: (_) async {
          chosen = true;
          if (replaced) throw StateError('Session replaced during open');
        },
        reconnect: (_) async => reopened = true,
        remember: (_) async => fail('must not remember'),
      );
      expect(origin, isNull);
      expect(reopened, isFalse);
    }
  });
}
