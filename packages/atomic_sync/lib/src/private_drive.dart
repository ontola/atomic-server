import 'backend.dart';

/// A [StoreBackend] that can name the private drive of the agent it signs as:
/// the one derived from their key, the same on every device.
abstract interface class PrivateDriveBackend {
  /// Its subject, whether the store holds that drive or not. Null when nobody
  /// is signed in, or the drive cannot be derived.
  Future<String?> privateDriveSubject();
}
