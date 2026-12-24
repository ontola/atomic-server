import 'package:atomic_sync_ui/atomic_sync_ui.dart' show sameOrigin;

/// [url] by the name the server goes by now. One node of the hosted service
/// answers under its old name as well, and phones and public records still
/// hold that one. Twin of `publicNodeOrigin` in the data-browser
/// (`discoverHomeServer.ts`) and `public_node_origin` in atomic_lib's outbox.
/// This exact name only: other `atomicserver.eu` hosts may have no new one.
String publicNodeOrigin(String url) =>
    sameOrigin(url, 'https://node1.atomicserver.eu')
        ? 'https://node1.atomic.place'
        : url;

/// [urls] by their current names, each server once, in the same order.
List<String> publicNodeOrigins(Iterable<String> urls) {
  final servers = <String>[];
  for (final url in urls.map(publicNodeOrigin)) {
    if (!servers.any((s) => s == url || sameOrigin(s, url))) servers.add(url);
  }
  return servers;
}
