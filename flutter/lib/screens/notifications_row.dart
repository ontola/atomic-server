import 'package:atomic_sync_ui/atomic_sync_ui.dart' show KeyValueRow, tOf;
import 'package:flutter/material.dart';

import '../atomic/background_sync.dart';
import '../atomic/notifications.dart';

/// Asks once whether the app may show notifications: a line that says what
/// for, and only after a yes the system's own question, which Android asks
/// twice at most and iOS once.
Future<void> askForNotifications(BuildContext context,
    {Notifications? notifications}) async {
  final news = notifications ?? Notifications.instance;
  if (!await news.shouldAsk() || !context.mounted) return;
  final t = tOf(context);
  final yes = await showDialog<bool>(
    context: context,
    builder: (ctx) => AlertDialog(
      title: Text(t('Turn on notifications?')),
      content: Text(t(
          'Hear about it when someone sends you a message or gives you a task.')),
      actions: [
        TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: Text(t('Not now'))),
        FilledButton(
            onPressed: () => Navigator.pop(ctx, true),
            child: Text(t('Turn on'))),
      ],
    ),
  );
  // Only now: who closes the app with the question open is asked again.
  await news.asked();
  await news.setEnabled(yes ?? false);
}

/// The switches for what the app does while it is closed (Android and iOS):
/// syncing, and telling what is new.
class BackgroundRows extends StatefulWidget {
  const BackgroundRows({super.key, this.sync, this.notifications});

  final BackgroundSync? sync;
  final Notifications? notifications;

  @override
  State<BackgroundRows> createState() => _BackgroundRowsState();
}

class _BackgroundRowsState extends State<BackgroundRows>
    with WidgetsBindingObserver {
  late final _sync = widget.sync ?? BackgroundSync();
  late final _notifications = widget.notifications ?? Notifications.instance;
  bool _syncs = true;
  bool _tells = false;

  /// The system said no; only its settings can change that.
  bool _refused = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _sync.isEnabled().then((on) {
      if (mounted) setState(() => _syncs = on);
    });
    _readNotifications();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  /// Back from the system's settings, maybe.
  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) _readNotifications();
  }

  Future<void> _readNotifications() async {
    try {
      final on = await _notifications.isOn();
      if (!mounted) return;
      setState(() {
        _tells = on;
        if (on) _refused = false;
      });
    } catch (e) {
      debugPrint('Reading the notification setting failed: $e');
    }
  }

  void _setSync(bool on) {
    setState(() => _syncs = on);
    _sync.setEnabled(on);
  }

  Future<void> _setNotifications(bool on) async {
    setState(() => _tells = on);
    final tells = await _notifications.setEnabled(on);
    if (!mounted) return;
    final again = _refused;
    setState(() {
      _tells = tells;
      _refused = on && !tells;
    });
    if (again && _refused) await _notifications.openSettings();
  }

  @override
  Widget build(BuildContext context) {
    final t = tOf(context);
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        KeyValueRow(
          key: const Key('background-sync-row'),
          label: t('Sync in the background'),
          subtitle: t('Keeps this device up to date when the app is closed. '
              'Your phone decides when it runs.'),
          stacked: true,
          icon: Icons.sync,
          onTap: () => _setSync(!_syncs),
          trailing: Switch(value: _syncs, onChanged: _setSync),
        ),
        KeyValueRow(
          key: const Key('notifications-row'),
          label: t('Notifications'),
          subtitle: _refused
              ? t('Your phone blocks notifications from this app. '
                  'Tap to open its settings.')
              : _tells && !_syncs
                  ? t('Only while the app is running, because syncing in the '
                      'background is off.')
                  : t('For messages, comments to you and tasks others give '
                      'you.'),
          stacked: true,
          icon: Icons.notifications_outlined,
          onTap: _refused
              ? _notifications.openSettings
              : () => _setNotifications(!_tells),
          trailing: Switch(value: _tells, onChanged: _setNotifications),
        ),
      ],
    );
  }
}
