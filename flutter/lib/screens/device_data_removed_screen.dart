import 'dart:io';

import 'package:atomic_sync_ui/atomic_sync_ui.dart' show tOf;
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';

/// All that is left after removing this device's data. The app starts clean
/// the next time it opens; the store of this run cannot be closed.
class DeviceDataRemovedScreen extends StatelessWidget {
  const DeviceDataRemovedScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final t = tOf(context);
    // Apple does not want an app to quit itself.
    final canQuit = defaultTargetPlatform != TargetPlatform.iOS;
    return Scaffold(
      body: SafeArea(
        child: ListView(
          padding: const EdgeInsets.all(24),
          children: [
            Icon(Icons.check_circle_outline,
                size: 48, color: theme.colorScheme.primary),
            const SizedBox(height: 16),
            Text(t("This device's data is removed"),
                style: theme.textTheme.headlineSmall),
            const SizedBox(height: 12),
            Text(
                canQuit
                    ? t('Close the app to finish. When you open it again, it '
                        'starts as new.')
                    : t('Close the app in the app switcher to finish. When you '
                        'open it again, it starts as new.'),
                style: theme.textTheme.bodyLarge),
            if (canQuit) ...[
              const SizedBox(height: 24),
              FilledButton(
                key: const Key('device-data-close-app'),
                onPressed: () => exit(0),
                child: Text(t('Close the app')),
              ),
            ],
          ],
        ),
      ),
    );
  }
}
