import 'dart:async';
import 'dart:convert';
import 'dart:math' as math;
import 'dart:typed_data';
import 'package:cryptography/cryptography.dart';
import 'package:http/http.dart' as http;
import 'identity_handback.dart';

part 'vault_backup.dart';

/// The portal mails no more sign-in links to new addresses without a bot
/// check, which only its own page can show. A [StateError] with the portal's
/// text, so it reads as any other refusal where it is only shown.
class AtomicBotCheckRequired extends StateError {
  AtomicBotCheckRequired(super.message);
}

/// The portal refused a request about a meeting: its HTTP [status], and the
/// `error_code` it gave, if any. A [StateError] with the portal's own words.
class AtomicPortalError extends StateError {
  AtomicPortalError(super.message, this.status, [this.code]);
  final int status;
  final String? code;
}

/// The code in the sign-in email expired, was used or was guessed wrong too
/// often: only a new email helps. The link in the old one may still work. A
/// [StateError] with a sentence fit to show.
class AtomicEmailCodeSpent extends StateError {
  AtomicEmailCodeSpent(super.message);
}

/// What makes the code in a sign-in email usable by this app and nowhere else
/// (see [AtomicAccountClient.requestEmailCode]). With the code it opens a
/// session, so it is kept in memory only and never printed.
class AtomicEmailCodeRequest {
  const AtomicEmailCodeRequest._(this._secret);
  final String _secret;
}

/// Explicit, provider-neutral account linking. Constructing this client never
/// makes a network request. Credentials stay bound to one HTTPS origin.
class AtomicAccountClient {
  /// The error text of a session the portal no longer accepts; callers renew
  /// the session when they see it.
  static const sessionExpired = 'Sign in again to continue';

  AtomicAccountClient(String provider, {http.Client? client})
      : origin = providerOrigin(provider),
        _http = client ?? http.Client();
  final Uri origin;
  final http.Client _http;
  String? _token;

  /// The `session_token` cookie value of an agent sign-in, the alternative to
  /// a linked device's bearer token.
  String? _cookie;
  bool get linked => _token != null || _cookie != null;

  /// The `session_token` cookie value when the session is a cookie one (an
  /// agent sign-in), for putting it in a web view; null for a bearer token.
  String? get sessionCookie => _cookie;

  static Uri providerOrigin(String input) {
    final uri = Uri.tryParse(input);
    if (uri == null ||
        uri.scheme != 'https' ||
        uri.host.isEmpty ||
        uri.userInfo.isNotEmpty ||
        uri.hasQuery ||
        uri.hasFragment ||
        (uri.path.isNotEmpty && uri.path != '/')) {
      throw ArgumentError('An account provider must be an HTTPS origin');
    }
    return uri.replace(path: '', query: null, fragment: null);
  }

  /// The portal's drives live on its dashboard (`?drive=<id>` selects one).
  static const drivesPath = '/dashboard';

  /// The portal's Drives page. The portal has no chrome-less mode, so the app
  /// hides its nav bar itself. [portal] must be an HTTPS origin.
  static Uri portalDrivesUrl(Uri portal, {String? drive}) =>
      providerOrigin(portal.toString()).replace(
          path: drivesPath,
          queryParameters: drive == null ? null : {'drive': drive});

  /// The portal a saved session belongs to.
  static Uri sessionOrigin(String saved) => providerOrigin(
      (jsonDecode(saved) as Map<String, dynamic>)['origin'] as String);

  /// Only the host credential store should persist this value, never UI/logs.
  String exportSession() => jsonEncode({
        'origin': origin.toString(),
        if (_token != null) 'token': _token else 'cookie': _cookie,
      });
  void restoreSession(String saved) {
    final data = jsonDecode(saved) as Map<String, dynamic>;
    final key = data['token'] is String ? 'token' : 'cookie';
    if (providerOrigin(data['origin'] as String) != origin ||
        data[key] is! String ||
        (data[key] as String).isEmpty) {
      throw StateError('This session belongs to another provider');
    }
    _token = key == 'token' ? data[key] as String : null;
    _cookie = key == 'cookie' ? data[key] as String : null;
  }

  void forgetSession() {
    _token = null;
    _cookie = null;
  }

  /// An agent as the portal names it. An older secret spells its agent as a
  /// page of a server (`https://atomicdata.dev/agents/<key>`), which the portal
  /// takes for one without an account.
  static String _agentName(String subject) {
    final key = RegExp(r'^https?://[^/]+/agents/([A-Za-z0-9+/_-]{43}=?)$')
        .firstMatch(subject)
        ?.group(1);
    return key == null
        ? subject
        : 'atomic:agent:${key.replaceAll('+', '-').replaceAll('/', '_')}';
  }

  /// Sign in with the Atomic agent, as the web app does: the portal issues a
  /// challenge, [sign] signs `"<challenge> <timestamp>"` with the agent key,
  /// and the portal answers 204 with a session cookie. Returns false when the
  /// agent is not an account's identity (no session is created); throws when
  /// the portal cannot be reached.
  Future<bool> signInWithAgent(
      String agentSubject, Future<String> Function(String message) sign) async {
    final issued = await _request('POST', 'auth/agent/challenge',
        authenticated: false,
        body: {'agent_subject': _agentName(agentSubject)});
    if (issued.statusCode != 200) return false;
    final challenge = _decode(issued.body);
    if (challenge is! Map ||
        challenge['nonce'] is! String ||
        challenge['challenge'] is! String) {
      return false;
    }
    final timestamp = DateTime.now().millisecondsSinceEpoch;
    final signature = await sign('${challenge['challenge']} $timestamp');
    final response = await _request('POST', 'auth/agent',
        query: {'if_linked': 'true'},
        authenticated: false,
        body: {
          'nonce': challenge['nonce'],
          'timestamp': timestamp,
          'signature': signature,
        });
    // Only 204 makes a session; 200 with signed_in:false means no account.
    if (response.statusCode != 204) return false;
    final cookie = _sessionCookieOf(response);
    if (cookie == null) return false;
    _token = null;
    _cookie = cookie;
    return true;
  }

