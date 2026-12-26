# atomic_chat

The assistant screens of the atomic.place Flutter app, as a package another
Flutter app can use: the home (drives, recents, activity, AI chats, favorites,
messages), AI chat with the linked account's hosted AI and voice,
conversations (DMs and group chats), search, and resources drawn by the web
app's embedded renderer. It depends on `atomic_sync_ui` (account client,
`AppColors` theme tokens) and on Flutter plugins (web view, speech,
recording), never on a native bridge or on the app.

```dart
import 'package:atomic_chat/atomic_chat.dart';

MaterialApp(
  theme: ThemeData(extensions: const [AppColors.light]),
  home: AppShell(
    api: const MyAssistantApi(),
    drive: activeDrive,
    profile: (_) => const MyProfilePage(), // pops `true` on sign-out
    home: ChatsScreen(
      api: const MyAssistantApi(),
      drive: activeDrive,
      onSignOut: signedOut,
    ),
  ),
);
```

## What is in it

| Part | Files |
| --- | --- |
| The seam and its types | `AssistantApi`, `models.dart` (`ChatSummary`, `ChatMessage`, `ConversationMessage`, `ConversationRow`, `SearchHit`, `DriveInfo`, `RecentResource`, `ActivityEntry`, `visibleDrives`, `driveKey`, `AssistantJson`) |
| Shell | `AppShell`, `ShellController` (`ShellPage` kinds, `open`/`openPage`), `ShellScope`, `AppBottomBar`, `SlideBackRoute`, `CoveredInsetsFreeze` |
| Screens | `ChatsScreen` (home sections, `timeAgo`, `groupChatsByAge`), `ChatScreen` (also `voiceMode`), `ConversationScreen`, `SearchScreen` (also `scopeDrive`), `NewDocumentSheet` |
| Resources | `openResourceView` and the native view registry, `ResourceView`, `EmbedServer`, `ResourceWebView`, `ResourceRow`, `iconForClass` |
| AI and voice | `HostedAi`, `LiveVoice` / `LiveCall` / `LiveAudio` (live voice calls), `voice.dart`, `hosted_voice.dart` (the `voice_*` SharedPreferences keys), `VoiceSettings` (the voice section of the host's AI settings) |
| Small widgets | `HoldFan` (from `atomic_sync_ui`, re-exported) |

## An AI chat inside another app

`ChatScreen` can be a page of an app with its own tools:

```dart
ChatScreen(
  api: api,                              // canConnectAccount + connectAccount:
  subject: chat,                         // the app signs in on its own page
  tools: myTools,
  toolLook: (step) => step.toolName == 'add_space'
      ? ToolLook('Proposed a room', icon: Icons.meeting_room_outlined)
      : null,                            // null: the package's own words
  actions: [planButton],                 // in the title bar
  attachActions: [
    AttachAction(label: 'Scan room', icon: Icons.view_in_ar, run: scan),
  ],
  attachmentPicker: picker,              // keeps(file): also what the AI
)                                        // cannot read, such as a PDF
```

`toolLook` only changes what is shown; the chat stores the call as it was, so
other apps and the AI see the real tool.

## The bottom bar

Home, Search, New, Profile and Settings (or the page's More menu). The
button of the page on top is the current one: dimmed with a dot under it, and
a tap does nothing. Pages the bar opens carry a route name (`ShellPage`:
`home`, `search` / `search:<drive>`, `new-chat`, `voice-chat`,
`new-resource`, `profile`, `settings`); `ShellController.open(kind, …)`
pushes one only when none is on top, pops back to it when it is further down,
and ignores a second push within 300 ms (a double tap). A host page opened
from the bar goes through it as well (`AppShell.profile` is opened as
`profile`).

New lists its kinds on a tap; Search has more choices on touch and hold:

- **New**: tap = a list (hold = the same list, drag to a row): *AI chat* (always
  a fresh one; on an empty new chat its field gets the cursor), *AI voice* (`ChatScreen`
  with `voiceMode`: a live voice call, see below), *Document* (the native
  `NewDocumentSheet`: name, drive, Create through `AssistantApi.createResource`;
  the drive is remembered as `new_resource_drive`), *Other…* (the web app's
  `/app/new` page in that drive).
- **Search**: tap = every drive. Hold: *All drives*, the four drives used
  last, *More…* for the rest; a drive opens `SearchScreen(scopeDrive: …)`,
  which says `In: <drive>` with an x back to every drive.

## HoldFan

A button with a default action on tap and more on touch-and-hold, or (with
`tapOpensMenu`, as on New) a list on tap and the same list to drag through on
hold. It lives in `atomic_sync_ui` (no dependency on this package) and is
re-exported here. Choices are always one vertical list (`HoldFanLayout.list`
above the button, `.side` to the right of a rail button); there is no fan.

```dart
HoldFan<String>(
  tooltip: 'New',
  tapOpensMenu: true,                   // a tap lists the items too; without it onTap runs
  items: const [
    HoldFanItem('AI chat', 'chat', icon: Icons.chat_bubble_outline),
    HoldFanItem('AI voice', 'voice', icon: Icons.mic_none),
    HoldFanItem('Document', 'doc', icon: Icons.description_outlined),
  ],
  onSelected: (value) => open(value),
  child: const Icon(Icons.add),         // what the button shows; HoldFan is the tap target
)
```

A tap (with `tapOpensMenu`) opens the list at once as a rounded card of rows
(icon and label, 48 dp) in the root overlay, over a slightly dimmed page:
tap a row to pick it; a tap elsewhere, or back (`HoldFan.dismissOpenMenu`,
called by the shell), closes it. Hold about 250 ms (a haptic tick) and the
same list opens; slide onto a row (it lights up, a tick per change) and let go
to pick it. Letting go elsewhere or a cancelled touch picks nothing; letting
go where the hold began keeps the list open to tap. Without `tapOpensMenu`
(Search, the Home headings) a hold shows the items as pills in the same kind
of column. Screen readers get a long-press action (`menuLabel`, "More
options") that lists the same items in a plain sheet. `onOpen` runs as the
list opens (to refresh the items for next time); `selected` marks it as the
current page.

## Wiring a host

**`AssistantApi`.** Every read and write of the screens goes through it; the
package has no other way to the store. Implement it over your client and pass
it to `AppShell`, `ChatsScreen` (and anything you open yourself). If your store
answers with the JSON of `atomic_lib::host` (lists, chats, conversations,
search), `AssistantJson` reads it. `hostedAi()` returns the linked account's
AI: read the saved session from your own storage and call
`HostedAi.forSession(session)`; return null when no account is linked.
`embedCall` answers the embedded page's calls (see `ResourceView`). An app
with a store of `atomic_sync_flutter` extends `StoreAssistantApi`
(`packages/atomic_chat_store`), as the atomic.place app does in
`flutter/lib/assistant/atomic_assistant_api.dart`.

**Some of the web app's tools.** `ChatScreen` takes the host's own tools
(`tools`) and the web app's (`toolBridge`). With both, the web app's tools win on
a name clash and its system prompt is used. A host with its own rules for
changing data wraps the bridge, and passes its rules as the prompt:

```dart
final page = WebViewToolBridge(api: api, drive: () async => driveSubject);
final bridge = SelectedToolBridge(page,
    names: {'create_app', 'update_app', 'try_app', 'create_table',
        'add_table_columns'},
    prompt: houseRules); // null: the web app's prompt; '': none of either
```

The app builder reads code and data with the `sh` tool: keep the web app's by
adding `'sh'`, or have your own in `tools` (`assistantTools` has it when the host
runs scripts). Make both once per chat screen, not in `build`, and call `page.close()` when the
screen goes. Reviewing edits (Keep, Undo) works as without the wrapper.

The classes of an app or a table go into the drive's default ontology. A drive
made in the web app has one; for another drive `WebViewToolBridge` has the store
make it before the page opens (`embedCall('ensureDefaultOntology')`), if the
person may edit the drive. An answer has at most 8 rounds of tool calls:
`HostedAi(maxToolRounds: …)`, also on `forSession`, sets another limit.

**Undoing the AI's edits.** Edits are saved at once. The bar over the field
counts those of the web app's tools (a `toolBridge` that is a `ReviewableBridge`)
and of the host's tools (`changes`), and undoes each where it was made. For tools
that write through a `Store` of `atomic_sync`, `RecordedChanges`
(`packages/atomic_chat_store`) is such a source:

```dart
final changes = RecordedChanges(ChangeRecorder(store)); // once per screen
ChatScreen(api: api, tools: changes.tools(houseTools), changes: changes,
    toolBridge: bridge, undoOnly: true);
```

By default the person keeps or undoes each edit, and leaving with some undecided
asks. With `undoOnly` the bar offers only Undo (of all of them), leaving asks
nothing, and the next message keeps the edits so far.

**Host pages.** The user's page (agent, sync, account) belongs to the host:
pass it as `AppShell.profile` (or `ChatsScreen.profile`). It pops with `true`
when the person signed out, and the home then calls `onSignOut`. Without a
profile page the Profile button is off.

**The embed asset bundle.** `ResourceView` shows resources the native views do
not cover with the web app's renderer (`browser/data-browser/src/embed/`),
served by `EmbedServer` on the loopback address from the host's assets. The
package does not ship the bundle: the host builds it and declares it as
assets. The atomic.place app runs `flutter/scripts/build_embed.sh` into
`flutter/assets/embed/` and declares `assets/embed/` and
`assets/embed/assets/` in its pubspec. That is `EmbedServer.assetRoot`'s
default; another location (or another `AssetBundle`, `EmbedServer.bundle`) is
set before the first resource opens.

**Native views.** `nativeViews` maps a class shortname to the native view for
it; AI chats (`ai-chat`) and conversations (`conversation`) are registered by
default, everything else opens in the web renderer. A host adds or removes one
with `registerNativeView(className, builder)` (a class URL works too; null
removes it).

**Theme.** The screens read `context.appColors`: register `AppColors.light` /
`AppColors.dark` (from `atomic_sync_ui`, re-exported here) in the theme.

**Live voice calls.** `HostedAi.live` says how to reach GPT-Live (through the
account, or with the person's own OpenRouter key), and `LiveAudio` is the
microphone and speaker. The phone's own, `NativeLiveAudio`, needs the host's
native side on the channel `atomic_chat/live_audio` (`LiveAudio.kt`,
`LiveCallService.kt` and `LiveAudio.swift` in `flutter/`). Where no call
can be had (a host without it, an account without live voice, a service that
does not answer) the chat says so and is typed or dictated. Another device can be the microphone and speaker with a
`LiveAudio` of its own (`ChatScreen(liveAudio: …)`). The design is in
`planning/live-conversations.md`.

**Platform setup.** The host app grants what the plugins need: the
microphone and speech permissions for voice (`RECORD_AUDIO`,
`NSMicrophoneUsageDescription`, `NSSpeechRecognitionUsageDescription`), and on
Android cleartext to `127.0.0.1` for the embed's loopback server (the app's
`res/xml/network_security_config.xml`).

Run `flutter analyze` and `flutter test` in this directory. Tests use fakes
(`test/unimplemented_api.dart`, `FakeApi` in `test/assistant_screens_test.dart`).
