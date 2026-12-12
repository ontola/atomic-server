import 'package:atomic_chat/atomic_chat.dart' show driveKey;
import 'package:atomic_sync_ui/atomic_sync_ui.dart' as shared;
import 'package:atomic_sync_flutter/atomic_sync_flutter.dart'
    show SecureAccountSessionStore;
import 'package:flutter/foundation.dart' show visibleForTesting;
import 'package:http/http.dart' as http;

import 'atomic_auth.dart';
import 'atomic_client.dart';
import 'session.dart' show createSecureStorage;
import 'sign_in_link.dart';

/// The portal has used both Unix seconds and milliseconds.
DateTime? vaultBackupTime(Object? value) {
  if (value is! num || !value.isFinite || value <= 0) return null;
  final ms = value > 100000000000 ? value : value * 1000;
  if (ms > 8640000000000000) return null;
  return DateTime.fromMillisecondsSinceEpoch(ms.toInt());
}

// Match atomic_lib::host::profiles::agent_key, including the two base64
// alphabets used by older and newer clients. Drive IDs are case sensitive.
String accountAgentKey(String subject) {
  final id = subject.trim().split(RegExp('[?#]')).first;
  final key = id.replaceFirst(
    RegExp(
        r'^(?:(?:atomic:|did:ad:)agent:|(?:https?://[^/]+|internal:(?:[^/]+:)?)/agents/)'),
    '',
  );
  if (key == id) return id;
  return key
      .replaceFirst(RegExp(r'=+$'), '')
      .replaceAll('-', '+')
      .replaceAll('_', '/');
}

/// The picker lists every enrolled drive. For sync history and restore,
/// both screens use the newest eligible backup belonging to this agent.
class VaultEnrollments {
  final drives = <Map<String, dynamic>>[];
  final byDrive = <String, ({DateTime? time, Map<String, dynamic> row})>{};

  VaultEnrollments(List<Map<String, dynamic>> rows, String? agent) {
    final owner = agent == null ? null : accountAgentKey(agent);
    for (final row in rows) {
      final status = row['status']?.toString().toLowerCase();
      if (status != 'active' && status != 'suspended') continue;
      final id = row['drive_subject'];
      if (id is! String) continue;
      drives.add(row);
      final subject = row['agent_subject'];
      final pseudonym = row['drive_pseudonym'];
      if (owner == null ||
          subject is! String ||
          accountAgentKey(subject) != owner ||
          !(id.startsWith('atomic:') || id.startsWith('did:ad:')) ||
          pseudonym is! String ||
          pseudonym.trim().isEmpty) {
        continue;
      }
      final key = driveKey(id);
      final time = vaultBackupTime(row['last_backup_at']);
      final previous = byDrive[key]?.time;
      // An enrollment can be on before its first backup completes.
      if (previous == null || (time != null && time.isAfter(previous))) {
        byDrive[key] = (time: time, row: row);
      }
    }
  }
}

/// What the person's managed account says about one workspace: the address it
/// belongs to, and whether Cloud Vault (encrypted backup) and Cloud Server
/// (a hosted, readable copy) are on for it.
class AccountSummary {
  const AccountSummary({
    required this.address,
    required this.portal,
    this.vault,
    this.server,
    this.vaultKnown = true,
    this.serverKnown = true,
  });

  final String address;
  final Uri portal;

  /// An unreadable enrollment must not look like the service is off.
  final bool vaultKnown;
  final bool serverKnown;

  /// The drive's Cloud Vault enrollment as the control plane reports it.
  final Map<String, dynamic>? vault;

  /// The drive's Cloud Server enrollment.
  final Map<String, dynamic>? server;
}

/// The linked account's session, kept by the shared secure store
/// (`SecureAccountSessionStore`): a bearer token or cookie for one portal.
class AccountStore {
  static shared.AtomicAccountSessionStore _store =
      SecureAccountSessionStore(storage: createSecureStorage());

  @visibleForTesting
  static set store(shared.AtomicAccountSessionStore store) => _store = store;

  static shared.AtomicAccountSessionStore get sessionStore => _store;
  static int _sessionRevision = 0;

  static Future<void> save(String session) {
    _sessionRevision++;
    return _store.save(session);
  }

  static Future<void> clear() {
    _sessionRevision++;
    return _store.clear();
  }

  static Future<String?> read() => _store.read();

  /// The portal agents sign in to when no portal is linked yet.
  static const defaultPortal = 'https://atomic.place';

  /// The agent the portal last refused to sign in, and when: not asked again
  /// for [_refusalLasts], so every chat opening is not a round trip, yet an
  /// account made since (in a browser, or by a link opened later) is found.
  static String? _attemptedAgent;
  static DateTime? _attemptedAt;
  static const _refusalLasts = Duration(minutes: 2);

