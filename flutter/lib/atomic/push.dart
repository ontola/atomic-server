import 'dart:async';
import 'dart:convert';

import 'package:atomic_sync_flutter/atomic_sync_flutter.dart' show sameAgent;
import 'package:crypto/crypto.dart' show sha256;
import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;
import 'package:shared_preferences/shared_preferences.dart';

import 'atomic_auth.dart';
import 'atomic_client.dart';
import 'background_sync.dart';
import 'node_origin.dart';
import 'notifications.dart';
import 'push_config.dart';
import 'push_wake.dart';
import 'session.dart';

/// Firebase, as far as [Push] needs it; the seam for tests.
abstract class PushMessaging {
  /// The address of this install at Firebase. Made when there is none.
  Future<String?> token();

  /// Nothing sent to the address arrives any more. Needs a connection.
  Future<void> deleteToken();

  /// [token] is another one from now on.
  Stream<void> get tokenChanged;
}

/// Tells the servers that host a drive of the person where this phone gets its
/// push messages, so that they can wake the app when it is closed
/// (`push_wake.dart`). Android only, and off without [PushConfig.options].
///
/// An endpoint lets anyone who has it wake this phone: it is never logged, and
/// the settings hold a hash of it only.
class Push {
  Push({
    PushMessaging? messaging,
    bool? supported,
    Future<({String subject, String secret})?> Function()? identity,
    Future<bool> Function()? wanted,
    Future<List<String>> Function()? servers,
    http.Client Function()? client,
    DateTime Function()? now,
    this.gateway = PushConfig.gateway,
    this.timeout = const Duration(seconds: 15),
  })  : _messaging = messaging ?? _FirebasePush(),
        supported = supported ??
            (!kIsWeb &&
                defaultTargetPlatform == TargetPlatform.android &&
                PushConfig.options != null),
        _identity = identity ?? AtomicClient.activeIdentity,
        _wanted = wanted ?? _notificationsWanted,
        _servers = servers ?? _hostingServers,
        _client = client ?? http.Client.new,
        _now = now ?? DateTime.now;

  static final instance = Push();

  final PushMessaging _messaging;
  final bool supported;
  final Future<({String subject, String secret})?> Function() _identity;
  final Future<bool> Function() _wanted;
  final Future<List<String>> Function() _servers;
  final http.Client Function() _client;
  final DateTime Function() _now;
  final String gateway;

  /// How long Firebase or a server gets to answer.
  final Duration timeout;

  /// `{agent, endpoint: hash, servers: {origin: when (ms)}}` of what is
  /// registered. One account at a time.
  static const _registeredKey = 'push_registered';

  /// Set until Firebase has dropped the token of an account that was left.
  static const _forgetKey = 'push_forget_token';

  /// A server hears about the same endpoint once a day.
  static const _again = Duration(days: 1);

  /// Who registered what, for unregistering: by then the account can be gone.
  ({AtomicAgent agent, String endpoint})? _registered;
  StreamSubscription<void>? _tokenChanges;
  Future<void> _last = Future.value();

  /// Brings the registrations in line with who is signed in, the settings and
  /// the servers. Cheap when nothing changed. Call it only once it is known who
  /// is signed in: nobody means signed out. Never throws.
  Future<void> update() => _next(_update);

  /// Finishes leaving an account that was left without a connection. Safe
  /// before it is known who is signed in.
  Future<void> finishLeaving() => _next(() async {
        final prefs = await SharedPreferences.getInstance();
        if (prefs.getBool(_forgetKey) ?? false) await _forgetToken(prefs);
      });

  Future<void> _next(Future<void> Function() act) {
    if (!supported) return Future.value();
    // The type only: the text of an error can hold what was sent.
    return _last = _last.then((_) => act()).catchError((Object e) =>
        debugPrint('Push: registering failed (${e.runtimeType})'));
  }