  /// The `session_token` of a response's `set-cookie`, if it has one.
  static String? _sessionCookieOf(http.Response response) {
    final cookie = RegExp(r'(?:^|[\s,])session_token=([^;,\s]+)')
        .firstMatch(response.headers['set-cookie'] ?? '')
        ?.group(1);
    return cookie == null || cookie.isEmpty ? null : cookie;
  }

  /// Spends the single-use token of the mailed sign-in link (`/signin?token=`)
  /// at the portal, the way the portal's own page does, and keeps the session
  /// cookie it answers with. Throws a [StateError] with a sentence fit to
  /// show when the portal refuses (expired or already used) or cannot be
  /// reached; nothing is changed then.
  Future<void> loginWithLinkToken(String token) async {
    final response = await _request('POST', 'login',
        authenticated: false, body: {'token': token});
    if (response.statusCode == 401) {
      throw StateError('This sign-in link has expired or was already used');
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw StateError(_errorOf(response) ?? 'Could not sign in with the link');
    }
    _keepSessionOf(response);
  }

  void _keepSessionOf(http.Response response) {
    final cookie = _sessionCookieOf(response);
    if (cookie == null) {
      throw StateError('The portal did not start a session');
    }
    _token = null;
    _cookie = cookie;
  }

  /// Request the portal's normal email link without starting device pairing.
  /// Throws [AtomicBotCheckRequired] when only the portal's page can send it.
  ///
  /// The email has only a link. An app that shows a field for the code asks
  /// with [requestEmailCode] instead.
  Future<void> requestEmailSignIn(String email) async {
    await _requestEmail({'email': email.trim()});
  }

  /// As [requestEmailSignIn], with a 6-digit code next to the link, for an app
  /// that has a field to type it in ([loginWithEmailCode]). Null when this
  /// portal mails no codes: then the email has only the link.
  Future<AtomicEmailCodeRequest?> requestEmailCode(String email) async {
    final answer = await _requestEmail({'email': email.trim(), 'code': true});
    Object? request;
    try {
      final json = jsonDecode(answer);
      if (json is Map) request = json['code_request'];
    } on FormatException {
      // The email is on its way all the same.
    }
    return request is String && request.isNotEmpty
        ? AtomicEmailCodeRequest._(request)
        : null;
  }