  /// Asks the portal to mail [email] a link that creates the account with the
  /// active agent as its identity (no new identity, nothing is switched).
  /// Throws a [StateError] with the portal's words when refused.
  static Future<void> signUpWithAgent(String email,
      {String portal = defaultPortal}) async {
    final info = await AtomicClient.getActiveAgent();
    if (info == null) throw StateError('This device has no identity yet');
    final agent = AtomicAgent.fromSecret(info.secret);
    final client = shared.AtomicAccountClient(portal);
    try {
      await client.signUpWithAgent(email, agent.subject,
          (message) async => signMessage(message, agent.privateKeyB64));
      // Sign-in may have been refused before the account existed; let the
      // next look-up try it again.
      _attemptedAgent = null;
      _attemptedAt = null;
    } finally {
      client.close();
    }
  }

  /// Asks the person to confirm the identity reported by the temporary session
  /// before replacing the linked account.
  /// Returns false when [link] is not a sign-in link for [portal] (nothing is
  /// sent); throws a [StateError] with a sentence fit to show when the portal
  /// refuses it (expired, already used) or cannot be reached.
  static Future<bool> redeemSignInLink(String link,
      {required Future<bool> Function(String address) confirmAccount,
      String portal = defaultPortal,
      http.Client? client}) async {
    final revision = _sessionRevision;
    final parsed = SignInLink.parse(link,
        portal: shared.AtomicAccountClient.providerOrigin(portal));
    if (parsed == null) return false;
    final previous = await read();
    final account = shared.AtomicAccountClient(portal, client: client);
    try {
      await account.loginWithLinkToken(parsed.token);
      final me = await account.account();
      final address = me['address'] ?? me['email'];
      if (address is! String || address.trim().isEmpty) {
        throw StateError(
            'The portal could not identify the account for this link');
      }
      if (revision != _sessionRevision || !await confirmAccount(address)) {
        return false;
      }
      if (await read() != previous || revision != _sessionRevision) {
        return false;
      }
      await save(account.exportSession());
      // Whoever was refused before the account existed may sign in now.
      _attemptedAgent = null;
      _attemptedAt = null;
      return true;
    } finally {
      account.close();
    }
  }

  /// Signs the account in with the active agent when nothing is saved, the way
  /// the web app does, so an agent that is an account identity needs no link
  /// code. True when a session is now saved. Silent otherwise: no account, no
  /// agent or no network all leave things as they were, and a network failure
  /// is tried again on the next start.
  static Future<bool> signInWithAgent({String portal = defaultPortal}) async {
    try {
      final revision = _sessionRevision;
      if (await read() != null) return true;
      final info = await AtomicClient.getActiveAgent();
      if (info == null) return false;
      final at = _attemptedAt;
      if (_attemptedAgent == info.subject &&
          at != null &&
          DateTime.now().difference(at) < _refusalLasts) {
        return false;
      }
      final agent = AtomicAgent.fromSecret(info.secret);
      final client = shared.AtomicAccountClient(portal);
      try {
        final signedIn = await client.signInWithAgent(agent.subject,
            (message) async => signMessage(message, agent.privateKeyB64));
        // A refusal holds for a while; an unreachable portal throws below.
        _attemptedAgent = info.subject;
        _attemptedAt = DateTime.now();
        if (!signedIn ||
            await AtomicClient.activeAgentSubject() != info.subject ||
            await read() != null ||
            revision != _sessionRevision) {
          return false;
        }
        await save(client.exportSession());
        return true;
      } finally {
        client.close();
      }
    } catch (_) {
      return false;
    }
  }

  /// The saved session, if the portal no longer takes it (it expired or was
  /// signed out elsewhere: 401), is dropped and the agent signs in again,
  /// as on a fresh start. True when a new session is saved. A session that
  /// still works, or a portal that cannot be reached, leaves things as
  /// they are.
  static Future<bool> renewExpired() async {
    final saved = await read();
    if (saved == null) return false;
    final Uri origin;
    try {
      origin = shared.AtomicAccountClient.sessionOrigin(saved);
    } catch (_) {
      return false;
    }
    final client = shared.AtomicAccountClient(origin.toString())
      ..restoreSession(saved);
    try {
      await client.account();
      return false;
    } on StateError catch (e) {
      if (e.message != expiredMessage) return false;
    } catch (_) {
      return false;
    } finally {
      client.close();
    }
    if (await read() != saved) return false;
    await clear();
    _attemptedAgent = null;
    return signInWithAgent(portal: origin.toString());
  }

  /// What the account client says for a 401.
  @visibleForTesting
  static const expiredMessage = shared.AtomicAccountClient.sessionExpired;

