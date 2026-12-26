import 'dart:async';
import 'dart:convert';

import 'package:atomic_sync_ui/atomic_sync_ui.dart'
    show AtomicCallGrant, AtomicCallRefusal, AtomicCallRefused;
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

import 'call_permissions.dart';
import 'document_view.dart' show EmbedStoreCall, answerEmbedPage;
import 'embed_page.dart';
import 'embed_server.dart';

/// Hands out a LiveKit grant for the call of [meeting], with [name] as what the
/// others see; null when there is no LiveKit for it (not signed in, the portal
/// runs none), so the call goes peer-to-peer. Throws [AtomicCallRefused] when
/// there must be no call. `AtomicMeetingAccess.join` of atomic_sync_ui fits.
typedef LivekitTokenSource = Future<AtomicCallGrant?> Function(
    String meeting, String name);

/// How a call is carried: the LiveKit server, or directly between the
/// participants (peer-to-peer, for a handful of people).
enum CallTransport { livekit, mesh }

/// The audio/video call of a meeting, in a web view of its own.
///
/// The call is the web app's `ConferenceRoom` (WebRTC over public signaling
/// relays, or a LiveKit server when [livekitToken] gives a grant; one
/// implementation), loaded as the embed's call page
/// (`embed.html?call=<meeting>`). It is not one of the resource pages: those
/// are replaced when the app follows a leader and recycled by the warm pool,
/// which would hang up. The shell owns one [MeetingCall]; whoever has a
/// resource page open asks it to [start] (the page's `joinCall`), and
/// [MeetingCallOverlay] shows the call as a floating tile over every screen.
class MeetingCall extends ChangeNotifier {
  MeetingCall({
    required this.call,
    required this.livekitToken,
    this.permissions = const SystemCallPermissions(),
    this.server = EmbedServer.instance,
  });

  /// The local server of the embed's files. A host that swaps its server in
  /// tests passes its own.
  final Future<EmbedServer> Function() server;

  /// Where the page gets a LiveKit grant from, and hears whether there may be
  /// a call at all. Asked each time a call starts, so signing in or out in
  /// between counts.
  final LivekitTokenSource livekitToken;

  CallTransport? _transport;

  /// How the running call is carried, once the page has joined; null before
  /// that and when there is no call.
  CallTransport? get transport => _transport;

  /// Answers the page's store calls, for example `AtomicStore.embedCall`.
  final EmbedStoreCall call;

  /// The device's microphone and camera, asked for when the page wants them.
  final CallPermissions permissions;

  /// Makes the call page for [url]. A test swaps in a page that needs no web
  /// view.
  @visibleForTesting
  static Future<WarmPage> Function(
    Uri url,
    void Function(String message) onMessage,
  )? pageFactory;

  String? _meeting;
  WarmPage? _page;
  bool _expanded = false;
  int _generation = 0;
  Object? _error;

  /// Where the person dragged the small tile (its top left corner); null: the
  /// default corner.
  Offset? tileOffset;

  /// The meeting being called; null when there is no call.
  String? get meeting => _meeting;

  bool get active => _meeting != null;

  /// The call page; null while it loads or when there is no call.
  WarmPage? get page => _page;

  /// The whole screen instead of the small tile.
  bool get expanded => _expanded;

  Rect? _dock;
  Object? _dockOwner;

  /// Where the meeting's own screen shows the call (above its chat), in
  /// global coordinates; null: the floating tile. Never while [expanded].
  Rect? get dock => _expanded ? null : _dock;

  /// The meeting's screen, [owner], holds the call at [rect] (null: lets it
  /// go, back to the tile). Only the owner that docked it can let it go, so
  /// a screen leaving does not undock the one that just took it.
  void setDock(Object owner, Rect? rect) {
    if (rect == null && _dockOwner != owner) return;
    if (_dockOwner == owner && _dock == rect) return;
    _dockOwner = rect == null ? null : owner;
    _dock = rect;
    notifyListeners();
  }

  /// Why the page could not be loaded; the call is over then.
  Object? get error => _error;

