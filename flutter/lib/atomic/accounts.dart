import 'dart:async';
import 'dart:convert';
import 'dart:ui' as ui;

import 'package:atomic_chat/atomic_chat.dart'
    show ChatScreen, HostedAi, MeetingLead, ResourceView, newResourceDriveKey;
import 'package:atomic_sync_flutter/atomic_sync_flutter.dart' show sameAgent;
import 'package:atomic_sync_flutter/bridge/api/error.dart' as bridge;
import 'package:atomic_sync_flutter/bridge/api/resources.dart' as bridge;
import 'package:atomic_sync_ui/atomic_sync_ui.dart' as shared;
import 'package:flutter/foundation.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:webview_flutter/webview_flutter.dart';

import 'account_store.dart';
import 'agree_to_drive_server.dart' show declinedServersKey;
import 'atomic_client.dart';
import 'drive_server.dart';
import 'own_ai.dart';
import 'own_profile.dart';
import 'peer_sync_host.dart';
import 'session.dart';
import 'vault_backup_host.dart';

/// What [Accounts.add] did.
class AccountSwitch {
  const AccountSwitch(
      {this.same = false,
      this.broughtAlong = const [],
      this.previous,
      this.wasKept = false,
      this.ready = true});

  /// The secret is the account that is signed in already: nothing was done.
  final bool same;

  /// Names of the drives of the guest that this account can use now.
  final List<String> broughtAlong;

  /// The account that was signed in before.
  final String? previous;

  /// It was on this device already: this was only a switch.
  final bool wasKept;

  /// Whether the account's drive is on this device.
  final bool ready;
}

/// The accounts of this device. One is signed in; the others are kept with
/// their secret ([AtomicSession.archive]) and what is theirs alone (see
/// [_settings] and [_secretsKey]), and never get rights on each other's data.
///
/// Changes run one at a time. One that fails puts the previous account back.
class Accounts {
  Accounts({
    Future<({String subject, String secret})?> Function()? active,
    Future<bool> Function(String serverUrl, String secret, String? drive)?
        resume,
    Future<List<String>> Function(String secret)? bringAlong,
    Future<bool> Function()? hosted,
    Future<OwnProfile> Function()? profile,
    Future<String> Function(String subject)? nameOf,
    Future<void> Function()? stop,
    void Function()? start,
    Future<void> Function()? signOutAgent,
    Future<void> Function(Future<void> Function())? serialized,
  })  : _active = active ?? AtomicClient.activeIdentity,
        _resume = resume ?? _resumeSession,
        _bringAlong = bringAlong ?? _bringDrivesAlong,
        _hosted = hosted ?? _hasServer,
        _profile =
            profile ?? (() => OwnProfile.load(fetchWait: Duration.zero)),
        _nameOf = nameOf ?? _property,
        _stop = stop ?? _stopServices,
        _start = start ?? _startServices,
        _serialized = serialized ?? oneSessionAtATime,
        _signOutAgent = signOutAgent ?? AtomicClient.clearAgent;

  static final instance = Accounts();

  final Future<({String subject, String secret})?> Function() _active;
  final Future<bool> Function(String serverUrl, String secret, String? drive)
      _resume;
  final Future<List<String>> Function(String secret) _bringAlong;
  final Future<bool> Function() _hosted;
  final Future<OwnProfile> Function() _profile;
  final Future<String> Function(String subject) _nameOf;
  final Future<void> Function() _stop;
  final void Function() _start;
  final Future<void> Function() _signOutAgent;
  final Future<void> Function(Future<void> Function()) _serialized;

  /// The settings that belong to the account, not to the device. They stay
  /// under these names for the one signed in, and in `atomic_account.<key>`
  /// for the others.
  static const _settings = [
    ...AtomicSession.accountKeys,
    ...OwnAi.accountKeys,
    HostedAi.modelKey,
    HostedAi.modelLabelKey,
    MeetingLead.prefsKey,
    newResourceDriveKey,
    vaultRequestsKey,
    vaultMadeHereKey,
    vaultRestoringKey,
    declinedServersKey,
  ];

