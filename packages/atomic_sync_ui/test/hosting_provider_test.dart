import 'dart:async';

import 'package:atomic_sync_ui/atomic_sync_ui.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

const _node = 'https://node1.provider.example';
const _own = 'https://own.example';

class _Servers extends AtomicServerBackend {
  _Servers({required this.known, this.active = _own});
  List<String> known;
  String? active;
  String? provider = 'https://provider.example';
  DriveHosting hosting = const DriveHosting.unknown();
  List<String> holding = const [];
  Map<String, ServerInfo> infos = {};
  @override
  final ValueNotifier<int> changes = ValueNotifier(0);

  /// The drive's own server, where it is not simply the connected one.
  String? Function()? own;
  Set<String> others = {};
  final switches = <String>[];
  final asked = <String>[];
  final removed = <String>[];

  /// Ends the switch; an error text makes it fail.
  Completer<String?>? pending;

  /// Holds back the account's answer.
  Completer<void>? slow;

  @override
  Future<List<String>> knownServers() async => [...known];
  @override
  Future<String?> activeServer() async => active;
  @override
  Future<ServerInfo> serverInfo(String url) async {
    asked.add(url);
    return infos[url] ?? ServerInfo.unknown;
  }

  @override
  Future<DriveUsage?> driveUsage(String url) async => null;
  @override
  Future<void> switchTo(String url) async => active = url;
  @override
  Future<void> add(String url) async {}
  @override
  Future<void> remove(String url) async {
    removed.add(url);
    known.remove(url);
  }

  @override
  Future<int> pushWorkspace(String url) async => 0;
  @override
  Future<List<String>> discoverServers() async => holding;
  @override
  Future<String?> hostingProvider() async => provider;
  @override
  Future<DriveHosting> driveHosting() async {
    await slow?.future;
    return hosting;
  }

  @override
  Future<String?> driveServer() async => own == null ? active : own!();
  @override
  Future<bool> hasOtherDrives(String url) async => others.contains(url);
  @override
  Future<void> moveDriveTo(String url) async {
    switches.add(url);
    final failure = await pending?.future;
    if (failure != null) throw failure;
    active = url;
  }
}

class _Backend extends AtomicSettingsBackend {
  _Backend(this.servers, this.peers);
  @override
  final AtomicServerBackend? servers;
  final List<Map<String, String>> peers;
  String? drive = 'did:ad:a';
  String name = '';

  @override
  Future<AtomicIdentity?> getActiveAgent() async => null;
  @override
  Future<String> exportSecret() async => '';
  @override
  Future<List<String>> listDrives() async => [];
  @override
  String? getActiveDrive() => drive;
  @override
  Future<String> getDriveName(String drive) async => name;
  @override
  Future<void> createDrive(String name) async {}
  @override
  Future<void> switchDrive(String drive) async {}
  @override
  Future<String?> getPeerId() async => null;
  @override
  Future<String> getDeviceName() async => '';
  @override
  Future<void> setDeviceName(String name) async {}
  @override
  Future<List<Map<String, String>>> getKnownPeers() async => peers;
  @override
  Future<Set<String>> livePeerIds() async => {};
  @override
  Future<void> removeKnownPeer(String nodeId) async {}
  @override
  Future<void> pair(BuildContext context) async {}
}

Future<_Backend> _pump(WidgetTester tester, _Servers servers,
    {List<Map<String, String>> peers = const [],
    Future<void> Function(Uri)? open,
    _Backend? backend}) async {
  final b = backend ?? _Backend(servers, peers);
  await tester.pumpWidget(MaterialApp(
    home: Scaffold(
      body: SingleChildScrollView(
        child: ServerSettingsSection(backend: b, openHostingProvider: open),
      ),
    ),
  ));
  await tester.pump(const Duration(milliseconds: 50));
  await tester.pump(const Duration(milliseconds: 50));
  return b;
}

final _switchButton = find.text('Switch to provider.example');