  Future<void> _update() async {
    final prefs = await SharedPreferences.getInstance();
    final account = await _identity();
    final wanted = account != null && await _wanted();
    var state = _read(prefs);
    if (!wanted || (state != null && !sameAgent(state.agent, account.subject))) {
      await _leave(prefs, state);
      state = null;
    }
    // Offline: a new account must not go on with the token of the one before.
    if ((prefs.getBool(_forgetKey) ?? false) && !await _forgetToken(prefs)) {
      return;
    }
    if (!wanted) return;

    final token = await _messaging.token().timeout(timeout);
    if (token == null) return;
    _tokenChanges ??= _messaging.tokenChanged.listen((_) => update());
    final endpoint = '$gateway/push/fcm/$token';
    final hash = '${sha256.convert(utf8.encode(endpoint))}';
    final agent = AtomicAgent.fromSecret(account.secret);
    _registered = (agent: agent, endpoint: endpoint);

    final servers = await _servers();
    final known = state?.endpoint == hash ? state!.servers : <String, int>{};
    final now = _now().millisecondsSinceEpoch;
    bool isFresh(String server) {
      final age = now - (known[server] ?? 0);
      return age >= 0 && age < _again.inMilliseconds;
    }

    final done = {
      for (final server in servers)
        if (isFresh(server)) server: known[server]!,
    };
    await Future.wait([
      for (final server in servers)
        if (!done.containsKey(server))
          _send('POST', server, agent, endpoint).then((status) {
            // 404 and 405: an older server, which is asked again tomorrow.
            if (const {204, 404, 405}.contains(status)) done[server] = now;
          }),
      for (final server in known.keys)
        if (!servers.contains(server))
          _send('DELETE', server, agent, endpoint),
    ]);
    await prefs.setString(
        _registeredKey,
        jsonEncode({
          'agent': account.subject,
          'endpoint': hash,
          'servers': done,
        }));
  }

  /// Signed out, switched off or another account: the servers hear it when they
  /// can be reached. Without the token what they still send arrives nowhere.
  Future<void> _leave(SharedPreferences prefs, _Registered? state) async {
    final registered = _registered;
    if (state == null && registered == null) return;
    _registered = null;
    await prefs.setBool(_forgetKey, true);
    await prefs.remove(_registeredKey);
    if (registered == null || state == null) return;
    await Future.wait([
      for (final server in state.servers.keys)
        _send('DELETE', server, registered.agent, registered.endpoint),
    ]);
  }

  Future<bool> _forgetToken(SharedPreferences prefs) async {
    try {
      await _messaging.deleteToken().timeout(timeout);
      await prefs.remove(_forgetKey);
      return true;
    } catch (e) {
      debugPrint('Push: the token is not deleted yet (${e.runtimeType})');
      return false;
    }
  }

  /// The status, or null without an answer.
  Future<int?> _send(
      String method, String server, AtomicAgent agent, String endpoint) async {
    final client = _client();
    try {
      final url = '$server/push-devices';
      final request = http.Request(method, Uri.parse(url))
        ..headers.addAll({
          ...signedHeaders(url, agent),
          'Content-Type': 'application/json',
        })
        ..body = jsonEncode({'endpoint': endpoint});
      final status =
          (await client.send(request).timeout(timeout)).statusCode;
      if (!const {204, 404, 405}.contains(status)) {
        debugPrint('Push: $method at $server answered $status');
      }
      return status;
    } catch (e) {
      debugPrint('Push: $method at $server failed (${e.runtimeType})');
      return null;
    } finally {
      client.close();
    }
  }

  static _Registered? _read(SharedPreferences prefs) {
    final raw = prefs.getString(_registeredKey);
    if (raw == null) return null;
    final json = jsonDecode(raw) as Map<String, dynamic>;
    return (
      agent: json['agent'] as String,
      endpoint: json['endpoint'] as String,
      servers: (json['servers'] as Map).cast<String, int>(),
    );
  }

  /// With syncing in the background off, a push has nothing to start.
  static Future<bool> _notificationsWanted() async =>
      await Notifications.instance.isOn() && await BackgroundSync().isEnabled();

  /// The servers of the drives on this device, and the one in use.
  static Future<List<String>> _hostingServers() async => publicNodeOrigins([
        if (await AtomicSession.activeServer() case final server?) server,
        for (final drive in await AtomicClient.listDrives())
          if (AtomicClient.driveServer(drive) case final server?) server,
      ]);
}

typedef _Registered = ({
  String agent,
  String endpoint,
  Map<String, int> servers
});

/// [PushMessaging] over `firebase_messaging`. Starts Firebase at the first use.
class _FirebasePush implements PushMessaging {
  Future<FirebaseMessaging>? _started;

  Future<FirebaseMessaging> _start() async {
    try {
      return await (_started ??= _startFirebase());
    } catch (_) {
      _started = null;
      rethrow;
    }
  }

  static Future<FirebaseMessaging> _startFirebase() async {
    if (Firebase.apps.isEmpty) {
      await Firebase.initializeApp(options: PushConfig.options);
    }
    FirebaseMessaging.onBackgroundMessage(pushArrived);
    return FirebaseMessaging.instance;
  }

  @override
  Future<String?> token() async => (await _start()).getToken();

  @override
  Future<void> deleteToken() async => (await _start()).deleteToken();

  @override
  Stream<void> get tokenChanged => FirebaseMessaging.instance.onTokenRefresh;
}