  /// Starts the call of [meeting] (showing it [expanded], else as the tile or
  /// where a screen docks it), or shows it when it is already on. Another
  /// meeting's call is ended first. [scheme] is the app's `light` or `dark`,
  /// for the page's first paint. Completes when the page is loading.
  Future<void> start(
    String meeting, {
    String scheme = 'light',
    bool expanded = true,
  }) async {
    if (meeting.isEmpty) return;
    if (_meeting == meeting) {
      if (expanded) expand();
      return;
    }
    if (active) leave();
    final generation = ++_generation;
    _meeting = meeting;
    _expanded = expanded;
    _error = null;
    _transport = null;
    notifyListeners();
    try {
      final params = {'call': meeting, 'scheme': scheme};
      final factory = pageFactory;
      // The page asks the store for the agent while it boots; its answers go
      // back to it.
      WarmPage? booting;
      void onMessage(String m) => _onMessage(generation, booting, m);
      final WarmPage page;
      if (factory == null) {
        final embedServer = await server();
        if (generation != _generation) return;
        page = await WebViewEmbedPage.create(
          embedServer.page.replace(queryParameters: params),
          onMessage: onMessage,
          pollReady: true,
          mediaPermissions: permissions,
        );
      } else {
        page = await factory(
          Uri(path: '/embed.html', queryParameters: params),
          onMessage,
        );
      }
      booting = page;
      if (generation != _generation) {
        page.release();
        return;
      }
      _page = page;
      notifyListeners();
    } catch (e) {
      debugPrint('[call] could not start: $e');
      if (generation == _generation) {
        leave();
        _error = e;
        notifyListeners();
      }
    }
  }

  /// Ends the call and drops its page (its tracks stop with it).
  void leave() {
    if (!active) return;
    _generation++;
    final page = _page;
    _page = null;
    _meeting = null;
    _expanded = false;
    _dock = null;
    _dockOwner = null;
    _transport = null;
    notifyListeners();
    page?.release();
  }

  void expand() => _setExpanded(true);

  void collapse() => _setExpanded(false);

  void _setExpanded(bool expanded) {
    if (!active || _expanded == expanded) return;
    _expanded = expanded;
    notifyListeners();
  }

  bool _immersive = false;

  /// The expanded call covers the whole screen, status bar included, as a
  /// page's own fullscreen does.
  @override
  void notifyListeners() {
    final immersive = active && _expanded;
    if (immersive != _immersive) {
      _immersive = immersive;
      SystemChrome.setEnabledSystemUIMode(
        immersive ? SystemUiMode.immersiveSticky : SystemUiMode.edgeToEdge,
      );
    }
    super.notifyListeners();
  }

  void moveTile(Offset offset) {
    tileOffset = offset;
    notifyListeners();
  }

  /// Calls the page makes that are not the store's: acknowledged without
  /// doing anything (this page shows no resource and has no presence).
  static const _acknowledged = {
    'opened',
    'theme',
    'sidebarIcons',
    'openNative',
    'presence',
    'follow',
    'unfollow',
    'joinCall',
  };

  /// A call of the page: the store's reads and writes go through [call]; its
  /// Leave button ends the call.
  Future<void> _onMessage(
    int generation,
    WarmPage? page,
    String message,
  ) async {
    if (generation != _generation) return;
    final Map<String, dynamic> request;
    try {
      request = jsonDecode(message) as Map<String, dynamic>;
    } catch (_) {
      return;
    }
    final id = request['id'];
    final method = request['method'];
    if (id is! int || method is! String) return;
    String reply;
    final args = request['args'] is List ? request['args'] as List : const [];
    if (method == 'leaveCall') {
      reply = 'true,${jsonEncode('true')}';
      leave();
    } else if (method == 'callTransport') {
      final transport = CallTransport.values
          .where((t) => t.name == (args.isEmpty ? null : args.first))
          .firstOrNull;
      debugPrint('[call] carried by ${transport?.name ?? 'unknown'}');
      if (transport != _transport) {
        _transport = transport;
        notifyListeners();
      }
      reply = 'true,${jsonEncode('true')}';
    } else if (method == 'livekitToken') {
      reply = 'true,${jsonEncode(await _grant(_meeting!, args))}';
    } else {
      try {
        final answer = _acknowledged.contains(method)
            ? 'false'
            : await answerEmbedPage(
                call,
                method,
                jsonEncode(request['args'] ?? const []),
              );
        reply = 'true,${jsonEncode(answer)}';
      } catch (e) {
        reply = 'false,${jsonEncode('$e')}';
      }
    }
    try {
      await page?.runJavaScript('window.__atomicReply($id,$reply)');
    } catch (_) {}
  }

  /// The page's `livekitToken(room, name)`, always for [meeting]: the grant as
  /// JSON, `null` (peer-to-peer) when there is none, or why there is no call.
  Future<String> _grant(String meeting, List args) async {
    final name = args.length > 1 ? args[1] : null;
    try {
      final grant = await livekitToken(meeting, name is String ? name : '');
      if (grant == null) return 'null';
      return jsonEncode({
        'url': grant.url,
        'token': grant.token,
        'hosted': grant.hosted,
      });
    } catch (e) {
      debugPrint('[call] no LiveKit grant: $e');
      final reason =
          e is AtomicCallRefused ? e.reason : AtomicCallRefusal.later;
      return jsonEncode({'refused': reason.name});
    }
  }

  @override
  void dispose() {
    _generation++;
    _page?.release();
    _page = null;
    _meeting = null;
    if (_immersive) {
      SystemChrome.setEnabledSystemUIMode(SystemUiMode.edgeToEdge);
    }
    super.dispose();
  }
}
