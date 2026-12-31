import '../bridge/api/app_stream.dart' as bridge;
import '../bridge/api/error.dart' as bridge;
import '../bridge/api/resources.dart' as bridge;
import '../bridge/api/shared_vault.dart' as bridge;
import 'bridge_store_backend.dart';

/// A shared Cloud Vault for a drive: devices that are never online together
/// still get each other's changes, through sealed objects at the account
/// service, which cannot read them. A phone in the background can then stop
/// its [Peers] and only make a small request now and then.
///
/// Not `VaultBackup`, which backs up the person's own drives. An account has
/// one vault per drive, so the backup leaves a drive out that has a shared
/// vault here. `session` is the linked account's saved session
/// (`AtomicAccountSessionStore.read`), as for the backup.
///
/// ```dart
/// // On a device of the drive's creator, with the other device connected:
/// final s = await node.apps.dial(otherId, node.sharedVault.channel);
/// await node.sharedVault.invite(session, drive, [s]);
/// // On the other device, signed in to its own account:
/// node.apps.listen(node.sharedVault.channel)
///     .listen((s) => node.sharedVault.answer(session, s));
/// // From then on, on both:
/// await node.sharedVault.sync(session, drive, changed: true);
/// // Later, to go on without anyone else:
/// await node.sharedVault.invite(session, drive, [], replace: true);
/// ```
class SharedVault {
  SharedVault(this._handle);

  final bridge.AtomicStore _handle;

  Future<T> _guard<T>(Future<T> Function() run) async {
    try {
      return await run();
    } on bridge.AtomicError catch (e) {
      throw storeExceptionFromBridge(e);
    }
  }

  /// The channel of [AppStreams] on which devices are let in.
  String get channel => _handle.sharedVaultChannel();

  /// The vault of [drive] on this device, `null` when it has none.
  bridge.SharedVaultInfo? info(String drive) {
    try {
      return _handle.sharedVaultInfo(drive: drive);
    } on bridge.AtomicError catch (e) {
      throw storeExceptionFromBridge(e);
    }
  }

  /// Turns on the vault of [drive] with the devices behind [streams], dialled
  /// on [channel]. Only on a device of the drive's creator. With [replace]
  /// the writers that are not in [streams] lose access; pass no streams to go
  /// on alone. They keep what they already received. A device in [streams]
  /// that fails stops the call, and nothing changes. Returns the agents that
  /// take part now.
  Future<List<String>> invite(String session, String drive,
          List<bridge.AppStream> streams, {bool replace = false}) =>
      _guard(() => _handle.sharedVaultInvite(
          session: session, drive: drive, streams: streams, replace: replace));

  /// Answers a device that dialled on [channel]. Returns the drive whose
  /// vault this device takes part in now.
  Future<String> answer(String session, bridge.AppStream stream) =>
      _guard(() => _handle.sharedVaultAnswer(session: session, stream: stream));

  /// Fetches what others wrote and brings what this device wrote. [changed]:
  /// this device may hold changes the vault lacks. Without it and without
  /// news this is one small request.
  /// After an error everything is still pending, and the next call brings it,
  /// whatever its [changed] says.
  ///
  /// Look at `formerWriters` of the result on the owner's devices. When
  /// someone's right to write the drive is taken away, the next pass closes
  /// the vault to them. They keep the key, so they are listed there on every
  /// pass until you call [invite] again with `replace: true` and the devices of
  /// those who stay.
  Future<bridge.SharedVaultReport> sync(
          String session, String drive,
          {required bool changed}) =>
      _guard(() => _handle.sharedVaultSync(
          session: session, drive: drive, changed: changed));

  /// Stops using the vault of [drive] on this device. What is stored and the
  /// other devices stay as they are.
  void unlink(String drive) {
    try {
      _handle.sharedVaultUnlink(drive: drive);
    } on bridge.AtomicError catch (e) {
      throw storeExceptionFromBridge(e);
    }
  }
}
