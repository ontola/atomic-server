import 'package:atomic_app/assistant/file_attachment_picker.dart';
import 'package:atomic_app/assistant/photo_picker.dart';
import 'package:atomic_app/atomic/profile_picture_picker.dart';
import 'package:atomic_app/theme.dart';
import 'package:atomic_sync_ui/atomic_sync_ui.dart' show ProfilePicture;
import 'package:file_selector_platform_interface/file_selector_platform_interface.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:image_picker_android/image_picker_android.dart';
import 'package:image_picker_platform_interface/image_picker_platform_interface.dart'
    show
        ImagePickerOptions,
        ImagePickerPlatform,
        ImageSource,
        MultiImagePickerOptions;

/// The Android plugin, up to its call to the system.
class _Photos extends ImagePickerAndroid {
  List<XFile> photos = [];
  ImagePickerOptions? options;
  int single = 0, multi = 0;

  @override
  Future<XFile?> getImageFromSource(
      {required ImageSource source,
      ImagePickerOptions options = const ImagePickerOptions()}) async {
    assert(source == ImageSource.gallery);
    single++;
    this.options = options;
    return photos.firstOrNull;
  }

  @override
  Future<List<XFile>> getMultiImageWithOptions(
      {MultiImagePickerOptions options =
          const MultiImagePickerOptions()}) async {
    multi++;
    return photos;
  }
}

class _Files extends FileSelectorPlatform {
  List<XFile> files = [];
  List<XTypeGroup>? groups;
  int single = 0, multi = 0;

  @override
  Future<XFile?> openFile(
      {List<XTypeGroup>? acceptedTypeGroups,
      String? initialDirectory,
      String? confirmButtonText}) async {
    single++;
    groups = acceptedTypeGroups;
    return files.firstOrNull;
  }

  @override
  Future<List<XFile>> openFiles(
      {List<XTypeGroup>? acceptedTypeGroups,
      String? initialDirectory,
      String? confirmButtonText}) async {
    multi++;
    groups = acceptedTypeGroups;
    return files;
  }
}

final _jpeg = [0xff, 0xd8, 0xff, 0xe0, 1, 2, 3];
final _heic = [0, 0, 0, 24, ...'ftypheic'.codeUnits, 0, 0];

XFile _file(String path, List<int> bytes) =>
    XFile.fromData(Uint8List.fromList(bytes), path: path);

