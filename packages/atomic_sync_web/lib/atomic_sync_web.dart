/// The parts of `package:atomic_sync_flutter` for a Flutter app in the
/// browser: a `Store`, sign-in, a server and invites. Import it only in a web
/// build. See the README.
library;

export 'src/bridge.dart' show AtomicWebBridge;
export 'src/typed.dart' show propsFromJson, propsToJson;
export 'src/web_node.dart' show AtomicWeb, WebNode;
