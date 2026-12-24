import 'package:atomic_agent_tools/folders.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  final messenger =
      TestWidgetsFlutterBinding.ensureInitialized().defaultBinaryMessenger;
  const channel = MethodChannel('place.atomic/agent_tools/folders');
  const access = MacFolderAccess();
  tearDown(() => messenger.setMockMethodCallHandler(channel, null));

  test('picks, opens and closes through the plugin', () async {
    final calls = <MethodCall>[];
    messenger.setMockMethodCallHandler(channel, (call) async {
      calls.add(call);
      return switch (call.method) {
        'pick' => {
            'path': '/a',
            'bookmark': Uint8List.fromList([1])
          },
        'open' => {'path': '/b'},
        _ => null,
      };
    });
    final picked = (await access.pick())!;
    expect(picked.bookmark, [1]);
    final open = await access.open(picked.path, picked.bookmark);
    expect((open.path, open.bookmark), ('/b', null));
    await access.close(open.path);
    expect([for (final c in calls) c.method], ['pick', 'open', 'close']);
    expect(calls[1].arguments, [1]);
  });

  test('cancelling gives null; a refusal says why', () async {
    messenger.setMockMethodCallHandler(channel, (_) async => null);
    expect(await access.pick(), isNull);
    messenger.setMockMethodCallHandler(channel,
        (_) => throw PlatformException(code: 'folder', message: 'Gone'));
    await expectLater(
        access.open('/a', Uint8List(1)), throwsA(isA<FolderException>()));
  });
}
