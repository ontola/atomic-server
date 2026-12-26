# atomic_chat_store

The `AssistantApi` of `atomic_chat` over a store of `atomic_sync_flutter`. An app
that has such a store shows the same chats, lists, search and apps as
atomic.place with `StoreAssistantApi`, and writes them the same way.

It is a package of its own because `atomic_chat` does not depend on the native
bridge, and `atomic_sync_flutter` does not depend on a user interface.

```dart
class HouseAssistantApi extends StoreAssistantApi {
  HouseAssistantApi(AtomicStore handle, String house)
      : super(
          store: () => handle, // AtomicStore.defaultStore after openDb
          chatParent: () async => house, // null: the private drive
        );

  @override
  Future<HostedAi?> hostedAi() async {
    final session = await savedSession(); // the host's own storage
    return session == null ? null : HostedAi.forSession(session);
  }
}
```

- **Where new chats go.** `chatParent` gives a drive or a folder. Everyone who
  may read that place can read the chats in it. The list of chats covers all
  drives of the store.
- **Scripts.** `runShell` and the description of the `sh` tool let the assistant
  write. `shellMayWrite: false` makes scripts read only.
- **The host's rules for writing.** Every write goes through `write`. Override it
  to refuse one: atomic.place does so for what still runs for an account that was
  left. `runShell` and every `embedCall` count as a write.
- **Errors** are `StoreCallException`: a `StoreException` whose text is the
  store's message.
- **Undo.** `RecordedChanges` lets the chat undo what the app's own tools wrote
  through a `Store` (see "Undoing the AI's edits" in `atomic_chat`). Its
  `ChangeRecorder` takes a `takeOut` for an app that marks a part as removed
  instead of destroying it. Edits by a script (`runShell`) are not recorded.
- **Not here:** `hostedAi` (abstract), and what `AssistantApi` leaves out by
  default: `setActiveDrive`, `forgetDrive`, the private drive, presence, the
  person's own profile, AI settings, feedback, and page calls that need a
  server (`createInviteLink`, `newDriveServers`, `putDriveOnServer`,
  `driveOnServer`). Override them where the app has them.
