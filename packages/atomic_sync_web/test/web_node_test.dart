@TestOn('browser')
library;

import 'dart:convert';
import 'dart:typed_data';

import 'package:atomic_sync/atomic_sync.dart';
import 'package:atomic_sync_flutter/atomic_sync_flutter.dart';
import 'package:atomic_sync_web/atomic_sync_web.dart';
import 'package:flutter_test/flutter_test.dart';

/// Stands in for `atomic_web.js`: a server with one drive and one item in it.
/// `browser/flutter-web/tests` has the real one, against a real server.
const _script = r'''
export function openAtomicWeb(emit) {
  const name = 'https://atomicdata.dev/properties/name';
  const items = { 'atomic:item': { [name]: ['string', 'Item'] } };
  let connected = false;
  const fail = (kind, message) => { throw { kind, message }; };
  const connection = on => { connected = on; emit('connection', ''); };
  const methods = {
    restore: () => null,
    signIn: secret => secret === 'good' ? 'atomic:me' : fail('invalid', 'Bad key'),
    signOut: () => connection(false),
    homeDrive: () => 'atomic:home',
    connect: () => connection(true),
    close: () => connection(false),
    follow: () => null,
    getResource: subject => items[subject]
      ? { subject, props: items[subject] }
      : fail('notFound', 'No ' + subject),
    saveChanges: (subject, set) => {
      if (!connected) fail('network', 'Not connected to a server.');
      Object.assign(items[subject], set);
      emit('changed', subject);
    },
    destroyResource: subject => {
      if (!connected) fail('network', 'Not connected to a server.');
      delete items[subject];
      emit('destroyed', subject);
    },
  };
  const answer = async run => {
    try {
      return JSON.stringify({ ok: (await run()) ?? null });
    } catch (e) {
      return JSON.stringify({ error: { kind: e.kind ?? 'other', message: e.message } });
    }
  };
  const files = {};
  return {
    call: (method, args) => answer(() => methods[method](...JSON.parse(args))),
    uploadFile: (parent, filename, mimetype, bytes) => answer(() => {
      files[filename] = bytes;
      return filename;
    }),
    readFile: async file => files[file] ?? JSON.stringify({ ok: null }),
    isConnected: () => connected,
  };
}
''';

Matcher _fails(StoreErrorKind kind) =>
    throwsA(isA<StoreException>().having((e) => e.kind, 'kind', kind));

void main() {
  late WebNode node;

  setUp(() async {
    node = await AtomicWeb.open(
        script: Uri.dataFromString(_script,
                mimeType: 'text/javascript', encoding: utf8)
            .toString());
  });

  test('signs in, and a wrong key is refused', () async {
    expect(node.identity.subject, isNull);
    await expectLater(
        node.identity.signIn('bad'), _fails(StoreErrorKind.invalid));
    expect(node.identity.subject, isNull);

    final done = await node.identity.signIn('good');
    expect(done.agentSubject, 'atomic:me');
    expect(node.store.drive, 'atomic:home');
    final backend = node.store.backend as PrivateDriveBackend;
    expect(await backend.privateDriveSubject(), 'atomic:home');

    // Not kept, so not signed out either: the key would be gone.
    await expectLater(node.identity.signOut(keepOnDevice: true),
        _fails(StoreErrorKind.invalid));
    expect(node.identity.subject, 'atomic:me');
    final panel = AtomicNodeSettings(node);
    expect(panel.signOut, isNotNull);
    expect(panel.signOutAndKeep, isNull);
    expect(panel.switchAccount, isNull);

    await node.identity.signOut();
    expect(node.identity.subject, isNull);
    expect(node.store.drive, isNull);
  });

  test('tells when the connection opens and closes', () async {
    final seen = <bool>[];
    final listening = node.sync.watchStatus().listen((s) {
      seen.add(s.connected);
    });
    await node.sync.connect('https://example.com/some/page');
    expect(node.sync.status.origin, 'https://example.com');
    await pumpEventQueue();
    await node.sync.disconnect();
    await pumpEventQueue();
    await node.sync.connect('https://example.com');
    await pumpEventQueue();
    await listening.cancel();
    expect(seen, [false, true, false, true]);
  });

  test('reads, writes and deletes through the bridge', () async {
    await node.sync.connect('https://example.com');
    final item = await node.store.getResource('atomic:item');
    expect(item.getString(Props.name), 'Item');

    item.set(Props.name, 'Changed');
    await item.save();
    final now = await node.store.getResource('atomic:item', fresh: true);
    expect(now.getString(Props.name), 'Changed');

    await node.store.backend.destroyResource('atomic:item');
    await expectLater(node.store.getResource('atomic:item', fresh: true),
        _fails(StoreErrorKind.notFound));
  });

  test('a write or a delete without a connection fails', () async {
    await expectLater(
        node.store.backend.saveChanges(
            'atomic:item', {Props.name: const StringValue('Lost')}, const []),
        _fails(StoreErrorKind.network));
    await expectLater(node.store.backend.destroyResource('atomic:item'),
        _fails(StoreErrorKind.network));
    final item = await node.store.getResource('atomic:item', fresh: true);
    expect(item.getString(Props.name), 'Item');
  });

  test('bytes go to JavaScript and back', () async {
    final files = node.store.backend as FilesBackend;
    final bytes = Uint8List.fromList([0, 1, 254, 255]);
    final file =
        await files.uploadFile('atomic:home', 'a.bin', 'app/bin', bytes);
    expect(await files.readFile(file), bytes);
    expect(await files.readFile('atomic:none'), isNull);
  });
}