  Future<String> _requestEmail(Map<String, dynamic> body) async {
    final response =
        await _request('POST', 'signup', authenticated: false, body: body);
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw _signupRefusal(response, 'Could not send the email');
    }
    return response.body;
  }

  /// Signs in with the [code] from the email that [request] asked for, and
  /// keeps the session, as [loginWithLinkToken] does for the link. Throws an
  /// [AtomicEmailCodeSpent] when the code is no use anymore, and a
  /// [StateError] with a sentence fit to show for a wrong code or a portal
  /// that cannot be reached; the person can then try again.
  Future<void> loginWithEmailCode(
      AtomicEmailCodeRequest request, String code) async {
    final response = await _request('POST', 'login/code',
        authenticated: false,
        body: {'code_request': request._secret, 'code': code});
    if (response.statusCode < 200 || response.statusCode >= 300) {
      // A refused code is told in our own words, which are translated; the
      // portal only knows English.
      if (response.statusCode == 410) {
        throw AtomicEmailCodeSpent(
            'This code no longer works. Ask for a new email.');
      }
      if (response.statusCode == 401) {
        throw StateError(
            'That code is not right. Check the email and try again.');
      }
      String? said;
      try {
        said = _errorOf(response);
      } on FormatException {
        // Not the portal's own answer; say it in our words.
      }
      throw StateError(said ?? 'Could not sign in with the code');
    }
    _keepSessionOf(response);
  }

  /// Asks the portal to create an account for [email] whose identity is the
  /// agent [agentSubject], proven by signing the portal's challenge (the same
  /// one as [signInWithAgent]). The portal mails a magic link; opening it
  /// creates the account, after which [signInWithAgent] succeeds. Returns the
  /// link when a development portal hands it back instead of mailing, else
  /// null. Throws a [StateError] with the portal's own words when it refuses.
  Future<String?> signUpWithAgent(String email, String agentSubject,
      Future<String> Function(String message) sign) async {
    final issued = await _request('POST', 'auth/agent/challenge',
        authenticated: false,
        body: {'agent_subject': _agentName(agentSubject)});
    final challenge = _decode(issued.body);
    if (issued.statusCode != 200 ||
        challenge is! Map ||
        challenge['nonce'] is! String ||
        challenge['challenge'] is! String) {
      throw StateError(_errorOf(issued) ?? 'Could not start the sign-up');
    }
    final timestamp = DateTime.now().millisecondsSinceEpoch;
    final signature = await sign('${challenge['challenge']} $timestamp');
    final response =
        await _request('POST', 'signup', authenticated: false, body: {
      'email': email.trim(),
      'agent': {
        'nonce': challenge['nonce'],
        'timestamp': timestamp,
        'signature': signature,
      },
    });
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw _signupRefusal(response, 'Could not create the account');
    }
    final json = _decode(response.body);
    return json is Map && json['magic_link'] is String
        ? json['magic_link'] as String
        : null;
  }

  StateError _signupRefusal(http.Response response, String fallback) {
    final message = _errorOf(response) ?? fallback;
    final json = _decode(response.body);
    return json is Map && json['code'] == 'bot_check_required'
        ? AtomicBotCheckRequired(message)
        : StateError(message);
  }

  String? _errorOf(http.Response response) {
    final json = _decode(response.body);
    return json is Map && json['error'] is String && json['error'] != ''
        ? json['error'] as String
        : null;
  }

  void close() => _http.close();

  /// Why a request got no answer, without the exception's text (it can
  /// carry the polling URL with its device_code): it took too long, or the
  /// connection failed (offline, DNS, TLS), named by the exception's kind.
  static String unreachable(Object error) => error is TimeoutException
      ? 'The account provider took too long to answer'
      : 'Could not reach the account provider (${error.runtimeType})';

  Future<http.Response> _request(String method, String path,
      {Map<String, dynamic>? body,
      Map<String, String>? query,
      Duration timeout = const Duration(seconds: 20),
      bool authenticated = true}) async {
    if (authenticated && !linked) throw StateError('Sign in first');
    final req = http.Request(
        method, origin.replace(path: '/api/$path', queryParameters: query))
      ..followRedirects = false
      ..headers['Accept'] = 'application/json';
    if (authenticated) _authorize(req);
    if (body != null) {
      req.headers['Content-Type'] = 'application/json';
      req.body = jsonEncode(body);
    }
    try {
      return await (() async =>
              http.Response.fromStream(await _http.send(req)))()
          .timeout(timeout);
    } catch (e) {
      // Network exceptions can contain the polling URL, including device_code.
      throw StateError(unreachable(e));
    }
  }

  /// A bearer token needs nothing more. A cookie session also names the portal
  /// as `Origin`, which the portal requires of cookie-authenticated writes.
  void _authorize(http.BaseRequest req) {
    if (_token != null) {
      req.headers['Authorization'] = 'Bearer $_token';
    } else {
      req.headers['Cookie'] = 'session_token=$_cookie';
      req.headers['Origin'] = origin.toString().replaceAll(RegExp(r'/$'), '');
    }
  }

  dynamic _decode(String body) {
    try {
      return jsonDecode(body);
    } catch (_) {
      throw const FormatException('Invalid account response');
    }
  }

  Map<String, dynamic> _object(http.Response response) {
    if (response.statusCode < 200 || response.statusCode >= 300) {
      if (response.statusCode == 401) {
        throw StateError(sessionExpired);
      }
      if (response.statusCode == 429) {
        throw StateError('Too many attempts. Try again shortly');
      }
      throw StateError('Account request failed (${response.statusCode})');
    }
    final value = _decode(response.body);
    if (value is! Map<String, dynamic>) {
      throw const FormatException('Invalid account response');
    }
    return value;
  }

  /// Start a link. With [handback] the request carries a fresh in-memory
  /// X25519 public key (`app_key`), so the browser can seal the identity to
  /// this app (see [AtomicIdentityHandback]); [pollLink] then opens it.
  Future<AtomicDeviceLink> requestLink(String deviceName,
      {bool handback = false}) async {
    final key = handback ? await AtomicIdentityHandback.create() : null;
    final data = _object(
        await _request('POST', 'device-link', authenticated: false, body: {
      'device_name': deviceName,
      if (key != null) 'app_key': key.appKey,
    }));
    return AtomicDeviceLink.fromJson(data, origin, handback: key);
  }

  /// Where the web app lives for a portal: `app.` before the portal's host,
  /// as `https://app.atomic.place` belongs to `https://atomic.place`.
  static Uri appOrigin(Uri portal) {
    final host = portal.host;
    return portal.replace(
        host: host.startsWith('app.') ? host : 'app.$host',
        path: '',
        query: null,
        fragment: null);
  }

  AtomicRecoveredIdentity? _handedBack;

  /// The identity the browser sealed to this app, once, after [pollLink]
  /// reported approval; null when the portal approved without one (an older
  /// portal), in which case [recoverIdentity] is the way on.
  AtomicRecoveredIdentity? takeHandedBackIdentity() {
    final identity = _handedBack;
    _handedBack = null;
    return identity;
  }

  Future<AtomicLinkProgress> pollLink(AtomicDeviceLink request) async {
    if (request.origin != origin) {
      throw StateError('Link belongs to another provider');
    }
    if (DateTime.now().isAfter(request.expiresAt)) {
      return AtomicLinkProgress.expired;
    }
    final response = await _request(
        'GET', 'device-link/${Uri.encodeComponent(request._deviceCode)}',
        authenticated: false);
    if (response.statusCode == 404) return AtomicLinkProgress.expired;
    final body = _object(response);
    if (body['state'] == 'approved') {
      final token = body['token'];
      if (token is! String || token.isEmpty) {
        throw const FormatException('Missing account session');
      }
      _token = token;
      final sealed = body['sealed_identity'];
      final key = request._handback;
      if (key != null && sealed is Map) {
        final opened = await key.openVerified(
            epk: sealed['epk'] as String,
            nonce: sealed['nonce'] as String,
            ciphertext: sealed['ciphertext'] as String);
        var address = '';
        try {
          final me = await account();
          address = '${me['address'] ?? me['email'] ?? ''}';
        } catch (_) {
          // Only a label; the identity is already verified.
        }
        _handedBack = AtomicRecoveredIdentity(
            subject: opened.subject,
            secret: opened.secret,
            address: address,
            drive: opened.drive);
      }
      return AtomicLinkProgress.approved;
    }
    if (body['state'] != 'pending') {
      throw const FormatException('Invalid link state');
    }
    return AtomicLinkProgress.pending;
  }

  Future<Map<String, dynamic>> account() async {
    final response = await _request('GET', 'me');
    // The portal answers a session it no longer knows with 204 (signed out),
    // not 401: an empty body is an expired session, not a broken reply.
    if (response.statusCode == 204) {
      throw StateError(sessionExpired);
    }
    return _object(response);
  }

  /// Recover the existing identity; never creates or replaces a user's backup.
  /// Passkey/code-only accounts must use their existing manual recovery path.
  Future<AtomicRecoveredIdentity> recoverIdentity() async {
    final me = await account();
    final response = await _request('GET', 'recovery-secret');
    if (response.statusCode == 404 || response.statusCode == 204) {
      throw const AtomicNoAssistedRecovery('This account has no backup yet.');
    }
    final data = _object(response);
    if (data['owner_email'] != me['email']) {
      throw StateError('Account backup belongs to another account');
    }
    if (data['format_version'] != 2 ||
        data['encryption_algorithm'] != 'AES-GCM') {
      throw const AtomicNoAssistedRecovery(
          'This account has an older backup the app cannot open.');
    }
    final wrappers = (data['wrappers'] as List?) ?? [];
    final wrapper = wrappers
        .whereType<Map<String, dynamic>>()
        .where((w) => w['wrapper_type'] == 'atomic-assisted')
        .firstOrNull;
    if (wrapper == null) {
      throw const AtomicNoAssistedRecovery();
    }
    final keyResponse =
        await _request('POST', 'recovery-secret/assisted-key', body: {
      'agent_subject': data['agent_subject'],
      'salt': wrapper['salt'],
    });
    if (keyResponse.statusCode == 403) {
      throw StateError('Sign in again in the browser to unlock this device');
    }
    // 410: the backup was made with a service key that has since been retired.
    if (keyResponse.statusCode == 410) {
      throw const AtomicNoAssistedRecovery(
          "This account's backup was made with a key that is no longer in use.");
    }
    final key = _object(keyResponse);
    final secret =
        await openAssistedEnvelope(data, wrapper, key['key'] as String);
    return AtomicRecoveredIdentity(
      subject: data['agent_subject'] as String,
      secret: secret,
      address: (me['address'] ?? me['email']) as String,
      drive: data['drive_subject'] as String?,
    );
  }

  Future<List<Map<String, dynamic>>> _list(String path, String key) async {
    final response = await _request('GET', path);
    if (response.statusCode != 200) {
      _object(response);
    }
    final data = _decode(response.body);
    final list = data is List
        ? data
        : data is Map
            ? data[key]
            : null;
    if (list is! List) throw const FormatException('Invalid account list');
    return list.map((e) => Map<String, dynamic>.from(e as Map)).toList();
  }

  Future<List<Map<String, dynamic>>> devices() => _list('devices', 'devices');

  /// The account's included AI: whether it is on, consent, the model and the
  /// credits left. Null when the portal offers none (404) or the session is not
  /// valid (401).
  Future<Map<String, dynamic>?> aiStatus() async {
    final response = await _request('GET', 'ai/status');
    if (response.statusCode == 404 || response.statusCode == 401) return null;
    return _object(response);
  }

  /// A LiveKit access token for a video call in [room] (64 lowercase hex
  /// characters: the sha256 of the meeting's subject, as the web app derives
  /// it), with [name] as what the others see. Free for every signed-in
  /// account. Null when this portal runs no LiveKit (404, 503) or the session
  /// is not valid (401): the call then goes peer-to-peer. Throws on other
  /// errors and when the portal cannot be reached.
  ///
  /// With [access], the signed statement of the server that hosts the meeting,
  /// the request names the meeting by that instead of [room], and every refusal
  /// throws an [AtomicPortalError]. [AtomicMeetingAccess] does all of this.
  Future<({String url, String token})?> livekitToken(String room,
      {String name = '', Map<String, String>? access}) async {
    final response = await _request('POST', 'meetings/livekit-token',
        body: {..._meeting(room, access), 'name': name},
        timeout: const Duration(seconds: 8));
    if (access != null) _checkMeeting(response, 'Could not join the call');
    if (const {401, 404, 503}.contains(response.statusCode)) return null;
    final data = _object(response);
    final url = data['url'];
    final token = data['token'];
    if (url is! String || token is! String || url.isEmpty || token.isEmpty) {
      throw const FormatException('Invalid account response');
    }
    return (url: url, token: token);
  }

  static Map<String, dynamic> _meeting(
          String room, Map<String, String>? access) =>
      access == null ? {'room': room} : {'access': access};

  void _checkMeeting(http.Response response, String otherwise) {
    if (response.statusCode < 400) return;
    Object? code;
    try {
      code = (jsonDecode(response.body) as Map)['error_code'];
    } catch (_) {
      // Not from the portal itself.
    }
    throw AtomicPortalError(_errorOf(response) ?? otherwise,
        response.statusCode, code is String ? code : null);
  }

  /// A single-use code for the statement of [livekitToken]'s `access`.
  Future<String> meetingNonce() async {
    final response = await _request('POST', 'meetings/nonce',
        timeout: const Duration(seconds: 8));
    _checkMeeting(response, 'Could not ask for access');
    final nonce = _object(response)['nonce'];
    if (nonce is! String || nonce.isEmpty) {
      throw const FormatException('Invalid account response');
    }
    return nonce;
  }

  /// Where an encoder (the AV system of a meeting hall) pushes RTMP into the
  /// call of [room] (see [livekitToken] for the room). A room keeps one
  /// ingress, so asking again gives the same key; [reset] replaces it with a
  /// new one. [name] is how the stream shows in the call. Null when this
  /// portal runs no ingress (404, 503) or the session is not valid (401).
  /// Throws on other errors, with the portal's own words when it gives them.
  Future<AtomicMeetingIngress?> meetingIngress(String room,
      {String name = '',
      bool reset = false,
      Map<String, String>? access}) async {
    final response = await _request('POST', 'meetings/ingress',
        body: {
          ..._meeting(room, access),
          if (name.isNotEmpty) 'name': name,
          'reset': reset
        },
        timeout: const Duration(seconds: 15));
    if (access == null && const {401, 404, 503}.contains(response.statusCode)) {
      return null;
    }
    _checkMeeting(response, 'Could not set up the stream');
    return AtomicMeetingIngress.fromJson(_object(response));
  }

  /// Starts recording the call of [room]: one MP4, and with [live] also a
  /// broadcast that anyone with [AtomicMeetingRecording.liveUrl] watches,
  /// and rewinds, while it runs. A recording needs this account in the call;
  /// a broadcast may also start with only a hall's stream in it (see
  /// [meetingIngress]). Null when this portal records nothing (404, 503) or
  /// the session is not valid (401). Throws with the portal's own words when
  /// it refuses, such as when the meeting is already being recorded.
  Future<AtomicMeetingRecording?> startMeetingRecording(String room,
      {bool live = false, Map<String, String>? access}) async {
    final response = await _request('POST', 'meetings/recording/start',
        body: {..._meeting(room, access), if (live) 'live': true},
        timeout: const Duration(seconds: 25));
    if (access == null && const {401, 404, 503}.contains(response.statusCode)) {
      return null;
    }
    _checkMeeting(response, 'Could not start the recording');
    return AtomicMeetingRecording.fromJson(_object(response));
  }

  /// Ends the recording [egressId] that this account started, or with [access]
  /// (see [livekitToken]) one of that meeting. The MP4 is complete a few
  /// seconds later; its subtitles follow after a while.
  Future<void> stopMeetingRecording(String egressId,
      {Map<String, String>? access}) async {
    final response = await _request('POST', 'meetings/recording/stop',
        body: {'egressId': egressId, if (access != null) 'access': access},
        timeout: const Duration(seconds: 25));
    if (response.statusCode != 401 || access != null) {
      _checkMeeting(response, 'Could not stop the recording');
    }
    _object(response);
  }

  /// The account's AI credits, from the same `ai/status` the web Sync page
  /// reads. Null when the portal offers none (404/401) or AI is off for the
  /// account. Throws when the portal cannot be reached.
  Future<AtomicAiCredits?> aiCredits() async {
    final status = await aiStatus();
    if (status == null) return null;
    final credits = AtomicAiCredits.fromJson(status);
    return credits.enabled ? credits : null;
  }

  /// The account's AI usage this period: totals per model and per chat, and
  /// the latest requests. Null when the portal offers none (404) or the
  /// session is not valid (401).
  Future<AtomicAiUsage?> aiUsage() async {
    final response = await _request('GET', 'ai/usage');
    if (response.statusCode == 404 || response.statusCode == 401) return null;
    return AtomicAiUsage.fromJson(_object(response));
  }

  /// Every model the account may choose (`ai/models`): the curated ones
  /// first, then the provider's whole catalogue. Null when the portal offers
  /// none (404, an older portal) or the session is not valid (401).
  Future<List<AtomicAiModel>?> aiModels() async {
    final response = await _request('GET', 'ai/models');
    if (response.statusCode == 404 || response.statusCode == 401) return null;
    return AtomicAiModel.listFrom(_object(response)['models']);
  }

  /// Accept the included-AI terms for this account.
  Future<Map<String, dynamic>> aiConsent() async =>
      _object(await _request('POST', 'ai/consent', body: {'accepted': true}));

  /// Whether the account may transcribe speech (`enabled`) and the credits
  /// left (`remaining_micros`). Null when the portal offers none (404) or the
  /// session is not valid (401).
  Future<Map<String, dynamic>?> voiceStatus() async {
    final response = await _request('GET', 'ai/voice/status');
    if (response.statusCode == 404 || response.statusCode == 401) return null;
    return _object(response);
  }

  /// Transcribes [wav] (16-bit mono PCM WAV, as the data-browser sends it)
  /// with the account's Whisper, paid from its credits. [language] is an
  /// ISO-639-1 hint; null lets Whisper detect it. Returns the text, empty when
  /// nothing was heard. Throws [AtomicVoiceError].
  Future<String> transcribe(Uint8List wav, {String? language}) async {
    if (!linked) throw const AtomicVoiceError(AtomicVoiceFailure.notLinked);
    final http.Response response;
    try {
      response = await _request('POST', 'ai/voice',
          timeout: const Duration(seconds: 60),
          body: {
            'kind': 'transcribe',
            'data': base64Encode(wav),
            'accepted': true,
            if (language != null && language.isNotEmpty) 'language': language,
          });
    } catch (_) {
      throw const AtomicVoiceError(AtomicVoiceFailure.offline);
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      var message = '';
      try {
        final json = jsonDecode(response.body);
        if (json is Map && json['error'] is String) {
          message = json['error'] as String;
        }
      } catch (_) {}
      final failure = switch (response.statusCode) {
        401 => AtomicVoiceFailure.notLinked,
        402 => AtomicVoiceFailure.noCredits,
        _ when message.toLowerCase().contains('credit') =>
          AtomicVoiceFailure.noCredits,
        _ => AtomicVoiceFailure.server,
      };
      throw AtomicVoiceError(failure, message: message);
    }
    final json = _decode(response.body);
    final text = json is Map ? json['text'] : null;
    return text is String ? text.trim() : '';
  }

  /// One streamed answer from the account's included AI: the text deltas of an
  /// OpenAI-compatible `chat/completions` stream. Throws with the portal's own
  /// message when it refuses (no credits, no consent).
  Stream<String> chatCompletion(
    List<Map<String, String>> messages, {
    required String model,
  }) =>
      completionText(chatCompletionChunks(messages, model: model));

  /// One streamed answer from the account's included AI, chunk by chunk: the
  /// decoded JSON of each `data:` line of the OpenAI-compatible
  /// `chat/completions` stream (`choices[0].delta` with `content` and
  /// `tool_calls`, `finish_reason`, `usage`). [messages] may carry tool calls
  /// and results, [tools] the functions the model may call (the portal
  /// passes them on; the caller runs them). [chat], the subject of the chat
  /// it is for, is sent as `X-Atomic-Chat`. Throws with the portal's own
  /// message when it refuses, and on an error chunk.
  Stream<Map<String, dynamic>> chatCompletionChunks(
    List<Map<String, dynamic>> messages, {
    required String model,
    List<Map<String, dynamic>>? tools,
    String? chat,
  }) async* {
    if (!linked) throw StateError('Sign in first');
    final request =
        http.Request('POST', origin.replace(path: '/api/ai/chat/completions'))
          ..followRedirects = false
          ..headers['Content-Type'] = 'application/json'
          ..headers['Accept'] = 'text/event-stream'
          // The chat this answer belongs to, for the portal's usage per chat.
          ..headers.addAll(
              chat == null ? const {} : {'X-Atomic-Chat': Uri.encodeFull(chat)})
          ..body = jsonEncode({
            'model': model,
            'messages': messages,
            'stream': true,
            if (tools != null && tools.isNotEmpty) ...{
              'tools': tools,
              'tool_choice': 'auto',
            },
          });
    _authorize(request);
    final http.StreamedResponse response;
    try {
      response = await _http.send(request).timeout(const Duration(seconds: 30));
    } catch (e) {
      throw StateError(unreachable(e));
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      final body = await response.stream.bytesToString();
      var message = 'Included AI is unavailable (${response.statusCode})';
      try {
        final json = jsonDecode(body);
        if (json is Map && json['error'] is String) {
          message = json['error'] as String;
        }
      } catch (_) {}
      if (response.statusCode == 401) message = sessionExpired;
      throw StateError(message);
    }
    yield* parseCompletionChunks(response.stream.transform(utf8.decoder));
  }

  /// The text deltas of a server-sent-events completion stream.
  static Stream<String> parseCompletionStream(Stream<String> chunks) =>
      completionText(parseCompletionChunks(chunks));

  /// The text deltas of decoded completion chunks.
  static Stream<String> completionText(
      Stream<Map<String, dynamic>> chunks) async* {
    await for (final json in chunks) {
      final choices = json['choices'];
      final delta = choices is List && choices.isNotEmpty
          ? (choices.first as Map)['delta']
          : null;
      final text = delta is Map ? delta['content'] : null;
      if (text is String && text.isNotEmpty) yield text;
    }
  }

  /// The decoded JSON chunks of a server-sent-events completion stream, up
  /// to `[DONE]`. Comments (`: OPENROUTER PROCESSING`) and lines that are not
  /// JSON are skipped; an error chunk throws.
  static Stream<Map<String, dynamic>> parseCompletionChunks(
      Stream<String> chunks) async* {
    var buffer = '';
    await for (final chunk in chunks) {
      buffer += chunk;
      while (true) {
        final newline = buffer.indexOf('\n');
        if (newline < 0) break;
        final line = buffer.substring(0, newline).trim();
        buffer = buffer.substring(newline + 1);
        if (!line.startsWith('data:')) continue;
        final data = line.substring(5).trim();
        if (data == '[DONE]') return;
        Object? json;
        try {
          json = jsonDecode(data);
        } on FormatException {
          // A keep-alive comment or a partial line: nothing to show.
          continue;
        }
        if (json is! Map) continue;
        final error = json['error'];
        if (error != null) {
          throw StateError(error is Map
              ? '${error['message'] ?? 'Included AI failed'}'
              : '$error');
        }
        yield Map<String, dynamic>.from(json);
      }
    }
  }

  /// Cloud Vault enrollments: one blind, encrypted backup per drive.
  Future<List<Map<String, dynamic>>> vaultDrives() =>
      _list('cloud-vault/drives', 'drives');
  Future<List<Map<String, dynamic>>> enrollments() =>
      _list('sync-enrollments', 'enrollments');

  /// Asks the portal to mail [address], the account's own address, a link that
  /// confirms deleting the account. Nothing is deleted until the person
  /// confirms on the page behind it. Throws [AtomicAccountDeletionError].
  ///
  /// The portal takes this from a [sessionCookie] only: it refuses the bearer
  /// token of a linked device (403).
  Future<void> requestAccountDeletion(String address) async {
    if (!linked) {
      throw const AtomicAccountDeletionError(
          AtomicAccountDeletionFailure.signedOut);
    }
    final http.Response response;
    try {
      response = await _request('DELETE', 'account',
          body: {'confirm_email': address.trim()});
    } catch (_) {
      throw const AtomicAccountDeletionError(
          AtomicAccountDeletionFailure.offline);
    }
    final status = response.statusCode;
    if (status >= 200 && status < 300) return;
    throw AtomicAccountDeletionError(switch (status) {
      400 => AtomicAccountDeletionFailure.wrongAddress,
      401 => AtomicAccountDeletionFailure.signedOut,
      403 => AtomicAccountDeletionFailure.browserOnly,
      409 => AtomicAccountDeletionFailure.inProgress,
      _ => AtomicAccountDeletionFailure.server,
    });
  }

  /// Pure authenticated decryption, compatible with the browser's WebCrypto
  /// envelope-v2. AES-GCM stores the 16-byte tag after the ciphertext.
  static Future<String> openAssistedEnvelope(Map<String, dynamic> envelope,
      Map<String, dynamic> wrapper, String encodedKey) async {
    Future<List<int>> open(String cipher, String nonce, List<int> key) async {
      final bytes = base64Decode(cipher);
      final iv = base64Decode(nonce);
      if (bytes.length < 16 || iv.length != 12 || key.length != 32) {
        throw const FormatException('Invalid encrypted identity');
      }
      return AesGcm.with256bits().decrypt(
          SecretBox(bytes.sublist(0, bytes.length - 16),
              nonce: iv, mac: Mac(bytes.sublist(bytes.length - 16))),
          secretKey: SecretKey(key));
    }

    try {
      final dek = await open(wrapper['wrapped_dek'] as String,
          wrapper['wrap_nonce'] as String, base64Decode(encodedKey));
      return utf8.decode(await open(envelope['encrypted_secret'] as String,
          envelope['nonce'] as String, dek));
    } catch (_) {
      throw StateError('Your account could not unlock this backup');
    }
  }
}

