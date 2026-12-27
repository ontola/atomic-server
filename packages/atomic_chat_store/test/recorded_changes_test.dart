import 'package:atomic_chat/atomic_chat.dart';
import 'package:atomic_chat_store/atomic_chat_store.dart';
import 'package:atomic_sync/atomic_sync.dart';
import 'package:atomic_sync/testing.dart';
import 'package:atomic_sync_ui/atomic_sync_ui.dart' show tFor;
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('what a tool wrote is in review and can be undone', () async {
    final backend = InMemoryBackend({
      'home': {Props.name: const StringValue('Home')},
      'wall': {Props.name: const StringValue('Wall')},
    });
    final store = Store(backend: backend, drive: 'home');
    final changes = RecordedChanges(ChangeRecorder(store));
    final tool = changes.tools([
      AiTool(
        name: 'build',
        description: '',
        parameters: const {},
        execute: (input) async {
          await store.newResource(props: {Props.name: 'Room'}).save();
          final wall = await store.getResource('wall');
          wall
            ..set(Props.name, input['name'] as String)
            ..set(Props.description, 'Thick');
          await wall.save();
          return 'done';
        },
      )
    ]).single;
    expect(await tool.execute({'name': 'AI'}), 'done');
    expect(
        [for (final c in await changes.pendingChanges()) (c.title, c.summary)],
        [('Room', 'Added'), ('Wall', 'Changed name, description')]);
    expect([
      for (final c in await changes.pendingChanges()) c.summaryIn(tFor('nl'))
    ], [
      'Toegevoegd',
      'Gewijzigd: name, description'
    ]);

    backend.resources['wall']![Props.name] = const StringValue('Mine');
    expect(await changes.revertChanges(), isEmpty);
    expect(changes.leftAlone.single.summary, 'Changed name');
    expect(backend.resources, {
      'home': {Props.name: const StringValue('Home')},
      'wall': {Props.name: const StringValue('Mine')},
    });

    await tool.execute({'name': 'AI'});
    expect(await changes.acceptChanges('wall'), hasLength(1));
    expect(await changes.revertChanges(), isEmpty);
    expect(changes.leftAlone, isEmpty);
    expect(backend.resources['wall']![Props.name], const StringValue('AI'));
  });
}