void main() {
  test('only https on the provider\'s own host is the provider\'s', () {
    const provider = 'https://provider.example';
    for (final own in [provider, _node, 'https://a.b.provider.example/']) {
      expect(belongsToProvider(own, provider), isTrue, reason: own);
    }
    for (final other in [
      'http://node1.provider.example',
      'https://notprovider.example',
      'https://provider.example.evil.test',
      'https://provider.example@evil.test',
      '',
    ]) {
      expect(belongsToProvider(other, provider), isFalse, reason: other);
    }
  });

  testWidgets('hosted, not in use: one card on top with one clear button',
      (tester) async {
    final servers = _Servers(known: [_own, _node, 'https://x.provider.example'])
      ..hosting = const DriveHosting.hosted(_node);
    await _pump(tester, servers);

    expect(find.text('provider.example'), findsOneWidget);
    expect(find.text('node1.provider.example'), findsOneWidget);
    expect(find.text('x.provider.example'), findsNothing);
    expect(find.text('Recommended'), findsOneWidget);
    expect(find.textContaining('The copy on own.example stays there'),
        findsOneWidget);
    expect(tester.getTopLeft(find.text('provider.example')).dy,
        lessThan(tester.getTopLeft(find.text('own.example')).dy));
    expect(find.widgetWithText(FilledButton, 'Switch to provider.example'),
        findsOneWidget);
    expect(find.text('Self-hosted'), findsOneWidget);

    await tester.tap(_switchButton);
    await tester.pumpAndSettle();
    expect(servers.switches, [_node]);
    expect(find.text('In use'), findsOneWidget);
    expect(_switchButton, findsNothing);
    expect(find.text('Switch to this'), findsOneWidget);
  });

  testWidgets('hosted on an address this device does not know yet',
      (tester) async {
    final servers = _Servers(known: [], active: null)
      ..hosting = const DriveHosting.hosted(_node);
    await _pump(tester, servers);
    expect(find.text('This drive will sync with provider.example.'),
        findsOneWidget);
    await tester.tap(_switchButton);
    await tester.pumpAndSettle();
    expect(servers.switches, [_node]);
  });

  testWidgets('a switch shows that it is busy, and says when it failed',
      (tester) async {
    final servers = _Servers(known: [_own])
      ..hosting = const DriveHosting.hosted(_node)
      ..pending = Completer();
    await _pump(tester, servers);
    await tester.tap(_switchButton);
    await tester.pump();

    expect(find.textContaining('Keep the app open'), findsOneWidget);
    expect(find.byType(LinearProgressIndicator), findsOneWidget);
    await tester.tap(_switchButton);
    expect(servers.switches, hasLength(1));

    servers.pending!.complete('No route to host');
    await tester.pumpAndSettle();
    expect(
        find.text('Switching to provider.example did not work. own.example '
            'stays in use. No route to host'),
        findsOneWidget);
    expect(_switchButton, findsOneWidget);
    expect(find.text('In use'), findsOneWidget);
  });

  testWidgets('a self-hosted server gets the drive too', (tester) async {
    const other = 'https://other.example';
    final servers = _Servers(known: [_own, other])..pending = Completer();
    await _pump(tester, servers);
    await tester.tap(find.text('Switch to this'));
    await tester.pump();
    expect(servers.switches, [other]);
    expect(find.text('Moving this drive to other.example. Keep the app open.'),
        findsOneWidget);

    servers.pending!.complete(null);
    await tester.pumpAndSettle();
    expect(servers.active, other);
    expect(find.textContaining('Keep the app open'), findsNothing);
  });

  testWidgets('in use: named after the provider, once', (tester) async {
    final servers = _Servers(known: [_own, _node], active: _node)
      ..hosting = const DriveHosting.hosted(_node);
    await _pump(tester, servers);
    expect(find.text('provider.example'), findsOneWidget);
    expect(find.text('node1.provider.example'), findsOneWidget);
    expect(find.text('In use'), findsOneWidget);
    expect(find.text('Recommended'), findsNothing);
    expect(_switchButton, findsNothing);
  });

  testWidgets('not hosted: said up front, and the button only opens it',
      (tester) async {
    final servers = _Servers(known: [_own, _node])
      ..hosting = const DriveHosting.notHosted();
    final opened = <Uri>[];
    await _pump(tester, servers, open: (uri) async {
      opened.add(uri);
      servers.hosting = const DriveHosting.hosted(_node);
    });
    expect(
        find.text(
            'This drive is not on provider.example yet. That needs Cloud Server.'),
        findsOneWidget);
    expect(_switchButton, findsNothing);
    expect(find.text('Recommended'), findsNothing);

    await tester.tap(find.text('Set up on provider.example'));
    await tester.pumpAndSettle();
    expect(opened, [Uri.parse('https://provider.example')]);
    // Asked again on the way back.
    expect(_switchButton, findsOneWidget);
  });

  testWidgets('not hosted, and the app may not link there: no button',
      (tester) async {
    await _pump(tester,
        _Servers(known: [_own])..hosting = const DriveHosting.notHosted());
    expect(find.textContaining('needs Cloud Server'), findsOneWidget);
    expect(find.textContaining('Set up on'), findsNothing);
  });

  testWidgets('not in this account, but proven to be there: may switch',
      (tester) async {
    await _pump(
        tester,
        _Servers(known: [_own, _node])
          ..hosting = const DriveHosting.notHosted()
          ..holding = [_node]);
    expect(find.textContaining('needs Cloud Server'), findsNothing);
    expect(_switchButton, findsOneWidget);
  });

  testWidgets('a server that is only found is shown as not in use',
      (tester) async {
    const found = 'https://found.example';
    final servers = _Servers(known: [_own])..holding = [found, _own];
    await _pump(tester, servers);
    const note = 'Named in the public record of this drive, not in use';
    expect(find.text('found.example'), findsOneWidget);
    expect(find.text('own.example'), findsOneWidget);
    expect(find.text(note), findsOneWidget);
    // Nothing to remove, and it was asked nothing about itself.
    expect(find.text('Remove'), findsOneWidget);
    expect(servers.asked, isNot(contains(found)));

    // Choosing it is the person's own choice: no second question.
    servers.known.add(found);
    await tester.tap(find.text('Switch to this'));
    await tester.pumpAndSettle();
    expect(servers.switches, [found]);
    expect(find.text(note), findsNothing);
    expect(find.text('Remove'), findsNWidgets(2));
  });

  testWidgets('a slow account holds neither the list nor its card back',
      (tester) async {
    final servers = _Servers(known: [_own, _node])
      ..hosting = const DriveHosting.notHosted()
      ..slow = Completer();
    await _pump(tester, servers);
    expect(find.text('own.example'), findsOneWidget);
    expect(find.text('provider.example'), findsOneWidget);
    expect(_switchButton, findsNothing);
    expect(find.textContaining('is not on provider.example yet'), findsNothing);

    servers.slow!.complete();
    await tester.pump();
    await tester.pump();
    expect(
        find.textContaining('is not on provider.example yet'), findsOneWidget);
  });

  testWidgets('unknown: the switch only when a server of it is known',
      (tester) async {
    await _pump(tester, _Servers(known: [_own, _node]));
    expect(_switchButton, findsOneWidget);

    await tester.pumpWidget(const SizedBox());
    await _pump(tester, _Servers(known: [_own]));
    expect(find.text('provider.example'), findsNothing);
    expect(find.text('own.example'), findsOneWidget);
  });

  testWidgets('removing it forgets every address of it', (tester) async {
    final servers =
        _Servers(known: [_own, _node, 'https://x.provider.example']);
    await _pump(tester, servers);
    await tester.tap(find.text('Remove').first);
    await tester.pumpAndSettle();
    expect(servers.removed, [_node, 'https://x.provider.example']);
    expect(find.text('provider.example'), findsNothing);
  });

  testWidgets('a server that claims to be the provider\'s is self-hosted',
      (tester) async {
    const spoof = 'https://provider.example.evil.test';
    await _pump(
        tester,
        _Servers(known: [_own, spoof])
          ..infos = {
            spoof: const ServerInfo(
                version: '1',
                managed: true,
                portalUrl: 'https://provider.example'),
          });
    expect(find.text('provider.example'), findsNothing);
    expect(find.text('provider.example.evil.test'), findsOneWidget);
    expect(find.text('Self-hosted'), findsNWidgets(2));
    expect(_switchButton, findsNothing);
  });

  group('a paired node of the provider', () {
    final peers = [
      {
        'node_id': 'aa' * 32,
        'name': 'provider.example (node1.old-name.example)',
        'last_synced': '',
      },
    ];

    testWidgets('is that card, also by an old address', (tester) async {
      await _pump(tester, _Servers(known: [_own, _node]), peers: peers);
      expect(find.textContaining('old-name'), findsNothing);
      expect(find.text('Paired'), findsOneWidget);
      expect(find.byIcon(Icons.phone_android), findsNothing);
    });

    testWidgets('is not, when the node says it has another id', (tester) async {
      await _pump(
          tester,
          _Servers(known: [_own, _node])
            ..infos = {
              _node: ServerInfo(version: '1', nodeId: 'bb' * 32),
            },
          peers: peers);
      expect(find.textContaining('old-name'), findsOneWidget);
    });
  });

  testWidgets('linking an account or another drive asks again', (tester) async {
    final servers = _Servers(known: [_own]);
    final backend = await _pump(tester, servers);
    expect(_switchButton, findsNothing);

    servers.hosting = const DriveHosting.hosted(_node);
    servers.changes.value++;
    await tester.pumpAndSettle();
    expect(_switchButton, findsOneWidget);

    servers.hosting = const DriveHosting.notHosted();
    backend.drive = 'did:ad:b';
    await _pump(tester, servers, backend: backend);
    await tester.pumpAndSettle();
    expect(_switchButton, findsNothing);
    expect(find.textContaining('needs Cloud Server'), findsOneWidget);
  });

  group('the server of the open drive', () {
    testWidgets('is the one in use, also when connected to another',
        (tester) async {
      final servers = _Servers(known: [_node, _own], active: _node)
        ..own = (() => _own);
      await _pump(tester, servers,
          backend: _Backend(servers, [])..name = 'Ontola');

      expect(find.text('Server for Ontola'), findsOneWidget);
      expect(find.textContaining('Changes to this drive go to the server in use'),
          findsOneWidget);
      expect(find.text('In use'), findsOneWidget);
      final row = tester.getCenter(find.text('own.example')).dy;
      expect(tester.getCenter(find.text('In use')).dy, closeTo(row, 8));
      expect(find.text('Not connected'), findsOneWidget);
      expect(_switchButton, findsOneWidget);

      servers.own = null;
      await tester.ensureVisible(find.text('Connect'));
      await tester.tap(find.text('Connect'));
      await tester.pumpAndSettle();
      expect(servers.active, _own);
      expect(find.text('Not connected'), findsNothing);
      expect(find.text('In use'), findsOneWidget);
    });

    testWidgets('the connection that follows a switch shows by itself',
        (tester) async {
      final servers = _Servers(known: [_node, _own], active: _node)
        ..own = (() => _own);
      await _pump(tester, servers);
      expect(find.text('Not connected'), findsOneWidget);
      servers.active = _own;
      servers.changes.value++;
      await tester.pumpAndSettle();
      expect(find.text('Not connected'), findsNothing);
    });

    testWidgets('none yet: said, no server in use, and the switch is offered',
        (tester) async {
      final servers = _Servers(known: [_own])
        ..hosting = const DriveHosting.hosted(_node)
        ..own = (() => null);
      await _pump(tester, servers);

      expect(find.text('Server for this drive'), findsOneWidget);
      expect(find.textContaining('This drive has no server yet'),
          findsOneWidget);
      expect(find.text('In use'), findsNothing);
      expect(find.text('Not connected'), findsNothing);
      expect(find.textContaining('The copy on'), findsNothing);
      expect(_switchButton, findsOneWidget);
      // Connected to it, so this drive can be put there.
      expect(find.text('Sync drive here'), findsOneWidget);
    });

    testWidgets('is listed when this device had not saved it', (tester) async {
      await _pump(tester,
          _Servers(known: [], active: null)..own = (() => _own));
      expect(find.text('own.example'), findsOneWidget);
      expect(find.text('Not connected'), findsOneWidget);
    });

    testWidgets('the switch says what it does to the other drives there',
        (tester) async {
      final servers = _Servers(known: [_own])
        ..hosting = const DriveHosting.hosted(_node);
      await _pump(tester, servers);
      expect(find.textContaining('other drives'), findsNothing);
      servers.others = {_own};
      servers.changes.value++;
      await tester.pumpAndSettle();
      expect(
          find.textContaining('Your other drives on own.example sync again '
              'when you open them.'),
          findsOneWidget);
    });
  });

  testWidgets('devices are a group of their own, below the server',
      (tester) async {
    await _pump(tester, _Servers(known: [_own]), peers: [
      {'node_id': 'cc' * 32, 'name': 'Phone', 'last_synced': ''},
    ]);
    final order = [
      'Server for this drive',
      'own.example',
      'Connect by address',
      'Your devices',
      'Paired with this device, for all your drives.',
      'Phone',
      'Pair with QR code',
    ].map((text) => tester.getTopLeft(find.text(text)).dy).toList();
    expect(order, [...order]..sort());
    expect(find.textContaining('No other devices yet'), findsNothing);
  });

  testWidgets('without servers only the devices are shown', (tester) async {
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: SingleChildScrollView(
            child: ServerSettingsSection(backend: _Backend(null, []))),
      ),
    ));
    await tester.pumpAndSettle();
    expect(find.text('Your devices'), findsOneWidget);
    expect(find.text('No other devices yet. Pair one below.'), findsOneWidget);
    expect(find.textContaining('Server for'), findsNothing);
    expect(find.text('Connect by address'), findsNothing);
  });

  testWidgets('without a provider nothing changes', (tester) async {
    await _pump(tester, _Servers(known: [_own, _node])..provider = null);
    expect(find.text('node1.provider.example'), findsOneWidget);
    expect(find.text(_node), findsOneWidget);
    expect(find.text('Self-hosted'), findsNothing);
    expect(find.text('Recommended'), findsNothing);
    expect(find.text('Switch to this'), findsOneWidget);
  });
}