  /// The `session_token` cookie that signs a web view in to [portal] as the
  /// active agent, or null when it cannot (no agent, not an account identity,
  /// unreachable). Reuses the saved session when it is a cookie one for this
  /// portal; otherwise does a fresh agent sign-in, because a bearer token from
  /// the link flow cannot become a cookie. Never throws, and never saves the
  /// result as the app's session.
  static Future<String?> portalCookie(Uri portal) async {
    try {
      final origin = shared.AtomicAccountClient.providerOrigin(
          portal.replace(path: '', query: null, fragment: null).toString());
      final saved = await read();
      if (saved != null) {
        try {
          final client = shared.AtomicAccountClient(origin.toString());
          try {
            client.restoreSession(saved);
            final cookie = client.sessionCookie;
            if (cookie != null) return cookie;
          } finally {
            client.close();
          }
        } catch (_) {
          // Another portal or a bearer token: sign in afresh below.
        }
      }
      final info = await AtomicClient.getActiveAgent();
      if (info == null) return null;
      final agent = AtomicAgent.fromSecret(info.secret);
      final client = shared.AtomicAccountClient(origin.toString());
      try {
        final ok = await client.signInWithAgent(agent.subject,
            (message) async => signMessage(message, agent.privateKeyB64));
        return ok ? client.sessionCookie : null;
      } finally {
        client.close();
      }
    } catch (_) {
      return null;
    }
  }

  /// The linked account's portal origin; null when none is linked.
  static Future<Uri?> portal() async {
    final saved = await read();
    return saved == null
        ? null
        : shared.AtomicAccountClient.sessionOrigin(saved);
  }

  /// The linked account's AI credits; null when no account is linked or the
  /// portal offers no included AI. Throws when the portal cannot be reached,
  /// so the caller can keep showing the last known balance.
  static Future<shared.AtomicAiCredits?> aiCredits() async {
    final saved = await read();
    if (saved == null) return null;
    final origin = shared.AtomicAccountClient.sessionOrigin(saved);
    final client = shared.AtomicAccountClient(origin.toString())
      ..restoreSession(saved);
    try {
      return await client.aiCredits();
    } finally {
      client.close();
    }
  }

  /// The linked account's AI usage this period; null when no account is
  /// linked or the portal has no usage report (older portals). Throws when
  /// the portal cannot be reached.
  static Future<shared.AtomicAiUsage?> aiUsage() async {
    final saved = await read();
    if (saved == null) return null;
    final origin = shared.AtomicAccountClient.sessionOrigin(saved);
    final client = shared.AtomicAccountClient(origin.toString())
      ..restoreSession(saved);
    try {
      return await client.aiUsage();
    } finally {
      client.close();
    }
  }

  /// Every model the linked account may choose; null when no account is
  /// linked or the portal has no list (older portals). Throws when the portal
  /// cannot be reached.
  static Future<List<shared.AtomicAiModel>?> aiModels() async {
    final saved = await read();
    if (saved == null) return null;
    final origin = shared.AtomicAccountClient.sessionOrigin(saved);
    final client = shared.AtomicAccountClient(origin.toString())
      ..restoreSession(saved);
    try {
      return await client.aiModels();
    } finally {
      client.close();
    }
  }

  /// The linked account's state for [drive]; null when no account is linked.
  /// Throws when it is linked but the portal cannot be read, so a failed read
  /// is not shown as "not linked".
  ///
  /// An expired session is renewed with this device's agent once; when that
  /// fails the session is gone and the account shows as not linked.
  static Future<AccountSummary?> summary(String? drive,
      {String? agent, bool renewed = false}) async {
    final saved = await read();
    if (saved == null) return null;
    final origin = shared.AtomicAccountClient.sessionOrigin(saved);
    final client = shared.AtomicAccountClient(origin.toString())
      ..restoreSession(saved);
    try {
      final Map<String, dynamic> me;
      try {
        me = await client.account();
      } on StateError catch (e) {
        if (renewed || e.message != expiredMessage) rethrow;
        await renewExpired();
        return await summary(drive, agent: agent, renewed: true);
      }
      final wanted = drive == null ? null : driveKey(drive);
      final linked = me['linked_agent'];
      final identity = agent ?? (linked is String ? linked : null);
      Future<List<Map<String, dynamic>>?> readEnrollments(
          Future<List<Map<String, dynamic>>> list) async {
        try {
          return await list;
        } catch (_) {
          return null;
        }
      }

      final vault = await readEnrollments(client.vaultDrives());
      final servers = await readEnrollments(client.enrollments());
      return AccountSummary(
        address: (me['address'] ?? me['email']) as String,
        portal: origin,
        vaultKnown: vault != null && wanted != null && identity != null,
        vault: vault == null
            ? null
            : VaultEnrollments(vault, identity).byDrive[wanted]?.row,
        serverKnown: servers != null && wanted != null,
        server: servers?.where((e) {
          final id = e['drive_subject'];
          return id is String &&
              driveKey(id) == wanted &&
              e['status']?.toString().toLowerCase() != 'disabled';
        }).firstOrNull,
      );
    } finally {
      client.close();
    }
  }
}
