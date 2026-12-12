import 'package:atomic_sync_ui/atomic_sync_ui.dart' as shared;
import 'package:flutter/material.dart';
import 'package:url_launcher/url_launcher.dart';

import 'account_store.dart';
import 'atomic_client.dart';

/// Both Settings and the drive picker link an existing account to this
/// installation. Approval never replaces the identity in the local store.
Future<void> showAccountLink(BuildContext context,
    {required String portal, required String deviceName}) async {
  final agent = await AtomicClient.activeAgentSubject();
  if (!context.mounted || agent == null) return;
  final client = shared.AtomicAccountClient(portal);
  try {
    await showDialog<bool>(
      context: context,
      barrierDismissible: false,
      builder: (dialog) => shared.AtomicAccountLinkDialog(
        client: client,
        deviceName: deviceName.isEmpty ? 'atomic.place' : deviceName,
        save: (session) async {
          if (await AtomicClient.activeAgentSubject() != agent ||
              await AccountStore.read() != null) {
            throw StateError('The account changed. Open the drive list again.');
          }
          await AccountStore.save(session);
        },
        openInBrowser: (url) async {
          final opened =
              await launchUrl(url, mode: LaunchMode.externalApplication);
          if (!opened && dialog.mounted) {
            shared.showErrorSnack(
                dialog, 'Could not open the browser for ${url.host}');
          }
        },
      ),
    );
  } finally {
    client.close();
  }
}
