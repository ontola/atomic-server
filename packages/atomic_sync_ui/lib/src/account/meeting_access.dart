import 'dart:async';
import 'dart:convert';

import 'package:cryptography/cryptography.dart';
import 'package:http/http.dart' as http;

import 'client.dart';

/// Why somebody cannot join, record or broadcast a meeting:
/// - [account]: not signed in to the account service.
/// - [refused]: no right of their own on the meeting.
/// - [later]: something did not work, which may pass.
enum AtomicCallRefusal { account, refused, later }

/// The call must not go on in another way, such as peer-to-peer.
class AtomicCallRefused implements Exception {
  const AtomicCallRefused(this.reason, [this.cause]);
  final AtomicCallRefusal reason;
  final Object? cause;
  @override
  String toString() =>
      'No call: ${reason.name}${cause == null ? '' : ' ($cause)'}';
}

/// What the page or app needs to join a call on a LiveKit server. With
/// [hosted] the meeting is on a Cloud Server, and there is no call when this
/// one does not connect.
typedef AtomicCallGrant = ({String url, String token, bool hosted});

/// The calls of meetings through the account service, the way the web app does
/// it: when a Cloud Server hosts the meeting's drive, that server signs a
/// statement about this person's right on the meeting, which goes with every
/// request. A meeting that no Cloud Server hosts is named by the hash of its
/// subject, as before.
///
/// [store] is the app's store call, `AtomicNode.embedCall`: it knows the drive
/// and signs with the agent. [account] gives a client signed in to the account
/// service, or null when nobody is; it is closed after use.
class AtomicMeetingAccess {
  AtomicMeetingAccess(
      {required String provider,
      required this.account,
      required this.store,
      http.Client Function()? httpClient})
      : _provider = AtomicAccountClient.providerOrigin(provider),
        _newHttp = httpClient ?? http.Client.new;

  final Future<AtomicAccountClient?> Function() account;
  final Future<String> Function(String method, String argsJson) store;
  final Uri _provider;
  final http.Client Function() _newHttp;

  static const _timeout = Duration(seconds: 8);

  /// The name of the call of a [meeting] that no Cloud Server hosts.
  static Future<String> roomOf(String meeting) async {
    final hash = await Sha256().hash(utf8.encode(meeting));
    return hash.bytes.map((b) => b.toRadixString(16).padLeft(2, '0')).join();
  }

  /// A grant to join the call of [meeting], with [name] as what the others
  /// see. Null: no Cloud Server hosts it and there is no LiveKit for it (not
  /// signed in, none offered, an error), so the call goes peer-to-peer. Throws
  /// [AtomicCallRefused] when there is no call.
  Future<AtomicCallGrant?> join(String meeting, String name) =>
      _run(meeting, 'read', (client, room, access) async {
        try {
          final grant =
              await client?.livekitToken(room, name: name, access: access);
          if (grant == null) return null;
          return (url: grant.url, token: grant.token, hosted: access != null);
        } catch (_) {
          if (access != null) rethrow;
          return null;
        }
      });

  /// [AtomicAccountClient.meetingIngress] for the call of [meeting].
  Future<AtomicMeetingIngress?> ingress(String meeting,
          {String name = '', bool reset = false}) =>
      _run(
          meeting,
          'write',
          (client, room, access) async => _signedIn(client)
              .meetingIngress(room, name: name, reset: reset, access: access));

  /// [AtomicAccountClient.startMeetingRecording] for the call of [meeting].
  Future<AtomicMeetingRecording?> record(String meeting, {bool live = false}) =>
      _run(
          meeting,
          'write',
          (client, room, access) async => _signedIn(client)
              .startMeetingRecording(room, live: live, access: access));

  /// Ends the recording [egressId] of [meeting]. Whoever started it always
  /// can, so that is tried first, without asking the drive's server.
  Future<void> stopRecording(String meeting, String egressId) async {
    final client = await _account();
    if (client == null) {
      throw const AtomicCallRefused(AtomicCallRefusal.account);
    }
    try {
      await client.stopMeetingRecording(egressId);
      return;
    } on AtomicPortalError catch (e) {
      if (e.status != 403 && e.status != 404) rethrow;
    } finally {
      client.close();
    }
    await _run<void>(
        meeting,
        'write',
        (client, room, access) =>
            _signedIn(client).stopMeetingRecording(egressId, access: access));
  }

  /// [account], where one that cannot be read is nobody signed in: a call that
  /// no Cloud Server hosts needs none.
  Future<AtomicAccountClient?> _account() async {
    try {
      return await account();
    } catch (_) {
      return null;
    }
  }

