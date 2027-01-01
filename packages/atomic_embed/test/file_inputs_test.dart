import 'package:atomic_embed/src/file_inputs.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:webview_flutter_android/webview_flutter_android.dart';

void main() {
  tearDown(() => defaultPageFilePicker = null);

  FileSelectorParams params(List<String> accept,
          {FileSelectorMode mode = FileSelectorMode.open}) =>
      FileSelectorParams(
          isCaptureEnabled: false, acceptTypes: accept, mode: mode);

  testWidgets('a page gets what the host picks, as URIs', (tester) async {
    await tester.pumpWidget(const SizedBox());
    final context = tester.element(find.byType(SizedBox));
    final asked = <(List<String>, bool)>[];
    defaultPageFilePicker = (_, {required accept, required multiple}) async {
      asked.add((accept, multiple));
      return [Uri.file('/cache/a b.png')];
    };

    expect(await filesForPage(params(['image/*, .PDF', '']), context),
        ['file:///cache/a%20b.png']);
    await filesForPage(
        params([''], mode: FileSelectorMode.openMultiple), context);
    expect(asked, hasLength(2));
    expect(asked[0].$1, ['image/*', '.pdf']);
    expect(asked[0].$2, isFalse);
    expect(asked[1].$1, isEmpty);
    expect(asked[1].$2, isTrue);
  });

  testWidgets('a page is always answered', (tester) async {
    await tester.pumpWidget(const SizedBox());
    final context = tester.element(find.byType(SizedBox));
    expect(await filesForPage(params([]), context), isEmpty);

    var asked = 0;
    defaultPageFilePicker = (_, {required accept, required multiple}) async {
      asked++;
      throw StateError('no picker');
    };
    expect(await filesForPage(params([]), context), isEmpty);
    expect(asked, 1);
    expect(await filesForPage(params([]), null), isEmpty);
    expect(await filesForPage(params([], mode: FileSelectorMode.save), context),
        isEmpty);
    expect(asked, 1);
  });
}
