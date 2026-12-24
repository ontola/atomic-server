import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:atomic_agent_tools/folders.dart';
import 'package:atomic_agent_tools/src/folder_reader.dart';
import 'package:flutter_test/flutter_test.dart';

class _Access extends FolderAccess {
  GrantedFolder? next;
  final opened = <String>[], closed = <String>[];
  GrantedFolder Function(String path, Uint8List? bookmark)? onOpen;

  @override
  Future<GrantedFolder?> pick() async => next;
  @override
  Future<GrantedFolder> open(String path, Uint8List? bookmark) async {
    opened.add(path);
    return onOpen?.call(path, bookmark) ?? (path: path, bookmark: null);
  }

  @override
  Future<void> close(String path) async => closed.add(path);
}

void main() {
  late Directory temp;
  late Directory root;
  late _Access access;
  late LinkedFolders folders;

  File put(String path, Object content) {
    final f = File('${root.path}/$path')..parent.createSync(recursive: true);
    content is String
        ? f.writeAsStringSync(content)
        : f.writeAsBytesSync(content as List<int>);
    return f;
  }

  LinkedFolders store([FolderLimits limits = const FolderLimits()]) =>
      LinkedFolders(
          file: File('${temp.path}/app/folders.json'),
          access: access,
          limits: limits);

  Future<Map> run(String tool, Map<String, dynamic> input,
          {LinkedFolders? on, dynamic onRead}) async =>
      await folderTools(on ?? folders, onRead: onRead)
          .firstWhere((t) => t.name == tool)
          .execute(input) as Map;

  Matcher fails(String part) => throwsA(
      isA<StateError>().having((e) => e.message, 'message', contains(part)));

  setUp(() async {
    temp = Directory(Directory.systemTemp
        .createTempSync('agent_tools')
        .resolveSymbolicLinksSync());
    root = Directory('${temp.path}/house')..createSync();
    access = _Access()..next = (path: root.path, bookmark: null);
    folders = store();
  });
  tearDown(() => temp.deleteSync(recursive: true));

  test('lists, searches and reads', () async {
    put('notes.md', 'Hello\nThe Boiler is from 2019\n');
    put('plans/ground.txt', 'kitchen');
    put('plans/boiler.pdf', '%PDF-1.4 x');
    await folders.link();
    final list = await run('list_folder', {});
    expect(list['folder'], 'house');
    expect([for (final e in list['entries']) e['name']], ['plans', 'notes.md']);
    expect(list['entries'][1]['size'], 30);
    expect(DateTime.parse(list['entries'][1]['modified']).isUtc, isTrue);

    final found = await run('search_folder', {'query': 'boiler'});
    expect([for (final f in found['files']) f['path']],
        ['notes.md', 'plans/boiler.pdf']);
    expect(found['files'][0]['matches'], [
      {'line': 2, 'text': 'The Boiler is from 2019'}
    ]);

    final read = await run('read_folder_file', {'path': 'plans/ground.txt'});
    expect(read['text'], 'kitchen');
    expect(read['sha256'], hasLength(64));
    put('plans/ground.txt', 'bigger kitchen');
    final again = await run('read_folder_file', {'path': 'plans/ground.txt'});
    expect(again['sha256'], isNot(read['sha256']));
  });

  test('pictures and PDFs go to the host, their bytes not to the model',
      () async {
    put('a.jpg', [0xff, 0xd8, 0xff, 1, 2, 3]);
    put('b.pdf', '%PDF-1.7 ${'x' * 5000}');
    put('c.bin', [1, 0, 2, 0]);
    await folders.link();
    final seen = <FolderFile>[];
    Map<String, Object?> onRead(FolderFile f) {
      seen.add(f);
      return {'source': 'atomic:1'};
    }

    final jpg =
        await run('read_folder_file', {'path': 'a.jpg'}, onRead: onRead);
    expect(jpg['source'], 'atomic:1');
    expect(seen.single.kind, FolderFileKind.image);
    expect(seen.single.bytes, [0xff, 0xd8, 0xff, 1, 2, 3]);
    final pdf = await run('read_folder_file', {'path': 'b.pdf'});
    expect(pdf['mediaType'], 'application/pdf');
    expect(pdf['error'], contains('cannot show'));
    expect(jsonEncode(pdf).length, lessThan(800));
    await expectLater(
        run('read_folder_file', {'path': 'c.bin'}), fails('not text'));
  });

  test('a path cannot leave the folder', () async {
    File('${temp.path}/outside.txt').writeAsStringSync('outside');
    Directory('${temp.path}/house2').createSync();
    File('${temp.path}/house2/near.txt').writeAsStringSync('near');
    put('in.txt', 'in');
    Link('${root.path}/out.txt').createSync('${temp.path}/outside.txt');
    Link('${root.path}/near').createSync('${temp.path}/house2');
    Link('${root.path}/ok.txt').createSync('${root.path}/in.txt');
    Link('${root.path}/loop').createSync(root.path);
    await folders.link();
    for (final path in [
      '../outside.txt',
      'plans/../../outside.txt',
      '${temp.path}/outside.txt',
      '/etc/passwd',
      '~/x',
      'out.txt',
      'near/near.txt',
      'in.txt\u0000',
    ]) {
      await expectLater(
          run('read_folder_file', {'path': path}), throwsStateError,
          reason: path);
    }
    await expectLater(run('list_folder', {'path': '..'}), fails('leave'));
    await expectLater(run('list_folder', {'path': 'near'}), fails('outside'));
    await expectLater(
        run('search_folder', {'query': 'a', 'path': 'near'}), fails('outside'));
    expect((await run('read_folder_file', {'path': 'ok.txt'}))['text'], 'in');
    final list = await run('list_folder', {});
    expect([for (final e in list['entries']) e['name']], ['in.txt', 'ok.txt']);
    final found = await run('search_folder', {'query': 'near'});
    expect(found['files'], isEmpty);
  });

  test('Windows paths are checked too', () {
    expect(relativeParts(r'a\b/c', windows: true), ['a', 'b', 'c']);
    for (final p in [r'..\x', r'a\..\..\x', r'C:\x', r'\\srv\x', 'a:stream']) {
      expect(() => relativeParts(p, windows: true),
          throwsA(isA<FolderException>()),
          reason: p);
    }
  });

  test('hidden files, secrets and bulky folders are left out', () async {
    const secrets = [
      '.env',
      '.git/config',
      '.ssh/id_rsa',
      'prod.env',
      'server.PEM',
      'id_ed25519',
      'passwords.kdbx',
      'credentials.json',
      'Keychains/login.keychain-db',
      'node_modules/a/index.js',
    ];
    for (final s in secrets) {
      put(s, 'needle');
    }
    put('fine.txt', 'needle');
    Link('${root.path}/innocent.txt').createSync('${root.path}/.env');
    await folders.link();
    expect(
        [for (final e in (await run('list_folder', {}))['entries']) e['name']],
        ['fine.txt']);
    expect([
      for (final f
          in (await run('search_folder', {'query': 'needle'}))['files'])
        f['path']
    ], [
      'fine.txt'
    ]);
    for (final s in [...secrets, 'innocent.txt']) {
      await expectLater(
          run('read_folder_file', {'path': s}), fails('is not read'),
          reason: s);
    }
  });

  test('stays within its limits', () async {
    for (var i = 0; i < 9; i++) {
      put('f$i.txt', 'needle $i');
    }
    put('a/b/c/deep.txt', 'needle');
    put('long.txt', '${'é' * 24}😀${'z' * 30}');
    put('big.txt', 'x' * 3000);
    await folders.link();
    final small = store(const FolderLimits(
        entries: 4, hits: 3, textBytes: 2000, pageCharacters: 25));
    final list = await run('list_folder', {}, on: small);
    expect(list['entries'], hasLength(4));
    expect(list['total'], 12);
    final rest = await run('list_folder', {'offset': 8}, on: small);
    expect(rest['entries'], hasLength(4));
    expect(rest, isNot(contains('nextOffset')));
    final found = await run('search_folder', {'query': 'needle'}, on: small);
    expect(found['files'], hasLength(3));
    expect(found['incomplete'], contains('first 3'));
    await expectLater(run('read_folder_file', {'path': 'big.txt'}, on: small),
        fails('too large'));
    var text = '';
    int? offset = 0;
    while (offset != null) {
      final part = await run(
          'read_folder_file', {'path': 'long.txt', 'offset': offset},
          on: small);
      expect((part['text'] as String).runes.any((r) => r >> 11 == 27), isFalse);
      text += part['text'] as String;
      offset = part['nextOffset'] as int?;
    }
    expect(text, '${'é' * 24}😀${'z' * 30}');
    expect(
        (await run('search_folder', {'query': 'needle'},
            on: store(const FolderLimits(files: 5))))['incomplete'],
        contains('5 files'));
    expect(
        (await run('search_folder', {'query': 'deep'},
            on: store(const FolderLimits(depth: 1))))['incomplete'],
        contains('deeper'));
    expect(
        (await run('search_folder', {'query': 'needle'},
            on: store(const FolderLimits(time: Duration.zero))))['incomplete'],
        contains('seconds'));
  });

  test('work that does not end is stopped, and a pipe is not opened', () async {
    await expectLater(
        runFolderJob(() {
          sleep(const Duration(seconds: 2));
          return 1;
        }, const Duration(milliseconds: 100)),
        throwsA(isA<FolderException>()
            .having((e) => e.message, 'message', contains('stopped'))));
    Process.runSync('mkfifo', ['${root.path}/pipe.txt']);
    await folders.link();
    await expectLater(
        run('read_folder_file', {'path': 'pipe.txt'}), fails('not a file'));
    expect((await run('search_folder', {'query': 'pipe'}))['files'], isEmpty);
  }, testOn: 'mac-os || linux');

  test('files that are only in iCloud are named, not read', () async {
    put('.plan.pdf.icloud', 'placeholder');
    await folders.link();
    expect((await run('list_folder', {}))['entries'], [
      {'name': 'plan.pdf', 'type': 'file', 'inCloudOnly': true}
    ]);
    await expectLater(
        run('read_folder_file', {'path': 'plan.pdf'}), fails('in the cloud'));
  });

  test('reads the file flags of macOS', () {
    final f = put('x.txt', 'x');
    expect(macFileFlags(f.path), 0);
    expect(Process.runSync('chflags', ['hidden', f.path]).exitCode, 0);
    expect(macFileFlags(f.path), 0x8000);
    expect(isInCloudOnly(f.path), isFalse);
  }, testOn: 'mac-os');

  test('links are kept, and unlink ends them', () async {
    put('a.txt', 'a');
    access.next = (path: '${root.path}/', bookmark: Uint8List.fromList([1, 2]));
    final folder = (await folders.link())!;
    expect((await folders.link())!.id, folder.id);
    expect(folders.folders, hasLength(1));

    final later = store();
    await later.load();
    expect(later.folders.single.name, 'house');
    expect(later.folders.single.bookmark, [1, 2]);
    // Moved meanwhile: the new place and bookmark are kept.
    final moved = root.renameSync('${temp.path}/home');
    access.onOpen =
        (path, b) => (path: moved.path, bookmark: Uint8List.fromList([3]));
    await run('read_folder_file', {'path': 'a.txt'}, on: later);
    await run('read_folder_file', {'path': 'a.txt'}, on: later);
    expect(access.opened, hasLength(1));
    final third = store();
    await third.load();
    expect(third.folders.single.path, moved.path);
    expect(third.folders.single.bookmark, [3]);

    final reading = later.read(folder.id, 'a.txt');
    final gone = expectLater(reading, throwsA(isA<FolderException>()));
    await later.unlink(folder.id);
    await gone;
    expect(access.closed, [moved.path]);
    await expectLater(
        run('list_folder', {}, on: later), fails('No folder is linked'));
    final fourth = store();
    await fourth.load();
    expect(fourth.folders, isEmpty);
    expect(File('${moved.path}/a.txt').existsSync(), isTrue);
  });

  test('several folders are told apart; a lost one says so', () async {
    await folders.link();
    final second = Directory('${temp.path}/x/house')
      ..createSync(recursive: true);
    access.next = (path: second.path, bookmark: null);
    await folders.link();
    expect((await run('list_folder', {}))['folders'], ['house', 'house (2)']);
    await expectLater(
        run('search_folder', {'query': 'a'}), fails('Say which folder'));
    second.deleteSync();
    await expectLater(run('list_folder', {'folder': 'house (2)'}),
        fails('not there any more'));
    await expectLater(
        run('list_folder', {'folder': 'other'}), fails('No linked folder'));
  });

  test('a whole home folder is refused', () async {
    for (final p in ['/', '/Users/me', '/home/me/', r'C:\', r'C:\Users\me']) {
      await expectLater(folders.add((path: p, bookmark: null)),
          throwsA(isA<FolderException>()),
          reason: p);
    }
    expect((await folders.add((path: '/Volumes/usb', bookmark: null))).name,
        'usb');
  });

  test('an unreadable list is kept aside', () async {
    folders.file
      ..parent.createSync()
      ..writeAsStringSync('{oops');
    await folders.link();
    expect(folders.folders, hasLength(1));
    expect(File('${folders.file.path}.unreadable').readAsStringSync(), '{oops');
  });
}
