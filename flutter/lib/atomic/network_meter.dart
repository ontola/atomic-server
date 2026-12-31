/// Whether sending a lot now costs the person: asked of the phone itself over
/// the channel that also tells when the network changed (`main.dart`).
library;

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

/// Native: MainActivity.kt and AppDelegate.swift. Calls `changed` here, also
/// when only the answer to `isMetered` changed.
const networkChannel = MethodChannel('app.atomicdata.app/network');

/// Phones and tablets have mobile data; a computer counts as not metered.
bool get networkCanBeMetered =>
    !kIsWeb &&
    (defaultTargetPlatform == TargetPlatform.android ||
        defaultTargetPlatform == TargetPlatform.iOS);

/// Mobile data, someone's hotspot, or a network the person marked as such. A
/// phone that does not say counts as metered.
Future<bool> networkIsMetered() async {
  if (!networkCanBeMetered) return false;
  try {
    return await networkChannel.invokeMethod<bool>('isMetered') ?? true;
  } catch (_) {
    return true;
  }
}