  static AtomicAccountClient _signedIn(AtomicAccountClient? client) =>
      client ?? (throw const AtomicCallRefused(AtomicCallRefusal.account));

  Future<T> _run<T>(
      String meeting,
      String right,
      Future<T> Function(AtomicAccountClient? client, String room,
              Map<String, String>? access)
          send) async {
    final web = _newHttp();
    AtomicAccountClient? client;
    try {
      final host = await _orLater(() => _hostOf(web, meeting));
      client = await _account();
      if (host == null) return await send(client, await roomOf(meeting), null);

      final signedIn = _signedIn(client);
      // A statement is short-lived: when the account service no longer takes
      // it, a new one is asked for, once.
      for (var retried = false;; retried = true) {
        final access = await _orLater(
            () => _statement(web, signedIn, host, meeting, right));
        try {
          return await send(signedIn, '', access);
        } on AtomicPortalError catch (e) {
          if (retried || e.code != 'meeting_access_invalid') {
            throw AtomicCallRefused(_refusalOf(e), e);
          }
        } on AtomicCallRefused {
          rethrow;
        } catch (e) {
          throw AtomicCallRefused(AtomicCallRefusal.later, e);
        }
      }
    } finally {
      client?.close();
      web.close();
    }
  }

  /// Whatever goes wrong in [ask] must not pass for "no Cloud Server".
  static Future<T> _orLater<T>(Future<T> Function() ask) async {
    try {
      return await ask();
    } on AtomicCallRefused {
      rethrow;
    } on AtomicPortalError catch (e) {
      throw AtomicCallRefused(_refusalOf(e), e);
    } catch (e) {
      throw AtomicCallRefused(AtomicCallRefusal.later, e);
    }
  }

  /// The origin of the Cloud Server that hosts the drive of [meeting]; null
  /// when none does.
  Future<String?> _hostOf(http.Client web, String meeting) async {
    final drive = jsonDecode(await store('driveOf', jsonEncode([meeting])));
    if (drive is! String || drive.isEmpty) {
      throw const AtomicCallRefused(
          AtomicCallRefusal.later, 'the drive of the meeting is not known');
    }
    for (final id in _spellings(drive)) {
      final response = await web.get(
          _provider.replace(
              path: '/api/drives/host', queryParameters: {'drive': id}),
          headers: {'Accept': 'application/json'}).timeout(_timeout);
      if (response.statusCode == 204) continue;
      final body =
          response.statusCode == 200 ? jsonDecode(response.body) : null;
      final origin = Uri.tryParse(body is Map && body['http_origin'] is String
          ? body['http_origin'] as String
          : '');
      if (origin == null || origin.scheme != 'https' || origin.host.isEmpty) {
        throw AtomicCallRefused(AtomicCallRefusal.later,
            'no usable host (HTTP ${response.statusCode})');
      }
      return origin.origin;
    }
    return null;
  }

  static List<String> _spellings(String drive) {
    const did = 'did:ad:', atomic = 'atomic:';
    return [
      drive,
      if (drive.startsWith(did)) '$atomic${drive.substring(did.length)}',
      if (drive.startsWith(atomic)) '$did${drive.substring(atomic.length)}',
    ];
  }

  Future<Map<String, String>> _statement(
      http.Client web,
      AtomicAccountClient client,
      String host,
      String meeting,
      String right) async {
    final nonce = await client.meetingNonce();
    final signed = jsonDecode(await store('accessStatementRequest',
        jsonEncode([host, meeting, right, nonce]))) as Map;
    final response =
        await web.get(Uri.parse(signed['url'] as String), headers: {
      'Accept': 'application/json',
      ...(signed['headers'] as Map).cast<String, String>(),
    }).timeout(_timeout);
    if (response.statusCode != 200) {
      throw AtomicCallRefused(
          response.statusCode == 401
              ? AtomicCallRefusal.refused
              : AtomicCallRefusal.later,
          'access statement: HTTP ${response.statusCode}');
    }
    final body = jsonDecode(response.body) as Map;
    return {
      'statement': body['statement'] as String,
      'signature': body['signature'] as String,
    };
  }

  static AtomicCallRefusal _refusalOf(AtomicPortalError e) => e.status == 401
      ? AtomicCallRefusal.account
      : e.code == 'meeting_right_required'
          ? AtomicCallRefusal.refused
          : AtomicCallRefusal.later;
}
