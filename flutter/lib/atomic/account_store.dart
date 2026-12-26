import 'dart:convert';

import 'package:atomic_sync_ui/atomic_sync_ui.dart' as shared;
import 'package:atomic_sync_flutter/atomic_sync_flutter.dart'
    show SecureAccountSessionStore;
import 'package:flutter/foundation.dart' show ValueNotifier, visibleForTesting;
import 'package:http/http.dart' as http;

import 'atomic_auth.dart';
import 'atomic_client.dart';
import 'node_origin.dart';
import 'session.dart' show AtomicSession, createSecureStorage;
import 'sign_in_link.dart';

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

  /// A successful lookup with no matching enrollment means off. A failed
  /// lookup says nothing about that service or the other service.
  final Map<String, dynamic>? vault;
  final Map<String, dynamic>? server;
  final bool vaultKnown;
  final bool serverKnown;

  static Future<AccountSummary> forDrive({
    required String address,
    required Uri portal,
    required String? drive,
    required Future<List<Map<String, dynamic>>> vaults,
    required Future<List<Map<String, dynamic>>> servers,
  }) async {
    Future<({bool known, Map<String, dynamic>? row})> lookup(
        Future<List<Map<String, dynamic>>> list) async {
      try {
        final rows = await list;
        if (drive == null || drive.isEmpty) return (known: false, row: null);
        final key = AtomicClient.driveKey(drive);
        final row = rows.where((e) {
          final id = e['drive_subject'];
          return id is String &&
              AtomicClient.driveKey(id) == key &&
              e['status'] != 'Disabled';
        }).firstOrNull;
        return (known: true, row: row);
      } catch (_) {
        return (known: false, row: null);
      }
    }

    final (vault, server) = await (lookup(vaults), lookup(servers)).wait;
    return AccountSummary(
      address: address,
      portal: portal,
      vault: vault.row,
      server: server.row,
      vaultKnown: vault.known,
      serverKnown: server.known,
    );
  }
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

  /// Bumped after [save] and [clear]: an account was linked or unlinked.
  /// Not by what writes to [sessionStore] itself (the sign-in screen).
  static final sessionChanges = ValueNotifier<int>(0);

  static Future<void> save(String session) async {
    _sessionRevision++;
    await _store.save(session);
    await AtomicSession.forgetGuest();
    sessionChanges.value++;
  }

  static Future<void> clear() async {
    _sessionRevision++;
    await _store.clear();
    sessionChanges.value++;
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
  ///
  /// The agent is no guest from here, also when the mail is never answered: an
  /// account may exist by now, and its work must not go along to another one by
  /// itself. It stays on this device, to switch back to.
  static Future<void> signUpWithAgent(String email,
      {String portal = defaultPortal,
      http.Client? httpClient,
      @visibleForTesting
      Future<({String subject, String secret})?> Function() identity =
          AtomicClient.activeIdentity}) async {
    final info = await identity();
    if (info == null) throw StateError('This device has no identity yet');
    final agent = AtomicAgent.fromSecret(info.secret);
    final client = shared.AtomicAccountClient(portal, client: httpClient);
    try {
      await client.signUpWithAgent(email, agent.subject,
          (message) async => signMessage(message, agent.privateKeyB64));
      await AtomicSession.forgetGuest();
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
  /// With [store] the session goes there and the linked account stays: an
  /// account that is being added next to it.
  static Future<bool> redeemSignInLink(String link,
      {required Future<bool> Function(String address) confirmAccount,
      shared.AtomicAccountSessionStore? store,
      String portal = defaultPortal,
      http.Client? client}) async {
    final revision = _sessionRevision;
    final parsed = SignInLink.parse(link,
        portal: shared.AtomicAccountClient.providerOrigin(portal));
    if (parsed == null) return false;
    final previous = await (store ?? _store).read();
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
      if (await (store ?? _store).read() != previous ||
          revision != _sessionRevision) {
        return false;
      }
      await _keepSession(account, store);
      return true;
    } finally {
      account.close();
    }
  }

  /// Signs in with the [code] of the sign-in email that [request] asked for
  /// and keeps the session as [redeemSignInLink] does. Without a question
  /// first: the code only works for the address that was typed in this app.
  /// False when another account came in meanwhile; throws a [StateError] with
  /// a sentence fit to show when the portal refuses.
  static Future<bool> redeemEmailCode(
      shared.AtomicEmailCodeRequest request, String code,
      {required shared.AtomicAccountClient client,
      shared.AtomicAccountSessionStore? store}) async {
    final revision = _sessionRevision;
    final previous = await (store ?? _store).read();
    await client.loginWithEmailCode(request, code);
    if (await (store ?? _store).read() != previous ||
        revision != _sessionRevision) {
      return false;
    }
    await _keepSession(client, store);
    return true;
  }

  static Future<void> _keepSession(shared.AtomicAccountClient account,
      shared.AtomicAccountSessionStore? store) async {
    if (store != null) return store.save(account.exportSession());
    await save(account.exportSession());
    // Whoever was refused before the account existed may sign in now.
    _attemptedAgent = null;
    _attemptedAt = null;
  }

  /// Signs the account in with the active agent when nothing is saved, the way
  /// the web app does, so an agent that is an account identity needs no link
  /// code. True when a session is now saved. Silent otherwise: no account, no
  /// agent or no network all leave things as they were, and a network failure
  /// is tried again on the next start. An answer that comes after the account
  /// was changed is dropped.
  static Future<bool> signInWithAgent(
      {String portal = defaultPortal,
      http.Client? httpClient,
      @visibleForTesting
      Future<({String subject, String secret})?> Function() identity =
          AtomicClient.activeIdentity}) async {
    try {
      if (await read() != null) return true;
      final revision = _sessionRevision;
      final info = await identity();
      if (info == null) return false;
      final at = _attemptedAt;
      if (_attemptedAgent == info.subject &&
          at != null &&
          DateTime.now().difference(at) < _refusalLasts) {
        return false;
      }
      final agent = AtomicAgent.fromSecret(info.secret);
      final client = shared.AtomicAccountClient(portal, client: httpClient);
      try {
        final signedIn = await client.signInWithAgent(agent.subject,
            (message) async => signMessage(message, agent.privateKeyB64));
        // A refusal holds for a while; an unreachable portal throws below.
        _attemptedAgent = info.subject;
        _attemptedAt = DateTime.now();
        if (!signedIn ||
            await AtomicSession.superseded(info.secret) ||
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
  static Future<bool> renewExpired({http.Client? httpClient}) async {
    final revision = _sessionRevision;
    final saved = await read();
    if (saved == null) return false;
    final Uri origin;
    try {
      origin = shared.AtomicAccountClient.sessionOrigin(saved);
    } catch (_) {
      return false;
    }
    final client =
        shared.AtomicAccountClient(origin.toString(), client: httpClient)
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
    // Another account, or another session of this one, was saved meanwhile.
    if (revision != _sessionRevision) return false;
    await clear();
    _attemptedAgent = null;
    return signInWithAgent(portal: origin.toString(), httpClient: httpClient);
  }

  /// Joins calls as the linked account. With no session saved, or one the
  /// portal no longer takes, the active agent signs in first.
  static Future<shared.AtomicMeetingAccess> meetingAccess() async {
    var provider = defaultPortal;
    try {
      provider = '${await portal() ?? defaultPortal}';
    } catch (_) {}
    return shared.AtomicMeetingAccess(
      provider: provider,
      store: AtomicClient.embedCall,
      account: () async {
        await renewExpired();
        await signInWithAgent();
        final saved = await read();
        return saved == null
            ? null
            : (shared.AtomicAccountClient(
                shared.AtomicAccountClient.sessionOrigin(saved).toString())
              ..restoreSession(saved));
      },
    );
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

  /// Asks the portal to mail [address] the link that confirms deleting the
  /// linked account. Throws [shared.AtomicAccountDeletionError].
  ///
  /// The portal refuses this from a device link's bearer token. This device
  /// then signs in with its own agent, as [portalCookie] does for the portal's
  /// pages, and only goes on when that is the same account.
  static Future<void> requestDeletion(String address,
      {http.Client? client,
      @visibleForTesting Future<String?> Function(Uri portal)? cookie}) async {
    const signedOut = shared.AtomicAccountDeletionError(
        shared.AtomicAccountDeletionFailure.signedOut);
    const browserOnly = shared.AtomicAccountDeletionError(
        shared.AtomicAccountDeletionFailure.browserOnly);
    final saved = await read();
    if (saved == null) throw signedOut;
    final origin = shared.AtomicAccountClient.sessionOrigin(saved);
    final account =
        shared.AtomicAccountClient(origin.toString(), client: client)
          ..restoreSession(saved);
    try {
      if (account.sessionCookie == null) {
        final Object? mine;
        try {
          final me = await account.account();
          mine = me['email'];
        } on StateError catch (e) {
          throw e.message == expiredMessage
              ? signedOut
              : const shared.AtomicAccountDeletionError(
                  shared.AtomicAccountDeletionFailure.offline);
        }
        final own = await (cookie ?? portalCookie)(origin);
        if (own == null) throw browserOnly;
        account.restoreSession(
            jsonEncode({'origin': origin.toString(), 'cookie': own}));
        Object? agents;
        try {
          agents = (await account.account())['email'];
        } catch (_) {
          throw browserOnly;
        }
        if (mine == null || agents != mine) throw browserOnly;
      }
      await account.requestAccountDeletion(address);
    } finally {
      account.close();
    }
  }

  /// The linked account's portal origin; null when none is linked.
  static Future<Uri?> portal() async {
    final saved = await read();
    return saved == null
        ? null
        : shared.AtomicAccountClient.sessionOrigin(saved);
  }

  /// Where the linked account's Cloud Server hosts [drive], or the one node
  /// that hosts all of the account's drives (`hostedDriveOrigin`, the web
  /// app's `resolveHostedDriveOrigin`). Null when no account is linked or the
  /// portal gives no answer within [timeout]; never throws.
  static Future<String?> hostedServer(String? drive,
      {Duration timeout = const Duration(seconds: 5),
      shared.AtomicAccountSessionStore? store}) async {
    try {
      final saved = await (store ?? _store).read();
      if (saved == null) return null;
      final origin = shared.AtomicAccountClient.sessionOrigin(saved);
      final client = shared.AtomicAccountClient(origin.toString())
        ..restoreSession(saved);
      try {
        final hosted =
            await client.hostedDriveOriginFor(drive, timeout: timeout);
        return hosted == null ? null : publicNodeOrigin(hosted);
      } finally {
        client.close();
      }
    } catch (_) {
      return null;
    }
  }

  /// Whether the linked account hosts [drive], for the Devices list. Unknown
  /// without an account, or when the portal gives no answer within [timeout].
  /// An expired session is renewed once, as [summary] does. Never throws.
  static Future<shared.DriveHosting> driveHosting(String drive,
      {Duration timeout = const Duration(seconds: 8),
      http.Client? client,
      bool renewed = false}) async {
    try {
      final saved = await read();
      if (saved == null) return const shared.DriveHosting.unknown();
      final origin = shared.AtomicAccountClient.sessionOrigin(saved);
      final account =
          shared.AtomicAccountClient(origin.toString(), client: client)
            ..restoreSession(saved);
      try {
        final hosting = shared.driveHostingOf(
            await account.enrollments().timeout(timeout), drive);
        final server = hosting.server;
        return server == null
            ? hosting
            : shared.DriveHosting.hosted(publicNodeOrigin(server));
      } on StateError catch (e) {
        if (renewed || e.message != expiredMessage || !await renewExpired()) {
          rethrow;
        }
        return await driveHosting(drive, timeout: timeout, renewed: true);
      } finally {
        account.close();
      }
    } catch (_) {
      return const shared.DriveHosting.unknown();
    }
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
      {bool renewed = false}) async {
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
        return await summary(drive, renewed: true);
      }
      return await AccountSummary.forDrive(
        address: (me['address'] ?? me['email']) as String,
        portal: origin,
        drive: drive,
        vaults: client.vaultDrives(),
        servers: client.enrollments(),
      );
    } finally {
      client.close();
    }
  }
}
