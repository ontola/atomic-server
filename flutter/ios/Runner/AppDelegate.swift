import UIKit
import Flutter
import Network
import UserNotifications
import workmanager_apple

@UIApplicationMain
@objc class AppDelegate: FlutterAppDelegate {
  /// The Universal Link the app was opened with, until Dart asks for it.
  private var initialLink: String?
  private var linkChannel: FlutterMethodChannel?
  private var liveAudio: LiveAudio?
  private let networkMonitor = NWPathMonitor()
  /// Mobile data, a hotspot or Low Data Mode. Nil until iOS told.
  private var metered: Bool?

  override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    GeneratedPluginRegistrant.register(with: self)
    // Taps on a notification (lib/atomic/notifications.dart).
    UNUserNotificationCenter.current().delegate = self as UNUserNotificationCenterDelegate
    // Background sync (lib/atomic/background_sync.dart): the plugins the
    // background engine needs, and the task identifier, which must also be in
    // Info.plist (BGTaskSchedulerPermittedIdentifiers) and match
    // `backgroundSyncTaskId` in Dart. Registered before launch finishes.
    WorkmanagerPlugin.setPluginRegistrantCallback { registry in
      GeneratedPluginRegistrant.register(with: registry)
    }
    WorkmanagerPlugin.registerPeriodicTask(
      withIdentifier: "io.ontola.atomic.background-sync", earliestBeginInSeconds: NSNumber(value: 15 * 60))
    // iOS can launch the app in the background, for its refresh task: `main`
    // runs then too, and is not a start to time (lib/atomic/startup_timings.dart).
    let inFront = application.applicationState != .background
    if let controller = window?.rootViewController as? FlutterViewController {
      FlutterMethodChannel(
        name: "app.atomicdata.app/startup", binaryMessenger: controller.binaryMessenger
      ).setMethodCallHandler { call, result in
        if call.method == "coldStart" {
          result(inFront)
        } else {
          result(FlutterMethodNotImplemented)
        }
      }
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
      liveAudio = LiveAudio(messenger: controller.binaryMessenger)
      // As in Android's MainActivity (lib/atomic/network_meter.dart).
      let network = FlutterMethodChannel(
        name: "app.atomicdata.app/network", binaryMessenger: controller.binaryMessenger)
      network.setMethodCallHandler { [weak self] call, result in
        if call.method == "isMetered" {
          result(self?.metered)
        } else {
          result(FlutterMethodNotImplemented)
        }
      }
      networkMonitor.pathUpdateHandler = { [weak self] path in
        let now = path.status == .satisfied ? path.isExpensive || path.isConstrained : nil
        guard let self = self, now != self.metered else { return }
        self.metered = now
        network.invokeMethod("changed", arguments: nil)
      }
      networkMonitor.start(queue: .main)
    }
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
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
