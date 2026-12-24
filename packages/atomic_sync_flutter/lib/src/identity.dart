import 'dart:async';

import 'package:atomic_sync/atomic_sync.dart';

import '../bridge/api/error.dart' as bridge;
import '../bridge/api/resources.dart' as bridge;
import 'agent_secrets.dart' show ArchivedAgents, sameAgent;
import 'bridge_store_backend.dart' show storeExceptionFromBridge;

/// The profile of the signed-in agent.
class Profile {
  const Profile({
    required this.subject,
    this.name = '',
    this.description = '',
    this.emoji,
    this.imageUrl,
  });

  final String subject;
  final String name;
  final String description;
  final String? emoji;
  final String? imageUrl;
}

/// What a sign-in found.
class SignIn {
  const SignIn(
      {required this.agentSubject,
      required this.drive,
      required this.needsSync,
      this.broughtAlong = const [],
      this.previousSecret});

  final String agentSubject;

  /// The drive the store now works in: the drive the person was working in
  /// when it came along ([broughtAlong]), else the agent's private drive
  /// (unless the secret named another).
  final String? drive;

  /// That drive is not on this device yet: connect to a server that hosts it
  /// (`node.sync`), or pair with a device that has it (`node.peers`).
  final bool needsSync;

  /// Subjects of the drives of the agent that was signed in before, which now
  /// belong to the new agent too (it was added to their `write`, and they are
  /// in its drive list). Empty when nobody was signed in, it was the same
  /// agent, or it had no work. Only the first sign-in brings anything.
  final List<String> broughtAlong;

  /// The secret of the agent that was signed in before, when it was a
  /// different one (with work or not). **Sensitive, and the package does not
  /// keep it**: archive it where the app keeps secrets, so that agent can still
  /// be signed in as. `null` when there was no different previous agent.
  final String? previousSecret;
}

/// An account kept on this device that is not signed in. Its secret stays in
/// the keychain ([Identity.secretOf]).
class DeviceAccount {
  const DeviceAccount({required this.subject, this.name = ''});

  /// The agent's subject.
  final String subject;

  /// Its profile name, empty when this device does not hold the profile.
  final String name;
}

/// The drive to work in after a sign-in. [before] is the drive the store worked
/// in just before, [signedInDrive] the one the new agent's secret names (its
/// private drive), [broughtAlong] the drives that came along. When [before]
/// came along, the new agent can write it and the person keeps working in it,
/// so their work does not seem to vanish; otherwise the account's own drive.
String? driveAfterSignIn(
    {required String? before,
    required String? signedInDrive,
    required List<String> broughtAlong}) {
  if (before != null && broughtAlong.contains(before)) return before;
  return signedInDrive;
}

/// Who signs: an agent, which is an Ed25519 key pair and nothing else. There
/// is no account and no password; the secret **is** the identity.
///
/// **The secret is kept for you.** `AtomicFlutter.open` stores it in the OS
/// keychain (its `secretStore`, `SecureAgentSecrets` by default) and reads it
/// back next start; [signIn] and [signOut] update it. Whoever has the secret
/// is the agent.
///
/// Several people, or one person with several accounts, can use one device:
/// [accounts] lists the ones kept here and [switchTo] changes to one, without
/// mixing their work.
///
/// ```dart
/// final made = await node.identity.create('Alice');   // new agent + drive
/// // elsewhere, with the secret:
/// final found = await node.identity.signIn(secret);
/// if (found.needsSync) await node.sync.resume(origin);
/// ```
abstract interface class Identity {
  /// The signing agent (`did:ad:agent:...`), `null` when signed out.
  String? get subject;

  /// The signing agent's secret, `null` when signed out. Sensitive.
  String? get secret;

  /// Makes a new agent called [name] and its private drive, signs as it from
  /// now on and works in the drive. Returns the new secret, to keep.
  Future<({String secret, String agentSubject, String drive})> create(
      String name);

