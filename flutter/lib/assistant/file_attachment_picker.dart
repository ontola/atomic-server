import 'package:atomic_chat/atomic_chat.dart';
import 'package:file_selector/file_selector.dart';

import 'photo_picker.dart';

/// Photos and files for the AI chat: photos from the system's photo picker
/// ([pickPhotos]), files from its document picker (`file_selector`), which
/// also takes images. On a computer and on the web both are the file dialog.
class FileSelectorAttachmentPicker extends AttachmentPicker {
  const FileSelectorAttachmentPicker();

  static const _images = XTypeGroup(
    label: 'Images',
    extensions: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'heif'],
    mimeTypes: ['image/*'],
    uniformTypeIdentifiers: ['public.image'],
  );

  @override
  Future<List<PickedFile>> pickImages() async => _read(hasPhotoPicker
      ? await pickPhotos(multiple: true)
      : await openFiles(acceptedTypeGroups: const [_images]));

  @override
  Future<List<PickedFile>> pickFiles() async => _read(await openFiles());

  static Future<List<PickedFile>> _read(List<XFile> files) async => [
        for (final f in files)
          PickedFile(
            name: f.name,
            mediaType: f.mimeType ?? mediaTypeOf(f.name),
            bytes: await f.readAsBytes(),
          ),
      ];
}
