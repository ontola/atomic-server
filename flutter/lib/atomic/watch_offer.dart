import 'package:flutter/foundation.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:wear_sync/wear_sync.dart';

import 'watch_tasks.dart';

/// Whether a connected watch lacks the watch app, and opening the Play Store
/// there: for the line on the My tasks page (`WatchOffer.tsx`) and the row on
/// the User page, which stays when that line is hidden.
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

  /// Whether the line on the My tasks page shows.
  Future<bool> showsLine() async {
    if (!enabled) return false;
    final prefs = await SharedPreferences.getInstance();
    return !(prefs.getBool(hiddenKey) ?? false) && await needsApp();
  }

  /// Hides that line for good.
  Future<void> hide() async =>
      (await SharedPreferences.getInstance()).setBool(hiddenKey, true);
}
