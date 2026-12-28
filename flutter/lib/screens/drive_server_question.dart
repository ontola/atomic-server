import 'package:atomic_sync_ui/atomic_sync_ui.dart' show serverLabel, tOf;
import 'package:flutter/material.dart';

import '../atomic/agree_to_drive_server.dart';

/// Asks whether a drive that is not on this device may be opened on [server],
/// which only its public record names. The question goes away when [ended]
/// completes. The same words as the web (`DriveServerQuestionHost.tsx`).
Future<DriveServerAnswer> askDriveServer(BuildContext context, String server,
    {required Future<void> ended}) async {
  final navigator = Navigator.of(context, rootNavigator: true);
  final route = DialogRoute<bool>(
    context: context,
    themes: InheritedTheme.capture(from: context, to: navigator.context),
    builder: (_) => DriveServerQuestion(server: server),
  );
  final answer = await Future.any([
    // Closing it is a "no", as on the web.
    navigator.push(route).then(
        (yes) => yes == true ? DriveServerAnswer.yes : DriveServerAnswer.no),
    ended.then((_) => DriveServerAnswer.gone),
  ]);
  if (answer == DriveServerAnswer.gone && navigator.mounted && route.isActive) {
    navigator.removeRoute(route);
  }
  return answer;
}

class DriveServerQuestion extends StatelessWidget {
  const DriveServerQuestion({super.key, required this.server});

  final String server;

  @override
  Widget build(BuildContext context) {
    final t = tOf(context);
    final host = {'server': serverLabel(server)};
    return AlertDialog(
      // A long host name on a small screen, or large text.
      scrollable: true,
      title: Text(t('Open this drive on {server}?', host)),
      content: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(t(
              'This drive was not found on this device. Its public record says it is on {server}.',
              host)),
          const SizedBox(height: 12),
          Text(t(
              'That server will receive the changes you make to this drive. Only continue if you know this server.')),
        ],
      ),
      actions: [
        TextButton(
            onPressed: () => Navigator.pop(context, false),
            child: Text(t('Not now'))),
        FilledButton(
            // A long name takes more lines, which a pill has no room for.
            style: FilledButton.styleFrom(
                padding:
                    const EdgeInsets.symmetric(horizontal: 24, vertical: 10),
                shape: RoundedRectangleBorder(
                    borderRadius: BorderRadius.circular(20))),
            onPressed: () => Navigator.pop(context, true),
            child: Text(t('Open on {server}', host),
                textAlign: TextAlign.center)),
      ],
    );
  }
}
