import 'package:atomic_app/atomic/atomic_client.dart' show PeerSyncResult;
import 'package:atomic_app/screens/pair_screen.dart';
import 'package:atomic_app/theme.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

const _node =
    '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0';

class _Backend extends PairBackend {
  _Backend({this.drive = 'Family'});

  final String? drive;
  final List<String> dialed = [];
  final List<String> remembered = [];

  @override
  Future<String> startPeer() async => 'a' * 64;

  @override
  Future<PeerSyncResult> sync(String nodeId) async {
    dialed.add(nodeId);
    return const PeerSyncResult(imported: 2, pushed: 0, inSync: false);
  }

  @override
  Future<void> remember(String nodeId, String name) async {
    remembered.add(nodeId);
  }

  @override
  Future<String> deviceName() async => 'Test phone';

  @override
  Future<String?> activeDriveName() async => drive;
}

Future<void> _open(WidgetTester tester, Widget screen) async {
  await tester.pumpWidget(MaterialApp(
    theme: ThemeData(extensions: const [AppColors.light]),
    home: screen,
  ));
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('a node ID from a link is not dialed before the press',
      (tester) async {
    final backend = _Backend();
    await _open(tester, PairScreen(initialNodeId: _node, backend: backend));

    expect(backend.dialed, isEmpty);
    expect(backend.remembered, isEmpty);
    // Who, by the start of its node ID, and what it reaches.
    expect(find.text('Pair with ${_node.substring(0, 12)}…?'), findsOneWidget);
    expect(find.text('It can read and change Family.'), findsOneWidget);

    await tester.tap(find.text('Pair'));
    await tester.pumpAndSettle();

    expect(backend.dialed, [_node]);
    expect(backend.remembered, [_node]);
    expect(find.byKey(const ValueKey('pair-result-counts')), findsOneWidget);
  });

  testWidgets('cancelling the confirm step dials nothing', (tester) async {
    final backend = _Backend();
    await _open(tester, PairScreen(initialNodeId: _node, backend: backend));

    await tester.tap(find.text('Cancel'));
    await tester.pumpAndSettle();

    expect(backend.dialed, isEmpty);
  });

  testWidgets('without a drive the confirm step says what pairing brings',
      (tester) async {
    final backend = _Backend(drive: null);
    await _open(tester, PairScreen(initialNodeId: _node, backend: backend));

    expect(backend.dialed, isEmpty);
    expect(
        find.text('It can add its workspace to this device.'), findsOneWidget);
  });

  testWidgets('a node ID entered in the app and sent with a press is dialed',
      (tester) async {
    final backend = _Backend();
    await _open(
      tester,
      PairScreen(initialNodeId: _node, nodeIdEntered: true, backend: backend),
    );

    expect(backend.dialed, [_node]);
  });
}
