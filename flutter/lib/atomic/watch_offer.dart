import 'package:flutter/foundation.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:wear_sync/wear_sync.dart';

import 'watch_tasks.dart';

/// What the line on the My tasks page (`WatchOffer.tsx`) asks: whether a
/// connected watch lacks the watch app, and to open the Play Store there.
class WatchOffer {
  WatchOffer({this.wear = const WearSync(), bool? enabled})
      : enabled = enabled ?? WatchTasks.supported;

  final WearSync wear;
  final bool enabled;

  /// SharedPreferences key, of this phone.
  static const hiddenKey = 'watch_offer_hidden';

  Future<bool> needsApp() async {
    if (!enabled) return false;
    try {
      final prefs = await SharedPreferences.getInstance();
      if (prefs.getBool(hiddenKey) ?? false) return false;
      return (await wear.watchesWithoutApp()).isNotEmpty;
    } catch (e) {
      // No Play services, or no app for a watch on this phone.
      debugPrint('[watch] not looked up: $e');
      return false;
    }
  }

  /// Finds the watches itself: a page never says which.
  Future<bool> openStore() async {
    if (!enabled) return false;
    try {
      final watches = await wear.watchesWithoutApp();
      if (watches.isEmpty) return false;
      await wear.openStore(watches);
      return true;
    } catch (e) {
      debugPrint('[watch] Play Store not opened: $e');
      return false;
    }
  }

  Future<void> hide() async =>
      (await SharedPreferences.getInstance()).setBool(hiddenKey, true);
}