  /// Signs as the agent of [secret] from now on. When a different agent with
  /// work was signed in, that work comes along ([SignIn.broughtAlong]) and its
  /// secret is returned to archive ([SignIn.previousSecret]). The store works in the drive
  /// the secret names; when this device does not hold it yet ([SignIn.needsSync]),
  /// the store is empty until it syncs. Throws a `StoreException` for a text
  /// that is not an agent secret.
  Future<SignIn> signIn(String secret);

  /// Stops signing, closes the server session and leaves no drive open:
  /// `store.drive` is null, so an app that follows `drives.watchCurrent` shows
  /// nothing of this agent any more. (With no drive, a query without a `drive`
  /// searches the whole file; do not run one while signed out.) The data stays
  /// in the file. Writes fail until [signIn], [switchTo] or [create], which
  /// starts with an empty drive.
  ///
  /// With [keepOnDevice] the agent stays in [accounts]. Without it its secret
  /// is removed from this device: **whoever has no copy of the secret cannot
  /// open the data any more.**
  Future<void> signOut({bool keepOnDevice = false});

  /// The other accounts kept on this device, the last used first: signed out
  /// with `keepOnDevice`, left with [switchTo], or signed in before a [signIn].
  Future<List<DeviceAccount>> accounts();

  /// Signs out, keeping the current account in [accounts], and signs in as
  /// [subject] of [accounts], in the drive it last worked in. Unlike [signIn]
  /// no work comes along: the accounts stay apart.
  Future<SignIn> switchTo(String subject);

  /// The secret of [subject] in [accounts], to save it elsewhere. Sensitive.
  Future<String> secretOf(String subject);

  /// Removes [subject] and its secret from [accounts]. Its data stays in the
  /// file, but only the secret opens it again. For the signed-in agent use
  /// [signOut].
  Future<void> forget(String subject);

  /// The signed-in agent's profile (name, description, picture).
  Future<Profile> profile();

  /// The profile of the agent signed in now, and again after every change of
  /// it, made here or arriving from another device (a paired device or the
  /// server). The first event is the current profile. Ends when signed out; a
  /// sign-in as another agent needs a new call. Cancel the subscription when
  /// the screen goes away.
  Stream<Profile> watchProfile();

  /// Saves the profile name (not empty) and description (empty removes it) as
  /// a signed commit by the agent; it syncs like any edit.
  Future<void> updateProfile({required String name, String description = ''});
}

/// The accounts of [Identity] over an [archive] of secrets, for the real
/// identity and the fake one.
mixin KeptAccounts implements Identity {
  ArchivedAgents get archive;

  /// Stops signing and leaves no drive open.
  Future<void> leave();

  /// The profile name of an agent that is not signed in.
  Future<String> nameOf(String subject);

  @override
  Future<void> signOut({bool keepOnDevice = false}) async {
    final (secret, subject) = (this.secret, this.subject);
    // Kept before anything is forgotten: a crash halfway loses no account.
    if (keepOnDevice && secret != null) await archive.add(secret);
    await leave();
    // An earlier switch may have left a copy.
    if (!keepOnDevice && subject != null) await archive.remove(subject);
  }

  @override
  Future<List<DeviceAccount>> accounts() async {
    final kept = await archive.read();
    return Future.wait([
      for (final subject in kept.keys)
        if (!sameAgent(subject, this.subject))
          nameOf(subject).catchError((Object _) => '').then(
              (name) => DeviceAccount(subject: subject, name: name))
    ]);
  }

  @override
  Future<String> secretOf(String subject) async =>
      (await archive.read())[subject] ??
      (throw const StoreException(StoreErrorKind.notFound,
          'This account is not kept on this device.'));

  @override
  Future<SignIn> switchTo(String subject) async {
    final target = await secretOf(subject);
    final before = secret;
    await signOut(keepOnDevice: true);
    try {
      return await signIn(target);
    } catch (_) {
      if (before != null && secret == null) await signIn(before);
      rethrow;
    }
  }

  @override
  Future<void> forget(String subject) => archive.remove(subject);
}

