import 'dart:convert';

import 'package:atomic_sync_ui/atomic_sync_ui.dart'
    show normalizeServerUrl, parsePastedSecret, sameOrigin;
import 'package:atomic_sync_flutter/atomic_sync_flutter.dart'
    show AgentSecretStore, ArchivedAgents, sameAgent;
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart' show PlatformException;
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'node_origin.dart';

/// The app's secure storage.
///
/// On macOS it uses the legacy file-based login keychain, not the data
/// protection keychain: that one needs the `keychain-access-groups`
/// entitlement, which needs a provisioning profile, so an ad-hoc or
/// Developer-ID signed build without one fails every access with -34018
/// (errSecMissingEntitlement).
///
/// Android: flutter_secure_storage 9 kept the secrets in
/// EncryptedSharedPreferences. Version 10 moves them to its own ciphers on
/// first access. `resetOnError` is off (10 turns it on) so that a failed
/// move never wipes a secret. Go to 11 only after a release on 10: 11 cannot
/// read the old data.
FlutterSecureStorage createSecureStorage() => const FlutterSecureStorage(
      // ignore: deprecated_member_use
      aOptions: AndroidOptions(encryptedSharedPreferences: true, resetOnError: false),
      mOptions: MacOsOptions(
        usesDataProtectionKeychain: false,
        accessibility: KeychainAccessibility.unlocked,
      ),
    );

/// A sentence for a failed Keychain / secure storage call, in place of the
/// raw `PlatformException(...)` text.
String keychainErrorMessage(Object error) {
  if (error is PlatformException) {
    final code = error.code;
    final text = '${error.message}';
    if (code == '-34018' || text.contains('-34018') || code.contains('34018')) {
      return 'Couldn\u2019t access the Keychain';
    }
    return 'Couldn\u2019t access secure storage';
  }
  return 'Couldn\u2019t access secure storage';
}

/// Why a saved sign-in could not be used at start: said on the sign-in screen
/// instead of quietly showing the welcome screen as if nobody had signed in.
enum SecretProblem {
  /// Secure storage threw on read (a locked or reset Keychain, an Android
  /// keystore whose key was invalidated, an OEM keystore bug).
  unreadable,

  /// This device was signed in, but the secret is gone from secure storage:
  /// a backup restored onto a new phone (the keystore key does not travel),
  /// a changed screen lock, cleared credentials.
  missing,

  /// The last sign-in could not be written to secure storage at all.
  notSaved,
}

/// The sentence for a [SecretProblem]: what happened, that nothing was
/// deleted, and what to do.
String secretProblemMessage(SecretProblem problem) => switch (problem) {
      SecretProblem.unreadable =>
        'This device couldn\u2019t read your saved sign-in from its secure '
            'storage. Nothing was deleted. Paste your secret to continue.',
      SecretProblem.missing =>
        'This device no longer has your saved sign-in. That happens after '
            'restoring a backup, moving to a new phone or changing the screen '
            'lock. Nothing was deleted. Paste your secret to continue.',
      SecretProblem.notSaved =>
        'Your sign-in couldn\u2019t be saved on this device last time, so it '
            'needs your secret again. Paste it to continue.',
    };

/// Persists the atomic session across restarts.
///
/// The **agent secret** is the one sensitive value — it is the account's private
/// key — so it lives in platform secure storage (EncryptedSharedPreferences on
/// Android, Keychain on iOS), not in plain SharedPreferences. Everything else
/// (server URL, active drive, known servers, peers) is non-sensitive routing
/// state and stays in SharedPreferences.
class AtomicSession {
  static const _keyServerUrl = 'atomic_server_url';
  static const _keySecret = 'atomic_agent_secret';
  static const _keyDrive = 'atomic_drive';

  static FlutterSecureStorage _secure = createSecureStorage();

  @visibleForTesting
  static set secureStorage(FlutterSecureStorage storage) => _secure = storage;

  /// The secret of this run, when secure storage would not take it: signing
  /// in still works for the session, it just is not remembered.
  static String? _memorySecret;

  /// Set when the last [save] could not store the secret; says why.
  static String? lastSaveWarning;

  /// Set by [load] when a saved sign-in exists (or existed) but its secret
  /// could not be used; null when there is none or it loaded.
  static SecretProblem? lastLoadProblem;

  /// Set when the last save could not reach secure storage, so the next
  /// start can say why the secret is needed again.
  static const _keySecretUnsaved = 'atomic_secret_unsaved';