/// Why a transcription did not happen.
enum AtomicVoiceFailure { notLinked, noCredits, offline, server }

class AtomicVoiceError implements Exception {
  const AtomicVoiceError(this.failure, {this.message = ''});
  final AtomicVoiceFailure failure;

  /// The portal's own words, when it gave any.
  final String message;

  @override
  String toString() => 'AtomicVoiceError($failure)';
}

/// Why the mail that confirms deleting an account was not sent.
enum AtomicAccountDeletionFailure {
  /// A deletion was confirmed before and is still running.
  inProgress,

  /// The portal no longer takes the session.
  signedOut,

  /// The portal does not take this from this app's kind of session.
  browserOnly,
  wrongAddress,
  offline,
  server,
}

class AtomicAccountDeletionError implements Exception {
  const AtomicAccountDeletionError(this.failure);
  final AtomicAccountDeletionFailure failure;

  @override
  String toString() => 'AtomicAccountDeletionError($failure)';
}

enum AtomicLinkProgress { pending, approved, expired }

/// The account's identity can't be recovered by the app: there is no backup,
/// or it has no usable server-assisted wrapper, so only its recovery code or
/// passkey opens it, in the browser. Restoring there once adds the wrapper.
/// The app asks for the secret instead.
class AtomicNoAssistedRecovery implements Exception {
  final String reason;

