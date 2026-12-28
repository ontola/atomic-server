import 'package:firebase_core/firebase_core.dart' show FirebaseOptions;
import 'package:flutter/foundation.dart';

/// Where push messages come from, given to the build with
/// `--dart-define-from-file=push.json`. Without the Firebase values push is off: nothing of Firebase starts, and the
/// background task (`background_sync.dart`) is all there is.
///
/// Read here and not by the google-services Gradle plugin, so the app builds
/// without a `google-services.json`. That file has all of them:
/// `project_info.project_id`, `project_info.project_number`,
/// `client[].api_key[].current_key` and `client[].client_info.mobilesdk_app_id`.
class PushConfig {
  const PushConfig._();

  static const _projectId = String.fromEnvironment('FIREBASE_PROJECT_ID');
  static const _senderId = String.fromEnvironment('FIREBASE_SENDER_ID');
  static const _apiKey = String.fromEnvironment('FIREBASE_API_KEY');

  /// Of `io.ontola.atomic`. A release build without the upload key is
  /// `io.ontola.atomic.debug` too (`android/app/build.gradle`): give that one
  /// the id of the debug app here.
  static const _appId = String.fromEnvironment('FIREBASE_APP_ID');

  /// Of `io.ontola.atomic.debug`, for debug and profile builds.
  static const _debugAppId = String.fromEnvironment('FIREBASE_APP_ID_DEBUG');

  /// The server that hands messages to Firebase (`push_gateway.rs`). Not
  /// `https://atomic.place`: the account service answers there, and only an
  /// AtomicServer has `/push/fcm/`.
  static const gateway = String.fromEnvironment('PUSH_GATEWAY',
      defaultValue: 'https://node1.atomic.place');

  /// Null when one is missing.
  static FirebaseOptions? get options {
    const appId = kReleaseMode ? _appId : _debugAppId;
    return _projectId == '' || _senderId == '' || _apiKey == '' || appId == ''
        ? null
        : const FirebaseOptions(
            projectId: _projectId,
            messagingSenderId: _senderId,
            apiKey: _apiKey,
            appId: appId,
          );
  }
}