  /// In secure storage: the account sessions and AI keys of the other
  /// accounts, as JSON by agent key.
  static const _secretsKey = 'atomic_account_secrets';

  /// Set while the settings are being replaced: [finishSwitch].
  static const _switching = AtomicSession.switchingKey;

  final _changes = StreamController<AccountSwitch?>.broadcast(sync: true);

  /// Somebody else is signed in now, or nobody (null): the app starts over.
  /// Said here and not by the screen that asked, which can be gone by then.
  Stream<AccountSwitch?> get changes => _changes.stream;

  /// The app takes no input while an account is being changed.
  final busy = ValueNotifier<bool>(false);

  late Future<void> _last = Future.value();
  Future<T> _queued<T>(Future<T> Function() run) {
    busy.value = true;
    final next = _last.then((_) => run());
    late final Future<void> done;
    done = _last = next.then<void>((_) {}, onError: (_) {}).then((_) {
      if (identical(_last, done)) busy.value = false;
    });
    return next;
  }

  // ── The list ─────────────────────────────────────────────────────────

  /// The accounts that are kept and not signed in, the last one left first.
  /// Throws when secure storage cannot be read.
  Future<List<shared.AtomicIdentity>> others() async {
    final kept = await AtomicSession.archive.read();
    final current = await _active();
    final prefs = await SharedPreferences.getInstance();
    final found = <String, shared.AtomicIdentity>{};
    for (final subject in kept.keys) {
      if (sameAgent(subject, current?.subject)) continue;
      final profile = _saved(prefs, subject)['profile'] as Map? ?? const {};
      final image = profile['image'] as String?;
      found[_key(subject)] ??= shared.AtomicIdentity(
        subject: subject,
        name: shared.chosenAgentName(
            profile['name'] as String? ?? await _nameOf(subject)),
        emoji: profile['emoji'] as String?,
        imageUrl: profile['imageUrl'] as String?,
        imageBytes: image == null ? null : base64Decode(image),
      );
    }
    return [...found.values];
  }

  /// The secret of one of [others].
  Future<String> secretOf(String subject) async {
    final kept = await AtomicSession.archive.read();
    for (final entry in kept.entries) {
      if (sameAgent(entry.key, subject)) return entry.value;
    }
    throw StateError('This account is no longer on this device');
  }

  // ── Changes ──────────────────────────────────────────────────────────

  /// Signs in as one of [others], and keeps the one signed in now.
  Future<void> switchTo(String subject) => _queued(() async {
        final previous = (await _active())?.subject;
        if (sameAgent(previous, subject)) return;
        final ready = await _enter(subject, await secretOf(subject));
        _changes.add(AccountSwitch(
            previous: previous, wasKept: true, ready: ready));
      });

  /// Signs in with [secret] next to the account that is signed in, which is
  /// kept. They stay apart: the new one gets no rights on the other's drives.
  /// Only the work of a guest comes along, as on the web.
  ///
  /// [session] is the account session of the new one; [drive] and [serverUrl]
  /// are where its work is, when known. Without its drive on this device the
  /// app does not start over yet: see [arrived].
  Future<AccountSwitch> add(String secret,
          {String? drive, String serverUrl = '', String? session}) =>
      _queued(() async {
        final subject = shared.parsePastedSecret(secret)?.subject;
        if (subject == null) throw StateError('This is not a secret key');
        final current = await _active();
        if (sameAgent(current?.subject, subject)) {
          return const AccountSwitch(same: true);
        }
        final kept = (await AtomicSession.archive.read())
            .keys
            .any((other) => sameAgent(other, subject));
        var brought = const <String>[];
        if (current != null && !kept && await _isGuest(current.subject)) {
          await AtomicSession.archivePreviousSecret(current.secret);
          brought = await _bringAlong(secret);
          // Its work is this account's now, not the next one's as well.
          await AtomicSession.forgetGuest();
        }
        final prefs = await SharedPreferences.getInstance();
        final state = _saved(prefs, subject);
        await _save(prefs, subject, {
          ...state,
          if (AtomicSession.isResumableDrive(drive))
            AtomicSession.driveKey: drive,
          if (serverUrl.isNotEmpty)
            AtomicSession.serverUrlKey: serverUrl,
        });
        if (session != null) {
          await _saveSecrets(
              subject, {...await _savedSecrets(subject), 'session': session});
        }
        final bool ready;
        try {
          ready = await _enter(subject, secret);
        } catch (_) {
          if (!kept) await _forgetState(subject);
          rethrow;
        }
        final added = AccountSwitch(
            broughtAlong: brought,
            previous: current?.subject,
            wasKept: kept,
            ready: ready);
        if (ready) _changes.add(added);
        return added;
      });