void main() {
  late _Photos photos;
  late _Files files;

  setUp(() {
    ImagePickerPlatform.instance = photos = _Photos();
    FileSelectorPlatform.instance = files = _Files();
  });

  /// Runs [pick] from a screen; [choose] is the row tapped in the sheet.
  Future<T> run<T>(
      WidgetTester tester, Future<T> Function(BuildContext) pick,
      {String? choose}) async {
    await tester.pumpWidget(MaterialApp(
        theme: ThemeData(extensions: const [AppColors.dark]),
        home: const Scaffold()));
    final result = pick(tester.element(find.byType(Scaffold)));
    // The caller sees the error; this only keeps the zone from failing first.
    result.ignore();
    await tester.pumpAndSettle();
    if (choose != null) {
      await tester.tap(find.byKey(Key('picture-$choose')));
      await tester.pumpAndSettle();
    }
    return result;
  }

  testWidgets('a photo comes from the Android photo picker, made smaller',
      (tester) async {
    expect(photos.useAndroidPhotoPicker, isFalse);
    // Android keeps the name of the HEIC it saved as a JPEG.
    photos.photos = [_file('/cache/scaled_IMG_1.heic', _jpeg)];
    final picture = await run(tester, pickProfileImage, choose: 'photos');
    expect(photos.useAndroidPhotoPicker, isTrue);
    expect(photos.options!.maxWidth, 1024);
    expect(photos.options!.maxHeight, 1024);
    expect(photos.options!.requestFullMetadata, isFalse);
    expect(picture!.mimeType, 'image/jpeg');
    expect(picture.name, 'scaled_IMG_1.jpg');
    expect(picture.bytes, _jpeg);
    expect(files.single, 0);
  });

  testWidgets('a picture can still come from the files', (tester) async {
    files.files = [_file('/cache/me.jpg', _jpeg)];
    final picture = await run(tester, pickProfileImage, choose: 'file');
    expect(picture!.name, 'me.jpg');
    expect(photos.single, 0);
  });

  testWidgets('closing the sheet or the picker picks nothing', (tester) async {
    expect(await run(tester, pickProfileImage, choose: 'photos'), isNull);

    ProfilePicture? picture;
    var done = false;
    final context = tester.element(find.byType(Scaffold));
    pickProfileImage(context).then((p) {
      picture = p;
      done = true;
    });
    await tester.pumpAndSettle();
    await tester.tapAt(const Offset(10, 10));
    await tester.pumpAndSettle();
    expect(done, isTrue);
    expect(picture, isNull);
    expect(photos.single, 1);
  });

  testWidgets('what browsers cannot show, or is too large, is refused',
      (tester) async {
    Future<String> refusal() async {
      try {
        await run(tester, pickProfileImage, choose: 'file');
      } on StateError catch (e) {
        return e.message;
      }
      return 'none';
    }

    files.files = [_file('/cache/me.heic', _heic)];
    expect(await refusal(), contains('JPEG'));
    files.files = [
      _file('/cache/me.jpg', [..._jpeg, ...Uint8List(maxProfilePictureBytes)])
    ];
    expect(await refusal(), contains('16 MB'));
  });

  testWidgets('a computer goes straight to the file dialog', (tester) async {
    files.files = [_file('/home/me.jpg', _jpeg)];
    expect(await run(tester, pickProfileImage), isNotNull);
    expect(await const FileSelectorAttachmentPicker().pickImages(),
        hasLength(1));
    expect(photos.single + photos.multi, 0);
  },
      variant: const TargetPlatformVariant(
          {TargetPlatform.macOS, TargetPlatform.linux}));

  testWidgets('the sheet stays above the navigation bar', (tester) async {
    const bar = 48.0;
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(400, 800);
    tester.view.padding = const FakeViewPadding(bottom: bar);
    tester.view.viewPadding = const FakeViewPadding(bottom: bar);
    addTearDown(tester.view.reset);
    final result = run(tester, askPictureSource, choose: 'file');
    // `run` taps right away, so look at the sheet of a second one.
    expect(await result, PictureSource.file);
    askPictureSource(tester.element(find.byType(Scaffold)));
    await tester.pumpAndSettle();
    expect(tester.getBottomLeft(find.byKey(const Key('picture-file'))).dy,
        lessThanOrEqualTo(800 - bar));
  });

  testWidgets('chat photos come from the photo picker, several at once',
      (tester) async {
    photos.photos = [_file('/cache/a.jpg', _jpeg), _file('/cache/b.heic', _heic)];
    final picked = await const FileSelectorAttachmentPicker().pickImages();
    expect(photos.multi, 1);
    expect(photos.useAndroidPhotoPicker, isTrue);
    expect([for (final p in picked) p.mediaType], ['image/jpeg', 'image/heic']);
  });

  group('a file input of a page', () {
    Future<List<Uri>> pick(WidgetTester tester, List<String> accept,
            {bool multiple = false, String? choose}) =>
        run(
            tester,
            (context) =>
                pickFilesForPage(context, accept: accept, multiple: multiple),
            choose: choose);

    testWidgets('for images offers photos and files', (tester) async {
      photos.photos = [_file('/cache/a b.jpg', _jpeg)];
      expect(await pick(tester, ['image/*'], choose: 'photos'),
          [Uri.parse('file:///cache/a%20b.jpg')]);
      // Not made smaller: the page gets the photo itself.
      expect(photos.options!.maxWidth, isNull);
      await pick(tester, ['image/png', '.jpg'],
          multiple: true, choose: 'photos');
      expect(photos.multi, 1);

      files.files = [_file('/cache/c.png', _jpeg)];
      expect(await pick(tester, ['image/*'], choose: 'file'),
          [Uri.parse('file:///cache/c.png')]);
      expect(files.groups!.single.mimeTypes, ['image/*']);
    });

    testWidgets('for anything else opens the files', (tester) async {
      files.files = [_file('/cache/c.zip', _jpeg)];
      await pick(tester, ['application/zip']);
      expect(files.groups!.single.mimeTypes, ['application/zip']);
      await pick(tester, ['image/*', '.pdf'], multiple: true);
      expect(files.multi, 1);
      expect(files.groups!.single.mimeTypes, ['image/*', 'application/pdf']);
      // An unknown extension would leave nothing to choose.
      for (final accept in [
        <String>[],
        ['.atomic-vault']
      ]) {
        await pick(tester, accept);
        expect(files.groups, isEmpty);
      }
      expect(photos.single + photos.multi, 0);
    });
  });
}
