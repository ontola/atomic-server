import UIKit
import Flutter
import workmanager_apple

@UIApplicationMain
@objc class AppDelegate: FlutterAppDelegate {
  /// The Universal Link the app was opened with, until Dart asks for it.
  private var initialLink: String?
  private var linkChannel: FlutterMethodChannel?
  private var meetingKeepsScreenOn = false

  override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    GeneratedPluginRegistrant.register(with: self)
    // Background sync (lib/atomic/background_sync.dart): the plugins the
    // background engine needs, and the task identifier, which must also be in
    // Info.plist (BGTaskSchedulerPermittedIdentifiers) and match
    // `backgroundSyncTaskId` in Dart. Registered before launch finishes.
    WorkmanagerPlugin.setPluginRegistrantCallback { registry in
      GeneratedPluginRegistrant.register(with: registry)
    }
    WorkmanagerPlugin.registerPeriodicTask(
      withIdentifier: "io.ontola.atomic.background-sync", earliestBeginInSeconds: NSNumber(value: 15 * 60))
    if let controller = window?.rootViewController as? FlutterViewController {
      // Same channel as Android's MainActivity: Dart's `_handleDeepLink`.
      let channel = FlutterMethodChannel(
        name: "app.atomicdata.app/deeplink", binaryMessenger: controller.binaryMessenger)
      channel.setMethodCallHandler { [weak self] call, result in
        if call.method == "getInitialLink" {
          result(self?.initialLink)
          self?.initialLink = nil
        } else {
          result(FlutterMethodNotImplemented)
        }
      }
      linkChannel = channel

      let meeting = FlutterMethodChannel(
        name: "atomic_chat/meeting", binaryMessenger: controller.binaryMessenger)
      meeting.setMethodCallHandler { [weak self] call, result in
        guard call.method == "setKeepScreenOn", let enabled = call.arguments as? Bool else {
          result(FlutterMethodNotImplemented)
          return
        }
        self?.keepMeetingScreenOn(enabled)
        result(nil)
      }
    }
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }

  // Restore only the change made for the recording timer.
  private func keepMeetingScreenOn(_ enabled: Bool) {
    let app = UIApplication.shared
    if enabled && !app.isIdleTimerDisabled && app.applicationState != .background {
      app.isIdleTimerDisabled = true
      meetingKeepsScreenOn = true
    } else if !enabled && meetingKeepsScreenOn {
      app.isIdleTimerDisabled = false
      meetingKeepsScreenOn = false
    }
  }

  override func applicationDidEnterBackground(_ application: UIApplication) {
    keepMeetingScreenOn(false)
    super.applicationDidEnterBackground(application)
  }

  /// A Universal Link (the mailed sign-in link, https://atomic.place/signin).
  override func application(
    _ application: UIApplication,
    continue userActivity: NSUserActivity,
    restorationHandler: @escaping ([UIUserActivityRestoring]?) -> Void
  ) -> Bool {
    if userActivity.activityType == NSUserActivityTypeBrowsingWeb,
      let link = userActivity.webpageURL?.absoluteString
    {
      if let channel = linkChannel {
        channel.invokeMethod("onNewLink", arguments: link)
      } else {
        initialLink = link
      }
      return true
    }
    return super.application(
      application, continue: userActivity, restorationHandler: restorationHandler)
  }
}