  /// The drive of an [added] account that was not ready is here.
  void arrived(AccountSwitch added) => _changes.add(added);

  /// Back to the account before an [add] the person gave up on. The added one
  /// does not stay behind, unless it was here already.
  Future<void> undoAdd(AccountSwitch added) async {
    final active = await _active();
    await switchTo(added.previous!);
    if (active != null && !added.wasKept) await forget(active.subject);
  }

  /// Signs out. With [keep] the account stays in [others]; without it its
  /// secret, also an older copy of it, is gone from this device. That copy goes
  /// last: a stop halfway leaves the account signed in, or in the list.
  Future<void> signOut({required bool keep}) => _queued(() async {
        final current = await _active();
        if (current != null) await _leave(current);
        final account = AtomicClient.account;
        await _stop();
        AtomicClient.account = Object();
        try {
          await _dropSecret();
        } catch (_) {
          AtomicClient.account = account;
          _start();
          rethrow;
        }
        try {
          await _clearAccount();
          if (current != null && !keep) await _remove(current.subject);
        } finally {
          _changes.add(null);
        }
      });

  /// Removes one of [others]: its secret and what is kept with it.
  Future<void> forget(String subject) => _queued(() async {
        if (sameAgent((await _active())?.subject, subject)) {
          throw StateError('Sign out of this account to remove it');
        }
        await _remove(subject);
      });

