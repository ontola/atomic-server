import UIKit
import Flutter
import Network
import UserNotifications
import workmanager_apple

@UIApplicationMain
@objc class AppDelegate: FlutterAppDelegate, FlutterImplicitEngineDelegate {
  /// The Universal Link the app was opened with, until Dart asks for it.
  fileprivate var initialLink: String?
  private var linkChannel: FlutterMethodChannel?
  private var liveAudio: LiveAudio?
  private var networkMonitor: NWPathMonitor?
  /// Mobile data, a hotspot or Low Data Mode. Nil until iOS told.
  private var metered: Bool?

  override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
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
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }

  /// The storyboard made the Flutter view and its engine. That is when the
  /// scene connects, after the launch above; `main` has not run yet.
  func didInitializeImplicitFlutterEngine(_ engineBridge: FlutterImplicitEngineBridge) {
    GeneratedPluginRegistrant.register(with: engineBridge.pluginRegistry)
    let messenger = engineBridge.applicationRegistrar.messenger()

    // iOS can connect the scene in the background: `main` runs then too, and
    // is not a start to time (lib/atomic/startup_timings.dart).
    FlutterMethodChannel(
      name: "app.atomicdata.app/startup", binaryMessenger: messenger
    ).setMethodCallHandler { call, result in
      if call.method == "coldStart" {
        result(UIApplication.shared.connectedScenes.contains { $0.activationState != .background })
      } else {
        result(FlutterMethodNotImplemented)
      }
    }

    // Same channel as Android's MainActivity: Dart's `_handleDeepLink`.
    let channel = FlutterMethodChannel(
      name: "app.atomicdata.app/deeplink", binaryMessenger: messenger)
    channel.setMethodCallHandler { [weak self] call, result in
      if call.method == "getInitialLink" {
        result(self?.initialLink)
        self?.initialLink = nil
      } else {
        result(FlutterMethodNotImplemented)
      }
    }
    linkChannel = channel

    liveAudio = LiveAudio(messenger: messenger)

    // As in Android's MainActivity (lib/atomic/network_meter.dart).
    let network = FlutterMethodChannel(
      name: "app.atomicdata.app/network", binaryMessenger: messenger)
    network.setMethodCallHandler { [weak self] call, result in
      if call.method == "isMetered" {
        result(self?.metered)
      } else {
        result(FlutterMethodNotImplemented)
      }
    }
    networkMonitor?.cancel()
    let monitor = NWPathMonitor()
    monitor.pathUpdateHandler = { [weak self] path in
      let now = path.status == .satisfied ? path.isExpensive || path.isConstrained : nil
      guard let self = self, now != self.metered else { return }
      self.metered = now
      network.invokeMethod("changed", arguments: nil)
    }
    monitor.start(queue: .main)
    networkMonitor = monitor
  }

  /// A link that came in while the app runs.
  fileprivate func openLink(_ link: String) {
    linkChannel?.invokeMethod("onNewLink", arguments: link)
  }
}

/// Named in Info.plist (UIApplicationSceneManifest). iOS gives links to the
/// scene, not to the app delegate: Universal Links, such as the mailed sign-in
/// link (https://atomic.place/signin).
class SceneDelegate: FlutterSceneDelegate {
  private var app: AppDelegate? { UIApplication.shared.delegate as? AppDelegate }

  override func scene(
    _ scene: UIScene, willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    super.scene(scene, willConnectTo: session, options: connectionOptions)
    // Dart does not run yet, and a message sent now would be lost: it asks
    // for this link once it does.
    app?.initialLink = connectionOptions.userActivities.lazy.compactMap(Self.link).first
  }

  override func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
    super.scene(scene, continue: userActivity)
    if let link = Self.link(userActivity) { app?.openLink(link) }
  }

  private static func link(_ activity: NSUserActivity) -> String? {
    guard activity.activityType == NSUserActivityTypeBrowsingWeb else { return nil }
    return activity.webpageURL?.absoluteString
  }
}
