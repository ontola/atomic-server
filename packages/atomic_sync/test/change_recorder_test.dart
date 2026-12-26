import 'package:atomic_sync/atomic_sync.dart';
import 'package:atomic_sync/testing.dart';
import 'package:test/test.dart';

const _state = 'https://example.com/state';

void main() {
  late InMemoryBackend backend;
  late Store store;
  late ChangeRecorder recorder;

  setUp(() {
    backend = InMemoryBackend({
      'home': {Props.name: const StringValue('Home')},
      'wall': {
        Props.name: const StringValue('Wall'),
        Props.parent: const LinkValue('home'),
      },
      'door': {
        Props.name: const StringValue('Door'),
        Props.parent: const LinkValue('wall'),
      },
    });
    store = Store(backend: backend, drive: 'home');
    recorder = ChangeRecorder(store);
  });

  Future<void> edit(String subject, Map<String, Object?> props) async {
    final r = await store.getResource(subject, fresh: true);
    props.forEach((p, v) => v == null ? r.remove(p) : r.set(p, v));
    await r.save();
  }

  Future<Resource> add(String name, String parent) async {
    final r = store.newResource(parent: parent, props: {Props.name: name});
    await r.save();
    return r;
  }

  test('several edits of a resource go back in one signed edit', () async {
    final was = Map.of(backend.resources['wall']!);
    await recorder.run(() async {
      await edit('wall', {Props.name: 'A', Props.description: 'x'});
      await edit('wall', {Props.name: 'B', _state: 1});
    });
    expect(recorder.changes.single.title, 'Wall');
    expect(recorder.changes.single.properties, {
      Props.name,
      Props.description,
      _state,
    });
    final open = await store.getResource('wall');
    backend.calls.clear();
    final result = await recorder.undo();
    expect(result.left, isEmpty);
    expect(backend.resources['wall'], was);
    expect(
      backend.calls.where((c) => c.startsWith('saveChanges')),
      hasLength(1),
    );
    expect(open.name, 'Wall', reason: 'the instance an app shows follows');
    expect(recorder.changes, isEmpty);
  });

  test('a removed property comes back', () async {
    await recorder.run(() => edit('wall', {Props.name: null}));
    expect(backend.resources['wall'], isNot(contains(Props.name)));
    await recorder.undo();
    expect(backend.resources['wall']![Props.name], const StringValue('Wall'));
  });

  test('a list edit is recorded', () async {
    backend.resources['wall']![_state] = JsonValue.strings(['a']);
    final wall = await store.getResource('wall');
    await recorder.run(() => wall.editList(_state, push: ['b']));
    expect(wall.getStrings(_state), ['a', 'b']);
    await recorder.undo();
    expect(wall.getStrings(_state), ['a']);
  });

  test('a later edit by somebody else stays, the rest goes back', () async {
    await recorder.run(
      () => edit('wall', {Props.name: 'AI', Props.description: 'AI'}),
    );
    backend.resources['wall']![Props.name] = const StringValue('Mine');
    final result = await recorder.undo();
    expect(backend.resources['wall']![Props.name], const StringValue('Mine'));
    expect(backend.resources['wall'], isNot(contains(Props.description)));
    expect(result.left.single.properties, {Props.name});
  });

  test('undo goes back to an edit made between two of the tool', () async {
    await recorder.run(() => edit('wall', {Props.name: 'AI'}));
    await edit('wall', {Props.name: 'Mine'});
    await recorder.run(() => edit('wall', {Props.name: 'AI 2'}));
    await recorder.undo();
    expect(backend.resources['wall']![Props.name], const StringValue('Mine'));
  });

  test('what the person does meanwhile is not recorded', () async {
    final tool = recorder.run(() async {
      await Future<void>.delayed(const Duration(milliseconds: 5));
      await edit('wall', {Props.name: 'AI'});
    });
    await edit('door', {Props.name: 'Mine'});
    await tool;
    expect(recorder.changes.map((c) => c.subject), ['wall']);
    expect(ChangeRecorder.of(store), isNull);
  });

  test('added resources go, children first', () async {
    late Resource room, lamp;
    await recorder.run(() async {
      room = await add('Room', 'home');
      lamp = await add('Lamp', room.subject);
      await edit(lamp.subject, {Props.name: 'Big lamp'});
      await edit('door', {Props.parent: room.subject});
    });
    final result = await recorder.undo();
    expect(result.left, isEmpty);
    expect(backend.resources.keys, unorderedEquals(['home', 'wall', 'door']));
    expect(backend.resources['door']![Props.parent], const LinkValue('wall'));
  });

  test('undo of one added resource takes what was added under it', () async {
    late Resource room;
    await recorder.run(() async {
      room = await add('Room', 'home');
      await add('Lamp', room.subject);
      await add('Shed', 'home');
    });
    await recorder.undo(room.subject);
    expect(recorder.changes.single.title, 'Shed');
    expect(backend.resources, hasLength(4));
  });

  test('an added resource somebody works in stays', () async {
    late Resource room, shed;
    await recorder.run(() async {
      room = await add('Room', 'home');
      shed = await add('Shed', 'home');
    });
    await add('My chair', room.subject);
    await edit(shed.subject, {Props.description: 'Mine'});
    final result = await recorder.undo();
    expect(result.left.map((c) => c.title), unorderedEquals(['Room', 'Shed']));
    expect(backend.resources, contains(room.subject));
    expect(backend.resources, contains(shed.subject));
  });

  test('the app decides how an added resource is taken out', () async {
    recorder = ChangeRecorder(
      store,
      takeOut: (r) {
        r.set(_state, 'rejected');
        return r.save();
      },
    );
    late Resource room;
    await recorder.run(() async {
      room = await add('Room', 'home');
      await add('Lamp', room.subject);
    });
    expect((await recorder.undo()).left, isEmpty);
    expect(room.getString(_state), 'rejected');
    expect(recorder.changes, isEmpty, reason: 'undo itself is not recorded');
  });

  test('a destroyed resource is made again with its children', () async {
    backend.resources['wall']![_state] = const ArrayValue([
      LinkValue('door'),
      LinkValue('home'),
    ]);
    await recorder.run(() async {
      await edit('wall', {Props.name: 'AI'});
      await add('Hook', 'wall');
      await (await store.getResource('wall')).destroy();
    });
    expect(backend.resources.keys, ['home']);
    expect(recorder.changes.single.kind, ChangeKind.removed);
    final restored = (await recorder.undo()).restored;
    expect(restored.keys, ['wall', 'door']);
    final wall = backend.resources[restored['wall']]!;
    expect(wall[Props.name], const StringValue('Wall'));
    expect(
      wall[_state],
      ArrayValue([LinkValue(restored['door']!), const LinkValue('home')]),
    );
    expect(
      backend.resources[restored['door']]![Props.parent],
      LinkValue(restored['wall']!),
    );
    expect(backend.resources, hasLength(3));
  });

  test('what was added and destroyed again is nothing', () async {
    await recorder.run(() async => (await add('Room', 'home')).destroy());
    expect(recorder.changes, isEmpty);
  });

  test('a failed write keeps that change for another try', () async {
    await recorder.run(() async {
      await edit('wall', {Props.name: 'AI'});
      await edit('door', {Props.name: 'AI'});
    });
    backend.failNext = const StoreException(StoreErrorKind.storage, 'full');
    await expectLater(recorder.undo(), throwsA(isA<StoreException>()));
    expect(recorder.changes.map((c) => c.subject), ['wall']);
    expect(backend.resources['door']![Props.name], const StringValue('Door'));
    await recorder.undo();
    expect(backend.resources['wall']![Props.name], const StringValue('Wall'));
  });

  test('kept changes cannot be undone', () async {
    await recorder.run(() => edit('wall', {Props.name: 'AI'}));
    recorder.keep();
    await recorder.undo();
    expect(backend.resources['wall']![Props.name], const StringValue('AI'));
  });
}