/// [Identity] over one node's handle. [onChange] tells the node its secret and
/// drive changed (and the [SignIn.previousSecret] to archive, if any).
/// [archive] is where the secrets of the other accounts are kept.
class BridgeIdentity with KeptAccounts implements Identity {
  BridgeIdentity(this._handle, this._store, this._onChange, String? secret,
      {required this.archive})
      : _secret = secret;

  @override
  final ArchivedAgents archive;

  final bridge.AtomicStore _handle;
  final Store _store;
  final Future<void> Function(
          String? secret, String? drive, bool needsSync, String? previousSecret)
      _onChange;
  String? _secret;

  Future<T> _guard<T>(Future<T> Function() run) async {
    try {
      return await run();
    } on bridge.AtomicError catch (e) {
      throw storeExceptionFromBridge(e);
    }
  }

  @override
  String? get subject => _handle.agentSubject();

  @override
  String? get secret => _secret;

  @override
  Future<({String secret, String agentSubject, String drive})> create(
      String name) async {
    final made = await _guard(() => _handle.setup(name: name));
    _secret = made.agentSecret;
    _store.clearCache();
    _store.drive = _handle.drive();
    await _onChange(made.agentSecret, _store.drive, false, null);
    return (
      secret: made.agentSecret,
      agentSubject: made.agentSubject,
      drive: made.drive
    );
  }

  @override
  Future<SignIn> signIn(String secret) async {
    final before = _store.drive;
    final loaded = await _guard(() => _handle.signIn(secret: secret));
    _secret = secret;
    var drive = _handle.drive();
    final stay = driveAfterSignIn(
        before: before,
        signedInDrive: drive,
        broughtAlong: loaded.broughtAlong);
    try {
      if (stay != null && stay != drive) {
        await _guard(() => _handle.switchDrive(drive: stay));
      }
    } finally {
      // Sign-in succeeded even if returning to the previous drive failed.
      // Publish only the final drive, never the temporary private one.
      drive = _handle.drive();
      _store.clearCache();
      _store.drive = drive;
      await _onChange(secret, drive, loaded.needsSync, loaded.previousSecret);
    }
    return SignIn(
        agentSubject: loaded.agentSubject,
        drive: drive,
        needsSync: loaded.needsSync,
        broughtAlong: loaded.broughtAlong,
        previousSecret: loaded.previousSecret);
  }

  @override
  Future<void> leave() async {
    await _handle.signOut();
    _secret = null;
    _store.clearCache();
    _store.drive = null;
    await _onChange(null, null, false, null);
  }

  @override
  Future<String> nameOf(String subject) async {
    final agent = await _store.backend
        .getResource(subject)
        .timeout(const Duration(seconds: 2));
    return switch (agent.props[Props.name]) {
      StringValue(:final value) => value,
      _ => '',
    };
  }

  @override
  Future<Profile> profile() async {
    final p = await _guard(() => _handle.profile());
    return Profile(
        subject: p.subject,
        name: p.name,
        description: p.description,
        emoji: p.emoji,
        imageUrl: p.imageUrl);
  }

  @override
  Stream<Profile> watchProfile() {
    final subject = this.subject;
    if (subject == null) return const Stream.empty();
    // Not `async*`: such a stream cannot be cancelled while it waits. The
    // agent resource changes when a device of the same agent edits it: a peer
    // or the server writes it into the store like any other change.
    StreamSubscription<Resource>? sub;
    late final StreamController<Profile> controller;
    controller = StreamController<Profile>(
      onListen: () {
        sub = _store.watch(subject).listen((_) async {
          try {
            final p = await profile();
            if (!controller.isClosed) controller.add(p);
          } on StoreException {
            // Not readable right now; the next change tries again.
          }
        },
            // The agent resource is not in the store: nothing to follow.
            onError: (Object _) {},
            onDone: () => controller.close());
      },
      onCancel: () => sub?.cancel(),
    );
    return controller.stream;
  }

  @override
  Future<void> updateProfile({required String name, String description = ''}) =>
      _guard(() => _handle.setProfile(name: name, description: description));
}
