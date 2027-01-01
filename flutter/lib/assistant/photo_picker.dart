import 'package:atomic_chat/atomic_chat.dart' show mediaTypeOf;
import 'package:atomic_sync_ui/atomic_sync_ui.dart' show AppColorsExt, tOf;
import 'package:file_selector/file_selector.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:image_picker/image_picker.dart' show ImagePicker, ImageSource;
import 'package:image_picker_android/image_picker_android.dart';
import 'package:image_picker_platform_interface/image_picker_platform_interface.dart'
    show ImagePickerPlatform;


/// Whether the system has a photo picker next to its file picker. On a
/// computer and on the web `image_picker` only opens the file dialog.
bool get hasPhotoPicker =>
    !kIsWeb &&
    (defaultTargetPlatform == TargetPlatform.android ||
        defaultTargetPlatform == TargetPlatform.iOS);

/// Photos from the system's photo picker, which on Android also shows those in
/// Google Photos; its document picker (`file_selector`) does not. Empty when
/// the person cancels. No permission is needed: the app only gets what is
/// chosen.
///
/// With [maxSide] a larger photo is made smaller, and on Android saved again
/// as a JPEG (a PNG when it is transparent) whatever it was.
Future<List<XFile>> pickPhotos({
  bool multiple = false,
  double? maxSide,
  int? quality,
}) async {
  // Off by default in the plugin, which then sends ACTION_GET_CONTENT before
  // Android 16.
  final platform = ImagePickerPlatform.instance;
  if (platform is ImagePickerAndroid) platform.useAndroidPhotoPicker = true;
  final picker = ImagePicker();
  if (multiple) {
    return picker.pickMultiImage(
        maxWidth: maxSide,
        maxHeight: maxSide,
        imageQuality: quality,
        requestFullMetadata: false);
  }
  final photo = await picker.pickImage(
      source: ImageSource.gallery,
      maxWidth: maxSide,
      maxHeight: maxSide,
      imageQuality: quality,
      requestFullMetadata: false);
  return [if (photo != null) photo];
}

/// Where a picture may come from.
enum PictureSource { photos, file }

/// Asks where to pick a picture from, as the chat's attach sheet does; null
/// when the person closes it. Without a photo picker there is nothing to ask.
Future<PictureSource?> askPictureSource(BuildContext context) async {
  if (!hasPhotoPicker) return PictureSource.file;
  final c = context.appColors;
  final t = tOf(context);
  Widget tile(PictureSource source, IconData icon, String title) => ListTile(
        key: Key('picture-${source.name}'),
        leading: Icon(icon, color: c.main),
        title: Text(title),
        onTap: () => Navigator.pop(context, source),
      );
  return showModalBottomSheet<PictureSource>(
    context: context,
    showDragHandle: true,
    isScrollControlled: true,
    builder: (_) => SafeArea(
      child: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            tile(PictureSource.photos, Icons.photo_library_outlined,
                t('Photo library')),
            tile(PictureSource.file, Icons.attach_file, t('File')),
            const SizedBox(height: 8),
          ],
        ),
      ),
    ),
  );
}

/// Files for an `<input type="file">` in an embedded page (`PageFilePicker`):
/// photos or a file when it takes only images, else a file.
Future<List<Uri>> pickFilesForPage(BuildContext context,
    {required List<String> accept, required bool multiple}) async {
  final onlyImages =
      accept.isNotEmpty && accept.every((a) => _mediaType(a).startsWith('image/'));
  final source =
      onlyImages ? await askPictureSource(context) : PictureSource.file;
  final List<XFile> files;
  switch (source) {
    case null:
      return const [];
    case PictureSource.photos:
      files = await pickPhotos(multiple: multiple);
    case PictureSource.file:
      final groups = _typeGroups(accept);
      if (multiple) {
        files = await openFiles(acceptedTypeGroups: groups);
      } else {
        final file = await openFile(acceptedTypeGroups: groups);
        files = [if (file != null) file];
      }
  }
  // Both pickers copy what was chosen to the app's cache.
  return [
    for (final file in files)
      if (file.path.isNotEmpty) Uri.file(file.path)
  ];
}

/// The media type of one item of an `accept`: a type itself or an extension.
String _mediaType(String accept) =>
    accept.startsWith('.') ? mediaTypeOf(accept) : accept;

/// The filter for [accept]; none (every file) when it names an extension that
/// Android may not know the type of, as such files could not be chosen then.
List<XTypeGroup> _typeGroups(List<String> accept) {
  final types = accept.map(_mediaType).toSet();
  if (types.isEmpty || types.contains('application/octet-stream')) {
    return const [];
  }
  return [XTypeGroup(mimeTypes: types.toList())];
}
