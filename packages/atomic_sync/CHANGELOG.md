## Unreleased

* `ChangeRecorder` undoes what a piece of code, such as an assistant's tool, wrote
  through a `Store`, also over several resources, and leaves later edits by
  others alone.
* `CalendarFeed`: a calendar that other calendar apps subscribe to, made by
  the server from resources with a date.
  `StoreBackend.signCalendarFeed` is new: implementers must add it.
* Renamed from `atomic_store` to `atomic_sync` and published on pub.dev
  (`dart pub add atomic_sync`). Change `package:atomic_store/atomic_store.dart`
  to `package:atomic_sync/atomic_sync.dart`.
* `Store.installOntology` stores an app's ontology bundle in the local store
  as if it had been fetched (no network, no commit, nothing syncs), so its
  classes and properties resolve offline. `StoreBackend.installOntology` is
  new: implementers must add it.
* `Store.registerApp` records an app as a `ExternalApp` in a drive, so the
  web app can list it and offer "Open in <app>" (`Classes.externalApp`).
* `Resource.moveTo`; `set` stores a `String` as a link for `Props.parent` and
  `Props.isA` (`Props.linkProperties`).
* `JsonValue.strings` / `.encode` / `.data`, `Resource.setStrings`,
  `getStrings`, `setJson`, `getJson`.
* `search(isA:)` and `watchChildren(isA:)`. `StoreBackend.search` takes `isA`.
* `store.serverSearch` searches on the connected server, for what this device
  does not hold (`ServerSearchBackend`, `InMemoryBackend.server` in tests).
* `SearchQuery` reads the search syntax (`"words in a row"`, `-word`, `OR`) in
  Dart, and `InMemoryBackend.search` uses it, also in `Props.textContent`.
* `Inbox.open` opens the Inbox of the private drive derived from the signed-in
  agent's key, when the backend can name that drive (`PrivateDriveBackend`,
  `InMemoryBackend.privateDrive` in tests) and the store holds it, and the
  drive you pass otherwise. Mail and push only use the addresses there.
  `Inbox.addressElsewhere` says that an address or device was set up in the
  drive you passed instead: ask the person to enter it again.
* `InMemoryBackend.search` scopes by ancestry and fills `className`, `drive`
  and `title` like the real index.

## 0.1.0

* `Store` and `Resource` over an injectable `StoreBackend`: `getResource`,
  `search`, `createDrive`, `newResource`, `watch`/`subscribe`; `Resource.get`,
  `set`, `remove`, `save`, `isA`, `children`.
* Typed `Value`s and `StoreException` kinds; `InMemoryBackend` for tests.
