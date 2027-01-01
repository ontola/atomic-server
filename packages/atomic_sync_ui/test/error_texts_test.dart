import 'dart:io';

import 'package:atomic_sync_ui/atomic_sync_ui.dart';
import 'package:flutter_test/flutter_test.dart';

/// The Dart sources of the packages and the app and the Rust ones that open an
/// invite, with adjacent string literals joined, so that a sentence split over
/// lines is found.
String _sources() {
  final root = Directory.current.parent.parent.path;
  final dirs = [
    for (final d in Directory('$root/packages').listSync())
      if (d is Directory) Directory('${d.path}/lib'),
    Directory('$root/flutter/lib'),
  ];
  return [
    for (final dir in dirs)
      if (dir.existsSync())
        for (final f in dir.listSync(recursive: true))
          if (f is File &&
              f.path.endsWith('.dart') &&
              !f.path.endsWith('error_texts.dart') &&
              !f.path.endsWith('translations.g.dart'))
            f.readAsStringSync(),
    for (final file in [
      'lib/src/runtime/node.rs',
      'lib/src/sync/invite.rs',
      'lib/src/sync/invite_grant.rs',
      'packages/atomic_sync_flutter/rust/src/api/browser_sync.rs',
      'packages/atomic_sync_flutter/rust/src/api/node.rs',
    ])
      File('$root/$file')
          .readAsStringSync()
          .replaceAll(RegExp(r'\\\n\s*'), ''),
  ]
      .join('\n')
      .replaceAll(RegExp(r'''(['"])\s*\n\s*\1'''), '')
      .replaceAll(r'\u2019', '’')
      .replaceAll(r"\'", "'");
}

void main() {
  test('every listed error sentence is still in the source', () {
    final source = _sources();
    expect(
        errorTexts(tEn).where((text) => !source.contains(text)), isEmpty);
  });

  test('a known sentence is translated, also with a detail or a prefix', () {
    final nl = tFor('nl');
    final failed = nl('The backup failed');
    expect(failed, isNot('The backup failed'));
    expect(shownError(nl, Exception('The backup failed')), failed);
    expect(shownError(nl, 'The backup failed (503)'), '$failed (503)');
    expect(shownError(nl, 'Alice: The backup failed'), 'Alice: $failed');
    expect(shownError(nl, 'Disk quota: 12'), 'Disk quota: 12');
    expect(shownError(tEn, 'The backup failed (503)'),
        'The backup failed (503)');
  });

  test('an account without assisted recovery: the reason and what to do', () {
    final nl = tFor('nl');
    const error = AtomicNoAssistedRecovery('This account has no backup yet.');
    expect(
        shownError(nl, error),
        '${nl('This account has no backup yet.')} '
        '${nl(AtomicNoAssistedRecovery.advice)}');
    expect(shownError(tEn, error), '$error');
  });
}
