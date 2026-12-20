import Cocoa
import FlutterMacOS

/// Lets the person choose a folder, and keeps the app's access to it after a
/// restart with a security-scoped bookmark.
public class AtomicAgentToolsPlugin: NSObject, FlutterPlugin {
  public static func register(with registrar: FlutterPluginRegistrar) {
    let channel = FlutterMethodChannel(
      name: "place.atomic/agent_tools/folders", binaryMessenger: registrar.messenger)
    registrar.addMethodCallDelegate(AtomicAgentToolsPlugin(), channel: channel)
  }

  /// The folders in use, by path, each with how often it was opened.
  private var open: [String: (url: URL, count: Int)] = [:]

  private static var sandboxed: Bool {
    ProcessInfo.processInfo.environment["APP_SANDBOX_CONTAINER_ID"] != nil
  }

  public func handle(_ call: FlutterMethodCall, result: @escaping FlutterResult) {
    switch call.method {
    case "pick":
      pick(result)
    case "open":
      guard let data = call.arguments as? FlutterStandardTypedData else {
        return result(FlutterMethodNotImplemented)
      }
      do {
        result(try openBookmark(data.data))
      } catch {
        result(Self.failure("The folder could not be opened. It may have been removed; "
          + "link it again. (\(error.localizedDescription))"))
      }
    case "close":
      if let path = call.arguments as? String { close(path) }
      result(nil)
    default:
      result(FlutterMethodNotImplemented)
    }
  }

  private static func failure(_ message: String) -> FlutterError {
    FlutterError(code: "folder", message: message, details: nil)
  }

  private func pick(_ result: @escaping FlutterResult) {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.allowsMultipleSelection = false
    panel.canCreateDirectories = false
    let done: (NSApplication.ModalResponse) -> Void = { response in
      guard response == .OK, let url = panel.url else { return result(nil) }
      do {
        let bookmark = try Self.bookmark(url)
        result(["path": url.path, "bookmark": FlutterStandardTypedData(bytes: bookmark)])
      } catch {
        result(Self.failure("macOS does not let this app remember the folder. "
          + "(\(error.localizedDescription))"))
      }
    }
    if let window = NSApp.keyWindow ?? NSApp.mainWindow {
      panel.beginSheetModal(for: window, completionHandler: done)
    } else {
      panel.begin(completionHandler: done)
    }
  }

  static func bookmark(_ url: URL) throws -> Data {
    try url.bookmarkData(
      options: sandboxed ? [.withSecurityScope, .securityScopeAllowOnlyReadAccess] : [],
      includingResourceValuesForKeys: nil, relativeTo: nil)
  }

  /// The folder of `data` with access to it, and a new bookmark when the old
  /// one is out of date (the folder was moved or renamed).
  func openBookmark(_ data: Data) throws -> [String: Any] {
    var stale = false
    // Without a dialog: a network disk that is gone must not ask for a login.
    let url = try URL(
      resolvingBookmarkData: data,
      options: Self.sandboxed ? [.withSecurityScope, .withoutUI] : [.withoutUI],
      relativeTo: nil, bookmarkDataIsStale: &stale)
    if Self.sandboxed && !url.startAccessingSecurityScopedResource() {
      throw CocoaError(.fileReadNoPermission)
    }
    let path = url.path
    open[path] = (open[path]?.url ?? url, (open[path]?.count ?? 0) + 1)
    var answer: [String: Any] = ["path": path]
    if stale, let renewed = try? Self.bookmark(url) {
      answer["bookmark"] = FlutterStandardTypedData(bytes: renewed)
    }
    return answer
  }

  func close(_ path: String) {
    guard let entry = open[path] else { return }
    if Self.sandboxed { entry.url.stopAccessingSecurityScopedResource() }
    open[path] = entry.count > 1 ? (entry.url, entry.count - 1) : nil
  }
}