  @visibleForTesting
  static Duration readRetryDelay = const Duration(milliseconds: 400);

  @visibleForTesting
  static void resetForTest() {
    _memorySecret = null;
    lastSaveWarning = null;
    lastLoadProblem = null;
    _early = null;
  }

  /// Saves the session. A secret that secure storage refuses (an unavailable
  /// Keychain) is kept in memory for this run and reported through
  /// [lastSaveWarning] and the return value (false), not thrown: the person
  /// is signed in, and only has to sign in again next start.
  static Future<bool> save({
    required String serverUrl,
    required String secret,
    String? drive,
    bool serverChosen = false,
  }) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_keyServerUrl, publicNodeOrigin(serverUrl));
    await prefs.setBool(_keyServerChosen, serverChosen);
    lastSaveWarning = null;
    lastLoadProblem = null;
    _memorySecret = secret;
    final error = await _writeSecret(secret);
    final stored = error == null;
    if (stored) {
      // Clear any legacy plaintext copy left in SharedPreferences.
      await prefs.remove(_keySecret);
      await prefs.remove(_keySecretUnsaved);
      // The settings are those of this account from here.
      await prefs.remove(switchingKey);
    } else {
      lastSaveWarning = keychainErrorMessage(error);
      await prefs.setBool(_keySecretUnsaved, true);
    }
    if (isResumableDrive(drive)) {
      await prefs.setString(_keyDrive, drive!);
    }

    await addKnownServer(serverUrl);
    return stored;
  }

  /// Set while `Accounts` replaces what belongs to the account.
  static const switchingKey = 'atomic_account_switching';

  /// Keeps the secret that a [save] of [secret] would write over, when it is
  /// another account's: it may be the only copy.
  static Future<void> _archiveStored(String secret) async {
    final String? stored;
    try {
      stored = await _readSecret();
    } catch (_) {
      return; // Unreadable for good: see [_writeSecret].
    }
    if (stored == null || stored.isEmpty || stored == secret) return;
    if (sameAgent(parsePastedSecret(stored)?.subject,
        parsePastedSecret(secret)?.subject)) {
      return;
    }
    await archivePreviousSecret(stored);
  }

  /// Writes the secret, repairing secure storage that refuses it. On Android
  /// a restored backup or an invalidated keystore key leaves the encrypted
  /// preferences unreadable, and every write then fails too, so a person who
  /// pasted their secret was asked again at every start. What is stored there
  /// is unreadable anyway: drop it and write again. The error, or null.
  static Future<Object?> _writeSecret(String secret) async {
    try {
      await _archiveStored(secret);
    } catch (e) {
      return e;
    }
    Object? error;
    for (final repair in <Future<void> Function()?>[
      null,
      () => _secure.delete(key: _keySecret),
      _wipeUnreadable,
    ]) {
      try {
        if (repair != null) await repair();
        await _secure.write(key: _keySecret, value: secret);
        if (repair != null) debugPrint('[session] secure storage repaired');
        return null;
      } catch (e) {
        debugPrint('[session] saving the secret failed: $e');
        error = e;
      }
    }
    return error;
  }

  /// Empties secure storage, but never with a kept account in it: only when
  /// that list is empty, or unreadable for good (Android; an Apple keychain
  /// that cannot be read is locked, and opens again).
  static Future<void> _wipeUnreadable() async {
    List<String> kept = const [];
    try {
      kept = await previousSecrets();
    } catch (_) {
      if (defaultTargetPlatform != TargetPlatform.android) rethrow;
    }
    if (kept.isNotEmpty) {
      throw StateError('Secure storage holds other accounts');
    }
    await _secure.deleteAll();
  }

  /// Makes [secret] the account of the next start. Unlike [save] it throws
  /// when secure storage refuses, and repairs nothing: an account that is
  /// switched to must be there after a restart, and the others stay.
  static Future<void> replaceSecret(String secret) async {
    await _secure.write(key: _keySecret, value: secret);
    _memorySecret = secret;
    lastSaveWarning = null;
    lastLoadProblem = null;
    final prefs = await SharedPreferences.getInstance();
    await prefs.remove(_keySecret);
    await prefs.remove(_keySecretUnsaved);
  }

  /// Whether [secret] is no longer the account of this device: another one
  /// signed in, or it signed out. A secret that cannot be read says nothing.
  static Future<bool> superseded(String secret) async {
    final saved = _memorySecret ?? (await load())?.secret;
    return saved == null ? lastLoadProblem == null : saved != secret;
  }

  /// Settings of the account signed in, not of the device: `Accounts` keeps
  /// them apart for each account.
  static const serverUrlKey = _keyServerUrl;
  static const driveKey = _keyDrive;
  static const accountKeys = [
    _keyServerUrl,
    _keyServerChosen,
    _keyPickedServers,
    _keyKnownServers,
    _keyDrive,
  ];

  /// Only a drive that can be found again from its own subject is worth
  /// remembering: an old `https://…/drive/…` one cannot (nothing resolves it
  /// from a cold start), and resuming with it as the hint left the person at
  /// the sign-in screen with a perfectly good secret.
  static bool isResumableDrive(String? drive) =>
      drive != null &&
      (drive.startsWith('did:ad:') || drive.startsWith('atomic:'));

  static Future<void> saveDrive(String drive) async {
    if (!isResumableDrive(drive)) return;
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_keyDrive, drive);
  }

  static Future<({String serverUrl, String secret, String? drive})?>? _early;

  /// Starts [load] from `main`, once and after [first]: the sign-in screen
  /// takes the result with [loadEarly] instead of reading again.
  static void preload(Future<void> Function() first) =>
      _early ??= first().then((_) => load());

  /// The [preload]ed session the first time (once), else a fresh [load].
  static Future<({String serverUrl, String secret, String? drive})?>
      loadEarly() {
    final early = _early;
    _early = null;
    return early ?? load();
  }

  /// The saved session, or null. A secret on its own is a session (with no
  /// server): the iOS and macOS Keychain outlive a reinstall that cleared the
  /// preferences. When a session was saved but its secret cannot be used,
  /// [lastLoadProblem] says why.
  static Future<({String serverUrl, String secret, String? drive})?>
      load() async {
    final prefs = await SharedPreferences.getInstance();
    final serverUrl = prefs.getString(_keyServerUrl);
    lastLoadProblem = null;
    final secret = await _loadSecret(prefs);
    if (secret == null || secret.isEmpty) {
      // Never signed in here: an unreadable Keychain is nothing to explain.
      if (serverUrl == null) lastLoadProblem = null;
      if (lastLoadProblem == null && serverUrl != null) {
        lastLoadProblem = prefs.getBool(_keySecretUnsaved) == true
            ? SecretProblem.notSaved
            : SecretProblem.missing;
      }
      if (lastLoadProblem != null) {
        debugPrint(
            '[session] saved sign-in not usable: ${lastLoadProblem!.name}');
      }
      return null;
    }
    return (
      serverUrl: publicNodeOrigin(serverUrl ?? ''),
      secret: secret,
      drive: isResumableDrive(prefs.getString(_keyDrive))
          ? prefs.getString(_keyDrive)
          : null,
    );
  }

  /// Read the secret from secure storage, migrating a pre-existing plaintext
  /// SharedPreferences secret into it on first run so nobody has to re-sign-in.
  static Future<String?> _loadSecret(SharedPreferences prefs) async {
    String? secure;
    try {
      secure = await _readSecret();
    } catch (e) {
      // An unavailable Keychain must not crash the start, nor pass for
      // "never signed in": use this run's secret if any, else say why.
      debugPrint('[session] reading the secret failed: $e');
      final fallback = _memorySecret ?? prefs.getString(_keySecret);
      if (fallback == null) lastLoadProblem = SecretProblem.unreadable;
      return fallback;
    }
    if (secure != null) return secure;

    final legacy = prefs.getString(_keySecret);
    if (legacy != null) {
      try {
        await _secure.write(key: _keySecret, value: legacy);
        await prefs.remove(_keySecret);
      } catch (e) {
        debugPrint('Migrating the secret failed: $e');
      }
      return legacy;
    }
    return _memorySecret;
  }

  /// One retry: a Keychain read right at launch (before the first unlock on
  /// iOS, an Android keystore that is still starting) can fail once.
  static Future<String?> _readSecret() => _read(_keySecret);

  static Future<String?> _read(String key) async {
    try {
      return await _secure.read(key: key);
    } catch (e) {
      debugPrint('[session] reading $key failed, trying again: $e');
      await Future<void>.delayed(readRetryDelay);
      return _secure.read(key: key);
    }
  }

  /// Signs out. The secret goes first; throws, and changes nothing, when secure
  /// storage refuses: the next start would be signed in.
  static Future<void> clear() async {
    await _secure.delete(key: _keySecret);
    final prefs = await SharedPreferences.getInstance();
    await prefs.remove(_keyServerUrl);
    await prefs.remove(_keyServerChosen);
    await prefs.remove(_keyPickedServers);
    _memorySecret = null;
    await prefs.remove(_keySecret); // legacy, if any
    await prefs.remove(_keyDrive);
    await prefs.remove(_keySecretUnsaved);
    lastLoadProblem = null;
  }

  /// Removes the secrets of this account and of the ones before it. Throws when
  /// secure storage refuses, so nobody is told that a secret is gone while it
  /// is still there.
  static Future<void> removeSecrets() async {
    await _secure.delete(key: _keySecret);
    await _secure.delete(key: _keyPreviousSecrets);
  }

  // ── Secrets of accounts signed in before ───────────────────────────
  //
  // Leaving an account for another one keeps its secret, so that account can
  // be switched back to. Removed only when the person asks for it.

  static const _keyPreviousSecrets = 'atomic_previous_secrets';

  /// Secrets of the accounts this device was signed in as before, oldest first.
  /// Throws when secure storage cannot be read.
  static Future<List<String>> previousSecrets() async {
    final raw = await _read(_keyPreviousSecrets);
    if (raw == null || raw.isEmpty) return const [];
    return (jsonDecode(raw) as List).cast<String>();
  }

  /// Adds [secret] to the list (once). Unlike [save] it throws when secure
  /// storage refuses: a secret that was not kept must not go unnoticed, and
  /// nothing here repairs (deletes) storage that holds other secrets.
  static Future<void> archivePreviousSecret(String secret) async {
    final all = await previousSecrets();
    if (all.contains(secret)) return;
    await _writePrevious([...all, secret]);
  }

  static Future<void> _writePrevious(List<String> secrets) =>
      _secure.write(key: _keyPreviousSecrets, value: jsonEncode(secrets));

  /// [previousSecrets] by the agent in them.
  static const archive = ArchivedAgents(_PreviousSecrets(), _keyPreviousSecrets);

  // ── A guest ────────────────────────────────────────────────────────

  /// The agent "Get started" made, until it got an account or a server.
  static const _keyGuest = 'atomic_guest_agent';

  static Future<void> markGuest(String subject) async =>
      (await SharedPreferences.getInstance()).setString(_keyGuest, subject);

  static Future<bool> isGuest(String subject) async =>
      (await SharedPreferences.getInstance()).getString(_keyGuest) == subject;

  /// From here it is somebody's account, and never shares its work by itself.
  static Future<void> forgetGuest() async =>
      (await SharedPreferences.getInstance()).remove(_keyGuest);

  // ── Servers ───────────────────────────────────────────────────────
  //
  // The session has one *active* server, but remembers the others, so
  // switching back is a tap rather than retyping a URL. Sync hubs are
  // optional here: an empty list is a device-to-device-only setup.

  static const _keyKnownServers = 'atomic_known_servers';

  /// Whether the person picked the server in use (or picked none) themselves.
  /// A server the app found on its own (the account's Cloud Server, pkarr, a
  /// known server that hosts the drive) is not chosen, and gives way when the
  /// account says the drives live elsewhere. Missing on installs from before
  /// this flag: those are treated as not chosen, so a server an older build
  /// adopted by itself heals (planning/sync-onboarding-ux.md).
  static const _keyServerChosen = 'atomic_server_chosen';

  /// Whether the server in use (or no server) was the person's own choice.
  static Future<bool> serverChosen() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getBool(_keyServerChosen) ?? false;
  }

  /// Every server this device knows, active one included. Stable order —
  /// switching must not shuffle the list under the finger that tapped it.
  static Future<List<String>> knownServers() async {
    final prefs = await SharedPreferences.getInstance();

    return publicNodeOrigins(prefs.getStringList(_keyKnownServers) ?? []);
  }

  /// The server in use, or null when syncing device-to-device only.
  static Future<String?> activeServer() async {
    final prefs = await SharedPreferences.getInstance();
    final url = prefs.getString(_keyServerUrl);

    return url == null || url.isEmpty ? null : publicNodeOrigin(url);
  }

  /// Fires when a server is new here.
  static final serverAdded = ValueNotifier(0);

  /// Remembers `url` without switching to it. Normalizes first, so
  /// `localhost:9883` and `http://localhost:9883/` are one entry.
  static Future<void> addKnownServer(String url) async {
    final normalized = publicNodeOrigin(normalizeServerUrl(url));

    if (normalized.isEmpty) return;

    final prefs = await SharedPreferences.getInstance();
    final servers = await knownServers();

    if (servers.any((s) => sameOrigin(s, normalized))) return;

    servers.add(normalized);
    await prefs.setStringList(_keyKnownServers, servers);
    serverAdded.value++;
  }

  /// Makes `url` the active server, remembering it. [chosen] says whether the
  /// person picked it (server settings) or the app found it by itself; only a
  /// found one may later be replaced automatically.
  static Future<void> setActiveServer(String url,
      {required bool chosen}) async {
    final normalized = publicNodeOrigin(normalizeServerUrl(url));
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_keyServerUrl, normalized);
    await prefs.setBool(_keyServerChosen, chosen);
    if (normalized.isNotEmpty) await forgetGuest();
    await addKnownServer(normalized);
  }

  static const _keyPickedServers = 'atomic_picked_servers';

  /// Makes `url` the active server because the drive in use is kept there. That
  /// is no pick by the person, unless they picked this server before: opening
  /// one drive after another must not lose or invent a pick.
  static Future<void> useDriveServer(String url) async {
    final prefs = await SharedPreferences.getInstance();
    final picked = prefs.getStringList(_keyPickedServers) ?? [];
    final leaving = await activeServer();
    if (leaving != null &&
        await serverChosen() &&
        !picked.any((s) => sameOrigin(s, leaving))) {
      await prefs.setStringList(_keyPickedServers, picked..add(leaving));
    }
    await setActiveServer(url, chosen: picked.any((s) => sameOrigin(s, url)));
  }

  /// Forgets `url`. Clears the active server too when it was the one removed,
  /// leaving the device syncing peer-to-peer rather than pointed at a server
  /// it was just told to forget.
  static Future<void> removeKnownServer(String url) async {
    // Normalized first: `localhost:9883` parses as scheme `localhost`, which
    // matches nothing stored. Removing must accept what adding accepted.
    final normalized = publicNodeOrigin(normalizeServerUrl(url));
    final prefs = await SharedPreferences.getInstance();
    final servers = await knownServers();
    servers.removeWhere((s) => sameOrigin(s, normalized));
    await prefs.setStringList(_keyKnownServers, servers);
    await prefs.setStringList(_keyPickedServers, [
      for (final s in prefs.getStringList(_keyPickedServers) ?? <String>[])
        if (!sameOrigin(s, normalized)) s,
    ]);

    if (sameOrigin(normalized, await activeServer())) {
      await prefs.setString(_keyServerUrl, '');
      // Disconnecting is a choice too: no server is not filled in again.
      await prefs.setBool(_keyServerChosen, true);
    }
  }

  // ── Paired peers ──────────────────────────────────────────────────

  static const _keyPeers = 'atomic_peers';

  static Future<List<String>> loadPeers() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getStringList(_keyPeers) ?? [];
  }

  static Future<void> addPeer(String nodeId) async {
    final prefs = await SharedPreferences.getInstance();
    final peers = prefs.getStringList(_keyPeers) ?? [];
    if (!peers.contains(nodeId)) {
      peers.add(nodeId);
      await prefs.setStringList(_keyPeers, peers);
    }
  }

  static Future<void> removePeer(String nodeId) async {
    final prefs = await SharedPreferences.getInstance();
    final peers = prefs.getStringList(_keyPeers) ?? [];
    peers.remove(nodeId);
    await prefs.setStringList(_keyPeers, peers);
  }
}

/// `atomic_previous_secrets` (a JSON list) as the store of [ArchivedAgents].
class _PreviousSecrets implements AgentSecretStore {
  const _PreviousSecrets();

  @override
  Future<String?> read(String key) async =>
      (await AtomicSession.previousSecrets()).join('\n');

  @override
  Future<void> write(String key, String secret) =>
      AtomicSession._writePrevious(secret.split('\n'));

  @override
  Future<void> delete(String key) => AtomicSession._writePrevious(const []);

  @override
  Future<void> archive(String key, String secret) =>
      AtomicSession.archivePreviousSecret(secret);
}