  const AtomicNoAssistedRecovery(
      [this.reason = "This account's backup can't be opened in the app yet."]);

  @override
  String toString() => '$reason Paste your Atomic secret, or open your '
      'identity once in the web app of your account and try again.';
}

class AtomicDeviceLink {
  AtomicDeviceLink.fromJson(Map<String, dynamic> data, this.origin,
      {AtomicIdentityHandback? handback})
      : _handback = handback,
        _deviceCode = data['device_code'] as String,
        userCode = data['user_code'] as String,
        interval = Duration(seconds: (data['interval'] as int).clamp(1, 3600)),
        expiresAt = DateTime.now().add(
            Duration(seconds: (data['expires_in'] as int).clamp(1, 3600))) {
    if (_deviceCode.isEmpty || userCode.isEmpty) {
      throw const FormatException('Invalid device link');
    }
  }
  final Uri origin;
  final String _deviceCode, userCode;
  final Duration interval;
  final DateTime expiresAt;
  final AtomicIdentityHandback? _handback;

  /// Whether the browser is asked to hand the identity back.
  bool get wantsIdentity => _handback != null;
  Uri get approvalUrl =>
      origin.replace(path: '/link', queryParameters: {'code': userCode});

  /// [approvalUrl], where the portal first mails [email] a sign-in link by
  /// itself when nobody is signed in there.
  Uri emailApprovalUrl(String email) => approvalUrl.replace(
      queryParameters: {'code': userCode, 'via': 'email', 'email': email});

