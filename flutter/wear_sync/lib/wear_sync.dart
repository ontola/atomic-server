import 'package:flutter/services.dart';

/// The Data Layer items shared with the watch (Android only). A plugin, not a
/// channel in MainActivity: the background sync has no activity.
class WearSync {
  const WearSync();
  static const _channel = MethodChannel('io.ontola.atomic/wear_sync');

  /// Replaces the list on the watch. Writes nothing when it is the same.
  Future<void> publish(String json) => _channel.invokeMethod('publish', json);

  Future<void> clear() => _channel.invokeMethod('clear');

  /// What was checked off or added on the watch: JSON by address.
  Future<Map<String, String>> checks() async =>
      await _channel.invokeMapMethod<String, String>('checks') ?? const {};

  Future<void> remove(String address) =>
      _channel.invokeMethod('remove', address);

  /// The connected watches that don't have the watch app.
  Future<List<String>> watchesWithoutApp() async =>
      await _channel.invokeListMethod<String>('watchesWithoutApp') ?? const [];

  /// Opens this app's Play Store page on [watches]. Throws when that fails.
  Future<void> openStore(List<String> watches) =>
      _channel.invokeMethod('openStore', watches);

  /// Calls [changed] when a check arrives from the watch, until null is given.
  Future<void> listen(void Function()? changed) {
    _channel.setMethodCallHandler(
        changed == null ? null : (call) async => changed());
    return _channel.invokeMethod('listen', changed != null);
  }
}