  /// The app closed while an account was being switched to: gives the one
  /// signed in its own settings, or nobody none. At start, before the session
  /// is read.
  Future<void> finishSwitch() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      if (prefs.getBool(_switching) != true) return;
      final secret = (await AtomicSession.load())?.secret;
      if (secret == null &&
          AtomicSession.lastLoadProblem == SecretProblem.unreadable) {
        return;
      }
      final subject =
          secret == null ? null : shared.parsePastedSecret(secret)?.subject;
      await (subject == null
          ? _useSettings(const {}, const {})
          : _useSettings(_saved(prefs, subject), await _savedSecrets(subject)));
      await prefs.remove(_switching);
    } catch (e) {
      debugPrint('Finishing the account switch failed: $e');
    }
  }

  // ── How ──────────────────────────────────────────────────────────────

  /// Everything of the current account is kept before anything changes.
  Future<bool> _enter(String subject, String secret) async {
    final current = await _active();
    if (current != null) await _leave(current);
    final account = AtomicClient.account;
    try {
      await _stop();
      AtomicClient.account = Object();
      return await _signIn(subject, secret);
    } catch (_) {
      if (current == null) {
        try {
          await _dropSecret();
          await _clearAccount();
        } catch (e) {
          debugPrint('Going back to signed out failed: $e');
        }
      } else {
        try {
          await _signIn(current.subject, current.secret);
          AtomicClient.account = account;
        } finally {
          _start();
        }
      }
      rethrow;
    }
  }

  Future<bool> _signIn(String subject, String secret) async {
    final prefs = await SharedPreferences.getInstance();
    final state = _saved(prefs, subject);
    final secrets = await _savedSecrets(subject);
    // Not while the server of a drive is being opened: that writes them too.
    await _serialized(() async {
      await prefs.setBool(_switching, true);
      await AtomicSession.replaceSecret(secret);
      await _useSettings(state, secrets);
      await prefs.remove(_switching);
    });
    return _resume(await AtomicSession.activeServer() ?? '', secret,
        state[AtomicSession.driveKey] as String?);
  }

  /// Nobody is signed in from here, also when the app stops right after: the
  /// next start then does what is left ([finishSwitch]). Throws, and changes
  /// nothing, when secure storage refuses.
  Future<void> _dropSecret() async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(_switching, true);
    try {
      await AtomicSession.clear();
    } catch (_) {
      await prefs.remove(_switching);
      rethrow;
    }
  }

  Future<void> _clearAccount() async {
    await _signOutAgent();
    await _useSettings(const {}, const {});
    await (await SharedPreferences.getInstance()).remove(_switching);
  }

  /// Keeps the secret of [account], its settings and how it looks.
  Future<void> _leave(({String subject, String secret}) account) async {
    await AtomicSession.archivePreviousSecret(account.secret);
    await _saveSecrets(account.subject, {
      if (await AccountStore.read() case final session?) 'session': session,
      if (await OwnAi.apiKey() case final key?) 'aiKey': key,
    });
    final prefs = await SharedPreferences.getInstance();
    await _save(prefs, account.subject, {
      for (final key in _settings)
        if (prefs.get(key) case final value?) key: value,
      'profile': await _look() ?? _saved(prefs, account.subject)['profile'],
    });
  }

  /// The name and a small picture, for the list. Null when not readable now.
  Future<Map<String, String>?> _look() async {
    try {
      final p = await _profile().timeout(const Duration(seconds: 4));
      final bytes = p.imageBytes;
      return {
        if (p.name case final name?) 'name': name,
        if (p.emoji case final emoji?) 'emoji': emoji,
        if (p.imageUrl case final url?) 'imageUrl': url,
        if (bytes != null)
          if (await _thumbnail(bytes) case final image?) 'image': image,
      };
    } catch (e) {
      debugPrint('The profile of the account was not kept: $e');
      return null;
    }
  }

  static Future<String?> _thumbnail(Uint8List bytes) async {
    try {
      final codec = await ui.instantiateImageCodec(bytes, targetWidth: 128);
      final image = (await codec.getNextFrame()).image;
      final png = await image.toByteData(format: ui.ImageByteFormat.png);
      image.dispose();
      return png == null ? null : base64Encode(png.buffer.asUint8List());
    } catch (_) {
      return null;
    }
  }

  /// Puts these in use, and takes away what the account before had.
  Future<void> _useSettings(
      Map<String, dynamic> state, Map<String, dynamic> secrets) async {
    final session = secrets['session'] as String?;
    await (session == null ? AccountStore.clear() : AccountStore.save(session));
    // First: removing the key also switches the own AI off.
    await OwnAi.setApiKey(secrets['aiKey'] as String?);
    final prefs = await SharedPreferences.getInstance();
    for (final key in _settings) {
      switch (state[key]) {
        case final bool value:
          await prefs.setBool(key, value);
        case final String value:
          await prefs.setString(key, value);
        case final List value:
          await prefs.setStringList(key, value.cast<String>());
        default:
          await prefs.remove(key);
      }
    }
  }

  Future<bool> _isGuest(String subject) async =>
      await AtomicSession.isGuest(subject) &&
      await AccountStore.read() == null &&
      await AtomicSession.activeServer() == null &&
      !await _hosted();

  /// The secret goes last: until then the account can still be opened.
  Future<void> _remove(String subject) async {
    await _forgetState(subject);
    await AtomicSession.archive.remove(subject);
  }

  Future<void> _forgetState(String subject) async {
    await _saveSecrets(subject, const {});
    await (await SharedPreferences.getInstance()).remove(_stateKey(subject));
  }

  /// The key in [subject], however the subject is spelled.
  static String _key(String subject) => subject.split(RegExp('[:/]')).last;
  static String _stateKey(String subject) => 'atomic_account.${_key(subject)}';

  static Map<String, dynamic> _saved(SharedPreferences prefs, String subject) {
    final raw = prefs.getString(_stateKey(subject));
    return raw == null ? {} : jsonDecode(raw) as Map<String, dynamic>;
  }

  static Future<void> _save(SharedPreferences prefs, String subject,
          Map<String, dynamic> state) =>
      prefs.setString(_stateKey(subject), jsonEncode(state));

  static Future<Map<String, dynamic>> _allSecrets() async {
    final raw = await createSecureStorage().read(key: _secretsKey);
    return raw == null ? {} : jsonDecode(raw) as Map<String, dynamic>;
  }

  static Future<Map<String, dynamic>> _savedSecrets(String subject) async =>
      (await _allSecrets())[_key(subject)] as Map<String, dynamic>? ?? {};

  static Future<void> _saveSecrets(
      String subject, Map<String, dynamic> secrets) async {
    final all = await _allSecrets();
    if (secrets.isEmpty && !all.containsKey(_key(subject))) return;
    secrets.isEmpty
        ? all.remove(_key(subject))
        : all[_key(subject)] = secrets;
    await createSecureStorage().write(key: _secretsKey, value: jsonEncode(all));
  }

  /// With "Remove this device's data".
  static Future<void> removeSecrets() =>
      createSecureStorage().delete(key: _secretsKey);

  // ── The app's own ────────────────────────────────────────────────────

  /// Never the bridge's `sign_in`, which shares the drives of the agent that
  /// is signed in.
  static Future<bool> _resumeSession(
      String serverUrl, String secret, String? drive) async {
    final status = await AtomicClient.resumeSession(
        serverUrl: serverUrl, secret: secret, drive: drive, switching: true);
    final active = AtomicClient.getActiveDrive();
    if (active == null) return false;
    await AtomicSession.saveDrive(active);
    return status == 'ok' && (await _property(active)).isNotEmpty;
  }

  /// The bridge's `sign_in`, on a handle that signs as the guest and shares
  /// the app's store file: it gives the account of [secret] the guest's work.
  static Future<List<String>> _bringDrivesAlong(String secret) async {
    final path = AtomicClient.dbPath;
    final guest = await AtomicClient.getActiveAgent();
    if (path == null || guest == null) return const [];
    final handle =
        await bridge.AtomicStore.open(path: path, agentSecret: guest.secret);
    try {
      final found = await handle.signIn(secret: secret);
      return [
        for (final drive in found.broughtAlong)
          switch ((await _property(drive)).trim()) {
            '' => 'Untitled drive',
            final name => name,
          }
      ];
    } on bridge.AtomicError catch (e) {
      throw StateError(e.message);
    } finally {
      handle.dispose();
    }
  }

  static Future<String> _property(String subject) =>
      AtomicClient.getProperty(
              subject, 'https://atomicdata.dev/properties/name')
          .catchError((Object _) => '');

  static Future<bool> _hasServer() async =>
      (await AtomicClient.listDrives())
          .any((drive) => AtomicClient.driveServer(drive) != null);

  static Future<void> _stopServices() async {
    // What the person's own screens still have to save goes first, as them.
    await Future.wait([ChatScreen.stopAnswers(), ResourceView.flushAll()]);
    await VaultBackupHost.instance.stop();
    await PeerSyncHost.instance.stop();
    await oneSessionAtATime(AtomicClient.closeWsSync);
    // The portal's pages stay signed in through a cookie.
    if (WebViewPlatform.instance == null) return;
    try {
      await WebViewCookieManager().clearCookies();
    } catch (e) {
      debugPrint('Clearing the cookies failed: $e');
    }
  }

  static void _startServices() {
    VaultBackupHost.instance.start();
    unawaited(PeerSyncHost.instance.start());
  }
}