  /// The web app page that sends the identity to this app. [appOrigin] is
  /// [AtomicAccountClient.appOrigin] of the portal.
  Uri sendIdentityUrl(Uri appOrigin) => appOrigin
      .replace(path: '/app/send-identity', queryParameters: {'code': userCode});
}

/// Carries a credential: deliberately has no Debug/toString serialization.
class AtomicRecoveredIdentity {
  AtomicRecoveredIdentity(
      {required this.subject,
      required this.secret,
      required this.address,
      this.drive});
  final String subject, secret;

  /// The account's address; empty when the person signed in with a secret key,
  /// which names no account.
  final String address;
  final String? drive;
}

/// A model the account may use for the included AI, as `ai/status` lists it
/// in `models` (the first is the default). Prices are the provider ceilings
/// in USD per million tokens, 0 when not given.
class AtomicAiModel {
  const AtomicAiModel({
    required this.id,
    this.label = '',
    this.maxPrompt = 0,
    this.maxCompletion = 0,
    this.context = 0,
  });

  factory AtomicAiModel.fromJson(Map<String, dynamic> json) => AtomicAiModel(
        id: json['id'] as String? ?? '',
        label: json['label'] as String? ?? '',
        maxPrompt: (json['max_prompt'] as num?)?.toDouble() ?? 0,
        maxCompletion: (json['max_completion'] as num?)?.toDouble() ?? 0,
        context: (json['context'] as num?)?.toInt() ?? 0,
      );

