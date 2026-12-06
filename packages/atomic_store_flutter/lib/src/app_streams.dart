import '../bridge/api/app_stream.dart' as bridge;
import '../bridge/api/resources.dart' as bridge;

/// An app's own traffic to another device of the drive, on the Iroh endpoint
/// the node's peer already runs: messages on a reliable stream and
/// datagrams for media. Only agents that may read the drive get through.
///
/// ```dart
/// // On the device that serves:
/// node.apps.listen('my-app/feed').listen((s) => s.sendDatagram(data: bytes));
/// // On the other:
/// final s = await node.apps.dial(nodeId, 'my-app/feed');
/// s.datagrams().listen(play);
/// ```
class AppStreams {
  AppStreams(this._handle);

  final bridge.AtomicStore _handle;

  /// Open [channel] on device [nodeId] for this node's drive. The peer must
  /// be running ([AtomicNode.peers]) and the other device must [listen].
  Future<bridge.AppStream> dial(String nodeId, String channel) =>
      _handle.appDial(nodeId: nodeId, channel: channel);

  /// Connections other devices open on [channel], already authenticated.
  /// Listening again on the same channel ends the earlier stream.
  Stream<bridge.AppStream> listen(String channel) =>
      _handle.appListen(channel: channel);

  /// Stop accepting on [channel]. Open connections stay open.
  void unlisten(String channel) => _handle.appUnlisten(channel: channel);
}
