import 'package:flutter/material.dart';
import 'package:webview_flutter/webview_flutter.dart';
import 'package:webview_flutter_android/webview_flutter_android.dart';

/// Lets the person choose files for a page's `<input type="file">` and gives
/// their `file:` or `content:` URIs, empty when they cancel. [accept] is the
/// input's `accept` (media types and `.extensions`, empty for anything), and
/// [multiple] whether it takes more than one.
typedef PageFilePicker = Future<List<Uri>> Function(BuildContext context,
    {required List<String> accept, required bool multiple});

/// The picker every web view uses; set by the host, as this package has no
/// platform picker of its own. Without one a file input does nothing on
/// Android.
PageFilePicker? defaultPageFilePicker;

/// Makes `<input type="file">` work in [controller]'s page. Only Android needs
/// it: its web view asks the app for the files, while WebKit shows a picker
/// itself. [context] is where the picker may show a sheet, null when the page
/// is not on screen. Does nothing without a [defaultPageFilePicker].
void answerFileInputs(
    WebViewController controller, BuildContext? Function() context) {
  if (defaultPageFilePicker == null) return;
  final platform = controller.platform;
  if (platform is! AndroidWebViewController) return;
  platform.setOnShowFileSelector((params) => filesForPage(params, context()));
}

/// The files for one request of a page. Never throws: the page's input stays
/// blocked until it gets an answer.
@visibleForTesting
Future<List<String>> filesForPage(
    FileSelectorParams params, BuildContext? context) async {
  final pick = defaultPageFilePicker;
  if (pick == null || context == null || params.mode == FileSelectorMode.save) {
    return const [];
  }
  try {
    final files = await pick(
      context,
      accept: [
        for (final types in params.acceptTypes)
          for (final type in types.split(','))
            if (type.trim().isNotEmpty) type.trim().toLowerCase(),
      ],
      multiple: params.mode == FileSelectorMode.openMultiple,
    );
    return [for (final file in files) '$file'];
  } catch (e) {
    debugPrint('[embed] could not pick a file: $e');
    return const [];
  }
}