  /// The models of a status' `models`; empty when it lists none.
  static List<AtomicAiModel> listFrom(Object? raw) => [
        if (raw is List)
          for (final m in raw)
            if (m is Map && m['id'] is String && (m['id'] as String).isNotEmpty)
              AtomicAiModel.fromJson(Map<String, dynamic>.from(m)),
      ];

  final String id;
  final String label;
  final double maxPrompt, maxCompletion;

  /// The context window in tokens, 0 when not given.
  final int context;

  /// The name to show: the label, else the id.
  String get name => label.isEmpty ? id : label;

  /// `$0.5 in, $3 out per 1M tokens`; empty when no price is given.
  String get priceHint {
    if (maxPrompt <= 0 && maxCompletion <= 0) return '';
    String usd(double v) =>
        '\$${v.toStringAsFixed(2).replaceFirst(RegExp(r'\.?0+$'), '')}';
    return '${usd(maxPrompt)} in, ${usd(maxCompletion)} out per 1M tokens';
  }
}

/// The account's included-AI credits, as the portal's `ai/status` reports
/// them. Amounts are micros; one credit is 1000 micros.
class AtomicAiCredits {
  const AtomicAiCredits({
    required this.enabled,
    required this.allowanceMicros,
    required this.remainingMicros,
    this.purchasedMicros = 0,
    this.purchasesEnabled = false,
    this.resetsAt,
    this.usedMicros = 0,
    this.grantedMicros = 0,
    this.model = '',
    this.models = const [],
    this.allModels = false,
  });

