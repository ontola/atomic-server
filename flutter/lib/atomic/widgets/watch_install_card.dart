import 'package:atomic_sync_ui/atomic_sync_ui.dart'
    show SyncCard, SyncRow, SyncTextAction, tOf;
import 'package:flutter/material.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:wear_sync/wear_sync.dart';

/// Offers the watch app while a connected watch doesn't have it, until it is
/// closed once. Opens the Play Store on the watch: finding the app there by
/// hand is hard. Nothing at all when that can't be found out.
class WatchInstallCard extends StatefulWidget {
  const WatchInstallCard({super.key, this.wear = const WearSync()});

  final WearSync wear;

  /// SharedPreferences key, of this device: the card was closed.
  static const closedKey = 'watch_install_closed';

  @override
  State<WatchInstallCard> createState() => _WatchInstallCardState();
}

class _WatchInstallCardState extends State<WatchInstallCard> {
  late final AppLifecycleListener _lifecycle;
  List<String> _watches = const [];
  bool _opening = false;

  /// What became of the last tap, null before it.
  bool? _opened;

  @override
  void initState() {
    super.initState();
    // Back from the watch, it may be installed.
    _lifecycle = AppLifecycleListener(onResume: _look);
    _look();
  }

  @override
  void dispose() {
    _lifecycle.dispose();
    super.dispose();
  }

  Future<void> _look() async {
    var watches = const <String>[];
    try {
      final prefs = await SharedPreferences.getInstance();
      if (prefs.getBool(WatchInstallCard.closedKey) != true) {
        watches = await widget.wear.watchesWithoutApp();
      }
    } catch (e) {
      // No Play services, or no app for a watch on this phone.
      debugPrint('[watch] not looked up: $e');
    }
    if (mounted) setState(() => _watches = watches);
  }

  Future<void> _install() async {
    setState(() {
      _opening = true;
      _opened = null;
    });
    var opened = true;
    try {
      await widget.wear.openStore(_watches);
    } catch (e) {
      debugPrint('[watch] Play Store not opened: $e');
      opened = false;
    }
    if (!mounted) return;
    setState(() {
      _opening = false;
      _opened = opened;
    });
  }

  Future<void> _close() async {
    setState(() => _watches = const []);
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(WatchInstallCard.closedKey, true);
  }

  @override
  Widget build(BuildContext context) {
    if (_watches.isEmpty) return const SizedBox.shrink();
    final t = tOf(context);
    return SyncCard(
      key: const Key('watch-install'),
      margin: const EdgeInsetsDirectional.fromSTEB(4, 4, 16, 8),
      children: [
        Semantics(
          liveRegion: _opened != null,
          child: SyncRow(
            icon: Icons.watch_outlined,
            title: t('Tick off tasks on your watch'),
            subtitle: switch (_opened) {
              null => null,
              true => t('Look at your watch to finish installing.'),
              false => t('The Play Store did not open on your watch. Check that '
                  'the watch is on and nearby, and try again.'),
            },
            trailing: IconButton(
              tooltip: t('Close'),
              onPressed: _close,
              icon: const Icon(Icons.close, size: 20),
            ),
          ),
        ),
        Padding(
          // The text of the button starts under the title.
          padding: const EdgeInsetsDirectional.only(start: 40, bottom: 4),
          child: SyncTextAction(
            label: t('Install on watch'),
            onPressed: _opening ? null : _install,
          ),
        ),
      ],
    );
  }
}
