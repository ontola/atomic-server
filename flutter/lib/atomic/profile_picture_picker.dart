import 'dart:typed_data';

import 'package:atomic_sync_ui/atomic_sync_ui.dart' show ProfilePicture;
import 'package:file_selector/file_selector.dart';
import 'package:flutter/foundation.dart' show listEquals;
import 'package:flutter/widgets.dart' show BuildContext;

import '../assistant/file_attachment_picker.dart' show mediaTypeOf;
import '../assistant/photo_picker.dart';

const _images = XTypeGroup(
  label: 'Images',
  extensions: ['jpg', 'jpeg', 'png', 'gif', 'webp'],
  mimeTypes: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'],
  uniformTypeIdentifiers: ['public.image'],
);

/// The largest picture the profile takes (the host refuses more).
const maxProfilePictureBytes = 16 * 1024 * 1024;

/// The longest side of a profile picture that comes from the photo picker.
const _photoSide = 1024.0;

/// Lets the person pick a picture from their photos (the system's photo
/// picker) or their files; there is no camera choice. Null when they cancel.
/// Throws when the file is not a JPEG, PNG, GIF or WebP, or is too large.
///
/// A photo is made smaller, which also turns a HEIC (an ordinary photo on many
/// phones, which browsers do not show) into a JPEG.
Future<ProfilePicture?> pickProfileImage(BuildContext context) async {
  final file = switch (await askPictureSource(context)) {
    null => null,
    PictureSource.photos =>
      (await pickPhotos(maxSide: _photoSide, quality: 90)).firstOrNull,
    PictureSource.file => await openFile(acceptedTypeGroups: const [_images]),
  };
  if (file == null) return null;
  if (await file.length() > maxProfilePictureBytes) {
    throw StateError('That picture is larger than 16 MB');
  }
  final bytes = await file.readAsBytes();
  final type = _imageType(bytes);
  if (type == null) {
    throw StateError('Choose an image (JPEG, PNG, GIF or WebP)');
  }
  return ProfilePicture(
      name: _nameFor(file.name, type), mimeType: type, bytes: bytes);
}

/// The media type by the first bytes; null for anything a profile picture
/// cannot be. The name does not say it: the photo picker keeps the name of a
/// HEIC it saved as a JPEG.
String? _imageType(Uint8List bytes) {
  bool at(int offset, List<int> magic) =>
      bytes.length >= offset + magic.length &&
      listEquals(bytes.sublist(offset, offset + magic.length), magic);
  if (at(0, const [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (at(0, const [0x89, 0x50, 0x4e, 0x47])) return 'image/png';
  if (at(0, 'GIF8'.codeUnits)) return 'image/gif';
  if (at(0, 'RIFF'.codeUnits) && at(8, 'WEBP'.codeUnits)) return 'image/webp';
  return null;
}

/// [name] with an extension that fits [type].
String _nameFor(String name, String type) {
  if (mediaTypeOf(name) == type) return name;
  final dot = name.lastIndexOf('.');
  final base = dot > 0 ? name.substring(0, dot) : name;
  final ext = type == 'image/jpeg' ? 'jpg' : type.split('/').last;
  return '${base.isEmpty ? 'picture' : base}.$ext';
}