  factory AtomicAiCredits.fromJson(Map<String, dynamic> json) {
    int n(String key) => (json[key] as num?)?.toInt() ?? 0;
    final resets = (json['resets_at'] as num?)?.toInt();
    return AtomicAiCredits(
      enabled: json['enabled'] == true,
      allowanceMicros: n('allowance_micros'),
      remainingMicros: n('remaining_micros'),
      purchasedMicros: n('purchased_remaining_micros'),
      purchasesEnabled: json['purchases_enabled'] == true,
      resetsAt: resets == null
          ? null
          : DateTime.fromMillisecondsSinceEpoch(resets * 1000, isUtc: true),
      usedMicros: n('used_micros'),
      grantedMicros: n('granted_micros'),
      model: json['model'] as String? ?? '',
      models: AtomicAiModel.listFrom(json['models']),
      allModels: json['all_models'] == true,
    );
  }

  final bool enabled;
  final int allowanceMicros;

  /// Monthly and purchased credits together.
  final int remainingMicros;
  final int purchasedMicros;
  final bool purchasesEnabled;
  final DateTime? resetsAt;

  /// Used this period, and granted this period (the allowance and what was
  /// given on top of it).
  final int usedMicros, grantedMicros;

  /// The default model, and the ones that may be chosen (empty when the
  /// portal does not say: only the default).
  final String model;
  final List<AtomicAiModel> models;

  /// Whether any model of the provider may be chosen (see
  /// [AtomicAccountClient.aiModels]), not only [models].
  final bool allModels;

  /// Whole credits left, as the web app shows them.
  int get remaining => remainingMicros ~/ 1000;
  int get allowance => allowanceMicros ~/ 1000;
  int get purchased => purchasedMicros ~/ 1000;
  int get used => usedMicros ~/ 1000;
}

/// Tokens and cost of one model or one chat in a period (`ai/usage`).
class AtomicAiUsageTotal {
  const AtomicAiUsageTotal({
    required this.id,
    this.requests = 0,
    this.costMicros = 0,
    this.pendingMicros = 0,
    this.promptTokens = 0,
    this.completionTokens = 0,
  });

  factory AtomicAiUsageTotal.fromJson(Map<String, dynamic> json) {
    int n(String key) => (json[key] as num?)?.toInt() ?? 0;
    return AtomicAiUsageTotal(
      id: json['id'] as String? ?? '',
      requests: n('requests'),
      costMicros: n('cost_micros'),
      pendingMicros: n('pending_micros'),
      promptTokens: n('prompt_tokens'),
      completionTokens: n('completion_tokens'),
    );
  }

  /// The model id or the chat's subject.
  final String id;
  final int requests, costMicros, pendingMicros;
  final int promptTokens, completionTokens;

  /// Whole credits spent (settled requests only).
  int get credits => costMicros ~/ 1000;
}

/// The portal's `ai/usage`: totals per model and per chat for the period.
class AtomicAiUsage {
  const AtomicAiUsage({this.models = const [], this.chats = const []});

  factory AtomicAiUsage.fromJson(Map<String, dynamic> json) {
    List<AtomicAiUsageTotal> totals(Object? raw) => [
          if (raw is List)
            for (final t in raw)
              if (t is Map)
                AtomicAiUsageTotal.fromJson(Map<String, dynamic>.from(t)),
        ];
    return AtomicAiUsage(
        models: totals(json['models']), chats: totals(json['chats']));
  }

  final List<AtomicAiUsageTotal> models, chats;
}

/// Where an encoder pushes into a meeting's call: [url] with [streamKey], or
/// both in one [streamUrl] for encoders that take a single address.
class AtomicMeetingIngress {
  const AtomicMeetingIngress(
      {required this.url, required this.streamKey, required this.streamUrl});
  final String url;
  final String streamKey;
  final String streamUrl;

  factory AtomicMeetingIngress.fromJson(Map<String, dynamic> json) {
    final url = json['url'], key = json['streamKey'];
    if (url is! String || key is! String || url.isEmpty || key.isEmpty) {
      throw const FormatException('Invalid account response');
    }
    final whole = json['streamUrl'];
    return AtomicMeetingIngress(
        url: url,
        streamKey: key,
        streamUrl: whole is String && whole.isNotEmpty
            ? whole
            : '${url.replaceFirst(RegExp(r'/+$'), '')}/$key');
  }
}

/// A recording that runs: stop it with [egressId]. [mediaUrl] is the MP4
/// once it ends, [transcriptUrl] its subtitles some time after; a broadcast
/// also has [liveUrl] (HLS), watchable while it runs and the whole recording
/// afterwards. [startedAt] is about where the recording's time 0 is.
class AtomicMeetingRecording {
  const AtomicMeetingRecording(
      {required this.egressId,
      required this.mediaUrl,
      required this.transcriptUrl,
      this.liveUrl,
      this.startedAt});
  final String egressId;
  final String mediaUrl;
  final String transcriptUrl;
  final String? liveUrl;
  final DateTime? startedAt;

  factory AtomicMeetingRecording.fromJson(Map<String, dynamic> json) {
    final id = json['egressId'], media = json['mediaUrl'];
    if (id is! String || media is! String || id.isEmpty || media.isEmpty) {
      throw const FormatException('Invalid account response');
    }
    final live = json['liveUrl'], at = json['startedAt'];
    return AtomicMeetingRecording(
        egressId: id,
        mediaUrl: media,
        transcriptUrl: json['transcriptUrl'] is String
            ? json['transcriptUrl'] as String
            : '',
        liveUrl: live is String && live.isNotEmpty ? live : null,
        startedAt: at is int
            ? DateTime.fromMillisecondsSinceEpoch(at, isUtc: true)
            : null);
  }
}
