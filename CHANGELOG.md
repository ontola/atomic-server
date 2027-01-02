# Changelog

List of changes for this repo, including `atomic-cli`, `atomic-server` and `atomic-lib`.
By far most changes relate to `atomic-server`, so if not specified, assume the changes are relevant only for the server.
**Changes to JS assets (including the front-end and JS libraries) are not shown here**, but in [`/browser/CHANGELOG`](/browser/CHANGELOG.md).
See [STATUS.md](server/STATUS.md) to learn more about which features will remain stable.

## UNRELEASED

- iPhone app: it starts again on iOS 27. Builds made with Xcode 27 closed right away, because iOS asks for the newer scene life cycle.
- iPhone app: live sync with a server works. Its secure connection (`wss`) never opened, because `atomic_lib` found no certificates to trust on iOS.
- Flutter app: a newer QR scanner for pairing devices (`mobile_scanner` 7). On iPhone it uses Apple's own barcode reader instead of Google's, so the app also builds for the iOS simulator on Apple silicon Macs.
- `atomic_lib`, and everything built with it, contains one crypto library for HTTPS (ring) instead of two. That makes apps smaller. An app that builds its own `reqwest` client and counted on `atomic_lib` for the crypto now calls `client::install_default_crypto_provider()` at startup.
- `atomic_lib`: an app that already runs an Iroh endpoint can sync over that one, next to its own protocols, so it needs only one: `sync::peer::start_with_endpoint`. Who may read and write is checked the same way. The endpoint stays the app's: `stop` ends the sync and leaves it open. `atomic_lib::iroh` is the version of Iroh that fits.

## [v0.42.8] - 2027-01-02

v0.42.7 was not published. Its changes are in this version.

- Trying an app (`app try` over MCP) says when the app shows its stylesheet as text, when a list has nothing to choose from, and when something it saved is not on the screen. An app that shows an id instead of a name fails the try. An app can write and read the name of a row as `name`.
- Checking and trying an app (also `app try` over MCP) refuses a number outside the range of its column, offers rows for a link without a class, and says when rows still link to a deleted one or a field goes away while somebody types.
- Trying an app (`app try` over MCP): a field that is not there says which buttons may open its form, a label that occurs twice says how to reach the second, and `"type": "select"` with a `value` picks that value.
- Flutter app: no more "sync problem" on your avatar and the User page, and no message about it, when none of your other devices answers while the drive you use is up to date in Cloud Vault, such as after signing in on a new phone. The row of each drive that is backed up there says "Up to date · Cloud Vault" with the time of the backup, instead of "Can't reach another device", unless a server couldn't be reached either. Changes that can't be sent still show. Without a connection, "Could not reach the account provider" no longer ends with a technical name.
- Wear OS tasks app: "Speak in", at the bottom of the list, sets the language in which you say a new task, for a watch that is set to another language than the one you speak.
- Flutter app on Android: the User page has an **Install on watch** row under **This device** while your Wear OS watch doesn't have the tasks app, also after you closed the line about it on My tasks.
- Rust library and Flutter package, shared vault (experiment): a writer whose right to write the drive is taken away is out at the owner's next sync, on any of the owner's devices, before there is a new key. A copied or restored database keeps every edit, and an interrupted upload is finished without a new pairing. Who takes part follows the drive's own list of writers, and what a failed sync left behind goes along with the next one.
- Lines that Atomic posts in a chat by itself, such as "Started the meeting." and "Started recording.", now always appear in the order they happened.
- The due date field of a task in Safari no longer saves a year you are still typing: "20" and Enter used to give the task the year 0020. Enter now keeps the field open, and leaving it keeps the old date. A day picked in a calendar you opened with the space bar is saved right away, and a due date in another year shows that year ("Due 31 Mar 2028") wherever a due date is shown, such as on an assigned comment and in My tasks.
- The server, also the one inside the desktop app, answers about three seconds sooner after a start, and about ten seconds sooner without internet. It no longer waits for the connection that syncs with your other devices; that one follows in the background.
- Flutter app: a drive you make in the app is backed up to Cloud Vault by itself when your private drive is. Before, you had to turn that on for every new drive. You can still turn it off per drive.
- Flutter app: the User page says so when a drive that is not on your device yet will come from Cloud Vault, and when it waits for wifi. When Cloud Vault could not be reached, the app soon tries again by itself.
- Two people, or two devices, who open the same new, empty document before either has the other's body no longer hide each other's text. Each made a body of its own and after syncing only one showed; now both make the same empty body, and what each types shows in it.
- The history of your private drive no longer lists versions dated 1 January 1970, made from its start content or from putting back drives it had hidden, in the app and in the shell's `log` and `revert`, and restoring one of them can no longer take away the drive's name and class. The same holds for the empty body of a new document, which also no longer hides who made an older document without a genesis certificate.
- The **New** row under a drive in the sidebar, and its New Table, New Document and other buttons, no longer jump up a line when "Syncing…" goes away right after you open a new or empty drive. A click that fell in that moment did nothing. The sync and loading lines now come below the row.
- Opening a document that nobody opened yet, in a drive you may only read, no longer sends a change that the server refuses. See the [browser changelog](browser/CHANGELOG.md).
- Flutter app on Android: when your Wear OS watch doesn't have the tasks app yet, the My tasks page says so in one line. **Install** opens its Play Store page on the watch, so you don't have to look for it there. The cross hides the line for good.
- Turning on Cloud Server for a drive that is on another server works. It ended with "drive not held here", and of a large drive only a part arrived. Your app now signs for the copy, so both servers need this version. The signature is good for that one drive, on that one server. `POST /replicate-drive` takes it as `auth`; see the [docs](docs/src/websockets.md#authentication).
- Drives that disappeared from your list because an earlier version made your private drive again on another device come back by themselves in the web app. What you removed from the list or deleted stays away.
- Android: a device announces itself for your drives again, so your own devices find each other and signing in with your key brings your data to a new or reinstalled app. The announcement crashed silently on Android.
- `atomic_lib` from crates.io compiles again in a new project, and so do `cargo install atomic-cli` and `cargo install atomic-server` without `--locked`; cargo combined two versions of Loro that do not fit.
- When something was made (`createdAt`) can no longer be changed by an app: the date in the signed genesis certificate always wins, in the resource and in lists sorted by it. Commits that carry another date are still accepted. A row that already had another date shows the signed one at once, and moves to its place in such lists with its next edit. `atomic_lib`: `CommitBuilder::set_genesis_date`.
- What the agent shell (`sh`) and the MCP tools make now has a signed genesis certificate too, as what you make in the app has. So its date of creation can't be changed later either.
- An app in a marketplace can have several tables, such as tasks and lists. It declares them in a manifest that it publishes next to its code, with the URL of a published class for each, so its rows have the same types in every drive. This replaces `app-schema` in the catalog entry, which is no longer read. See the [browser changelog](browser/CHANGELOG.md) and `docs/src/plugins/publishing-apps.md`. [#3362](https://github.com/ontola/atomic-server/issues/3362)
- Flutter app: signing in shows one step at a time. First your email address or your browser, with another device (QR code) and your secret key under "More options". The browser opens right away, and the app tells you when it could not. You can now also sign in with the code from an email where you link your account on the Sync page.
- Flutter app: your account at the top of the Sync page is one list, with your secret key and signing out in it. Tap your name to edit your profile.
- Flutter app: after signing in on a new device, your drives come back from Cloud Vault. Before, the app only looked for them on your other devices and on servers, and stopped at "Couldn't reach your devices" when none was on. Your other drives, and files, wait for wifi unless you turned that setting off.
- Error reports and feedback from the atomic.place apps go to our own GlitchTip server in Germany instead of Sentry. Feedback now arrives as an ordinary event, so if you set `SENTRY_DSN_BROWSER` on your own server, it shows up between your issues instead of under User Feedback.
- Flutter app: Cloud Vault can be turned on right after you made an account in the app. It said "This account belongs to another identity".
- Your list of drives, and the name and sharing of your private drive, are no longer lost now and then when you make something on a device that does not have your private drive yet, such as a phone or browser you just signed in on.
- Going back after making a new drive no longer makes another empty drive, in the Flutter app and in the browser. Back now goes to where you were before.
- "Buy AI credits" and "Get more credits" open the AI credits tab of your atomic.place account, in the Flutter app too.
- Flutter app: pages of an account you just added open right away. When its drive was not on the phone yet and you left the waiting screen through the bottom bar, they said "This page could not be found" until you restarted the app. The waiting screen now covers the bottom bar and has "Connect by address" for a drive on your own server; the back arrow and Android's back button return to the account you came from, also while it is still searching.
- Signing in with your key (also in the phone app), and opening a drive in the desktop app, also ask before they connect to the address of a server that this device does not know. In the phone app, the Sync page still shows such a server, and only uses it when you switch to it. After "Not now" the phone app gets the drive, and others on that server, from your own devices or ones you paired.
- Flutter app: the field for your secret key is empty again after you signed in with it.
- Syntax errors from the agent shell (`sh`) say the line and column where parsing failed, next to the construct they name.
- Devices that sync directly with each other check each other's sign-in more strictly.
- A device that finds another one for a shared drive by itself shares what the other one's account may read. Devices you connected yourself, your own devices and public drives sync as before.
- Checking and trying an app (also `app try` over MCP): the name of a column may differ in capitals, spaces or dashes, a row made in a table is always a row of that table, a try can save a file, and pressing "Bram" no longer presses "Delete Bram".
- Connecting a service such as Notion works again. See the [browser changelog](browser/CHANGELOG.md).
- Flutter app: the new-drive page asks servers as you, signed: a server with an owner offers itself to you instead of looking closed. One that refuses the signature is asked again without it.
- When someone shares a drive or page with you by your Atomic ID, you get a notification: "Joep shared Household with you", also on your phone. Opening it adds it to your drives and to **Shared with me**. Until then nothing is added, so a stranger cannot fill your lists.
- Servers answer `GET /shared-with-me` with what others shared with the signed-in Agent, and wake their phone for it. See the [docs](docs/src/atomicserver/API.md).
- Documents have their own right-click menu; see the [browser changelog](browser/CHANGELOG.md).
- Desktop app on macOS: a click on the menu bar icon shows its menu over a full-screen app too. The menu opened out of sight, on the desktop.
- A page of another drive than the selected one now shows changes live, such as new comments in its Comments panel. They only appeared after you pressed Set Drive.
- A server in owner mode answered "no new Drives" to everyone, its owner included, and the app hides such a server from the new-drive dialog — so a server could be missing from the one person whose drive it would take. The app of the owner, and of the members of `ATOMIC_MEMBER_DRIVE`, now sees it: a signed probe from them is answered yes. Everyone else still hears no.
- The Share dialog no longer says that anyone can open something public when its drive is not on a server. It says that other people cannot open a public link to it.
- Updated dependencies to fix known vulnerabilities.
- Tighten who may bind a host name to a drive.
- When you let an app change a table right after opening the page, that permission could get lost. It is now kept.
- A page that did not load twice within 30 seconds stayed on "Loading AtomicServer…". It now tries again each time.
- Avatars in the sidebar and at the top of a page go away when someone no longer uses that tab. See the [browser changelog](browser/CHANGELOG.md).
- Search: among similar matches, what is directly in your drive or close to the top comes first, and a long description no longer pushes a page with a matching name down. Your search index is not rebuilt.
- Flutter app: your phone now shows a notification for new direct messages, messages in shared chats, mentions, replies and comments to you, and tasks someone else gives you, also when the app is closed. On the lock screen the text is hidden when the phone is set to hide sensitive content. With a server that supports it they arrive within seconds; otherwise Android decides when a closed app may look, about every 15 minutes and less often while the phone is asleep. The app asks once whether you want them; the switch is next to **Sync in the background** on the User screen.
- Flutter app: the Notifications on the home, and their full list, follow while you look at them, and list replies, mentions and comments to you also when no web app of yours is open, on all your devices. A tap on one about a comment opens the comments at it. A mention in a chat shows as `@Name` instead of code. Plain chat messages no longer get into the list after you opened a page in the app. On Android, a tap on several folded notifications opens the list they are in, and none of them goes away until you open its page.
- Flutter app: people can send you a direct message when you only ever used the phone app. They were told that you had no encryption key yet, until you signed in once in a browser.
- Servers can wake a phone when something arrives for its person: an app registers its push endpoint with `POST /push-devices`, and the server sends it `{"wake":"sync"}`, never what happened. The server bounds the number of wake requests per host. `POST /push/fcm/{token}` now only wakes the app too, whatever the sender's body says.
- For Flutter apps built on Atomic Data: `packages/atomic_chat_store` gives an app with its own store the AI chat, lists and app builder of atomic.place, and the chat can undo what the app's own AI tools changed.
- Flutter app: the AI can make an app in a drive that was made in the Flutter app. It answered that the drive "has no default ontology".
- Trying an app (`app try` over MCP) says which question of the app it answered with yes, and `drag: "canvas"` draws on the canvas instead of pressing a button that has the word in it.
- `atomic_lib`: `host::create::ensure_default_ontology` gives a drive the default ontology that the web app makes, when it has none.
- Desktop app: **Settings > Backup folder** keeps an encrypted copy of all your drives, with their files, in a folder you choose, such as an external disk. It updates by itself and writes only what changed. On a new computer you restore from that folder with only your secret: no account or server needed. When a backup did not work, the settings say so and why. See the [docs](docs/src/app/backup-folder.md).
- `atomic_lib`: `host::folder_backup` (feature `ws`) makes and restores that backup. `FilesystemVaultStore` writes an object in one step, so a disk that is unplugged halfway leaves no damaged one.
- An open task looks calmer, with the circle that completes it in front of its title. See the [browser changelog](browser/CHANGELOG.md).
- Connected AI agents (MCP): the instructions for apps are shorter, and start from ready-made parts: a list of rows with add, edit and delete (`store.ui.list`), Atomic's own form for a new or existing row (`store.ui.form`), and a look for plain HTML. See the [browser changelog](browser/CHANGELOG.md).
- An app that may change a table outside its own data can change the rows of that table, but no longer the table itself or its other views. The browser asks the person once whether an app they made may change a table; see the [browser changelog](browser/CHANGELOG.md).
- What an app or plugin may do is changed only by a person: its read and write lists, its place, its grants and scopes, whether it is active, and the release and catalog entry it came from. An app also does not delete itself or install another one, and does not delete, move or share the drive or a folder that it or another app is in. The same goes for changes that arrive through sync.
- An app no longer changes who has access to a page or table outside its own data: who may read it, change it or add things to it, or who is invited. Only a person does. It also does not move a page of yours into its own data. The same goes for changes that arrive through sync.
- `atomic_lib`: a node with the `webrtc` feature syncs drives directly with web browsers. On a device that was only just signed in it gets your private drive, and the drives in it, from your other devices that are open, and from nobody else.
- Flutter app: you can open an invite link. Paste it under **User > Open an invite**, also for a drive that is on no server. The drive goes on your list and opens. When the device of the person who invited you is not online, the app says so within a minute.
- Devices that sync directly with each other compare only when something changed, and otherwise about every half minute. They did that every two seconds, also while nobody used them.
- Flutter app: a phone that signs in while your account is only in a browser gets your drives from that browser. It stopped at "Couldn't reach your devices". The User page shows that a browser is connected.
- An invite to edit a drive on no server also works when you could already read that drive. It changed nothing.
- Flutter app: in a drive that you may only read, the app says so when you add or change something, and saves nothing. The change stayed on your phone, where nobody else saw it.
- Flutter app: the drive of an invite opens on the home also when you leave the User page while the app looks for the other device, and the app says sooner that it is open.
- Devices that sync directly keep getting new pages within seconds when one of them has something the others refuse. That could take most of a minute.
- Flutter app: direct sync with browsers is part of the Rust node now, so the app no longer carries a second WebRTC library. Other apps can use it too: `node.browserSync` in `atomic_sync_flutter`, off until you start it.
- Desktop app: a drive that you open through an invite between devices goes on your list of drives, so your other devices get it too.
- Desktop app: your drives sync directly with a browser on another computer or phone, with no server in between. Both must be open, but the window may be closed to the tray. Settings > Sync shows how many devices are connected. A drive that is only in the app can be shared with a link too. See the [docs](docs/src/browser-peer-sync.md).
- `atomic_sync_flutter`: `openWebrtcLink`, `WebRtcLink`, `WebRtcLinkStart` and `WebRtcLinkOutput` are gone. Use `node.browserSync`, which finds the devices and opens the connections itself. In Rust that is `atomic_lib::sync::webrtc::WebRtcSync`. `DriveSyncState` of `atomic_sync_ui` has a new value `connected`, so a `switch` over all its values needs a case for it.
- `atomic_lib`: someone who accepts your invite while only your app is open gets the drive. The app first sent a change to a drive the other did not have yet, and the browser ended the connection.
- `atomic_lib`: two devices that each made one edit while apart could look level to a server and keep their edits to themselves. A copy to a server now says who made which edits, when the server can read that.
- Search: a text with one extremely long word without spaces no longer uses up the memory. Only the first 256 characters of a word are indexed.
- An edit that waits for something another device still has to send is tried again after the next sync, also in the desktop and mobile apps.
- Connected AI agents (MCP): the ready-made parts work in `app try` too: a list with add, edit and delete, and the form for a row. A try that went well also says what was not seen, such as changing a row. A step like `click` or `fill` does what is meant, and a step that says nothing is skipped. A resource in an app has its subject as `resource['@id']` too.
- Connected AI agents (MCP): the check of an app fails when it reads a column that its table does not have, and says which table has it.
- A drive that is on another server than the one the web app is connected to opens there, when the connected one refuses it. For a server this device does not know, the app asks first. See the [browser changelog](browser/CHANGELOG.md).
- Connected AI agents (MCP): `app try` says when Atomic refused a write that the app kept to itself, says plainly that there is nothing to clean up after a try, and can choose from a list with a `select` step.
- Connected AI agents (MCP): `app try` says when an app shows an id where a person needs a name, and that rows of an earlier try are gone. See the [browser changelog](browser/CHANGELOG.md) for what an app can show and save by name.
- `atomic_lib`: what the app makes by itself in a drive (Trash, Comments, the Inbox, the AI Chats folder and the table for a first task) can be a [slot](docs/src/schema/slot-ids.md). Two devices that both make one while offline then make the same one, instead of two. Making them is still off (`slot::set_minting`), so that a release that can read them goes out first.
- A table whose column setup is missing shows its rows, and you can restore the columns. See the [browser changelog](browser/CHANGELOG.md).
- Desktop app: Cloud Vault now also backs up files over 4 MB that you saved in the virtual drive. It left them out and said they were missing. After a change it uploads only the parts of the file that changed.
- `atomic_lib`: `vault::sync::drive_file_chunks` tells which files are stored in chunks, `blobs_to_back_up` what a backup stores of them, and `MissingFiles` keeps track of a restore. `drive_file_hashes` is gone: use the keys of `drive_file_chunks`. `DriveVault::file_hashes` lists chunks; `missing_files` and `import_file` still speak of whole files.
- Backup folder: a file from the virtual drive that this device has as one blob, after a restore for example, is backed up too. It was listed as missing.
- A repeating task has the same due date on a board, in a table and in a calendar as in My tasks. See the [browser changelog](browser/CHANGELOG.md).
- Files over 4 MB that you saved in the virtual drive of the desktop app now sync to your server and your other devices. Only their name arrived. After a change, only the parts of the file that changed are sent, and what did not arrive is asked for again at the next sync. The server or device that receives the file needs this version.
- Storage figures of a drive now include files that are stored in chunks.
- `PUT /blob/<hash>` also takes a part of a file, when a resource on the server lists it in `chunks` and its drive may be written. A download of a file that is not completely on the server answers 404, no longer 500.
- An open folder shows items right away when you drag them into it in the sidebar. See the [browser changelog](browser/CHANGELOG.md).
- `atomic_lib`: `Resource::chunk_hashes` gives the chunks that hold the bytes of a File. `ReplicateOutcome` has `files_missing`. A server with the new `missing-blobs` capability asks for bytes it still lacks after a `SYNC_OK`.
- Plugins: a schedule or trigger runs the code you approved when you turned it on. When the code or schemas change, it waits until you approve them on the plugin page. Another interval or other settings do not approve new code. Existing schedules and triggers keep working: the code of their first run after this update counts as approved.
- Plugins: a draft reads only its own drive and what is public. An installed app runs only the version that is installed, and requests to outside services need a release that the plugin uses.
- Flutter app: "Remove from list" takes a drive off your list on all your devices, also in the web app, when you have an atomic.place account. It works offline too. Nothing in the drive, its hosting or its backup changes. Removed drives are at the bottom of the drive list, where you can put them back.
- The website preview shows tables without search. Search works on the published site. See the [browser changelog](browser/CHANGELOG.md).
- Flutter app: search and the AI chat are now fully in your language. Some buttons, notices and errors there, and on the home screen, were still in English.
- Connected AI agents (MCP): an agent such as Claude or ChatGPT can make a website in your drive, with `website create` and `website update`: pages in HTML and CSS that show your tables, documents and pictures. It is told about links that lead nowhere and columns that do not exist. Only you can put it online, with the Publish button.
- An open tab no longer shows an error page for a moment when it reloads for a new version of the app. See the [browser changelog](browser/CHANGELOG.md).
- You are asked before an app, or a plugin the assistant wrote, contacts another server. See the [browser changelog](browser/CHANGELOG.md).
- Apps: a form that an app opens asks before it loads something from another server. Where an app lets you choose a file, one on another server shows no preview until you allowed that server. An app also asks before it saves a picture that is on another server, or a relation to something there. See the [browser changelog](browser/CHANGELOG.md).
- Looking something up in the database on your device only looks there. The app itself decides when it asks another server. `atomic_lib`: `Db::get_held_resource`.
- Drives and pages shared with you read only: the drive page no longer offers "Add description", and no longer says "Server not found yet" for a drive that opened from your server. In the phone app, the path above a page shared with you no longer puts it in the drive you have open, and names a drive you cannot read "Shared with me" (or its name, when the app knows it) instead of its id. Your own folder or page without a title is called "Untitled" there. See the [browser changelog](browser/CHANGELOG.md).
- Calendar feeds show events whose start or end is a date and time with its offset, written as text (`2026-12-19T18:00:00+01:00`), as the shared `event-v1` class keeps them. Such events were left out, so a feed of them was empty.
- Accepting an invite writes your agent the same way (`atomic:agent:…`) in the drive's read and write lists, in the Agent it creates and in the invite's record, however your app signed in. A link field filled from the Share dialog's list now holds the same value as the creator of what you made. Someone already in a list, in any spelling, is not added again. A list the invite changes is written again as a whole, so its older entries get the `atomic:` spelling too; other lists keep theirs. The Share dialog shows someone once when the read and write lists spell them differently, instead of twice.
- `/plugin-run`, `/plugin-schedule`, `/plugin-trigger` and `/plugin-auto-apply` accept `contacts`, the origins you allowed for a plugin that is still being written. The server refuses one that names another origin. Without the field they work as before.
- For plugin developers: a background run downloads files (`store.files.importFromUrl`) only from the hosts in `background.importHosts` of `plugin.json`, which the person sees when they turn it on. A plugin that was already on has none: add the hosts to a new release and let people turn it on again. An import follows a redirect to another host only when that host was allowed too. Servers 0.42.3 to 0.42.6 refuse a package with this field, so update your server before you install or update such a plugin.
- Published websites (self-hosted): a website gets a readable address with its name in it, such as `my-bakery-3fa91c.sites.example.net`. It stays the same when you rename the website, and addresses you shared before keep working. You can also keep updating a website: after 20 versions the oldest one that is not live is removed, where publishing used to stop. A website that you delete or move to the Trash goes offline; restoring it from the Trash puts it back online.
- Websites are ordinary HTML and CSS pages, which the Assistant writes and which show your tables and documents. See the [browser changelog](browser/CHANGELOG.md).
- An attachment that the server does not have no longer shows a red error "Blob not found" in the web app, and no longer makes other pages and changes fail. See the [browser changelog](browser/CHANGELOG.md).
- A new drive gets a name of its own again: "My drive 2", "My drive 3" and so on. Made on the **New drive** page, in the Flutter app and in the browser, they could all be called "My drive".
- If the connection drops just as a new item reaches the server, deleting it offline after reopening the app now removes the server copy when you reconnect.
- Folders added on another device through Cloud Vault now appear in the sidebar when you reconnect, without reloading the page.
- Desktop app on Linux and Safari: the formatting toolbar shows again when you select text in a Markdown field whose text ends with a list, a table or a code block. Opening such a field no longer adds an empty line to it.
- Plugins: work that runs without you, in the background, on a schedule or by a trigger, saves only what is on your server or on a server you were shown when you turned it on. Something shown from another server is refused with an error that says how to allow it, and a picture in a document becomes a link. Such work also no longer reads a resource from another server.

Merged pull requests:

- Batch 49: faster server start, drive rows with Cloud Vault, reports to GlitchTip, atomic_lib compiles in new projects #3457
- Batch 48: desktop start, sync notice and building apps #3454
- Batch 45: checking and trying apps #3448
- Batch 44: faster full CI runs #3443
- Batch 43: language choice and install row for the watch #3440
- Batch 42: drop unused TLS and relay packages #3438
- Batch 41: Android devices announce themselves again #3436
- Batch 40: due date field, shared Cloud Vault client, local create benchmark #3434
- Batch 39: Flutter sign-in step by step, drives back from Cloud Vault on a new device #3430
- Batches 37 and 38: hidden drives come back, copy a drive to Cloud Server, shared empty document body, apps with several tables #3425
- Batch 36: keep your drive list, offline deletes, the local database between tabs, Markdown fields in Safari #3409
- Batch 34 and 35: edit invites, shared pages, calendar dates, names of new drives #3407
- Batch 33: new drive and going back, two web app errors #3400
- Batch 32: invites and calmer direct sync #3396
- Batch 31: removing a drive works the same everywhere, drives from another device, unknown servers #3393
- Batch 30: the rest of direct sync between browsers and native apps #3390
- Batch 29: due date input, dropping in the sidebar, question before using an unknown server #3389
- Drives on another server, direct sync, share notifications, tasks, folders and tables #3383
- Host names and dependency updates #3368
- Batch 21: Notifications list in the phone app, positions in shell errors #3358
- Batch 19: connect Notion again, app permissions, plugins in the background #3352
- Batch 18: devices that sync directly check each other more strictly #3348
- Batch 17: right-click menu in documents, search order, avatars, phone notifications #3344
- Batch 16: apps on drives that move to a server, missing attachments #3339
- Batch 15: clearer Share dialog, pictures in apps #3332
- Batch 14: large files sync with their contents, the assistant asks before deleting, file previews in apps #3328
- Batch 13: large files in Cloud Vault, clearer apps, standard folders cannot exist twice (reading only) #3322
- Batch 12: ready-made parts for apps, backup folder, shared Flutter chat #3321
- Batch 11: websites, app and plugin permissions, voice calls, Flutter translations #3315

## [v0.42.6] - 2026-12-26

- **Sync & devices** has much less text, and offers Cloud Server once, with what it adds and the price. See the [browser changelog](browser/CHANGELOG.md).
- My tasks: the "This week" tab is now **Time spent**. It lists every interval you timed per day, for any week, and you can make them shorter or longer, or delete them. See the [browser changelog](browser/CHANGELOG.md).
- Flutter app: which sections you show on the home is now saved with your account instead of on the phone, so your other devices and the sidebar in the browser show the same ones. The order, and which ones are folded, stay as they are on each device.
- Search in the web and desktop app puts matching drives near the top, and choosing one switches to it. See the [browser changelog](browser/CHANGELOG.md).
- My tasks names the drive before the project, also in the search of the Flutter app: "Work · Project tasks · 1/2 · Today". A long drive name is cut off, so the project stays in view.
- Long task lists open faster, in My tasks and in the task list of a table: the first 50 tasks show at once and the rest follow as you scroll.
- Flutter app: My tasks shows all your open tasks, also when more than 1,000 tasks were ever assigned to you. Done ones counted too, so an open one could be missing. `atomic_lib`: `host::tasks::MY_TASKS_LIMIT` is gone.
- Desktop app: things you deleted stay in the Trash when the copy on your computer and the one on the server are merged. They came back when each copy had made its own Trash. Things that came back this way go into the Trash again the next time you open the drive.
- Desktop app: a drive on your computer no longer opens as an old copy from a server that does not host it any more. Newer items seemed gone. See the [browser changelog](browser/CHANGELOG.md).
- Desktop app: Messages shows your conversations from every server that keeps your drives, whatever drive is open. See the [browser changelog](browser/CHANGELOG.md).
- Desktop app: a notification about something in another drive opens it, also when that drive is on another server than the open one. See the [browser changelog](browser/CHANGELOG.md).
- Messages says so when your conversations could not be loaded, instead of "No messages yet.". See the [browser changelog](browser/CHANGELOG.md).
- My tasks no longer brings back a task from a folder in the Trash. See the [browser changelog](browser/CHANGELOG.md).
- Flutter app on iPhone: a debug build is a separate app, "atomic.place (debug)", next to the store version, as on Android.
- Flutter app: the list of the + button has New task. It opens My tasks with the form for a new task.
- Flutter app: the keyboard always comes up with search and goes away when you leave it. From the second search on it closed again right after it came up.
- Flutter app: with the list of the + button open on the home screen, Android's Back closes the list instead of leaving the app.
- Flutter app: with the phone held sideways, a text field you tap no longer ends up behind the keyboard, and holding the + button no longer picks the row that opens under your finger.
- Flutter app: when you choose a profile picture, or add photos to an AI chat, you now get the photo picker of your phone. On Android it also shows your Google Photos. For a profile picture you can still choose a file instead.
- Flutter app: on your profile you can now tap the round picture itself to add or change your photo. Before, only the button below it worked.
- Flutter app: a new profile picture no longer shows up between the pages of your drive. It is still kept there, so it syncs and is backed up. A picture you already had goes out of the list the next time you save your profile. The web app does the same, see the [browser changelog](browser/CHANGELOG.md).
- Android app: you can choose images and files in documents, covers and forms. The button did nothing before.
- Flutter app: uploading an image or file in a document, as a cover or in a form works again. Every upload failed with "blake3Hash is not a function". The file also syncs to your other devices without a link to a server that does not exist.
- **AI voice** in the Flutter app is a live voice call: you and the assistant can talk at the same time, you can interrupt it, and it works on your data with the same tools and rights as in the chat. What was said stays in the chat. When something takes longer, it says what it is doing. The call goes on with the screen off (not yet in the Google Play version: there the screen stays on, and leaving the app ends the call), and it says beforehand what it costs and where your voice goes; once you have called, choosing AI voice starts the call at once. It needs an account with live voice, or your own OpenRouter key; without that the chat says so, and you type or dictate your message. The old voice chat, which took turns and read the answers aloud, is gone.

- Watch app: **Next week** puts a task without a date off to 7 days from today. It used to be the coming Monday, so on a Saturday it was only two days away. The web app does the same, see the [browser changelog](browser/CHANGELOG.md).

- Notifications no longer show a long id such as `atomic:agent:...`, also the ones you already have. Someone without a name is now "Someone" and a page without a name "an item". In the Flutter app, the line above Notifications on the Home is easier to see, and My tasks there says "Could not load all tasks" instead of a technical error.

- The sidebar and the Sync settings always agree on whether you are signed in to your account, and signing in no longer asks for the secret this app is already open with. See the [browser changelog](browser/CHANGELOG.md).
- Signing out asks first when your account has no backup of your secret. See the [browser changelog](browser/CHANGELOG.md).
- After you sign in, the sync button and the Sync settings show how many drives are still being fetched, and which ones failed. See the [browser changelog](browser/CHANGELOG.md).

- Connected AI agents (MCP): an agent can use an app it made, with `app try`: press, type, wait, open it again, and read what the app shows and what it saved.

- Apps read only their own data unless you allow more. See the [browser changelog](browser/CHANGELOG.md).

- Flutter app: signing in with your email also works with the 6-digit code in the email. Type or paste it on the sign-in screen, for example when you read the mail on another device. The code works once, for 10 minutes. The link in the email keeps working. The web app does the same, see the [browser changelog](browser/CHANGELOG.md).

- Desktop app on a Mac: the local database keeps working after the app loads another page. It stayed off until you restarted the app. See the [browser changelog](browser/CHANGELOG.md).
- Desktop app, when you chose another server than the one in the app: you can keep editing while that server cannot be reached. Your changes are sent once it is back. See the [browser changelog](browser/CHANGELOG.md).
- With several tabs open, a tab that takes over the local database from one that hangs no longer fails with "ClientDb leader changed". See the [browser changelog](browser/CHANGELOG.md).

- Flutter app: a server's updates are applied only to the drives it hosts. A drive that is on another server, or on no server, stays as it is on your device. A page that someone moves to a drive on another server follows, going by the author's signed change.

- Accepting an invite on a server in owner mode (`ATOMIC_HOST_MODE=owner`) keeps the drive you were invited to selected and in your list of drives, also for an invite to a folder. Such a server does not host your private drive, so it is now kept in this browser (and in Cloud Vault, or on your paired devices) instead of waiting for a server that refuses it. (#3162)
- Plugin views and drive apps can tell who created a resource: what they read now has its `createdBy`, also for a resource that is only in the browser. (#3273)
- A link in a text to another resource, such as `[Plan](atomic:…)`, opens that resource. The editor now lets you make such a link and keeps it when you edit the text; before, it refused `atomic:` and `did:ad:` links, and shown they led nowhere. (#3275)

- Desktop app: opening a website no longer shows two red errors when its server cannot publish websites. See the [browser changelog](browser/CHANGELOG.md).

- Connected AI agents (MCP): the instructions for apps say what a date, a timestamp and a relation look like as a value. A `<form>` in an app works now. See the [browser changelog](browser/CHANGELOG.md).
- Connected AI agents (MCP): the instructions for apps say how an app shows the rows of a table that is already there, without copying them, and that what can be added can be changed and deleted. `app check` accepts a personal setting that is a number, yes or no, or a list.
- Connected AI agents (MCP): the instructions for apps say that `store.query` gives subjects and `store.getRows` the rows, how an app saves a file it makes itself (`store.files.upload`), and that `onclick="…"` in HTML never runs.
- Connected AI agents (MCP): the instructions for apps say that someone who asks for an app, or for a tool to do something with, gets an app and not just a table. In an app, `store.getColumns` knows columns by the name they show too, and a value saved under a name that is no column is refused with the columns there are.

- Desktop app: the assistant can read and change single resources in drives on your computer, without turning on the local database. See the [browser changelog](browser/CHANGELOG.md).

- Desktop app: the frames of apps and plugin views now only load from the app itself, also when the drive is on a server. See the [browser changelog](browser/CHANGELOG.md).

- Flutter app: the first task in a new drive shows up much sooner, and is no longer lost when you close the app right after typing it.
- Desktop and Flutter apps: signing in on a device keeps the history of your profile, and right after Get started your profile is no longer refused once before it is saved.
- Flutter app: an app such as Atomic Education opens again on a phone that holds only part of its drive. It said "This app has no entry point". What is missing is now looked up on the server of the drive, and when that fails, the page says why and has a **Retry** button.
- Sync between devices: a device no longer tells your other devices to remove something when nobody signed the deletion, for example old chat messages it packed together. Devices with version 0.42.3 or older removed their own copy because of it.
- Sync between devices: when another device does not have a drive, or does not share it with you, the app waits longer each time before it asks that device again (from 30 seconds up to 15 minutes). It asked every 25 seconds. Syncing yourself still asks right away, and so does coming back to the mobile app.

Merged pull requests:

- Batch 10: sidebar panels on all devices, time spent, Sync & devices #3310
- Batch 9: live voice calls, app permissions, desktop copies of drives, tasks and search #3307
- Batch 8: apps on phones, offline edits in the desktop app, app building, first task, invites #3291

## [v0.42.5] - 2026-12-26

- A folder you moved to another drive keeps its contents when you restore that drive from Cloud Vault, or sync it to a device that does not have the old drive. The folder came back empty.

- Tables made in a shared drive keep their columns and options on other people's devices. Tables that were made without them get them at the next sync, once both devices have this version. Restoring a drive from Cloud Vault brings them back too.
- Keep several accounts on one device and switch between them with one tap.
  - Flutter app: the other accounts are on the User screen and behind "Switch account" when you hold the Profile button. "Add account" replaces "Sign in to another account", which gave the new account access to the drives of the old one. Accounts now stay apart; only the work of a guest without an account still comes along.
  - Flutter app: search, AI chats and activity show only what the account in use may read.
  - Desktop app: the local node switches along with the account.
- Connected AI agents (MCP): `app check` knows all tables of an app, so an app that finds its second table with `(await store.getData()).tables[...]` no longer counts as broken. The app can also save, read back and delete in the check. That stays in memory and never reaches the drive.
- **Get started** opens your existing account when you are already signed in, and on a phone it starts on the "Start here" document. See the [browser changelog](browser/CHANGELOG.md).
- Flutter app: a task with a timer opens again when it is in another drive that is not on this phone. My tasks shows its name instead of an id, the sidebar opens it in its own drive, and a page that is not on the device is now looked up on the server of its drive. When it cannot be opened, the page says why.

- Flutter app: almost every screen is now translated into Dutch, German, French, Spanish and Indonesian, error messages included. **Settings** in the profile menu opens the settings instead of your user page. A document that takes a moment to open shows a spinner instead of an empty page.
- Flutter app: titles and labels wrap instead of being cut off when the phone uses a large font, and the AI settings no longer touch the edge of the screen.

- Flutter app: My tasks on the Home shows the drives you chose on the My tasks page: this drive or all drives. Before, it only showed tasks of the open drive. A task in another drive names that drive. The web and desktop sidebar do the same, see the [browser changelog](browser/CHANGELOG.md).

- Flutter app: every page you open now has a back arrow in the top left, also My tasks, Apps, documents and other resources, and also while a page loads or when it could not be opened.

- The Create page lists Task and AI chat near the top, and lets you pick another drive there. See the [browser changelog](browser/CHANGELOG.md).

- Publication feeds: a public `Feed` with `FeedEntry` children is served at `/sync-feed/{id}` as a snapshot plus a numbered feed with cursors, so other systems can follow published records without Atomic Sync. See the docs under Interoperability.

- Choosing an AI provider takes one click, and an Ollama you set up is used right away. See the [browser changelog](browser/CHANGELOG.md). In the Flutter app, "Included AI" is now called "atomic.place (included)".

- Installing with Nix (`nix run github:ontola/atomic-server`) builds again.

- Sync between devices: a device that has something again after it was deleted no longer passes the old deletion on to your other devices.
- After a server packs the old messages of a chat, browsers clean up their own copies of those messages again.
- History keeps who signed a change that was made on top of edits from several devices at once. Another device could refuse that signature; the change itself did arrive.

- Desktop app: after a restart or refresh, a drive that is on a server opens there again. Sometimes you got an older copy from this computer, without your latest work. What you made in that copy is now sent to the server, so it is not lost. See the [browser changelog](browser/CHANGELOG.md).

- Desktop app: AI Chats and other lists show all their items again when they are in a drive on another server than the drive you have open. Many showed "Resource not found" instead. See the [browser changelog](browser/CHANGELOG.md).

- Plugins on a server: a scheduled or triggered run that takes longer than two minutes is stopped with an error, so it no longer keeps other schedules and triggers waiting. New options: `--plugin-memory-mb` for the most memory one run may use, `--plugin-runs-at-once` for how many runs work at the same time (8 by default; scheduled and triggered runs wait their turn, a request that waits too long is asked to try again), and `--disable-plugin-runs` to not run plugins on the server at all. When the server stops during a triggered run, the trigger waits until you turn it on again instead of repeating the run. A plugin that never stops computing now says so, instead of showing internal details of the engine.

- An app that works in one drive can keep only that drive on the device (`keep_only_drives` in `atomic_lib`, `drives.keepOnly` in `atomic_sync_flutter`), instead of copying all your drives with their files. Copies already there are removed from that device only; drives that are in none of your lists stay until you choose to remove them. If such a drive comes back later, its Cloud Vault is read again first, so a backup never reports it as deleted.

Merged pull requests:

- Batch 7: Get started and your account, tasks from other drives, New page search on Mac and Windows #3279
- Batch 6: shared table columns, tasks, Create page drive, Ollama pick, account switcher, app building #3270
- Batch 5: desktop drive server, sync follow-up, Flutter translations and back arrow, Create page, AI provider choice, feeds, plugin limits, chosen drives #3263

## [v0.42.4] - 2026-12-25

- The sign-in link the web app mails you now ends in the web app, instead of on the Drives page of atomic.place. See the [browser changelog](browser/CHANGELOG.md).

- Desktop app: the tray menu has "New Resource…" and "Settings…", which open in the main window on the drive you have open there.
- Desktop app (macOS, Linux): while the virtual drive is on, the tray menu has "Open Virtual Drive", which opens `~/AtomicDrive` in the file manager. The item goes away when the drive is turned off.

- Connected AI agents (MCP):
  - `app create` works without a source. The app is in the sidebar at once, and whoever opens it sees that it is still being built, until `app update` gives it code that passes the check.
  - `list_drives` says `canEdit: false` for a drive this server holds a copy of but does not host, with a note that the copy may be out of date and when it last changed. A refused change to such a drive says the same.
  - `sh` has `tasks`, `finish` and `reopen`: the tasks in every shared drive, by person, status or due date, and ticking them off, also repeating ones. `$PERSON` is the person who approved the agent.
  - A row needs no class: `create --parent TABLE` and `create_resource` with a table as parent take the table's row class and default values. Assignees can be given by name.
  - A class is found by the same name in every tool. If several classes share it, the error lists each with its ontology or table.
  - `find_schema` shows the fields of a class also when another class in the ontology has the same name.
  - Listings in `sh` print short ids (`atomic:` and the first ten characters), which every command and tool accepts. `--full-ids` prints whole ones.
  - `ls` on a table lists the rows first and its views last, and `ls -l` adds when each was changed and how many items it holds.
- `atomic-cli`: `ls -l`, and `create --parent <table>` without `--class`.
- `atomic_lib`: an ontology with classes of the same name exports to JSON Schema, with a number behind the second name, and importing it again changes nothing.
- An agent connected over MCP can build, test and debug an app: `app create`, `check`, `update`, `source`, `errors` and `open` in the `sh` tool, with the author's guide in `app --help`. `app check` runs the code on the server without data and names the line that is wrong. `app errors` shows what went wrong when people opened the app. A script may now be 256 KiB. See [Connect AI agents](docs/src/app/connect-ai-agents.md#build-an-app).
- `POST /app-errors`: the web app of someone who may edit an app reports its errors to the server that hosts its drive. Nothing is reported for people who may only view the app. The server keeps the last 50 per app for 30 days, without who ran into them, for those who may edit the app.

- Flutter app: the app is now in the language of the phone (Dutch, German, French, Spanish or Indonesian) instead of always in English. The sign-in screen, the menu and the bottom bar are translated; some other screens still have English parts. A page that takes a while to open, such as the one that makes a table, shows a spinner instead of an empty screen.

- Desktop app: when you move to a new computer and the app's data comes along (Migration Assistant, a copied folder), the new computer becomes a device of its own. The old and the new one were the same device to the others, so pairing and sync between them or with a phone kept failing. Your drives, sign-in, paired devices and unsent changes stay. If both computers are already in use, open the app on one, then restart it on the other. A server keeps its device id when you move its data folder.
- Desktop app: it is in the list of devices of your atomic.place account again, so your other computers find it after you sign in, without a pairing code. It had stopped adding itself.
- Android: connections to your other devices follow when the phone switches between wifi and mobile data. When a device can't be reached, the message now also says to check that it has the latest version of the app.
- Sync between devices: when a device or server refuses a drive, for example because the server does not host it, the app waits before it tries again, first 30 seconds and later up to 15 minutes. It tried every few seconds, which cost battery and filled the log.
- Sync between devices: a device only deletes something because of another device when someone signed that deletion. Before, one device with a wrong mark could delete items on your other devices. A device also no longer reports something as deleted that it still has.
- Sync between devices: what you deleted on one device is now passed on when that device connects to one that still has it. Before, that only worked the other way around, and the app said that nothing was synced.

- Installed plugins keep working after a server changes its public name (`ATOMIC_SERVER_URL`). Private plugins installed under the old name stopped loading.
- The User page of the native app now separates the server of the open drive (**Server for** and its name) from **Your devices**, which are for all your drives. **In use** marks the server of that drive, and a drive without one says so. Opening a drive connects to its own server; before, its changes could keep waiting on the device. atomic.place has its own card on top. When your account hosts the drive there, one button, **Switch to atomic.place**, moves that drive, and copies it there first if it is missing. If that fails, the server you used stays in use. When the drive is not hosted there yet, the card says so. Other servers are marked **Self-hosted**; **Switch to this** copies the drive there too, so the app no longer goes back to the old server at the next start. The old address `node1.atomicserver.eu` is now shown and used as `node1.atomic.place`, also on a phone that had saved the old one.

- Reading in a drive from Cloud Vault, after the download, is about three times faster. One damaged or unusable entry no longer stops the whole restore.
- A full backup that lacks something, because a document could not be read or another device's backup was not fetched yet, no longer makes Cloud Vault delete the older history that has it.
- A drive is restored from Cloud Vault only once at a time, and opens before all its files are in. If something could not be restored, a message says so. See the [browser changelog](browser/CHANGELOG.md).

- Notifications: when you have both the private drive that belongs to your key and an older one, the Inbox in the first is used. In Flutter apps `Inbox.open` opens that one too, and `Inbox.addressElsewhere` tells the app to ask for your address again when it was set in the other drive.

- `atomic_sync_web`: something followed on its own that was deleted, or no longer shared, while the page was offline now leaves the page after reconnecting. It stayed visible before.

- An app in a marketplace can declare the columns of its rows (`app-schema` in its catalog entry). They show up as real columns in the app's table, so you can sort, filter and edit them. See the [browser changelog](browser/CHANGELOG.md) and `docs/src/plugins/publishing-apps.md`.

- Each task in My tasks has a menu with everything you can do with it, and takes less room on a phone. See the [browser changelog](browser/CHANGELOG.md).

## [v0.42.3] - 2026-12-25

- My tasks in the desktop app no longer says that you have no tasks when a drive is on another server or not on this device yet. It asks the server that has the drive, and you can remove old drives whose server is gone from your list right there. See the [browser changelog](browser/CHANGELOG.md) ([#3218](https://github.com/ontola/atomic-server/pull/3218)).

- The native app (Android, iOS and desktop) keeps the drives you back up to Cloud Vault up to date once your account is linked: it gets what your other devices changed every minute while it is open and when you come back to it, and backs up what you change. A drive that has no backup yet stays off until you switch it on. The Cloud Vault row on the User page shows how it stands, with **Back up now** and a switch per drive. On a phone the contents of files are sent only over wifi; turn off **Send files only on wifi** to use mobile data too. Files are listed, but one whose contents are only in Cloud Vault is not downloaded yet.
- `VaultBackup` for Flutter apps: a drive on a self-hosted server is no longer backed up by itself before the app has connected, switching a drive off stops a backup that is going on, coming back to the app no longer waits for the next retry after a failure, and a paused Cloud Vault still gives you the changes of your other devices. New widget `VaultBackupRows`. An app can let it start new backups only when the person asks (`startOnlyWhenAsked`) and hold back the contents of files (`maySendFiles`).
- Flutter apps: a download from Cloud Vault that stops coming in is given up after a minute and tried again. It could hold up the backup for 20 minutes. A slow one is no longer cut off.
- The desktop app gets what your other devices backed up to Cloud Vault by itself, files included, like the browser already did for everything but files. "Merge latest backup" is gone from the menu there. An edit you make while a backup is being merged is no longer lost.
- If you copy a browser profile or the desktop app's data to another computer, or put an old copy back, both keep their edits in Cloud Vault. Before, a backup from one could delete edits of the other from the vault. The first backup after this update reads the drive's backup once and adds what was missing.

- Calendar feeds: subscribe to resources with a date from another calendar app (Google Calendar, Outlook, Apple Calendar), on a secret link that keeps up with changes. A `CalendarFeed` in your private drive says which drives and classes to show and which properties hold the start, end and place; it shows what you may read, and only the time of what is private. You sign its settings, so a change by someone else closes the link. See `docs/src/calendar-feeds.md`. Flutter apps make one with `CalendarFeed` of `atomic_sync`.

- People you invite by email are kept in one **Contacts** table in your private drive, instead of loose in the sidebar. A new property, `https://atomicdata.dev/properties/contactsTable`, on the drive points to it. See the [browser changelog](browser/CHANGELOG.md).

- Installing an app from the Apps page in a drive on a server is faster, and a link to an app opens that app alone. See the [browser changelog](browser/CHANGELOG.md).

- Desktop app: closing the window keeps Atomic running in the background, so sync, notifications and Option/Alt+A search go on. Open it again from the icon in the menu bar or system tray. Quit in that menu (or Cmd+Q on a Mac, Ctrl+Q on Linux) stops it. On a Mac the Dock icon goes away while the window is closed.
- Desktop app: the window opens larger (1280 by 800 instead of 800 by 600, or smaller if your screen is), and remembers the size and place you give it.
- Desktop app: Cmd+W on a Mac, or Ctrl+W on Linux, closes the window.
- Desktop app: the menu of the tray icon has "Open search", which opens the same search panel as Option/Alt+A.
- Desktop app on a Mac: the menu bar icon is white or black like the icons next to it.

- The sidebar has one kind of row: your documents, Notifications, My tasks and the other sections share the same height, text and line icons, and a thin line separates them. Documents, folders and tables have line icons everywhere in the app. The native app has the same rows, icons and line. On a tablet or desktop its menu button (three lines) also closes the sidebar, instead of a separate button.
- Pages and drives that cannot be opened yet try again by themselves, and a drive that is restored from Cloud Vault shows its progress. After signing in on a new device, your workspace is restored without asking. A drive that is still being fetched says so instead of looking empty. See the [browser changelog](browser/CHANGELOG.md).

- The desktop and Android apps, and a self-hosted server's web app, let you sign in to your account with your email or with one button for every other way, **Sign in with atomic.place**. Both open your browser. See the [browser changelog](browser/CHANGELOG.md).

- Someone who can read only part of a drive, such as one shared folder, now gets that part synced and updated live. Nothing about the rest of the drive is sent. (#2995)
- Deleting a resource now reaches everyone who has its drive open, live.
- A refused sync gives the same answer for a drive that is not there and one you may not read, on a server that takes no new drives.
- Cloud Vault says when the last backup attempt failed and still shows when the last backup was made. A slow first backup no longer holds up signup. (#2558)
- File contents that are missing on this device can be recovered from Cloud Vault, without changing anything else in the drive. (#2579)
- Cloud Vault backups made in the browser include the plugins installed in the drive, and restoring a snapshot brings them back. (#3017)
- Restoring a Cloud Vault snapshot no longer fails when something in it was permanently deleted since.

- The Cloud Vault row on the Sync page shows only **Back up now**. The other actions are under **More options**, with names that say what they do: **Restore an earlier version**, **Save backup as a file** (was "Download backup"), **Restore from a backup file**, **Manage storage** and **Turn off and delete backups**. While a backup file is being saved, the row no longer says "Restoring".

- A card or row added in a filtered view gets the value of that filter, such as the assignee, so it stays in view. See the [browser changelog](browser/CHANGELOG.md).

- Deleting rows in a table moves them to the Trash, with everything below them, such as subtasks, and undo puts them back in place at once. Before, undo brought back only the row itself. If you may not use the Trash of the drive, a row with something below it is deleted only after you confirm that it is permanent.
- Tasks can have subtasks. Add them on the task's own page or in its open row, tick, assign and reorder them there; My tasks, the Task list view, the board and the table show how many are done, and in the two lists that count unfolds them. On the phone and tablet, My tasks on the home screen shows the count too, and its subtasks unfold to tick, reopen or add one. On a Wear OS watch the list shows the count, and a task's own screen its subtasks to tick or reopen, also without the phone. Subtasks of a repeating task start over each round, and closing a task takes its open subtasks out of My tasks.
- `atomic_lib`: `my_tasks` lists each task's `subtasks` and leaves out open subtasks of a finished task, `add_subtask` creates one, and `set_done` and `check_off` work on a subtask, also under a repeating task. `reopen` takes a late tap back, unless the task was done after it.

- The mobile app no longer dials your other devices by itself while it is in the background. Open connections, incoming ones and a sync you ask for keep working, and opening the app connects again at once.
- The mobile app keeps your secret in a newer format on Android. It moves by itself the first time you open the app; if that fails, the secret stays where it is.
- For Flutter apps on Atomic (`atomic_sync_flutter`): logs of small records, messages between devices, stopping the peer, invite links that name the inviter's device, and an experimental shared vault. See the package's changelog.
- New `packages/atomic_kotlin`: Atomic Data for Kotlin apps (Android, Wear OS, JVM), with a local database, sync between devices and invites without a server.
- The device that answers an invite remembers the device that used it, so the two find each other again by themselves whichever of them opens first. A device invited to read still cannot write.
- An update that brings nothing new is no longer stored again or passed on to other devices.
- Rust library, for native apps on Atomic: any resource can hold a log with one page per day (`host::log`), as chats do.
- Rust library, for native apps on Atomic: two devices of one drive can exchange their own messages and datagrams over the peer connection (`sync::app_stream`), for example live audio. The other device must prove who it is and be allowed to read the drive.
- Rust library, for native apps on Atomic: peer sync can be stopped and started again in one process (`peer::stop`), and an app in the background can pause dialing other devices while existing connections keep syncing (`peer::set_auto_connect_enabled`).
- Rust library, for native apps on Atomic (experiment): the writers of one drive can keep it in one encrypted Cloud Vault, so devices that are never online together still get each other's changes (`host::shared_vault`).

- `atomic_lib` no longer depends on a package under the AGPL: the formulas of computed columns run on evalexpr 11.3.1 (MIT) instead of 13 (AGPL-3.0-only), which 0.41.0 up to and including 0.42.2 used. Formulas give the same results, except that whole numbers written in binary (`0b101`) or octal (`0o17`) are no longer read. `cargo deny check licenses` reports a dependency with such a licence.

- Notifications: mail and push use the addresses in the Inbox of your private drive. If you set an address in an Inbox in another drive, set it once more in your private drive; notifications in the app keep arriving.

- Flutter app: the User page says for each drive what it syncs with and how far it is ("Syncing with MacBook · 120 of 300 items received", "Up to date · MacBook, 2m ago", "Can't reach MacBook · trying again"), and which drives of your account are not on this device yet. The row "Background activity" only shows when there is something else to say, and it and "Sync in the background" are no longer cut off on a phone.
- When the app reconnects to a device or finds one by itself, that device is not marked as paired for the drive. Only connecting to a device yourself does that.
- When the app finds a device by itself that runs under another account, such as a server with its own agent, a new device still gets the whole drive from it. Later changes that come in through that device are only taken after you connect to it yourself, unless its account may edit the drive. The User page then says "MacBook has changes that are not on this device · connect to it to get them" instead of "Up to date". A server the app is signed in to is not affected.
- Flutter app: a large drive is no longer cut off after 22 seconds when a new device gets it from another device in the background, and a first transfer that did break off is finished later.
- Signing in with your secret key on a second device (Flutter apps) brings over all your drives from your other device within seconds, without a server. Devices you no longer use do not slow this down, signing in no longer drops a drive from your list, and the app opens your own drive when the secret names none.

- Sign in with Microsoft (work and school accounts), where the account service offers it.
- Flutter apps can run in a browser with the new package `atomic_sync_web`: the same `Store`, account panel, comments, files and invites as `atomic_sync_flutter`, on an Atomic Server instead of a local node. Nothing of a drive is kept in the browser, and an edit the server refuses or cannot be sent fails at once.

- Making a new drive asks where to keep it: on this device, or on one of your servers. It starts with your last choice, not with the server of the drive you have open. With one possible place it is made at once, as before. Cloud Server is in the list where your account service sells it: the drive is made on this device and its Sync page opens, where you decide whether to turn it on. Nothing starts and nothing is paid before that. The Flutter app offers your servers too, and says so when a server does not take the drive.

- Search also finds a word inside longer words, such as `begroting` in `meerjarenbegroting`: from five letters, in words of twelve letters or more, below the other results. No rebuild is needed.
- Flutter: `SearchQuery` in `atomic_sync` reads the search syntax (`"words in a row"`, `-word`, `OR`) in Dart, and the in-memory backend for tests uses it.

- Edits made on another device to something inside a folder that moved to another drive are no longer skipped when that drive syncs in bulk.

- In the native app you can report a message and block who wrote it: press and hold a message in a direct message, group chat or chat room, or use the flag in the header of a direct message. A report goes to the Atomic team only when you press Send, and shows exactly what is sent. A blocked person's direct messages and notifications disappear and what they write is hidden, on all your devices. The list is on the User page, under **Blocked people**; only you can read it. The menu of someone else's comment, which now always shows on a touch screen, has **Report comment** and **Block** too, and a blocked person's comments are hidden until you press **Show**.
- You can delete your atomic.place account from the native app: **Delete account** on the User page says what goes and what stays, and mails you a link to confirm. **Remove this device's data**, on the same page, wipes the identity and data on this device, also when you have no account. It says how many accounts you used here before go too, and copies all their secret keys. If the app cannot delete the account, a button opens your dashboard in the browser. If removing the data keeps failing, the app says so when it starts and lets you try again.
- The assistant in the native app names the companies your messages go to before you turn it on, and asks this for your own OpenRouter key too.
- On iOS, **Buy credits** and **Manage in the portal** are gone, because of Apple's rules on digital purchases.

- **Create key** makes a separate key for a script or service, such as a GitHub Action, with rights on one folder or drive: read only, read and add, or read and edit. Its secret is shown once. It is in the account settings, where "Connected apps" is now called **Apps and keys**, and in the share dialog. Revoke also takes away the right to add, and keeps going when a key has more than 500 items. A key or app leaves the list by itself once, for every place it was given, a server that holds the place confirms it. Otherwise it stays with the reason, and you can remove it from the list yourself.

- Columns on a board can be renamed, recolored, moved, added and deleted from their menu. The new `option-overrides` term lets a table show a shared status, such as Doing, under its own name and color. See the [browser changelog](browser/CHANGELOG.md).

- Opening a link to an app, or to a table with an app tab, works while another drive is open. The app looked for its data in the open drive, so it could not find it.
- An app from someone else's drive asks once before it opens.
- An app asks again when its code changed since you last opened it. `/plugin-view-token` also returns `codeHash`, and its token admits only that code.
- Assign a task to someone by email address. A new property, `https://atomicdata.dev/task/v1/invited`, holds the open invites, without the address. See the [browser changelog](browser/CHANGELOG.md).

- atomicdata.dev no longer imports the syncables terms (`https://atomicdata.dev/syncables/v1/...`) from a copy built into the server at startup. A GitHub Action in ontola/atomic-plugins publishes them instead, add-only, so the server binary no longer carries them.

- Flutter app: a table opened while its drive was still syncing shows its columns as soon as they are there. It used to stay empty, with only row numbers.
- A table or list that is opened in two places at the same moment for the first time shows all its rows in both. One of them could come up empty. Rows that arrive during a sync while a list is opened for the first time are no longer missed. When preparing a list fails or is cut off, it is done again the next time instead of staying empty.
- Repeating tasks can count from the last time they were done, also in the phone app's My tasks, and a new task can repeat from the start. See the [browser changelog](browser/CHANGELOG.md).

- Flutter app: after "Get started" a phone shows the menu with "Start here" marked, instead of opening that document at once. The home button is now a menu button (three lines): tap it to see the menu, and on a phone tap it again to go back to the page you were on.
- Profile changes reach paired devices on the personal drive even while another drive is open.
- Flutter app and SDK: every edit and deletion you make offline stays with its drive and your account, and is only sent to the server that keeps that drive. New drives are private to their creator by default. Existing access rules stay unchanged.
- Flutter app and SDK: when you switch to another server, the drive you have open moves there: your new edits, the ones the old server refused, and what the new server still misses of the drive. Your other drives stay on their own server. The same happens when your atomic.place account says where your drive is kept. A server the app only found by itself never replaces one you picked. If the server you switch to does not have your drive, the Devices list says so.
- Flutter app: when edits cannot be sent, the sync status says why: the server refused them, their server is not connected, or no server keeps that drive yet. The reason is shown in full, and a switch to a server that does not have the drive says so above the list of devices.
- Edits you make in a single document someone shared with you are delivered again.
- Two of your own devices keep all your drives up to date with each other, not only the drive they were connected for. Someone else's device still only gets what it may read. Devices paired with an older version keep syncing by themselves.
- A server that works with its own agent keeps its active drive after an upgrade.

- Flutter app: until you choose a name, your profile button shows a person instead of the letter M. The drive in the settings has the same up and down arrows as on the drive's own page.

- Checkboxes look the same everywhere, also in the Flutter app and on the watch: round and green for completing a task, square and blue for everything else.

- Search reports when matches may be missing, because very many documents contain the words in quotes or left out: `/search` sets `search-incomplete` on its answer, only when `parents` is given and you may read all of them.

- Get started: the tasks to try are now a checklist in the "Start here" document instead of a separate Tasks table. Press one to open it. They are the same tasks as in My tasks, also in the Flutter app. The Welcome drive no longer comes with a Sketch canvas. Existing accounts keep what they have.
- The tasks in Get started open what they are about in one click: Register with email opens the register dialog, Invite someone the Share dialog, and Make a table, Make a form and Send a message their own dialog or page. They used to point at a button to click next. Registering now comes before inviting.
- Making a form no longer checks off "Make a table", and your name no longer disappears from the sidebar after a reload before you have an account.
- "New message" says so when nobody else is in the drive, with a button to invite someone. The drive label "Local" is now "On this device", the New Table dialog and the step that asks your name have clearer labels, and the AI panel says to set up a model instead of naming an API key.
- Sharing a drive that is not on a server shows one calm line about when invited people can open it, instead of a red warning.
- "Get the desktop app" opens atomic.place/app, with a download button for your system, instead of the list of files on GitHub.
- Accepting an invite works on a small phone: nothing falls off the screen any more. The step for your name and picture is headed "How others see you". A new account's secret is shown in the page instead of in a dialog, and says what to do with it: copy it and save it in your password manager. A button there asks your password manager to save it, and the sign-in field accepts the saved secret from it.

- My tasks in the Flutter app: swipe a task to the left to move it a day later, or to skip this time of a repeating task, with an undo. On a Wear OS watch, the + lets you say or type a new task, also without your phone nearby. Your phone adds it to your own drive when it sees the watch again. If you use AI in the app, it then turns "donderdag de band plakken" into "Band plakken", due that Thursday, and "every week" into a repeating task. Your own words stay in the description.
- Search in the Flutter app shows a task with its circle, open or done, and its project, progress, due date and who it is assigned to. A result never shows an identifier any more: when the kind of something is not known on the phone, it names the table or folder it is in. Favorites and the attach list of the AI chat do the same.
- My tasks in the Flutter app shows a task's project, how far a routine is and when it is due, under the title ("Project tasks · 1/2 · Today"). A button on each row opens the Reassign dialog of the web app, to give the task to someone else.
- The Wear OS app with your tasks can go to Google Play's internal test: the Google Play workflow now builds and signs it next to the phone app, and the phone app from Google Play shares its tasks with the watch.
- The Flutter app no longer opens on a long white screen. It shows its mark right away, on the app's own light or dark background, and says so when preparing your data takes longer than 3 seconds. Indexing for search now happens after the app is open, and on Android and iOS compacting the local database is left to the background sync task.
- A server that exports OpenTelemetry also receives how long the Flutter app takes to start (`app.first_frame`, `app.db_open`, `app.ready`): durations, app version and platform only.

- Cloud Vault backup in Flutter apps leaves out old drives that have a web address. Cloud Vault refuses those, so one such drive made the app report that the backup had failed.
- `atomic_chat`: a message can be sent while the AI is still answering. The AI gets it after the tool calls it is busy with, or after its answer.
- `atomic_chat`: what the person points at in the app around the chat (`ChatScreen.pointer`) shows over the message field and goes with the next message. The app can open links of messages itself (`onLink`).
- Flutter apps download the pieces of a Cloud Vault backup eight at a time, so that a drive with many small changes is read much sooner.
- Restoring or catching up from Cloud Vault no longer sends connected devices the same document again for every piece that is read. A document that changes many times in a row is sent at the first change and after the last, and reading a piece again that brings nothing new sends nothing.
- The assistant in the mobile app can still search the web and read web pages when the web app's tools do not load. It only opens addresses you wrote or that it found in a search or on a page it read. New Dart package `atomic_agent_tools` has these tools for other Flutter apps, and read-only access to folders you link on a computer.
- Flutter apps on `atomic_sync_flutter` can back up their person's own drives to Cloud Vault by themselves, files included, and bring them back on a new device (`VaultBackup`). The backups are the ones the web app makes and reads, end to end encrypted. No app does this until it starts the service.

- Flutter app: a link to a website in a page (and buttons such as "Read more" in the Share dialog) opens in your browser. It did nothing.
- Flutter app: you can invite people to a drive that is on no server. The link opens in their browser, which connects to your device directly, so Atomic has to be open on it while they join. The Share dialog says so, and hides the usage limit, which only a server can enforce.
- Flutter app: My tasks in the sidebar lists the open drive's tasks, as in the web app, and an older account's demo tasks come last. An invite link made in the app points at the server that has the drive (it pointed nowhere), and "Invite someone" opens the Share dialog.
- New forms no longer show the identifier the app made or fields the server calculates, and a resource made from a link with `parentSubject` (a new chat room in the Flutter app) lands in that drive instead of outside it.
- Flutter app: the home's sidebar has the same panels as the web app. Shared with me, Ontologies (off until you turn it on under Home sections) and Apps are new, and My tasks, Messages and Favorites stay visible when they are empty. My tasks has the task timer: the task you are timing is pinned on top with its running clock, every task has a play and pause button, and the clock stays in the heading when the panel is folded. The full pages of My tasks, Shared with me, Ontologies and Apps are the same as on desktop.
- Flutter app: on a tablet, Activity shows in the sidebar when it is on under Home sections, as on a phone. It was left out there.
- Flutter app: a new account gets the practice tasks in its Welcome drive, as in the web app. The app checks off a task when you did what it asks.
- Flutter app: a document opened on a page that was not loaded ahead no longer shows up empty.

- Sync between devices: a peer you connected to can relay changes to the drives you connected it for; for any other drive it needs write rights itself. A Property or Lens that arrives by sync must match the hash in its id, as with a commit. A server that runs as another agent no longer relays live changes to your own Agent resource.

- Tables whose columns are defined on another server, such as the ones Syncables makes, show their columns again instead of none.
- A filter on a field that is not a column of the table shows the name of that field instead of "Unavailable column".

- On a server without an account portal, "I already have an account" on an invite now asks you to sign in and then accepts the invite. It used to open account settings and drop the invite. (#3163)
- Opening an invite you already accepted, for example on another device, opens and saves the drive it belongs to, also for an invite to a folder. Before, only an invite to a drive itself was opened, and the drive was not saved to your list. (#3162)
- Someone who can read part of a drive but not the drive itself now sees the current version of those resources after a reload. The copy stored in the browser was never refreshed, because that drive gets no live updates. (#2995)

- The New page finds apps and services: search for one by name, such as "github", to install or connect it there, also in a drive without a server ([#1867](https://github.com/ontola/atomic-server/issues/1867)). Experimental apps and services are marked as such and are only listed for a search by name. Get started has a new task, **Connect an app**, which opens the Apps page with every app in view.
- The meeting call in Flutter apps (`atomic_embed`) is easier to use with a keyboard or screen reader: the small call window is a named button, its buttons are 48 dp to touch, and their names are translated.

- Sync keeps all edits when a batch contains several updates to the same resource, including an edit that arrives before its base. Subscribing to a resource and its drive delivers each change once.
- Bulk sync defers full-text indexing until the search worker runs. An interrupted index rebuild resumes on the next open.
- The desktop filesystem reads the latest file after a successful flush and preserves edits made during the write.

- The starters for an empty drive are new. **Student** has assignments that show up in My tasks and flashcards to practise with, **Household** (instead of Personal) a week menu that puts ingredients on the groceries, **Freelancer** projects with a rate, hours and revenue on a dashboard, **Team** a chat room, a meeting and a dashboard, and **Event** an RSVP form with a check-in for at the door. They come with sample rows, in the language of the app.
- An empty drive has an **Ask AI** button that opens the assistant, when AI is on. It replaces the separate template chat.
- Table templates are in the language of the app too, and Status, Due date, Todo and the other shared columns and options show in your language everywhere. The Issue Tracker opens on its issue list, and the owner of a CRM deal is a person, so your deals show in My tasks. Job applications and Inventory are gone; tables made from them stay as they are.
- A select in a new template table holds one answer: a new choice replaces the old one, in the table and in the form ([#1980](https://github.com/ontola/atomic-server/issues/1980)). Tables you already have are unchanged.
- Searching a select, a tag or a table finds a shared option by the word you see, such as "Te doen", as well as by its English name.
- A column's minimum and maximum are enforced when you type, paste, fill in the form or use a row action ([#1984](https://github.com/ontola/atomic-server/issues/1984), [#1976](https://github.com/ontola/atomic-server/issues/1976)). Pasting says how many values were left out, and a +1 or -1 button brings a value that is out of range back to the nearest limit.
- A total in a narrow column shortens its label instead of cutting off the amount.
- Filtering a checkbox column on false also finds rows where nobody ever ticked it ([#1990](https://github.com/ontola/atomic-server/issues/1990)), and `if(checkbox, a, b)` works in a formula.
- Renaming a table while you create it from a template keeps the template's word for one row ([#1974](https://github.com/ontola/atomic-server/issues/1974)).
- The Website template is no longer on the new-resource page; use the website builder. The content for `npm create @tomic/template` is at `/app/new?template=website`.
- Table columns start as wide as their kind of value and heading need, instead of all equally wide, so more of them fit on the screen. Widths you set yourself stay.
- The totals under a table are filled in every view of a drive that no server hosts. They showed a dash after switching to another view, and where a count was 0.
- The totals, dashboards, choices in a form and the buttons on an empty drive are in the language of the app. An assignee without a name shows as You or Someone, and computed numbers follow your language's decimal sign.
- Reloading a table in a drive that no server hosts no longer hides columns. No data was lost.
- Apps: **Connect** and installing a packaged app now work in drives that are not on a server, which includes every drive that only has a Cloud Vault backup. The app is stored in the drive itself, so it also comes back when the drive is restored. Before, Connect there ended in a raw "DID Resource … not found locally" error. A package with server code still needs a drive on a server, and says so. Pausing, revoking or uninstalling such an app stops it there too, also where it is already open, and an update or uninstall removes the old copy of its code from the drive. An app cannot change what is installed: its code, grants, status or agent.
- Community apps and **Upload App** are hidden in a drive that no server hosts: they put the app on a server that does not have the drive.
- Apps you made or installed in a drive that is not on a server now open in the web app. They stayed blank, because the page's Content-Security-Policy blocked their code.
- Apps you made in a drive that was not on a server can save again after the drive moves to one. The app gets a new identity at its first change there, and the earlier one loses its rights when the server takes the new key right away. If the key arrives later, the earlier identity stays listed in the app's rights (its secret was never kept, so nobody can use it) and an open app reloads once.

- Rights, sync and live updates look up the drive of a resource through its parents, and use its `drive` property only when a parent is missing. An edit also brings a `drive` that is behind up to date.

- App, plugin and upload endpoints answer 404 for a resource this server does not hold, and one refused redirect no longer makes the server skip that whole host for five minutes.

- Links to a resource (`/app/show?subject=…`) now get a title, description and image in link previews when anyone may read the resource, and the page brings the resource along, so it shows without another request. A private resource looks the same as one that does not exist, and nothing is fetched from other servers. A resource of more than 256 KB is left out of the page.
- `GET /query` with `include_nested=true` can answer with the members too: ask with `Accept: application/ad+json;nested=array` and the answer is an array, the members and then the query itself. The members were looked up but dropped. With a plain `Accept: application/ad+json` the answer is one object, as before.
- The first visit to a drive in a browser with nothing stored is faster: see the [browser changelog](browser/CHANGELOG.md).

- Search understands `"words in a row"`, `-word` to leave something out and `OR` between alternatives, on the server, in the browser and in Flutter apps. Quoted and left-out words match as they are spelled.
- Rebuilding the search index (`--rebuild-indexes search`, or the rebuild after some upgrades) no longer forgets the text of documents. If documents are only found by their title, run that rebuild once.

- Reading recently written or frequently queried resources reuses verified Loro snapshots. Each database caches up to 8 MiB of snapshot data.

- Flutter apps can search on the connected server through `atomic_sync` (`store.serverSearch`), for resources the device does not hold. The hits can be opened on the device afterwards.

- The browser also asks before you leave while a pasted text or new row is still being saved, and while an edit is being signed. Those edits could be lost without a question. (#2013)
- Starting a timer with "One at a time" is faster in a table with many rows. (#2090)
- The "Verify your secret" step after signup now says so when you paste another account's secret or something that is not a secret, and lets you try again. It used to do nothing. (#2562)
- Settings > Security has "Check recovery": paste the secret you saved to test that it opens this account. It is only compared in your browser, and the date of the last successful check is shown. (#2562)
- Restoring a drive from a Cloud Vault backup made by the desktop app also restores the plugins it uses, so their views load again. (#3017)
- Saving and opening a resource that has been edited many times is much faster: after 2,000 edits a server-side save takes about 45 ms instead of 310 ms. (#1874)

- Commits on redb reuse open index tables within each transaction. Single-filter queries scoped to a drive reuse the rows read for the drive check.

- Flutter apps that sign in with `signInWithAccountProvider` (`atomic_sync_ui`) now also offer "Sign in with a secret key" in that dialog, so signing in works without the browser or when the account service is unreachable. An app with its own field passes `offerSecret: false`. `parsePastedSecret` checks a pasted key first.

- Flutter apps built on `atomic_sync_flutter` can hold several accounts on one device. The user panel lists the other accounts, switches between them without mixing their drives, and signing out asks whether to keep the account on the device or remove its secret key. After signing out no drive is open, so nothing of the old account stays on screen; before, the app kept showing it. An app can also list its demo there (`openDemo`).
- `AtomicSystemBars` (`atomic_sync_ui`) keeps Android's navigation bar readable in light and dark, and the user panel no longer ends behind that bar.

- On the phone, open My tasks from Home to search, create, schedule and check off tasks across drives. The compact checklist remains on Home.

- Reloading or closing the page right after typing no longer silently drops your last edit. It is saved straight away, and the browser asks first when the edit is not stored yet. (#2013)
- Closing and reopening the Comments panel keeps your unsent comment. (#2009)
- Pasting, cutting, deleting or typing in a selected cell of a table inside a document no longer changes the document or replaces the table. (#2097)
- Pasting rows into a table fills Select columns when a cell holds the name of an existing option. (#2107)
- A computed duration whose end is before its start shows as negative (for example `-1:00:00`) instead of `0:00:00`, so the rows match the total. (#2024)
- Charts and breakdowns by a column with several values count a row under each of its values, not only the first. The groups can therefore add up to more than the number of rows. (#2026)
- Small results in computed columns no longer show as `0.00`: `0.003518` now shows as `0.00352`, in the row and in its totals. (#2030)
- "One at a time" in the Timer view also stops a running entry that a filter hides. (#2090)
- Totals of a live duration include running timers and count along with the clock, instead of dropping when a timer starts. (#2091)

- Table edits no longer wait for the server. Closing a cell editor (Enter, Escape or moving to another cell) saves the edit right away instead of after the 200 ms typing pause, and new rows, pasted and cleared cells are done once they are stored on this device; the server receives them in the background, parents before children. If the server refuses one, the save status shows it. Without durable local storage the app still waits for the server. (replaces the local-first save part of #2857)

- Signing in no longer hangs in a browser that never shows the passkey prompt, such as one built into another app. After a few seconds you can cancel, after a minute it stops by itself, and you get the other ways to sign in, like your recovery code or secret. When you are signing in on another device, the code that device shows then works too, if your account can open the backup.

- In My Tasks, type a title in the search bar and press Enter or click New task to add it. With an empty search, New task still opens the form.
- My Tasks looks up the parent of a task on its own drive. If that fails, the task keeps its status and shows a single message with a Retry button.
- My Tasks and the sidebar show tasks from available drives first, with any loading errors and the Retry button below the list.
- Recurring tasks can store a goal and a shared history of who checked in or skipped a period. Direct task links in the browser show the same history and scheduling controls. My Tasks respects a chosen weekday or calendar date for repeating tasks. A check made in an older version of the app does not count once a task has this history. If two devices each make the first check-in on an existing repeating task before they sync, one of the two entries is lost.

- Apps: `importFile` no longer takes over a file that is already in the drive. Files are named by their content, so importing bytes someone already uploaded used to move that File under the app's row and rename it. Now the same file under the same parent is returned as it is, and under another parent the import gets a File of its own.
- Plugins can work in the background, on the server, with nobody's tab open. A view-only package declares `background` in its `plugin.json` and exports `run(ctx)` from the same `ui.js` as its view; nothing runs until a person turns it on for one resource, in a confirmation the app itself shows. The run then gets the store a view's frame has (`ctx.store`), writes directly as the Installation's agent within the rights of the person who turned it on, and reaches the integration proxy the server is configured for (new `--integration-proxy` / `ATOMIC_INTEGRATION_PROXY`, default `https://integrations.atomic.place`) without ever seeing a key. Changing things at the connected service is a separate consent, and what counts as a change is decided by the proxy's catalog, not by the plugin: without that consent the server marks every request `x-atomic-read-only`, sends nothing but a `GET` to a proxy that does not say it enforces the mark (`read-only-requests` in `GET /catalog/apps`), and never sends a `PUT`, `PATCH` or `DELETE`. Runs are bounded slices with a deadline (`ctx.deadline`, `{ continue: true }`), one at a time per node by default (`--background-slices`, with `--background-memory-mb` for the runtime's memory, 256 MiB by default), on the node that holds the Installation's lease, with status and backoff that survive restarts; a new release pauses them until someone turns it on again, as does any other pause. A run's writes and imports count against the write rate limit of the person who turned it on, and a slice imports at most 100 files or 250 MB; a spent budget ends the slice and the run goes on later (`rate-limited`, not a failure). Only that person can give a run a `request`, `net.fetch` is not available in a background run, and proxy requests go through the same egress code as `net.fetch`, pinned to the configured proxy. The QuickJS runtime now runs async `run` functions, and gives background runs a real clock, `sleep`/`setTimeout` and common web APIs (`URL`, `TextEncoder`, `structuredClone`, `crypto.subtle.digest`, ...; `URL` and SHA-256 are the `url` and `sha2` crates). `crypto.getRandomValues` and `randomUUID` throw in a run on the frozen clock. New route: `POST /app-background`. See [Host ABI: Background runs](docs/src/plugins/host-abi.md#background-runs).
- Apps can write and read a document's body as Markdown, and import a file from a URL. `/app-write` has two new operations: `setMarkdown` replaces the whole rich-text body of a resource the app may write, as one edit on its existing state (with `ifVersion`, only when the body is still the version that was read; otherwise `409` and the host code `conflict`), and `importFile` downloads a public `https:` URL into a File under a parent the app may write (public addresses only, also after redirects; at most 50 MB and 45 seconds; counted by the write rate limit; the File is signed by the app's agent). `POST /app-document-markdown` answers a readable resource's body as Markdown, with its `version`. `atomic_lib::document_markdown` now also writes images, GFM pipe tables, `<br>` and note blocks (GitHub's `> [!NOTE]`), keeps any other tag as text instead of dropping it, keeps paragraphs and code under a list item, and has `read_document_markdown` for the way back and `body_version`. `Db::apply_commit_if` and `Resource::save_as_if` apply a commit only when a check on the stored resource holds, under the resource's lock. New in `atomic_lib::client::helpers`: `fetch_public_file`.
- Fixed: a document body written from Markdown (MCP `_documentText`, `atomic-cli`) made the text after a **bold**, *italic* or ~~struck~~ run bold, italic or struck too, up to the end of the paragraph. Very deeply nested Markdown (thousands of `>`) no longer overflows the stack.

- Export to CSV works on a drive no server hosts, such as a Cloud Vault drive on atomic.place: the file is made on the device, by the same exporter the server's `/export` uses (now `atomic_lib::export`). It used to open an error page. Exporting a Table with an `atomic:` subject from a server failed too, with "Wrong requested subject in auth token": `/export` now checks the session cookie or signature against the request URL, as `/history-attribution` does. (#1978)
- The assistant's search works on a drive no server hosts: it falls back to a word search of the device's own database, and its tool description says so, instead of asking a server for a vector search it cannot answer. The context an agent with RAG adds to the first message comes from there too. (#3136)

- Large lists, such as all commits on atomicdata.dev (~20 s before), now load in a fraction of a second (a first page of 200 000 commits: 30 ms instead of 3.9 s in a benchmark): the server stops counting at 1000 items once the page is full, so above 1000 items the count shows 1000+. A collection then carries the new `totalMembersIsLowerBound` property (absent when the count is exact), and pages past the first 1000 items still open. Each commit's resource is now checked once instead of once per commit.

- When this device has a drive or item that the server does not have, a change to it no longer shows the same error toast after every edit and page load. It is said once, in plain words: the change is kept on this device, and the Sync page offers to connect the device that has it or to discard the change.

- A server with an owner can let its members create Drives too: set `ATOMIC_MEMBER_DRIVE` to the Drive you share with them, and everyone named in its rights may create Drives on the server. Strangers are still refused, also when that Drive is public. Off by default.

- A resource moved to another drive no longer turns up in searches and lists of its old drive (resources moved before this update keep the old entry until the index is rebuilt). When a resource moves below a folder whose drive this server does not know yet, its `drive` is now removed instead of set to that folder, so its edits are accepted from other devices once the missing folder arrives. The first edit after that sets the right `drive` again. Live updates from a peer look for the drive through the whole parent chain, as the other checks already did.

- Updated redb to 4.6.0, which fixes the read and write race of v0.42.1 in the database library itself.
- When the database can no longer save changes (after a disk error or a crash inside the database), the server now logs the reason and stops with an error, so that systemd or Docker restarts it, which repairs the database file. It used to keep running while every save failed. When the disk is full it keeps running, because a restart would not help: every 10 minutes it logs that you need to free up space and restart. The database now reports a part it cannot read as an error, instead of leaving those items out of a list. In the desktop app, features that need the local node show the reason.

Merged pull requests:

- Batch: sidebar, error pages, Cloud Vault everywhere, Apps page, desktop app #3235
- Batch: tasks, subtasks, iroh 1.7 for Babywatch, sync and Cloud Vault fixes, one sign-in button #3234
- Batch: board columns, watch app on Play, limited keys, App Store requirements #3205
- Batch: tasks (#3187, #3191, #3193, #3194), #3077, #3134, #3180, #3182, #3184, #3185, #3189, #3195 #3190
- Batch: #3115, #3171, #3172, #3173, #3181 #3183
- Batch: #3139, #3149, #3151, #3154, #3155, #3161, #3164 to #3168, rest of #3150 #3169
- Batch: #3123 (redb 4.6), #3128, #3110, #3140, #3097, #3141, #3142, #3113, #3133, #3145, #3068, #3147, #3143, #3146, #3150 #3148

## [v0.42.2] - 2026-12-23

- Hardened authentication on Iroh peer-to-peer links ([#3152](https://github.com/ontola/atomic-server/pull/3152)). The wire format does not change. Devices on v0.40 or older must update before they can sync directly with other devices again. We recommend updating everywhere.
- Tighten which host a fetched resource may come from, and check who is asking before a plugin is loaded ([#3158](https://github.com/ontola/atomic-server/pull/3158)). We recommend updating.
- The precompiled Flutter library is built again on release, and precompiled releases no longer become the latest release on GitHub ([#3145](https://github.com/ontola/atomic-server/pull/3145)).

## [v0.42.1] - 2026-12-23

This release also contains everything under v0.42.0 below, which was never published. That includes the fix for invites to a folder of a drive you cannot read ([#2992](https://github.com/ontola/atomic-server/issues/2992)).

- Fixed a rare race in the local database (redb): a read that started at the moment a write was saved could have its pages freed and reused while it was still reading. That could return wrong data or fail the read, and in the worst case stop writes until a restart. Opening a read now waits for a write that is being published. Files on disk keep the same format.
- An invite names its issuer by key: a legacy agent URL is verified against the key in the URL, never against the resource found there.
- Tasks can store a shared repeat interval, from daily to yearly. A check counts for the current period, also in the phone app's My tasks, where the task comes back when the next period starts. See the [browser changelog](browser/CHANGELOG.md) for the table and My tasks controls.

- When the local database crashes (a WASM panic, shown as "unreachable executed"), the error it reports now says where the panic happened and why (`ClientDb worker crashed: RuntimeError: unreachable executed (panicked at …)`), in the crash error, in the requests it fails (also those of other tabs) and in the console. The panic message used to stay in the database worker, where error reporting does not see it.
- Replication targets must be public servers: a drive can no longer be replicated to a private or LAN address, and a saved target like that is skipped on restart with a warning. Set `ATOMIC_ALLOW_PRIVATE_FETCH=1` to keep replicating to your own network (it also lets `/import` reach private hosts). An invite link also counts its usages once however its signature is spelled.
- Flutter apps get comments on any resource (with a place in a PDF), file uploads, list edits with undo, and new documents from Markdown or another document through `atomic_sync`. The new `atomic_embed` package shows the web editor for one resource in a Flutter app, and lets a meeting call go through LiveKit with a token from the app's atomic.place account.
- A mention in a comment or chat now shows up as a notification.
- Search finds a file by the text in it when the app that uploaded it stored that text on the File, in the new `textContent` property (for example the text of a PDF). Like any search result, it only shows to who may read the file. The web app does not write this property yet. (#477)
- A newly published plugin's zip is now stored under its Release instead of loose in the drive root, so it no longer shows in the sidebar or on the drive page, however long the list is. Zips from plugins published earlier stay where they are.
- Installations: Pause, Resume and Install show "Saving…" until the server has confirmed the change, and the status badge keeps the old status until then. The new status used to show at once, so a reload in the second before the server had it showed the old status again for several seconds (the change was not lost: it is sent after the reload).
- Signing in with email no longer ends in an error when the account service wants a bot check first, which the app cannot show. The service's sign-in page opens in your browser with your address filled in, and the app continues by itself once you are signed in. In the web app and on the sign-in screen of the mobile app.
- Changes that reach the server without a commit (a device's bulk sync, a peer sync, a replicated drive) keep reaching the other open clients. The task that announces them ended for good the first time it fell behind the store's 64-event channel, which a single 100-resource sync chunk can cause; from then on such changes were stored but shown nowhere until the server restarted. It now carries on, and sends the current state of what was written since it last kept up. The Iroh live link does the same instead of dropping those changes until the next full sync. A removal dropped this way is still only seen at the next reconcile.
- Saving while a drive syncs in no longer takes 10 seconds. The commit went over the same connection as the incoming sync, its acknowledgement arrived behind all of it, and after the 10 s timeout the commit was posted a second time. While a sync is coming in, commits now go over HTTP at once. In the local database, reads and saves no longer wait until a whole pull (up to 2000 resources per write) is stored: pulled resources are written 200 at a time, when nothing else is waiting. A resource opened while its pulled state was still queued is refreshed when the pull ends.
- The server copies and decodes fewer whole documents. Applying a commit made three copies of the resource's Loro document and now makes one; the copy handed to the commit monitor is no longer exported and imported; storing a synced resource compares versions without decoding both documents. No change to the wire format.
- Lenses cannot derive rights or hierarchy properties (`read`, `write`, `append`, `parent`, `retention`, `drive`, `isA`, `subject`, `publicKey`): a commit that creates such a lens is refused, and a stored one is not applied. A store that holds such a lens, or that removed a lens, checks its stored rows once, in the background after it opens.
- A drive sync is much smaller, in the web app too. Every resource came with the signed commits that made it, and each of those repeated the content the sync had just delivered. The receiving side now gets a short reference instead, rebuilds the signed commit from the content it received, and checks the signature as before. A test drive of 16 large folders took 9.5 MB to sync and now takes 2.6 MB; the same drive made and pulled in a browser went from 10.1 MB to 3.2 MB. A commit that cannot be rebuilt exactly is still sent whole, and older apps get what they always got. New capabilities `envelope-refs/loro-1.18` and `envelope-refs-snapshot64/loro-1.18` (`docs/src/websockets.md`).
- Creating a resource now signs its content as a Loro update instead of a Loro snapshot, in the web app and in `atomic_lib`. The resource is the same; the signed commit is smaller (the test drive above is 6.0 MB instead of 9.5 MB even for an app that does not know references), and every device can rebuild it, which a snapshot did not allow between a browser and a server. Resources created earlier keep their signed snapshot: they stay valid, the server still accepts snapshots from older apps, and in a sync they travel as a reference only between servers and native apps (to a browser they come whole, as before).
- Installing a packaged plugin no longer adds items to the drive's sidebar and drive page: the Release it runs and that Release's package zip are hidden like its Installation (the Apps panel reaches them). What a plugin creates for you, such as a connected service, still shows.
- Apps: a service's Connect button no longer reuses a revoked Installation of the plugin that connects services; it installs the plugin again, through the review. When that Installation is paused, Connect says so and opens it to resume.
- My tasks opens instantly with the tasks it already found, and refreshes them in the background. It used to show placeholder rows and "…" counts on every visit until each drive answered again.
- Pages no longer wait many seconds for data while a drive syncs. The server sends a drive's whole sync at once over the connection, and an answer to anything asked meanwhile arrived only after all of it: behind a 1 MB/s link a single resource took longer than the 10 s timeout, which the server had answered in milliseconds. While a sync is coming in, the app now asks over a separate HTTP request. A list that was waiting for a slow local database also asks the server as soon as the connection is up, instead of waiting for the database (one waited 52 s). The browser's timing reports now say where a slow operation's time went: before the request could go out (`client.wait_ms`), the page hidden (`client.hidden_ms`), the page busy with other work (`client.stall_ms`, also in Firefox, which reports no long tasks), and how much arrived ahead of the answer on the same connection (`client.behind_kb`). Opening the local database is reported as `clientdb.open`, apart from its other calls.
- A drive sync no longer holds up everything else on the same connection, also for apps that still read over it during a sync. The server now writes a sync a little at a time, so an answer to a resource asked for meanwhile goes out between two parts of it (behind a 1 MB/s link: 1.5 s, where it used to wait more than 10 s for the whole sync), and the kernel keeps at most 128 KB of a connection's unsent data (`TCP_NOTSENT_LOWAT`). A sync is also about 20% smaller: a resource the device does not have yet is sent as its history once, instead of a snapshot that held each value twice (12.4 MB became 9.8 MB for a test drive of 16 large folders). A resource with a long editing history is still sent as its snapshot, which loads faster. The `ws sync` trace records when the last part went out (`ws.sent_ms`).
- Performance telemetry, opt-in with `ATOMIC_TRACING=opentelemetry`: every WebSocket frame that does work gets a root span of its own (`ws get`, `ws query` for a list, `ws commit`, `ws sync`, ...) with the time it waited before its work started (`ws.queue_ms`) apart from the work (`ws.work_ms`), plus the histograms `atomic.ws.frame.duration`, `atomic.ws.frame.queue` and `atomic.http.request.duration` (by route pattern). While export is on, the web app reports its own timings (resource fetches, list loads split into server, local database and queue time, commit acknowledgements, long tasks) to the new `POST /telemetry/client`: operation names and durations only, never URLs, content or agents. `OTEL_SERVICE_NAME`, `OTEL_RESOURCE_ATTRIBUTES` and `OTEL_TRACES_SAMPLER` are respected. Release and Docker builds now include the `telemetry` feature, and the atomicdata.dev deploy turns export on when the `SIGNOZ_INGESTION_KEY` secret is set. Exported spans and metrics carry no subjects, drives, URLs, agents or client IPs, and logs are exported from `warn` up (`ATOMIC_OTEL_LOG_LEVEL`). Queries and an alert for SigNoz are in `deploy/signoz/README.md`.
- Feedback, "Report this error" and "Report AI chat" are hidden when this install cannot send reports, instead of opening a form that says it cannot send. When sending fails (an ad blocker that blocks Sentry, for instance), the form offers a link that opens an email to info@ontola.io with your text filled in.
- atomicdata.dev now also serves the Syncables core terms (Platform, Principal, Collection and the `syncable-*` metadata) from atomic-plugins `ontology/syncables/v1/core`, so the Syncables plugin can write its first account on any node.
- The previous fix for slow reads still made every read on a connection wait for the one before it, so on atomicdata.dev `/collections` kept showing "Could not reach the server" rows and a sidebar without the drive's top-level items. Reads now run side by side; only drive syncs still take turns.
- A resource the server refuses to show you now says so (for example "Unauthorized"), also when the refusal arrives after the app had given up waiting, instead of keeping "Could not reach the server".
- A slow page of data, such as the list of every commit on atomicdata.dev, no longer holds up the other reads on the same connection. Before, opening `/collections` there showed "Could not reach the server" for most rows and an empty sidebar, because every request waited behind that list and gave up after 10 seconds.
- Starting the app shows one loader: the orbiting mark with one line under it, on the onboarding's background, in light or dark as your system or the app's setting says. Checking local storage and loading your account no longer show their own cards or spinners. The welcome screen is the mark, the wordmark, a one-line tagline and two buttons, and a storage problem shows the same layout without a card.
- Apps: each integration-proxy service card has a **Connect** button. It installs the catalog plugin that connects services (or reuses the drive's Installation) and adds a resource for the service to the drive root, which the plugin's view takes over. Services are listed only when the catalog has such a plugin (an entry with `service-class`), and the cards no longer link to the OpenAPI document.

Merged pull requests:

- Batch: #3127 (recurring tasks and Routines view) #3130
- Batch: #3121 (stricter replication and invite checks), #2853 (Flutter comments, files, embed) #3124
- Batch: #3116 (sign-in bot check fallback), #3118 (WASM panic message) #3119
- Batch: #3106 (file text search), #3111 (plugin zip per release), #3112 (installation status saving) #3114
- Batch: #3100 (smaller drive pulls) #3109
- Batch: #3107 (lenses and rights properties) #3108
- Batch: #3103 (sync: fan-out after Lagged, commits beside a pull) #3104
- Batch: #3099 (iOS link, Hetzner runners), #3101 (reads beside a drive pull) #3102
- Batch: #3091, #3092 (plugin listing, Connect), #3096 (My tasks from memory) #3098
- Batch: #3088 (feedback only when Sentry can send) #3095
- Batch: #3093 (fewer telemetry traces), #3090 (iOS signing state) #3094
- Batch: #3086 (measure slow responses: WebSocket spans, latency histograms) #3087
- Serve the Syncables core terms on atomicdata.dev #3085
- Batch: #3083 (WebSocket reads skip the sync lock) #3084
- Batch: #3075 (app grants stay data-only), #3074 (Connect on service cards) #3082
- Batch: #3078 (WS reads off the async pool), #3079 (onboarding screens redesign) #3081
- Release v0.42.0 #3076
- TrekMeester batch 20 Dec a: #3069 #3073
- TrekMeester batch 19 Dec e: #3067, #3071 #3072
- TrekMeester batch 19 Dec c: #3063, #2897, #2896, #2976, #3064 #3066
- Rename "private drive" to "personal drive" and drop its padlock #3062
- Batch: #3059 (outbox parks definite refusals), #3060 (deploy keeps one sled backup) #3061
- Batch: #3056 (faster search typing), #3057 (findByLocalId local reads) #3058
- Batch: Joep's tasks stack #3038 to #3054, plus #3048 #3055
- Batch: #3041 (outbox PENDING_DEPS loop), #3047 (CI workspace manifests), #3050 (findByLocalId on unhosted drives) #3049
- Batch: tasks stack #3020 to #3037, plus #3006 #3040
- Batch: #3034 (security dependency bumps) #3036
- Rename deploy_staging.yml to deploy_develop.yml, drop staging from docs #3035
- TrekMeester batch 17 Dec (i): #3014 #3026
- TrekMeester batch 17 Dec (j): #3024, #3029 #3030
- Deploy develop straight to atomicdata.dev, drop staging.atomicdata.dev #3024
- TrekMeester batch 17 Dec (h): #3019, #2954, #2956 #3023
- Name the hosting server instead of 'Remote' in the drive list #3018
- TrekMeester batch 17 Dec (d): #3005 #3011
- Tag releases from a /release comment (works from the phone) #3013
- Follow the engineering guidelines: .debug app ID, record CI and batch-review deviations #3010

## [v0.42.0] - 2026-12-20

- Search finds AI chats by any saved message, not only chats opened in this session: it reads the most recent chat pages, and "Search older AI chats" reads further back. The result shows the matching message and opens the chat at it. Press ⌘F or Ctrl+F in an AI chat to step through matching messages. (replaces the rest of #2977)
- On a server with a home drive (atomicdata.dev), opening or reloading any page other than `/`, such as `/ontology/core`, now shows that drive in the sidebar and breadcrumb. Before, the sidebar was empty and the drive had no name until you opened `/`.
- A live meeting can transcribe a conversation from your phone’s microphone, or a call from your microphone plus the audio of a shared tab, window or screen. Recording starts and stops are posted in the meeting chat. A level dot per input shows that it works, with guidance if the microphone stays silent. Everyone who opens the meeting sees a banner while someone records, and a publicly readable meeting asks for confirmation before listening. The transcript is kept in its own resource under the meeting, not in the meeting itself, so its editors can delete it for real with Delete transcript. It shows “You” for your microphone, the recorder’s profile name for other readers and “Others” for shared audio. Each meeting asks you to confirm you have permission to record. Review draft minutes before adding them to your notes. Meeting controls now share one row. (replaces the web part of #2959)
- A hosted server no longer notifies people about tasks its own agent assigns (imports, plugins, template setup), as it already did not for its other changes. On the desktop app, where the signed-in person is the node's agent, their @mentions in comments and documents now notify the people they mention, like their assignments already did.
- The server now refuses an edit that writes a value of the wrong type for its property (text into a number field, for example) or an option the property does not allow, with a message naming the property. Options a table or class allows on top of the property's own still work, and older data is only checked when you change it. Values synced from another server are kept as before. (#2160, replaces #2365)
- Choosing an action in the desktop search panel that the main window cannot run on its current page now says so, instead of doing nothing.
- Signing in on the web to a drive someone else hosts (you are a member, not the one who pays for it) now finds the drive's server from the drive itself, as the desktop app already did. Before, only drives your own account had placed on a server were found. (replaces #2128)
- Flutter now applies signed deletions missed while offline when catching up over WebSocket. A deletion stays pending if applying it would discard local edits.
- When you change local databases, the browser checks empty tables against the server until the new database has synced. A failed local write or a pending upload no longer appears as a completed drive sync, and a late answer to an earlier sync can no longer mark a newer one complete.
- On a desktop app without an account service (a self-built install), sign-in does not wait for an account: it opens or creates your personal drive as before. If opening your drive fails, the step that follows now says why.
- Desktop sign-in checks for a hosted drive before restoring a backup. If the account check fails, retry without entering your secret again. Pairing and manual server details stay under a separate option.
- On a new device, sign-in waits for the account check before looking for a Cloud Vault backup. If the check fails, you can recover your workspace without entering your secret again.
- An encrypted chat now opens for a member whose identity is written another way than when the chat was locked to them (`atomic:agent:` or `did:ad:agent:`, or a key with or without padding). Before, such a member could not read the chat.
- An edit the server keeps refusing for a reason the app has no name for is no longer resent without end (one browser sent the same refused edit about 20 times a minute). After about 90 seconds of refusals it stops, keeps the change on this device and says it could not be synced; a new edit or a reload tries again. Edits that get no answer, because you are offline, the connection drops or the server is busy, still wait and retry as before.
- An edit the server keeps refusing as depending on changes it does not have is no longer resent without end (one edit was resent about 250 times in two hours). After the retry with the whole edit history is refused too, the app fetches the server's copy once, keeps your unsent changes on top of it and sends them again; if it cannot tell which changes are yours (for example on a copy restored without its history), it stops and says the change could not be synced.
- `store.findByLocalId` reads an unhosted drive from this device instead of asking the server's `/query`. On a hosted app such as app.atomic.place, which has no node behind it, opening Getting started logged "Could not parse JSON" errors, and on a node that does not host the drive the onboarding board was never found.
- `store.findByLocalId` also reads the resources it finds on an unhosted drive from this device. A board that was only in the local database (a drive restored from Cloud Vault on a new browser) was fetched from the server, so on a hosted app with no node behind it Getting started logged "[atomic] null is unreachable".
- The "private drive" is now called your "personal drive" everywhere in the app, and its badge in the drive list and on the drive page says "Personal" without a padlock. Any drive can be private; this one holds your own drive list, favourites, notifications and chats.
- Updated dependencies to fix known vulnerabilities.
- A store seeded by an older build now gets this build's schema for the built-in classes and properties (`requires`, `recommends`, `datatype`, `classtype`, `isA`, `shortname`, `allowsOnly`, `constraints`, `isDynamic`) when it opens, not only the defaults it lacked. Other values, such as a description written on the server, are kept. On atomicdata.dev the Folder class still required `display-style`, so moving anything to the Trash failed there with "Property https://atomicdata.dev/property/display-style missing".
- A server's own vocabulary (on atomicdata.dev: the ontologies under `/ontology/`) is no longer left out of `parent=` and other collection queries as if it were another server's. The sidebar of the atomicdata.dev root drive showed the demo resources but not its ontologies.
- The drive list always includes the drive that is open and the server's home drive (`ATOMIC_HOME_DRIVE`, such as the root of atomicdata.dev). The drive you signed in on was missing from it.
- Signing in from the account menu while viewing a drive (such as atomicdata.dev) keeps that drive open, instead of switching to your own.
- A view-only plugin package can be the page of a class's resources: `plugin.json` lists them in `viewClasses`, and `/plugin-list` offers its active Installations as the default view of those classes.
- A plugin catalog (marketplace) can offer packaged plugins: an entry names one view-only plugin zip (`plugin.json` and `ui.js`) and its hash; packages that run code on the server still go through the drive settings upload. Installing it from Apps publishes the zip to the node once, shows its permissions for review and creates an Installation; drives on the node share that one Release, and a newer catalog version is offered as an update. An entry marked `listed: false` is not shown on the Apps page; it is installed only when something asks for it by id.
- Search returns results faster while you type. The server skips empty index ranges, reuses drive checks and reads matching items without replaying their edit history.
- Full-page team chats now fade scrolling messages at the title and input field.
- Assign and Reassign now focus the people search as soon as the dialog opens. Assign lists recent assignees from the same drive first.
- Search recognizes title phrases across punctuation and spacing. Frequently opened items move up among equally strong title matches on this device.
- Search keeps the list and preview visible as you type. Desktop search checks drives on the same server in one request.
- Reloading the desktop app now retries a missing page when its drive connects to the cloud and reads private task timers from their home drive. Switching servers no longer triggers an alert for an interrupted read.
- Search now shows fast results together and keeps your selection when slower drives respond. If there are no matches, you can create a task from your search in the current writable drive.
- My tasks now tells you which drive couldn’t load, what went wrong and how to retry while keeping other tasks visible.
- Search now ranks chats alongside other resources. A title match comes before a match inside a message.
- The floating Option/Alt+A search panel reuses the main desktop window’s search and data. Hover over a result or use the arrow keys to preview it.
- On desktop, pausing a task after switching drives saves the time to the server that holds your private log.
- Task history needs a signed-in reader and reads a large drive in bounded pages, so it no longer fails on drives with more than 2,000 resources.
- Hover over the timer beside My tasks or focus it with Tab to pause without opening the panel.
- See who is assigned above the comments on a resource. On tables without a visible Assignees column, click the avatar beside a row number to open its discussion.
- Skip replication when this device has no local drive to send. Keep the saved destination for when the drive becomes available again. A mismatch between copies no longer implies an access denial.
- Desktop checks for an existing Cloud Server drive before starting an upload. Notifications retry missing items on the selected drive. Included AI sends simpler tool descriptions for apps and forms.
- Remember the default due date for new tasks on this device. The task bar now shows the task title only when you're viewing a different item.
- Add a Task list view to tables with task status and assignee fields. Use the plus beside a date group to add a task with its due date already filled in.
- Short windows move sidebar panels into More and keep the drive list scrollable. The folded My tasks panel shows the running timer.
- Read and post comments in row previews, including Kanban cards. Open a discussion from its comment count in My tasks and issue lists.
- Press Play to track time and link edits to existing items in the same hosted drive. Pause, finish or switch tasks to stop. Open task history to see the linked edits.
- New welcome boards include editing the first document. AI Chats offers New Chat even when AI still needs setup.
- Welcome tasks start with setting your name. The timer and checkbox exercises come last. Click your name to open your profile, or use the three dots beside it to open hidden panels and other actions. Enabled panels stay visible when empty.
- Full pages opened from the sidebar share a search bar and a consistent place to create tasks, messages, AI chats and apps. Escape clears a search. The Messages page and sidebar now show the same conversations as soon as you open them.
- Selecting a form date sets a local opening or closing time automatically. New questions start with their label selected, and Copy link and Open come first when sharing. The welcome tasks now suggest an installation for your device.
- New forms open directly in the editor with the default title selected for renaming. The onboarding hint for creating an item points to the sidebar’s New button even when shortcuts appear.
- A replacement app instance for the same account reconnects to its local database. This avoids a five-second wait after a development reload. My tasks and its sidebar share outstanding reads.
- Track time from My tasks, the sidebar, a task bar or a Kanban card. Your first timer creates a private Task time table on your personal drive. This week totals finished intervals by task or project. Moving a card into or out of a mapped Done column updates completion across clients.
- Open a full page from a sidebar heading. The caret folds the panel, and dragging the header resizes it. The Notifications panel lists unread items. My tasks keeps a one-click checkbox even on the current task. Open an assignment to see its controls above the document, comment or other resource it concerns.
- Preview task-scoped work and verified activity in My tasks on hosted drives.
- The Tasks board in a new Welcome drive and My tasks now show the same assignments. Try the timer and checkbox on the board, or open a task for guidance at the relevant control. Existing users can add practice tasks from My tasks.
- Reassign in My tasks suggests up to five people from the task’s drive. Recent contacts come first, even when you open the task from All drives.
- Selecting **Click to set body** on a task puts the cursor in the editor. Other Markdown fields also follow the form’s autofocus setting.
- Hover over a checkbox in My tasks to preview the check or see how to reopen a task. Completing a task saves immediately and briefly animates the check and row unless you prefer reduced motion.
- Search open and completed assignments in **My tasks** or see them together in **All**. Open the project from a task and use the calendar to set a deadline. Snooze moves the shared deadline by one day or one week, starting from today for overdue tasks.
- My tasks lets you add a task with Enter, switch between this drive and all your drives, and view or reopen completed tasks. Use the checkbox on the left to complete or reopen a task. Creating a task from search selects its title for immediate editing.
- Reassign a task from My tasks while keeping other assignees. New assignees with an inbox on the same server get a notification, including when you assign from the desktop app. Tasks and issues use a hollow circle for open items and a green check for completed ones. Search results show the same status icons for tasks.
- Android: debug, profile and local release builds of the Flutter app are now `io.ontola.atomic.debug`, named "atomic.place (debug)", following Ontola's engineering guidelines. A copy installed under the old `io.ontola.atomic.dev` stays as a separate app with its own data; uninstall it by hand. (#3008)
- The drive list, drive settings and drive page name the server that hosts a drive, such as `atomicdata.dev` or `192.168.1.20:9883`, where they used to say "Remote". Its tooltip names the server too. "Remote" remains only when the app knows no server for the drive. A server the app connects to by IP address or `localhost` is named after its computer, such as `IRO`, when it reports that name. (#3018)
- `/server` reports the computer's name (`name`): the one set with `--device-name` / `ATOMIC_DEVICE_NAME`, or else the OS hostname. A server with a public `ATOMIC_DOMAIN` reports it only when a device name was set, so it does not reveal its hostname. (#3018)
- Accepting an invite to a folder (or another part) of a drive whose root you cannot read now opens that drive, instead of your own private drive. The drive is saved to your drive list, so you can switch back to it, and it goes by the shared folder's name; the sidebar lists the parts of it you can read. (#2992)
- A new table row that still misses a value its class requires is no longer saved when you leave it. It stays on this device with its warning marker until you fill in the required values, then saves. Before, the server refused it and every further edit on the row showed another error. (#2994)
- Dashes stay in place while you type a shortname in the New Class and New Property dialogs of an ontology: typing `my-class` no longer gives `myclass`. A trailing dash is dropped when you save. (#2993)
- Apps can list the services your integration proxy offers: turn on **Show experimental apps**, and each service shows its name, description and a link to its OpenAPI document. Search matches all three.
- Drive apps added as a tab on a table may write that table: adding the tab puts the app's agent on the table's write rights, and removing the table's last tab of that app takes it off again. Before, an app could only write under itself, so an app tab on someone else's table could show its rows but not change them.
- An app or plugin Installation that a person gave `write` on a resource outside its own data (a table it is a tab on, a service Connect added) can change data there, but not its `write`, `read` or `parent`, on every path that writes as it: app views, `apply`, triggers, schedules, sync and an app's writes on a phone. A `parent` among the values of a create or save is checked too, so an app cannot move rows into or out of such a resource. A packaged plugin's page may write under a resource granted to its Installation's agent, and opens in the plugin's view right after it is installed, without a reload. (supersedes #2967's handler check)

Merged pull requests:

- TrekMeester batch 20 Dec a: #3069 #3073
- TrekMeester batch 19 Dec e: #3067, #3071 #3072
- TrekMeester batch 19 Dec c: #3063, #2897, #2896, #2976, #3064 #3066
- Rename "private drive" to "personal drive" and drop its padlock #3062
- Batch: #3059 (outbox parks definite refusals), #3060 (deploy keeps one sled backup) #3061
- Batch: #3056 (faster search typing), #3057 (findByLocalId local reads) #3058
- Batch: Joep's tasks stack #3038 to #3054, plus #3048 #3055
- Batch: #3041 (outbox PENDING_DEPS loop), #3047 (CI workspace manifests), #3050 (findByLocalId on unhosted drives) #3049
- Batch: tasks stack #3020 to #3037, plus #3006 #3040
- Batch: #3034 (security dependency bumps) #3036
- Rename deploy_staging.yml to deploy_develop.yml, drop staging from docs #3035
- TrekMeester batch 17 Dec (i): #3014 #3026
- TrekMeester batch 17 Dec (j): #3024, #3029 #3030
- Deploy develop straight to atomicdata.dev, drop staging.atomicdata.dev #3024
- TrekMeester batch 17 Dec (h): #3019, #2954, #2956 #3023
- TrekMeester batch 17 Dec (d): #3005 #3011
- Tag releases from a /release comment (works from the phone) #3013
- Follow the engineering guidelines: .debug app ID, record CI and batch-review deviations #3010

## [v0.41.6] - 2026-12-17

- A commit that re-sends a stored identifier in its other spelling (`atomic:` instead of the legacy `did:ad:`, for example `personalDrive` on a profile save) is no longer refused as a causality conflict. Different values are still refused. (#2164)
- A reload shows the first page about 300 ms sooner: the import resolution notice is no longer a lazy component that held every page behind a loader. (#2450)
- The Windows desktop installer builds again. v0.41.5 shipped without one because `tauri-plugin-mcp-bridge` 0.13.0 still used the webview2 bindings of the previous Tauri; it is now 0.13.3. The weekly release PR also builds the desktop apps for all three platforms, so a broken platform shows up before the tag.
- v0.41.5 reached neither npm nor crates.io. npm: a later merge had put the SvelteKit template back on `@tomic/*` 0.41.4, so the version check failed; the template is on 0.41.5 again, and Tag release now runs that check before it tags. crates.io: the crate-size check packaged `atomic-server` alone, which needs `atomic_lib` of the new version on crates.io before it is published; it now packages both together.
- An edit the server refused because the local copy had lost the server's history (for example after the editor's sync engine crashed) is no longer retried unchanged eight times before it is reported. The app loads the server's version, applies your values on top of it once and sends them again. Only if that is refused too does it say the change could not be synced.
- When you continue an Included AI chat, Atomic skips unfinished replies that have no text or tool calls. The saved conversation stays intact.
- Plugin packages can be view-only: `plugin.json` with the `custom-view` permission plus `ui.js`, without `plugin.wasm`. Such a plugin runs nothing on the server; its Installation gets its own agent and its view is served from the package. A view-only package cannot ask for `network`, `storage`, `full-drive-access`, `extended-fuel` or `extended-memory`, since nothing would use them.
- Paste an Atomic ID into Share, choose Read or Write and confirm to grant access directly. You can include email addresses in the same list when email invitations are available.
- The sidebar shows up to 50 visible items at a time. **Show more** expands the list in place, even on mobile. Hidden items and repeated updates no longer inflate the count.
- Search and the desktop launcher can create a meeting, document, table, folder or chat room in the current drive. Type `new meeting`, `nieuw document` or `nieuwe vergadering` and press Enter. The macOS launcher has rounded corners, opens directly in the search field and shows recently opened items from the current drive again.
- Desktop app on Windows: the window buttons now sit in the app’s own top bar, the separate title bar and menu bar are gone, Ctrl+R and F5 still reload, and no terminal window opens next to the app.
- A slow background read no longer interrupts the app with a timeout containing an internal resource ID. The app retries timed-out WebSocket reads when it reconnects.
- Hosted MCP through a gateway: `--mcp-public-origin` (`ATOMIC_MCP_PUBLIC_ORIGIN`) names an origin that proxies this server's `/mcp`, `/oauth/*` and `/.well-known/oauth-*` here, so a hosting provider can offer one MCP address for every customer. Requests for that host are answered as that origin (issuer, resource, `iss`, the `server` the consent page signs for), the server's own `/mcp` keeps working, and `/server` advertises the address as `mcpUrl` (new property `https://atomicdata.dev/properties/server/mcpUrl`).
- A packaged plugin's view can be a table tab: a View whose `view-kind` is an Installation's subject renders the `ui.js` of the Release it pins, through the same frame as drive apps, with the full `store` API and integration-proxy access as the Installation's agent. Its code is shared by every Installation instead of being copied into each drive.
- Comments and chat messages can be assigned: a message's new "More actions" menu has Assign… and Assign to me, the assigned message shows its assignees and a done checkbox, and it is in the assignee's My tasks, where it opens the comments at that message. A comment is an entry of its chat log, so assigning one makes a small task resource (`about` the entry, a child of its page) that holds `task/v1/assignees` and `completed-at`. The server's `assigned` notification for it is about the commented item, names the comment ("Assigned to you: comment on ...", Dutch "Aan jou toegewezen: opmerking bij ...", with the message as text) and opens the comments panel at it.
- Comments and chat: `/assign @someone tomorrow …` in the composer sends the message as an assignment, with an optional due date (today, tomorrow, a weekday, `20 dec`, `20-12`, in English or Dutch). Chips above the input show who and when; the date chip opens a date input, and Cmd/Ctrl+J in the composer starts `/assign`. The stored message keeps its mentions without the command or the date word. The task is saved before the message and the message links to it in the same commit, so the server's notifier tells each assignee once, as `assigned`, and skips the `mention` it would otherwise send them. An assigned comment shows its due date next to its assignees and can set, change or clear it.
- Drive settings list only the apps installed in that drive, instead of every drive's installations. A query on one property and value with a drive scope (`isA = Installation` in drive A, say) no longer returns matches from other drives, on the server or from the local database (#2944).
- Tables on phones: editing a cell in a row near the bottom of a long table no longer makes the on-screen keyboard open and close in a loop. When the grid shrinks for the keyboard, the row being edited is scrolled back into view (#2943).
- atomicdata.dev serves the syncables terms at `https://atomicdata.dev/syncables/v1/...`: the Ontology, Class and Properties of each synced API resource, generated in ontola/atomic-plugins. Only the server whose origin is `atomicdata.dev` publishes them; every other node fetches them from that address.
- Documents: `/assign` (or Cmd/Ctrl+J on a line) makes the line a checklist item and opens the Assign dialog to assign it to someone. The item shows the person (pressing it adds someone), a due date chip, and a button that removes the assignment. Cutting and pasting an assigned item keeps it; a copy is a new, unassigned item. It gets a task resource like an assigned comment (a child of the document, `about` it), which the item points at with a `task` node attribute (plus a stable `itemId`); checking the item marks the task done and marking it done in My tasks checks the item. My tasks lists it with its text and opens the document at the item. The server's `assigned` notification for it names the document ("Bert assigned you something in Plan", Dutch "Bert heeft je iets toegewezen in Plan") with the item's text as body.
- Documents: mentioning a person with `@` now tells them, like a mention in a comment. The `@` menu offers the drive's members first. The server's `mention` Notification is about the document ("Mentioned in Plan", Dutch "Genoemd in Plan") with the line around the mention as text, and opens the document. Each new mention tells the person, also a second one in another section, if they can read the document; mentioning yourself, a document or a row tells nobody, and a mention on a line assigned to that person is told once, as `assigned`. The server reads a document's body for this only after a commit that wrote an `@` node.
- Custom views can list the services the integration proxy offers with `store.proxy.platforms()`, and read a service's public API document with `store.proxy.document({ platform })`, both without a connection.
- The desktop virtual drive preserves staged file edits after failed saves and lets Settings retry the final flush or remount. A final flush that hangs no longer freezes Settings: stopping gives up waiting after 20 seconds and can be retried. Full overwrites of uncached files no longer require reading the original blob.
- Connect an app or agent: a dialog in the AI settings and under Connected apps, in the web app as well as the desktop app, with the steps to connect Claude, ChatGPT, Claude Code, Codex, Cursor, Gemini CLI or another MCP client to the server that hosts your drive, a prompt to paste into the agent, and a live check that turns to Connected when the agent makes its first request. The server marks an issued MCP agent with `used-at` on its first call to `/mcp`. New guide: [Connect AI agents (MCP)](https://docs.atomicdata.dev/app/connect-ai-agents.html).
- Flutter app: a My tasks section on Home lists everything assigned to you in the drives on this device, by due date, as the web app's My tasks does. A tap opens the task (an assigned message opens its chat or the page it comments on), and the check next to it marks it done. With nothing assigned the section stays out of the way, as Messages and Favorites do.
- A drive app shown as a table tab learns which saved View that tab is: `store.getData()` returns `view` next to `table`, so an app can keep settings per tab.
- Devices send the hash inputs of the Properties a drive uses once per connection (server to client, and both ways between Iroh and WebRTC peers), and Cloud Vault packs the same block with each backup, so a fresh replica can interpret those fields offline. A hashed Property whose stored fields hash to its ID is readable without a rights check. New spec page: [Interpreting a Drive after sync or restore](https://docs.atomicdata.dev/atomic-sync/interpretation-dependencies.html).
- Kanban cards show each assignee’s avatar and name. Select a person to open their profile.
- Table editors skip row headers on Tab and Shift+Tab. Date and time fields in tables and forms share a keyboard-accessible calendar that also works in Firefox.
- Table row numbers, checkboxes and comments stay in place on hover and selection. Click a number to open its row. A small dot marks unread comments.

Merged pull requests:

- Windows desktop: one title bar with window buttons, no terminal or menu bar #3002
- Batch: causality guard identifier re-spelling, faster reload (#2164, #2450) #3004
- Batch: release fixes, outbox conflict rebase, iOS certificate reuse (#2996, #2999, #3001) #3003
- Batch: table keyboard, row hover controls, Kanban avatars (from develop-tablepage) #2998
- Batch 2026-12-15 (d): connect apps and agents, proxy services for custom views, virtual-drive save recovery, invite e2e fix #2964
- Batch 2026-12-15 (c): assign and @mention in documents, syncables terms, template e2e fix #2949

- Desktop sign-in can open an existing Cloud Server drive directly from its account or the hosting directory. Switching back to a local drive keeps its original server.

- Desktop keeps a personal drive on its local node during startup and labels it Local. When the local server is still starting, the drive waits for it without flashing a connection error or a restore prompt. Switching nodes no longer leaves cancelled requests as red errors in the sidebar and drive lists.

- Desktop opens Cloud Server drives on the server that hosts them, including shared drives. The first page includes the contents of the drive. The app keeps the local server available when you switch back and shows a retry option if it cannot load a drive.
- Cloud Vault restore keeps both resources when separate records share an import identity. You can review the conflict after the rest of the drive has loaded.

## [v0.41.5] - 2026-12-15

- A menu opened from another menu, such as Switch drive from More or search, stays open instead of closing at once. Resources opened by their own address count as recent items too, so search offers the last page of a query you paged through.
- Cloud Vault: when another tab signs in as a different account while a backup pass is pulling, the pass stops quietly instead of warning "pull failed".
- Local database reads no longer report an unresponsive worker while earlier queued writes are still completing; stalled reads retain their ten-second watchdog.
- New Article preserves failed drafts, creates valid children of identifier-based parents, and uses the corrected slug when an HTTP-parent draft is renamed before retry.
- Opening a drive before it becomes active now lists its children and counts its standard folders in the displayed drive.
- The class picker (for example "Resource type" of a new Relation column) also searches your other drives, so a table's row class is found when it lives in another drive than the one selected in the sidebar. Your own classes are listed before the built-in atomicdata.dev classes, and with nothing typed they come first in the order of your drives.
- Comments and chat: mentioning someone with `@` now tells them. The server writes a `mention` Notification into the mentioned person's Inbox ("Mentioned in ...", Dutch "Genoemd in ...", with the message as text) when they can read the message and what it is about, whether or not their app is open; an edit only tells someone it newly names, and `mention` in `mutedNotificationKinds` turns it off. Someone who has no Inbox yet gets one in their private drive, when this server holds it. A drive's events are logged from the commit that shares it, so a mention or an assignment right after an invite is no longer missed before the notifier's next round, and the notifier watches every drive with more than one member.
- Desktop and Android apps: signing in with your secret also signs you in to the atomic.place account that identity is linked to, as it already did in the browser (needs the matching atomic.place update). The Sign in button on the account row in Settings, Sync & devices opens the regular sign-in dialog, with Sign in with secret, instead of a form inside the card.
- After the local database gives up on a crashing worker, saves go straight to the server instead of waiting forever for a local copy: a new resource no longer stays queued in the tab only (and lost on reload), and creating one no longer shows "SaveQueuedError: Save is still queued" as an error. A queued save is never reported as an error, and creating a form carries on past one.
- Flutter restores subscriptions and sends offline edits when a previously connected server comes back. Disconnecting or signing out cancels pending connections and retries.
- Flutter starts listening before subscribing. Saving an edit leaves peer discovery and reconnects to the background peer task.
- Cloud Vault keeps backing up local and already enrolled drives when it cannot check another drive’s enrollment. It retries the check automatically.
- Tables: while a table loads, the page shows one loader instead of an empty grid with no columns, an empty row, a "Loading" row and view tabs named "...". The table appears once its columns and view names are known (at most after 3 seconds), and stays up when a column, view or filter changes later.
- A tab notices an account sign-in from another tab (such as the email verification link) when you return to it. Device linking names the account by its email and explains why automatic unlock failed above the secret field. The Sync panel shows which identity signed refused changes, groups those notifications per drive and offers a retry once access is granted.
- Flutter now has one searchable Drives view. Hold the drive name or selector and drag to “List all drives” or “Search drives”. The list shows sync progress, marks the current drive, distinguishes drives with the same name and lets you remove a drive from the list without deleting its contents.
- The desktop and web apps now create articles with valid identifiers in Atomic drives. Enter respects the same validation as the submit button when creating articles, collections, dashboards and ontologies.
- Folder lists and grids now offer the same creation shortcuts and context menus. History keeps the selected version when resizing, shows document text changes in order and explains which properties can be restored.
- Opening a notification about a comment reply now shows its discussion. Narrowing the window keeps the page visible and preserves the desktop sidebar preference.
- Document and meeting editors respect read-only access. File previews clear the previous content when switching files and ask again before loading another large file.
- Query pages and previews show short titles that describe the selected folder or type. Recent items list each query once and reopen the last page you visited.
- Drive settings, Edit, Data, History and Permissions accept copied Atomic links. Switching drives works in every interface language. Settings, search and the sidebar recognize alternate addresses for the same drive.
- Escape cancels a rename in the navigation bar. The private drive keeps its name. In the sidebar, keyboard users can expand a folder, follow its link or move it separately. Cancelling a move restores the expanded folder.

- Removed an unused duplicate lockfile for the desktop app.
- Property names in the row dialog and on a resource page are muted links to the property, without the extra open-in-new-tab icon after each name.
- Right-click on a Kanban card opens the resource menu again. The board on the web is now a sandboxed catalog view, which had no way to ask for the menu; collection views get `collection.openMenu(subject, at)`, and a right-click on a row marked `data-atomic-subject` opens it.
- A table row's dialog has an Open as page button and a More menu (the resource menu, which now shows above dialogs), an editable title, and the same property list as the resource's page: labels by property name, no border, and two columns whenever the dialog has room, also on a laptop.
- A resource's default page lists its properties like the row dialog, and shows Add icon / Add cover on hover on the class line instead of on a line of their own.
- Anything can be assigned, not only task rows: every resource you may change has "Assign…" (the agent picker), "Assign to me" and, once it has assignees, "Mark done" / "Reopen" in its menu and Cmd+J. A task's status decides whether it is done; anything without a status is done by the new `task/v1/completed-at` (a timestamp any resource can carry), which a status of Done also stamps and another status clears. My tasks lists anything assigned to you that is not done, a message by the start of its text.
- Table filters on an Agent column (such as Assignees) can match "me", whoever is viewing, so one view shows each person their own rows. New Issue tracker and Project tasks tables get an "Assigned to me" view next to Board.
- Property tables show a status or tag pill whole and centred on its line; it was cut off at the bottom and got a needless "Show all" chevron.
- An Agent list such as a task's assignees has a one-click "Assign me" in the property table, shown while you are not in the list yet. Rights (`read`, `write`) are left to the Share dialog.
- The Agent picker in the property table offers you first, then the people with rights on the drive, and finds them by name; it offered only app identities and found nobody by name, because people's agents live outside the drive it searched. App identities come last there and in table cells, and the picker no longer offers to create an Agent from a typed name.
- Iroh sync: upgraded iroh from 0.35 to 1.7 (local-network discovery now comes from `iroh-mdns-address-lookup`), and pkarr from 3.10 to 5.0.3. This clears the hickory-proto/-resolver 0.25, rustls-webpki 0.102 and lru 0.13 advisories. A device keeps its node id and its paired devices. Devices on this version use the iroh 1.x relays, which devices on an older release cannot reach; an older device can still reach a newer one directly on the same network, but not the other way round, so update every paired device.
- Svelte: `@tomic/svelte` and the `sveltekit-site` template (`npm create @tomic/template -- --template sveltekit-site`) are on SvelteKit 3 (with Svelte 5.61, Vite 8 and adapter-node 6). A site made from the template needs Node 22.17 or later; its config lives in `vite.config.ts`, it imports `#lib/...` instead of `$lib/...` and reads its settings from `$app/env/public`.
- Desktop app: the updater plugin is on tauri-plugin-updater 2.14.1 (Tauri 2.12), which drops the vulnerable `zip` 4.6.1.
- Cloud Vault: old snapshots no longer pile up. Each snapshot now says which earlier snapshots it already holds (`Pack::contains`, the ones its device wrote or applied, tracked in `LaneState::held_checkpoints`), so the control plane can delete those and a restore skips them instead of downloading every snapshot. The storage dialog shows snapshots as one line (count, size, and when the latest was made: today, yesterday or the date) instead of a list with a delete button per snapshot, and writes sizes with the decimal separator of the interface language.
- Cloud Vault: snapshots made before that are cleaned up too. When a device has nothing else to download, it fetches one old snapshot it does not hold yet and merges it without bringing back anything deleted since, so its next snapshot holds it and the old one can go. The control plane lists those snapshots in `GET /state` (`unsuperseded_checkpoints`).
- Releases: the `atomic-server` crate fits on crates.io again (0.41.4's was refused for being over 10 MiB, so `cargo install atomic-server` stayed on 0.41.3). The crate ships the web app as one xz archive that the build unpacks, which takes it from 11.8 MB to 8.1 MB, and the release checks the size before publishing anything.
- Browsing a drive on atomic.place no longer sets off the browser's "access other apps and services on this device" prompt out of the blue. When something on screen lives on a server on your own computer or home network (a resource or vocabulary on `localhost` or a private address that a drive made on another machine refers to, a file uploaded on the desktop app, a drive's own signalling service), the app first says why and names the address; the browser's prompt only follows when you choose Allow access, and only the addresses named are then contacted (allowing Ollama, or one address, does not let any other through). `0.0.0.0` and IPv6 unique-local (`fc00::/7`) and link-local (`fe80::/10`) addresses count as local too, as in Chrome. A file uploaded on a desktop node is shown from the connected server instead, which has the same bytes. The browser's local database no longer fetches a subject it does not hold from a local-network address by itself.
- Desktop app: drives that only this computer holds open again after the 0.41.4 update. Signing in pointed the app at the cloud server of the current drive and remembered it as your choice, so every other drive was read from that server, came back as not found and offered a Cloud Vault restore that then reported the backup as missing the drive. The desktop app now always reads through its own node (which syncs with the cloud server), an install stuck on a cloud server goes back to its own node at launch, and the restore checks the drive in this computer's node. On the web the app still follows the cloud server hosting your drive, without remembering it as a server you chose.
- Documents: Backspace on an empty bullet between two others removes it instead of splitting the list with a blank line, and Backspace at the start of a paragraph between two lists joins them again. Copied text has one line per list item (`- `, `1. `, `- [ ] `) and no runs of blank lines, and copied HTML no longer ends in an empty paragraph. Lists are indented less (1.25em instead of 3rem), nested lists no longer leave a gap below them, and two bullet lists right after each other read as one.
- Android app: the navigation bar buttons are dark again on the light bar in light mode. They turned white (and unreadable) after a configuration change when the phone was in dark mode and the app in light mode, and the bar now also follows a switch between light and dark while the app is open.
- AI assistant: the tools `describe_table`, `describe_dashboard` and `describe_app` are gone; the assistant reads a table, a dashboard or an app with `cat` in `sh`. Chats from before still show their calls. `create_dashboard` and `configure_block` take a table by its short ref.
- AI assistant: an edit the assistant makes to a document's text (`edit_document_resource`) is saved at once, like an edit by a script, instead of waiting for Accept Changes. People you share the document with and your other devices see it right away. The page shows Saved with Undo and Keep; Undo takes back only the assistant's edit and leaves what you typed after it. You can keep typing while an edit is in review.
- AI assistant: a new tool `sh` runs a small shell script on the data in the browser (`ls`, `cat`, `query`, `search`, `create`, `set`, `remove`, `log`, `revert`, with pipes, `jq` and text commands), so one call can do what took many. Scripts act as the signed-in user and cannot delete, change grants or move a drive. What a script writes is saved at once; an edit to an existing resource is shown in the review as saved, with an Undo that takes back only that edit, as a new version: what you or someone else changed in the resource after it stays. `ClientDb.sh` in the WASM bindings and `runShell` in `@tomic/lib` expose it. The tools it covers are gone from the assistant (`query`, `get_atomic_resource`, `get_schema`, `edit_atomic_resource`, `create_resource`, `update_table_rows`); chats from before still show their calls. A script can name a tag by its name and a resource by the short ref the assistant is given. Without a local database (Settings, Sync, Developer) `sh` says so and the assistant cannot read or change single resources.
- Flutter app: signing in with an atomic.place account connects to the server where the account's Cloud Server hosts your drives (its enrollments), instead of the first server the device directory (pkarr) named for the drive you had open, which could be `atomicdata.dev`. A server found this way is saved as found, not chosen: on the next start the app asks the account again and moves there, so installs that had picked a server by themselves heal; a server you picked in the server settings is never replaced. The personal drive is now fetched (first, from the connected server, then your devices and pkarr) when you signed in on another drive, so the drive switcher lists all your drives instead of only the one you had open.
- Flutter app: the assistant has the same `sh`, run on the device's own store through the Rust bridge (`run_shell`), in place of its two built-in read tools. A script's changes are saved at once, show in the open screens and sync like any other edit; it cannot delete or change sharing.
- Sync: the server, the CLI, the browser's local database (WASM) and the Flutter bridge run Loro 1.18, the version the web app already uses. Loro 1.18 fixes crashes on importing and exporting documents (such as the `unreachable executed` error in the local database during a Cloud Vault pull), and an update it cannot use is now refused with an error instead of crashing. The stored and synced format is unchanged, so existing data and older apps keep working in both directions.

Merged pull requests:

- Tasks: assign anything, done marker, Assigned to me; Kanban #2870
- Save local edits and their outbox records in one durable write #2929
- Ship the atomic-server frontend as an xz archive so the crate fits on crates.io #2921
- Ask before reaching the local network from a hosted page #2918
- Flutter: connect to the account's Cloud Server after sign-in and show all drives #2924
- Desktop: stay on the embedded node after sign-in (drives read as not found in 0.41.4) #2920
- Fix bullet gaps, copied text and list indent in documents; dark Android nav buttons #2917
- The agent shell for the in-app assistant, in the browser and Flutter #2915
- Batch: #2945, #2942 #2948
- Batch: drive sync progress and unified Flutter drive management, simplified browser views (#2906, #2894) #2946
- Batch: #2842, #2843, #2847, #2876, #2936, #2927, #2933, #2815, #2931, #2934, #2926, #2925, #2932 #2938
- Batch: confirmed active drive, shared Vault object keys, TestFlight flag, #2775 port, drive inventory reuse (#2899, #2900, #2869, #2802, #2893) #2940
- Batch: Flutter sync session and drive follow, Vault discovery retry, table loader (#2882, #2884, #2904, #2914, #2922) #2939

## [v0.41.4] - 2026-12-13

- The web app sends only the origin in referrers, keeping page paths and query strings out of same-origin requests. App HTML also sets `X-Content-Type-Options: nosniff`.
- Android: debug and local builds of the Flutter app are now `io.ontola.atomic.dev`, so they no longer block installing the Play version.
- Ollama: an answer without a model list (an error, another server) no longer crashes the model picker with "Error loading resource". It shows what went wrong, and when Ollama cannot be reached it names the `OLLAMA_ORIGINS` value this app needs (`tauri://localhost` in the macOS desktop app). An error status from Ollama counts as an error, and a URL with a trailing slash works.
- Feedback form: Enter in the email field and Cmd/Ctrl+Enter in the message send it, and the address of the signed-in account is filled in (still editable).
- Drive lists: the drive picker and Settings > Drives show the same drives, in the same order (private drive first, then most recently visited), with the drive's emoji or logo and a hosting label. A drive on a Cloud Server just says "Cloud server". Right-click a drive to remove it from your list, or to delete a drive that no server hosts (asking first, and saying when it exists only on this device). Drives that fail to load show muted and can be removed. The drive page shows the same hosting tag next to its title; hover it to see what it means. The Cloud Vault and Cloud Server card moved from Account to Sync & devices; Profile is now "Profile & account" and the rest of Account is "Security".
- Sync: a local edit made while a batch of remote changes was being applied (WS catch-up, Flutter, the browser database) is no longer overwritten by it.
- Sync: a node that does not hold a drive no longer answers "in sync" for it; it says the drive is not held here. A sync probe no longer enrolls the drive.
- Iroh sync: a connection that ends in the middle of an exchange, and a push the other device refused (quota, not enrolled) or never confirmed, are reported as failures instead of a completed sync, and the peer is not marked as synced.
- When the local database's WASM crashes (a Rust panic or abort in the worker), the tab starts a fresh database worker instead of leaving every later read to time out with "ClientDb worker did not answer ... within 10s". The requests the crashed worker held fail at once; after three crashes the tab stops using the local database and reads from the server.
- Local edits and their outgoing sync records are now stored together, in one transaction that is on disk before the save returns (redb and sled), so an edit made just before the app is killed is still sent. A delayed reply cannot clear a newer deletion or another account’s edit.
- When the page's Loro engine crashes (`RuntimeError: unreachable` in loro-wasm), the tab now says so once and offers to reload, instead of failing every later edit and incoming update. It stops applying incoming state and draining the outbox until the reload (queued writes stay in the local database), and reports the crash to Sentry once instead of on every later Loro call. Loro (`loro-crdt`) is upgraded from 1.12.1 to 1.18.0 in the web app, which fixes a set of panics that left the engine unusable, among them lock-order checks that ran in release builds; the Rust `loro` crate stays at 1.12 (same binary formats).
- Flutter’s active drive now follows sign-in, creation and invitations. Opening a shared document preserves the current drive.
- Tighten what a fetch from another host may store, and what a rejected commit says back.
- Cloud Vault: whether a deleted resource stays deleted no longer depends on the order of the device ids. A deletion wins over edits made without knowing of it, and a resource re-created after the deletion survives. This also holds when the deletion reached the vault in a checkpoint. Packs gain optional `recreated_after` and `deleted_at` fields that older clients ignore.
- Cloud Vault: a tab that still has a deleted resource open no longer puts the deleted content back into a resource another device re-created under the same address. The pull hands the re-created resource to the tab in place of its copy.
- Cloud Vault says when a backup is too large to store (64 MiB per object) instead of failing silently: the drive is no longer shown as backed up and the vault panel gives the reason.
- Cloud Vault now groups multipart backups consistently across the browser, native clients and the upload service. Existing backup names stay the same.
- Cloud Vault backs up a drive or a change larger than 64 MiB: it is stored in parts of 32 MiB, once the control plane says it accepts parts. The browser writes up to 256 MiB in one backup (8 parts) and reads up to 512 MiB in one object; a native client writes up to 1 GiB (32 parts). Smaller backups are stored exactly as before. Clients of 0.41.3 cannot read a backup in parts and report it as partial; they never import it. In the browser the too-large line now only appears beyond 256 MiB. The desktop app does not write parts yet.
- A manual Cloud Vault restore, also from a file, now updates the resources the tab has open, so a later save no longer writes the older copy back.
- The Cloud Vault WASM tests (`wasm/tests/vault.rs`) run in CI.
- Switching accounts while a page loads no longer leaves individual items stuck loading. The browser ignores late results from the previous database.
- Cloud Vault retries incomplete sync pulls and shows changes already applied when a later download fails.

- Docs: the "Potential use cases" pages from the RDF era are now "What you can build", at the top of "Build with Atomic Sync". Personal data apps, education (learning trees), AI agents in your drive and websites are rewritten around what Atomic does today; e-commerce, surveys, verifiable credentials, data catalog and food labels are removed and redirect to the index, Forms or Commits.
- Tasks: `task/v1/assignees` names the Agents (people or AI agents) responsible for a row; the free-text `assignee` stays readable as legacy. The server notifier tells an agent when someone else adds them to a row's assignees (`assigned` kind, mutable through `mutedNotificationKinds`), in drives an Inbox owner shares with others.
- Kanban cards show the names of the resources a field links to (an assignee, a tag, a related row) instead of their raw addresses, and label the field with the column's name rather than its shortname. Timer cells name linked resources too.
- Hardening: bounded parent walks, stricter commit validation, capped image rendition work, tighter plugin egress checks. A resource can be nested at most 64 levels deep: a commit that would create or move one deeper than that is refused. A genesis commit for a destroyed subject that was signed before the destroy is refused with the new error code `GENESIS_BEFORE_DESTROY` (`20`), which a client drops and reports instead of retrying. `/download` image renditions come in a fixed set of widths and qualities (and answer `503` with `Retry-After` while the encoder is busy), and `/search` no longer reports match counts in `Server-Timing`. The app page's Content-Security-Policy now also sets `frame-src` (this server's own names and `blob:`), `frame-ancestors 'self'` and `form-action 'self'`, so the app cannot be shown inside another site's frame unless the operator lists that site with `--frame-ancestors` (`ATOMIC_FRAME_ANCESTORS`), and only shows app frames from another server that is listed with `--frame-sources` (`ATOMIC_FRAME_SOURCES`); both take comma-separated origins and are empty by default. `/form` pages and published websites keep their own policy and embed as before. `/plugin-ui` takes `transport=port` for a frame shell that talks to the host over a private `MessagePort`. A table formula is at most 4096 bytes and 512 tokens; a longer one is refused when it is saved. An MCP connection cannot change who has access to data: an edit to `read`, `write` or `append`, a new resource that carries them, or moving a drive is refused with a message to share from the app instead. CSV export quotes fields with quotes, commas or line breaks, and puts a `'` in front of a text value that starts with `=`, `+`, `-` or `@`, so a spreadsheet shows it as text. `/plugin-run` stops a run after 5 minutes and answers `429` when one agent has 2 runs going or the node has 8. Plugin trigger, schedule and secret requests are refused when the plugin is not in the drive they name, and a plugin's outgoing request cannot set connection headers such as `Host` or `Content-Length`. An open WebSocket subscription ends when the agent loses read access to the resource, and the client gets the same `ERROR` (`UNAUTHORIZED_READ`) a refused subscribe gets, and edits in progress are no longer relayed from an agent that lost write access. An Agent resource can only be created and edited by its own key. Older clients cannot create a new app on a server with this version (they sign the app's Agent resource as the person); update the client first. Restoring a drive from Cloud Vault leaves out resources of another drive; a resource without a `drive` stamp is placed by its parents, and one whose drive cannot be told is left out and counted. A server that listens beyond this machine without `--domain` prints a warning at startup; see "Give the server its name" in the installation docs. The ACME bootstrap listener no longer lists files, and TLS private keys are written owner-only.
- Desktop app: only one instance runs at a time. Opening the app again brings the open window forward, and an `atomic://` link opened while it runs goes to that window. A second instance used to share the local storage without getting its database lock, so its saves failed.

- Cloud Vault recovers listed drives whose local data is missing and preserves newer items when a snapshot restore is incomplete.

- Cloud Vault now also syncs: a device that comes back online fetches only what other devices backed up since it last looked and merges it, before it backs up. A device no longer uploads again what it restored or pulled, and two tabs no longer write the same backup segment.
- Cloud Vault takes the next checkpoint number when another device published the same one first, instead of failing the backup.
- Automatic Cloud Vault restore no longer stops when signing in refreshes the session for the same account; it still stops when another account signs in.
- A Cloud Vault restore no longer leaves a deletion marker on a resource it re-created, so a later checkpoint cannot delete it again.

- Cloud Vault checkpoints preserve deletions learned from other devices, so restoring older backup history no longer brings back those deleted resources.

- Cloud Vault retries a stale restore listing and reports updates whose prerequisites are missing and requires a published checkpoint before freeing backup storage.

- Cloud Vault restores recover readable history when a backup segment is missing and preserve coverage only for history they can verify.

- Cloud Vault retries missing file chunks after an interrupted upload, even when the file plan is cached. Concurrent backups sharing a local database also wait for each other to finish sealing files.
- Cloud Vault actions stay with the selected drive, and restore refreshes cached keys when their epoch changes.
- Automatic Cloud Vault restore stops before importing after sign-out and reports unreadable history or files as an incomplete restore.
- Native Cloud Vault backups and restores include the actual bytes of files stored in the embedded node.

- Mac and Android open Vault-restored drives from the embedded node, including drives an earlier restore marked for browser-only storage.

- The desktop app uses the configured port of its embedded node, so a second instance can use its own database.

- Cloud Vault finds backups saved under legacy drive addresses and keeps recovery available when a backup is slow, temporarily unreachable, or belongs to an older workspace.

- Opening a backed-up drive this device has no copy of (for example after signing in on a new computer) now starts the Cloud Vault restore instead of showing a raw "not found" error, and a restore that stalls fails after two minutes with a retry instead of sitting at 0%.
- Turning server sync off for a drive (keeping it only on this device) on a device that has not downloaded all of it yet now downloads the rest first, showing how many items are done, instead of refusing with "Some resources are not fully stored on this device yet". When Cloud Server setup cannot replicate a drive, the error now names the source server's reason instead of only an HTTP status.
- Moving a drive to this device (turning server sync off, creating or sharing a drive) also downloads the attached files and the resource history this device lacks, instead of failing with "An attachment is missing on this device" or "A resource is missing its local history". It only fails when that download falls short, saying how many items or files it could not get.
- Sandboxed collection views can start on the shared app host without a plugin endpoint.
- Kanban no longer shows a "No status" column while dragging a card, which compressed the other columns. It still shows when cards have no status.

- Local databases open faster by avoiding a scan of stored resources on the web and reusing property datatypes while importing the built-in ontologies.

- Adding a select column (a table template such as Expenses, or a new column) or a choice question in the form builder no longer waits on atomicdata.dev. The browser bundles the `allowsOnly` Property; it used to fetch it from the public host first, and stalled for 30 seconds where that host was unreachable.

- A shell for AI agents. The hosted MCP endpoint has a new tool, `sh`: one bash script per call against your data, with `ls`, `cat`, `query`, `search`, `create`, `set`, `remove`, `destroy`, `share`, `call`, `log` and `revert` as commands, plus `jq`, `grep`, `sed`, `sort` and the other usual text commands, pipes, loops and variables. It runs inside the server as the connection's own agent, so it can read and change exactly what the typed tools can, and nothing else: there are no files, processes or network in it, and a script that loops, prints or grows a value without end is stopped: a script has 10 seconds, a connection runs one script at a time, and one data command gives a script 2,000 rows at most. The typed tools are still there. The shell (`atomic_lib::shell`) and the commands (`atomic_lib::verbs`) are part of `atomic_lib` and build for WASM; `atomic-cli` now runs the same commands.
- `atomic-cli log` lists every edit of a document's text (it showed only the newest one) and says what each version changed: `changed` has `{from, to}` per property. `atomic-cli cat --at VERSION SUBJECT` prints a resource as it was at a version.
- iOS TestFlight builds no longer land on "Missing Compliance": `Info.plist` now declares `ITSAppUsesNonExemptEncryption`, so the encryption questionnaire is not asked again for every build.
- Table formulas can read a column of a linked row (`project.rate`, up to three links deep) and use another computed column of the same view, in cells, filters and totals alike. The formula dialog links to the new Formulas section of the tables docs. #1992
- `nix run github:ontola/atomic-server` builds again: the flake no longer trips over cargo-auditable and includes the file `build.rs` embeds.
- The Flutter / Dart packages are on pub.dev as Atomic Sync: `flutter pub add atomic_sync_flutter atomic_sync`. They were renamed (`atomic_store` is now `atomic_sync`, `atomic_store_flutter` is `atomic_sync_flutter`, and `atomic_flutter` is `atomic_sync_ui`), the published bridge takes `atomic_lib` from crates.io, and each release attaches signed precompiled native libraries for Android, iOS, macOS and Linux, so an app needs no checkout of this repository and, without rustup, no Rust. Apps that pin these packages by git ref must change their imports and dependency names; on iOS and macOS run `pod install` again. The release workflow publishes them (`tools/prepare-dart-publish.mjs`, docs: Flutter, 'Releasing the packages').

- If saving a new blank table fails, the dialog keeps the draft open. Retrying reuses the table and its row class.

- Sandboxed collection views can read declared relations. The Issues list shows comment counts and unread indicators through the same scoped API.

- The sandboxed Timer uses the same table grid and timer controls as the built-in view, with totals aligned under their columns.

- Form builder waits for a new field to finish saving before allowing another addition, preventing overlapping Add operations. #2795

- Settings keeps Drive controls usable while the Account section is still loading, and keeps Account controls visible while Drive settings loads. #2795

- Quick-add keeps failed entries available to restore while you stay in the same table view (#2550).
- Table row actions preserve unfinished numeric input and prevent saving a removed tag (#2552).
- Drive apps can request confirmed HTML imports and file exports, and link directly to notes. #2740
- Drive apps can upload files and preview files they can read, up to 50 MB. #2739
- Drive apps can open confirmed external links, receive launch inputs, and remember local preferences per account and installation. #2737

- The resource menu has a new "Copy link" action that copies the resource's link to the clipboard.
- Docs: the sidebar puts building first. "Build with Atomic Sync" opens with the quick start and the sync libraries (CLIs listed separately as tools), the app-building pages are "Build apps for atomic.place", the comparisons sit under "Compared to other tools", and "Use Atomic Data" is now "Interoperability" inside the format reference. "Client libraries" is now "Sync libraries and tools".
- After connecting an app, the Connected page has a button that takes you back to your drive, instead of only a link to account settings.
- The storage line on the Sync page no longer fails when object storage refuses to report the size of one file. That file is left out of the total and the error is logged.
- Leaving a conversation while its change is still being sent no longer shows a 'Save is still queued' error.
- Search finds resources named through an ontology made from JSON Schema (`ensure_ontology`, the MCP tool): such an ontology gives `name` (and `title`, `description`) a Property of its own, which the search index did not read, so a person or project created that way had no searchable text. A server rebuilds its search index once to pick up existing ones. MCP `search` without `parents` now searches the drives shared with the connection, and names such resources in its hits; before, it ranked every drive on the server and dropped the matches it could not read afterwards, so a common word ("Finance") often returned nothing.
- `atomic-cli search` works again: it failed on every query with "Requested subject not found in returned resources", because the Rust client compared the search endpoint's subject without its query string. It now searches the configured drive (`--drive` for another, `--parent` for a folder) and prints one line per hit like `ls` (`@id`, `name`, `class`; NDJSON in a pipe, `--as json|pretty`, `--limit`). `ls` and `search` show the name of a resource whose class comes from a JSON Schema ontology, instead of `null`.
- Replacing or deleting a Loro property clears its obsolete datatype tag. When only the tag changes, the index removes the old typed value and adds the new one.

Merged pull requests:

- Limit app referrers to the origin and prevent MIME sniffing on HTML #2912
- Batch: Michiel #2818, #2871, #2846, #2848 + Codex #2890, #2891, #2902, #2903 #2913
- Stop toolSubjectPolicy test from leaking a websocket (vitest teardown flake) #2911
- Codex simplification batch: #2880, #2881, #2883, #2886, #2887, #2888, #2889 #2909
- Android: give debug-key Flutter builds their own app id #2895
- Fix Ollama model selector crash, feedback form Enter and email prefill #2879
- Drive lists: one order and row, remove by right-click; provider card under Sync #2878
- Flutter: sign in by email and open the recovered drive #2901
- Agent shell tests: time bounds follow how busy the machine is #2874
- Sync: close four paths that lose an edit or report a false sync #2875
- Recover from Loro WASM crashes: worker restart, loro-crdt 1.18, reload prompt #2867
- Speed up buffered redb bootstrap and add-only imports #2868
- Two wall-clock test bounds: allow a busy CI machine more time #2873
- Tighten input checks for fetched resources and commit rejections #2866
- Cloud Vault: back up drives larger than one object, in parts #2863
- Shell deadline test: allow a busy CI machine more slack #2864
- Cloud Vault: order-independent deletions, too-large backups reported, wasm tests in CI #2841
- Batch: server hardening (#2835) and single desktop instance (#2856) #2862
- Shell limit tests: give jq room under test so the limits, not the clock, stop it #2860
- Vault pull resume, "What you can build" docs, Tasks phase 1, robust sh memory test #2855
- Revert "Restore IAP Apps on current develop" #2854
- Preserve local items when Cloud Vault recovery is incomplete #2839
- Cloud Vault as a sync method: incremental pull, no re-upload of imported changes #2837
- Batch: #2834, #2836 #2838
- Cloud Vault fixes, bundled #2833
- Agent shell: jq -n no longer eats the lines of a while-read loop #2816
- A shell for agents in atomic_lib, with an MCP sh tool #2812
- Batch 8 Dec: Copy link, CI flakes, drive usage, iOS export, docs sidebar, Dart packages, table formulas, nix build #2814
- Revert #2801: develop e2e red on forms and table templates #2808
- Fix search for ontology-named resources, MCP search scope and atomic-cli search #2801
- Fix flaky Flutter bridge profile test: hold the shared lock #2798
- Build all public npm packages and fix template CLI help #2774
- Don't show 'Save is still queued' when leaving a chat #2797

## [v0.41.3] - 2026-12-07

- Signing in with an older agent secret (one issued as `https://atomicdata.dev/agents/…`) on a server or the desktop app that is not that server brings the old account's name, description and drives along again. The migration read the new, empty `atomic:agent:` profile of the agent signing in before the old server, so it found nothing to copy.
- "Only on this device" is no longer hidden by a paired Iroh node that may not hold the drive, and a guest without an account no longer triggers a 401 from the Cloud Vault status request.
- Validate drive membership on commits.
- `atomic-cli` gets commands for shells and scripts: `ls` (a resource's children), `cat` (whole resources, or a document's text with `--text`), `query --class --where --sort`, `call` (an app's export through `POST /host/call`, and `call --list`), `log` (a resource's versions with signer and time), `revert` (back to a version, as a new commit that keeps the current rights), and writes that work against the server for `atomic:` resources: `set SUBJECT prop=value...` (values read by the property's datatype, the drive's own shortnames understood), `remove`, `destroy SUBJECT...`, `create --class` (from arguments, `--json`, or NDJSON on stdin) and `share --read/--write/--revoke/--public`. Before, `set` failed with "Shortname not found" for these resources and never posted its commit. They print one JSON object per line in a pipe (`--as ndjson|json|pretty`), key properties by shortname (with a `class` key holding the class shortnames), never prompt, and say on stderr what went wrong and which command helps, with a non-zero exit code. Commands that do not read resources (`agent`, `log`, `call`) skip loading the built-in ontologies and start in a few milliseconds. The server answers `GET /host/exports?drive=` with the exports of a drive's apps, for a signed agent that can read the drive. The document-to-text reader moved from the server's MCP module to `atomic_lib::document_text`.
- Linux desktop app (WebKitGTK) and other engines without OPFS no longer report an uncaught "undefined is not an object (evaluating 'arg0.getDirectory')" error or wait for a local cache that cannot open: the app detects it up front, logs one info line and reads from the server directly. #2770
- A web browser without OPFS (local storage for drives) no longer gets "open a non-private window" advice at onboarding: it says it can't store data on this device, offers another browser, the desktop app or signing in to drives on a server, and a Cloud Server hint. Drives a server hosts open as a thin client. #2770
- Creating a resource on a drive its server does not host opens it; a failed profile lookup is no longer reported as "no encryption key"; the Data view indents JSON; plugin source is a string property (existing drives migrate via a lens). #2770
- `@tomic/lib` runs without a server, as the local-first guide describes: `new Store({ agent, inMemory: true })` can create a local-only Drive and save and read resources in memory, in Node or a browser. `createDrive` no longer fails with "Cannot read properties of undefined (reading 'startsWith')" on a Store without a `serverUrl`, and such a Store reads only what it holds instead of trying a server. `loro-crdt` is now a dependency that loads by itself, so a forgotten `enableLoro()` no longer makes the first read over the WebSocket time out after ten seconds. The guide, the comparison pages and the `atomic-sync-app` skill describe this path.
- Docs: Atomic Sync is now the name for the data layer app builders use ("a local-first data layer for apps: storage, identity, permissions and sync in one library"), and Atomic Data is the name of the open format underneath. The builder entry page and the Atomic Data overview are rewritten around that, with new pages comparing Atomic to Zero and to Electric, "Build an app with a coding agent" (plus an `atomic-sync-app` skill in `docs/skills`, with examples that run against the published packages) and "Coming from older Atomic Data". The docs build now also makes `sitemap.xml`, `robots.txt`, `llms.txt`, `llms-full.txt`, a markdown copy of every page, and a description and canonical link per page. The `atomic_lib` crate description, keywords and repository URL follow.
- Registering a guest identity with an account now backs its personal drive up in Cloud Vault as soon as the account adopts the identity, as onboarding from the portal does, so the drive can be restored on another device.
- The Getting started panel's Save row says "Only saved on this device" only when the drive really is (the condition the sidebar's "Only on this device" note uses), not for a drive the server stores.
- Opening the portal's email link (`from_portal`) in a browser that already holds an identity no longer makes a new identity and archives the held one: the app opens as that identity, and the account adopts it. When the portal hands over a different identity (`#secret=`), the app asks first.
- A device whose clock runs more than five minutes behind the server signs in again: the server's "Timestamp is too old" refusal carries its time, and the web client now learns that server's offset for its sign-in proofs and retries once. Commits keep the device's own time. The refusal sentences are a shared fixture checked by Rust and TS.
- The web app reads a pasted secret as the desktop and Flutter apps do: in quotes, with zero-width characters from a web page or chat app, in the URL-safe alphabet, or as the decoded JSON. It stores the secret in one canonical spelling. `@tomic/lib` exports `normalizeSecret`.
- Sync no longer loses an edit that arrives before the edit it builds on. A server or device receiving such an edit (`SYNC_PUSH`, or an `UPDATE` on WebSocket or Iroh) used to store it as applied while nothing changed, and dropped it; it now keeps it aside and applies it once the earlier edit arrives. On an Iroh live link this also holds when none of the edit can apply yet: it is kept after the same write check as any other update.
- Encrypted conversations: agents publish a `hybridEncryptionKey` (X-Wing, X25519 + ML-KEM-768) next to `encryptionKey`, and a new conversation's epoch key is wrapped hybrid when every member has one, so a stored wrapper cannot be opened by a future quantum computer. Keyring format 2 holds hybrid wrappers; format 1 keyrings keep opening. Existing conversations are not upgraded yet (that needs epoch rotation), and a client without format 2 support cannot open a hybrid keyring.
- Signing in with a secret accepts it as it was pasted: wrapped over several lines by a mail or notes app (also with CRLF), in quotes, with invisible characters, or as the decoded JSON. The app's secret field also reads a `secret:` label, the URL-safe alphabet and a bare private key, and says in words what is wrong with something that is not a secret.
- Releases: the `atomic-server` crate publishes again (the release ships the form runtime in `assets_tmp`, and build.rs no longer writes there when it exists), and the iOS app builds again after the background-sync change.
- Registering by email from the app (Save your work) now stores the identity backup with the account, so signing in again on another browser opens it. The sign-in step no longer offers a backup that belongs to another account.
- Registering by email from Save your work now also turns on the free Cloud Vault backup of the drives you made as a guest (your personal drive and the Welcome drive), and signing in on another browser restores those drives along with the personal drive, so the work comes along, not only the identity. Until that backup has landed, Getting started keeps saying the drive is only saved on this device and links to its backup.

- npm releases build `@tomic/form-renderer` and the `atomic-mcp` executable before publishing. The public packages identify `ontola/atomic-server` as their source for npm provenance. The template CLI prints usage with `--help`.

- Assistant: text-like files (csv, md, json, yaml, code, ...) can be attached or dropped onto the chat with every model, including included AI, and are sent as text. Mention a CSV or TSV file with `@` and ask for a table: the assistant imports it client-side (quoted fields, `;` and tab delimiters, typed columns, up to 1000 rows) and never sends the file's rows to the model. The `@` search in the chat composer now searches the drive you are in instead of the one it was opened in.
- Saving a table's first view no longer replaces an in-progress row editor
  when the filters and sort remain unchanged. #2748
- The comment button appears when a table draft becomes a saved row, without
  requiring the row to be rebuilt or the page to reload.
- Browser background indexing resumes when local storage finishes opening.
  Chat encryption-key publication follows the current connection and queued
  delivery, and confirms ambiguous save results against the actual server key.
- Editing one language in a table cell preserves translations that changed
  while the editor or its creation timestamp was updating.
- Browser saves wait for a slowly opening local database without losing their
  durable checkpoint; table drafts survive row refreshes and cannot carry over
  to a different resource, and opening an empty draft row no longer crashes.
- External ontology references resolve against their original host, so plugin
  forms retain their resource pickers instead of fetching properties locally.
- Checkpoint pending browser creates and edits in local storage before sending
  them, so an interrupted save can resume after reopening the page.
  SDK callers can use `saveWithReceipt()` to distinguish a local checkpoint,
  a local write, server or host acceptance, and a save that reached no new
  boundary. Existing `save()` result values are unchanged.
- Updated dependencies to fix known vulnerabilities.
- The sidebar no longer says "Only on this device" for a drive that is backed up to Cloud Vault (or linked to another device), and the vault panel's "Backed up ... ago" is translated.
- Breaking rename in the JS libraries (details in `browser/CHANGELOG.md`): "local-only drive" is now "unhosted drive" (no server hosts it; it can still be backed up and synced between devices). `localOnly` -> `unhosted` in `createDrive`, `isLocalOnlyDrive` -> `isUnhostedDrive`, `registerLocalOnlyDrive` -> `registerUnhostedDrive`, and so on. Stored data is unchanged.
- Sync panel: other browsers linked over WebRTC show as an "Other browsers" device card and count as a connection, so "No other devices yet" no longer appears while one is connected.
- Signing in with an email link: once the link is sent, the sign-in form gives way to a short confirmation with a Back button, instead of showing the confirmation below the whole form.
- Resource context menu: Edit, History and Share come first, all other actions sit behind an "Advanced" toggle (still found by the filter), and Move to Trash / Delete permanently are always last, in red.
- Signing in or restoring an identity right after a private drive answered 401 no longer shows that drive as not found for five minutes; only 404/410 answers are remembered, a refusal is asked again. (#2762)

Merged pull requests:

- Bring an old agent's name and drives across on secret sign-in #2794
- "Only on this device": do not count an Iroh node that may not hold the drive #2792
- Validate drive membership on commits #2793
- Batch: #2759, #2766, #2767, #2769, #2771 #2791
- agent-bench: run against a real model from GitHub Actions #2788
- Fix e2e teardown: ignore about:blank storage errors, bound route drains #2787
- Update dependencies #2758
- Fix flaky diverged-reconcile test: use the sparse SYNC (hash v2) #2786
- atomic-cli as a shell tool for agents, plus tools/agent-bench #2784
- Keep the guest drive when Save your work registers #2783
- Position the docs around Atomic Sync for app builders #2781
- Sign-in fixes: keep the held identity on portal links, read pasted secrets, recover from a slow clock #2782
- Keep a sync edit that arrives before its base instead of losing it #2779
- Wrap conversation keys with X25519 + ML-KEM (X-Wing) #2778
- Make sign-in and sync tests able to fail; read pasted secrets as they arrive #2776
- npm release: repository URL for provenance #2777
- Fix release publishing: atomic-server crate and iOS build #2773
- Back up a Get started identity when it registers by email #2772
- Run Table package CI only on manual dispatch #2768
- Send text attachments to included AI, allow drop for all models, fix chat @ search drive #2765

## [v0.41.2] - 2026-12-04

- Device link (`/app/send-identity`): a pasted secret is accepted when it is the account's linked agent or the agent signed in here, not only the (possibly stale) backup's agent, and a mismatch now names both identities and what to do.
- Flutter app (Android, iOS): syncs periodically while it is in the background (WorkManager / background refresh, about every 15 minutes when the phone allows), with a "Sync in the background" switch on the User page.
- Send identity: when the backup does not open on its own, the page says why (the error, or that the backup belongs to another email address) above the paste form.
- `/bind-drive` checks write rights on the current drive for every change to a host binding.
- The app page's content security policy also restricts `base-uri` and `object-src`.
- Form pages escape their embedded definition and only run their own scripts.
- Collection totals only count members the requester can read.
- Request paths with `.` or `..` segments are refused.
- Fetching a resource by an external URL refuses non-public addresses unless `ATOMIC_ALLOW_PRIVATE_FETCH` is set.
- Releases: after a release PR merges, the **Tag release** workflow tags it once the owner approves in GitHub and the develop pipeline on the merge commit is green (`CONTRIBUTING.md`).
- Desktop release: the linuxdeploy build tools are no longer attached to the GitHub release as if they were installers.
- npm releases: `@tomic/form-renderer` and `@tomic/mcp` follow the release version (0.41.0 had them at a beta version), `bump-version.mjs --check` fails on a published package it does not bump, and the npm job publishes every package that already exists before it fails on the ones that need a first publish.
- CI: publishing the live docs fails when the Netlify token is missing, instead of skipping silently, and Netlify deploys upload the prebuilt sites (`--no-build`) instead of running a Netlify build.
- Fix: plain `application/json` and JSON-LD responses for collections (e.g. `/classes`, `/properties`) returned `"@id": "internal:/classes"` instead of the public URL. The `@id` is now resolved against the server origin, like in JSON-AD.
- `atomic-server` publishes to crates.io again: the WIT files its plugin host is generated from are vendored into `server/wit/` (they lay outside the crate, so the packaged crate did not compile since v0.41.0-beta.8). A test fails when the copies drift from `atomic-host/wit` and `plugin-runtime/wit`.
- The Windows desktop build works again: the `browser` `prepare` script no longer uses POSIX shell syntax.
- Releases: a weekly **Prepare release** workflow opens a release PR with the version bump, lockfiles and changelog (`CONTRIBUTING.md`).
- Releases: **Prepare release** bumps from the version develop declares, so it also works after a release PR that was never tagged (0.41.1 was not; its changes ship in 0.41.2).
- Sync: a peer no longer asks the other side for resources it keeps in another drive.
- Flutter: opening and leaving a document no longer waits two seconds twice (the app's messages to the page carry the channel token).
- Images in the app load from the device's blob store and the browser cache: `/download/files/<hash>` answers are cached as immutable, and the embed host serves `getBlob`/`putBlob` from the local store.
- Flutter: sidebar icons look like the web app's (grey Font Awesome class icons, never larger than their slot).
- Flutter: open pages follow what the server syncs, live.
- Flutter: activity rows show a drive's own picture only, not a placeholder icon.
- Flutter: the first AI answer asks the web app for its tools and system prompt at the same time, so a slow prompt no longer holds the web tools back.
- Flutter: favorites no longer show the type as a subtitle.
- A store remembers a server that did not answer, and a refusal (401/403), for five minutes instead of asking again for every subject; the Flutter app no longer dials peers for legacy `https://` drives at start-up.

Merged pull requests:

- Accept the linked or signed-in agent's secret on the device-link page #2760
- Web AI chat shows entries from other devices without a refresh #2468
- Flutter: sync periodically in the background #2757
- Sync: don't ask a peer for what this side keeps in another drive #2467
- Plan post-quantum identity and hybrid key wrapping #2755
- Send identity: say why the backup did not open #2643
- Flutter: open and leave documents without two 2 s waits #2460
- Images in the app come from the device and the browser cache #2461
- Flutter: sidebar icons like the web app #2462
- Flutter: open pages follow what the server syncs, live #2463
- Flutter: activity rows show a drive's own picture only #2465
- App AI chat: the web prompt no longer holds back the web tools #2466
- Flutter: favorites drop the type subtitle #2469
- Stop fetching old drives on dead servers over and over #2472
- Test the Flutter bridge against a real atomic-server process #2477
- Replace unmaintained rio crates with oxrdf #2750
- Resolve internal: links against the server that holds the resource #2756
- Tighten server input checks #2751
- Fix the saas existing-tab e2e: DrivePage sets the drive in an effect, second tab sign-up no longer waits on the old tab's database #2752
- Accept origin/server @id in desktop onboarding shell #2753
- Tag release after owner approval; fail docs deploy without token; richer 0.41.0 notes #2746
- Fix internal: @id in plain JSON and JSON-LD collections #2749
- Desktop: local stdio MCP servers for the AI chat, and a way in for other agents #2720
- Desktop: Cmd+M minimizes (More menu on Cmd+J), sidebar "Guest" label #2723
- Flutter: fix clipped sidebar icons #2727
- Give the Vault restore dialog test 10 s to open #2747
- Free-plan drive refused by the server switches to device-only on its own #2745
- Weekly release PR workflow, and fix the atomic-server crate and Windows release builds #2744

## [v0.41.0] - 2026-11-30

0.41.0 is the first feature release in more than two years (0.40.0 came out in October 2024), and the biggest change Atomic has had. **Atomic is now local-first:** your data lives on your device, works offline, and syncs between your devices. A server is one more device that never sleeps. Around that, almost everything you see in the app is new.

**Read [What changed in 0.41, and how to upgrade](https://docs.atomicdata.dev/atomicserver/upgrade-0.41.html) before upgrading a server.** The first start migrates the store (sled to redb) and can take a while, needs about twice the store size in free disk, and cannot be rolled back without a backup.

### New in the app

- **Local-first and offline.** The web app keeps its own database in the browser, the desktop and phone apps keep one on disk. Nothing waits on the network, and edits made apart merge without conflicts. Sync your own devices by pairing them, no server needed.
- **Desktop and phone apps.** A desktop app for macOS, Windows and Linux that updates itself, and a new app for Android and iOS.
- **A new onboarding.** Start without an account: you get your own private drive, a Welcome drive with a short Start here guide, templates to begin from, and a Getting started checklist. Back up your account with a passkey and restore it on a new device.
- **Tables, kanban, calendar and timer views.** Tables got filters, sorting, totals, derived columns, decimal columns, comments on rows, bulk delete and linkable views. The same rows show as a kanban board, a calendar or a time tracker, and eleven table templates (Expenses, Deals, Time tracker, Issue tracker, Guest list and more) get you going.
- **Dashboards.** Pages built from blocks over your data: numbers, charts, embedded tables, notes and create buttons.
- **AI assistant.** Chat with your data, pick your model, use slash commands and speech. The assistant can create and change tables, dashboards and documents for you. Chats are saved in your private drive.
- **Forms (beta).** Build a form or survey, share a link, and guests fill it in without an account. Every answer becomes a row in a table.
- **Comments and chat on everything.** Every resource has its own chatroom, with notifications and an Inbox, also in the desktop and Android apps.
- **Sharing.** One Share dialog for inviting people and managing who has access, private drives for every account, and things shared with you that update live.
- **Apps.** Install WASM apps (views, tables, forms, integrations) from the app catalog in [atomic-plugins](https://github.com/ontola/atomic-plugins).
- **Everything else.** A new navigation bar (at the bottom on phones), a search overlay that works like a command bar, tags, a redesigned settings page with search, history that shows who signed each version, a formatting toolbar in documents, and dark mode from the first screen.
- **Connect Claude and other AI tools.** Every server is an MCP server (`POST /mcp`, with OAuth): you approve in the app which drives a tool may read or edit. `@tomic/mcp` does the same for local tools.

### Under the hood

- Identities are Ed25519 keys (`atomic:agent:...`), new resources get location-independent `atomic:` names (`did:ad:` stays valid), and every commit is a signed [Loro](https://loro.dev) CRDT delta.
- Sync over WebSockets, Iroh peer connections and WebRTC. A drive's signed pkarr record tells a new device where its data is hosted, so signing in with your secret finds your data.
- Schemas are ordinary ontologies: `atomic-cli schema push | lock | check | diff`, content-addressed properties, class constraints and lenses.
- A new storage engine (redb), local full-text search in every app, and a much faster query layer.
- Breaking: commits with `set` / `remove` / `push` are rejected, `/version` and `/all-versions` are removed, vector search is opt-in, and `/` needs `ATOMIC_HOME_DRIVE` to show a drive. Upgrade `@tomic/lib`, `@tomic/react`, `atomic_lib` and `atomic-cli` together with the server.

Changes since beta.9 (the betas below list everything else):

- `atomic-cli schema diff <file> [--against <old file>]` lists how a schema differs from the ontology on the server (or an older file) as compatible, tightening or breaking changes, and fails on breaking ones. `schema push` refuses breaking changes unless you pass `--allow-breaking`. The schema lockfile gets an optional `fingerprint` (`atomic_lib::schema::compat`) that `schema check` compares; older lockfiles keep working.
- `schema push` no longer needs `--accept-changes` to add a property that the lockfile does not list yet (`atomic-cli` and `@tomic/cli`; `schema check` still fails on it). Pushing a property whose datatype changed no longer fails with "Import identity already exists": the new property is made, and the old one stays under a `schema:property:<shortname>:superseded:<subject>` localId.

## [v0.41.0-beta.9] - 2026-11-18

- WebSocket protocol cleanup (wire: additive). The server no longer advertises eight capabilities no client reads (`auth-max-age`, `pull-from`, `signed-destroy`, `unsub`, `auth-nonce`, `client-hello`, `rebind-on-auth`, `ephemeral`; the behaviour is unchanged and the names stay reserved), tag `0x36` is only a reserved note in `docs/src/websockets.md` (the unused `QUERY_UPDATE_RESERVED` constant is gone), and stale text-verb comments are fixed. New `ERROR` code `DEPRECATED_CLIENT (14)`: a client whose `HELLO` lacks `canonical-scheme` (everything before v0.41.0-beta.8) gets one notice with `request_id` 0 and the server logs a warning; the connection keeps working. A client that authenticates without any `HELLO` (before beta.5) is only logged. Old clients see an unknown error code with request id 0. `WsClient` logs the notice instead of failing a pending request.
- `atomic_lib`: commits are parsed from JSON-AD in one place, `Commit::from_json_ad`, instead of through a `Resource` round trip (`parse_json_ad_commit_resource` is gone), and the full, slim and paced `COMMIT_OK` frames come from one `CommitAck` that the sync engine and the WebSocket handler share. Internal: no wire change.
- Removed the Tauri iOS and Android builds: the `android` and `ios` jobs of the Tauri release workflow (now desktop only), `desktop/gen/android` and `desktop/gen/apple`, the mobile capability and the `tauri-plugin-barcode-scanner`, Android-only code in `desktop`, and the Android option in `scripts/dev-all.sh`. The mobile app is the Flutter app; Tauri stays for macOS, Windows and Linux.
- `@tomic/lib`: the `ClientDbWorker` proxy and the database worker now derive from one typed method list (`ClientDbRpc` in `client-db.worker.ts`) instead of three hand-kept mirrors (public method, request union, dispatcher `switch`). Internal: the message format is unchanged, leader election and follower forwarding are untouched.
- Sync probe: a hash-first `SYNC` probe over a drive that did not change no longer walks the drive. The KV layer logs which subjects were written (`db::write_log`, bounded ring of 4096), and the probe hash is cached per drive, agent, wire spelling and hash version. A cached hash is reused unless a write since touched a subject of the drive, a subject its read decision consulted (the drive's ancestors and `drive` stamps), or one whose parent is now in the drive; batches count when they commit, and a ring overflow or `clear_tree` recomputes. Internal: no wire or hash change. The Iroh dialing side still computes its own hash by walking the drive.
- Iroh sync: the dialing side opens with the hash-first probe the WebSocket client already uses when the peer advertises `sync-probe`, so a drive that did not change costs one hash instead of the full version-vector table. On a miss (`SYNC_RESEND`) it sends the full `SYNC`, in the sparse encoding with hash v2 when the peer advertises `sparse-sync` (no more R x R table), else the dense one. Peers without `sync-probe` get the full `SYNC` straight away. `PeerSyncOutcome` has a new `probe_hit` field. See `docs/src/websockets.md`.
- `atomic_lib`: add `AtomicNode::open_with_store` for application-supplied key-value backends, with the same bootstrap, migrations and indexes as built-in storage.
- `lastCommit` is derived and no longer stored in the resource's Loro document. The server used to write `lastCommit = <commit id>` into the document after every commit as its own change under the server's peer (about 100 incompressible bytes per commit, in every oplog, re-created on every replica). It now serves the id of the newest kept envelope when a resource is read or sent, from the stored projection row, falling back to the newest envelope and then to the genesis commit. Wire and HTTP are unchanged: `lastCommit` is still in JSON-AD and in `HAS_COMMIT_ID` frames, so released clients keep working. Existence of a DID agent is now "has a stored Loro snapshot" instead of "has a `lastCommit`". Documents that already hold a stamp keep it; the derived value wins. Chat log pages are no longer exempt: their `lastCommit` follows the newest entry commit.
- Kept signed commits are stored as compact rows: the signed `loroUpdate` bytes as raw bytes plus the signer and previous commit as raw ids, instead of the full JSON-AD. A small edit takes about 340 bytes on disk instead of about 660 (20 edits: 6.8 KB instead of 13.6 KB). The JSON is rebuilt from the row alone, byte for byte, with no Loro history involved; a commit is only stored compact when that round-trips exactly, otherwise the full JSON is kept. Rows that cannot be decoded are reported (`unreadable` in `/history-attribution`, a warning in packs and sync export), `latest_envelope` does not return an older row in their place, and Latest retention never prunes around them. Older rows keep working. A node from before this change reads compact rows as missing, so rolling back after compact rows exist loses them.
- Audit history per resource: a resource (or a folder, or a drive) can set `retention` to `audit` to keep every signed commit of itself and everything below it, next to the node-wide `--envelope-retention`. Audit is inherited down the parent chain and only raises what a node keeps; taking it off never deletes the audit era, and values other than `compact`/`audit` are refused. `GET /history-attribution` reports the retention that applies to the resource (`docs/src/commits/versioning.md`). No wire change: it is an ordinary property, and software that predates it keeps what its node setting says.
- Write-load signal: a node tells clients to commit less often when it is busy. `POST /commit` and the WebSocket `COMMIT` share a count of commits in flight; above `--commit-soft-limit` (`ATOMIC_COMMIT_SOFT_LIMIT`, default 32) `COMMIT_OK` carries `pace_ms` (new `commit-pace` capability, the `X-Atomic-Pace-Ms` header over HTTP) and above `--commit-hard-limit` (`ATOMIC_COMMIT_HARD_LIMIT`, default 256, `0` is off) a commit is refused before any work with the new error code `BUSY (12)` (HTTP `503` with `Retry-After`). The WebSocket write rate limit is now `BUSY` too, instead of `UNKNOWN`. Clients that do not advertise the capability see no change on the wire. See `docs/src/websockets.md`.
- Class constraints: a property's entry in `constraints` can describe nested JSON values with `type` (including `["string", "null"]`), `const`, `properties`, `required`, `additionalProperties`, `items` and `anyOf`, up to 16 levels deep. Every keyword works at every level and errors name the failing value by JSON pointer (`... breaks maximum on class patch at /pad/tune: ...`). JSON Schema import keeps nested schemas, nullable types and `anyOf` below a property as `json` plus constraints instead of refusing them, and export writes them back (`docs/src/schema/classes.md`, `json-schema.md`). Older nodes reject commits that put the new keywords in a class, and skip every constraint of such a class (flat ones included) when it reaches them by sync.
- Class constraints: `class_constraints::violations` (Rust) and `constraintViolations` (`@tomic/lib`) list every value of a resource that breaks its classes' constraints, so apps can check data that arrived by sync, which stays unchecked. `devtools.inspect` shows them.
- Loro documents: strings that start with `[`, `{`, `atomic:`, `did:ad:` or `http(s)://` are tagged as `string` in the `datatypes` map so they are no longer read back as nested resources or URLs, and JSON `null` is kept inside nested maps and lists.
- `RedbStore::flush` no longer returns before a concurrent flush's durable commit finishes, and keeps retrying after an early error #2378
- A `SYNC_PUSH` imports an unstamped child (`parent` set, no `drive`) in the same frame as its parent regardless of entry order. The child is still skipped, with no snapshot left behind, when that parent is missing, rejected, or belongs to another drive. [#2063](https://github.com/ontola/atomic-server/issues/2063)

## [v0.41.0-beta.8] - 2026-10-10

- Discovery (#2198): a drive's pkarr record also lists the public https origins of the servers hosting it (`_atomic_http`), published at boot and every hour, so the app can find a drive's server from the secret alone. New anonymous `GET /genesis?subject=<did>` returns only a drive's genesis certificate, which the app verifies against the drive DID before connecting. Drives minted before genesis certificates existed answer 404 and are not found this way.
- Schemas (#2151): properties get content-addressed subjects, `atomic:prop:{blake3}` of their ontology, shortname and datatype (`docs/src/schema/property-identity.md`). The server verifies the hash on genesis, accepts the same property from two devices, and refuses changes to its `parent`, `shortname` or `datatype`. Existing properties keep their subjects and stay editable.
- Class constraints (#2151): a Class's `constraints` map holds JSON Schema keywords per property (`enum`, `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `minLength`, `maxLength`, `minItems`, `maxItems`, `pattern`, `class`), enforced on commit; peer commits and sync skip it. An empty `allowsOnly` on a Property now restricts nothing.
- Lenses (#2151): `atomic:lens:` resources map one property onto another (`rename`, `wrap`, `head`, `map`, `convert`); the derived values appear in reads and indexes without changing signed data (`docs/src/schema/lenses.md`).
- `atomic-cli schema push | lock | check`: turn a JSON Schema or ontology file into an ontology and a lockfile that pins its property IDs (#2151). `atomic_lib::schema::json_schema` imports JSON Schema and `ensure_ontology` creates the result.
- Forms: field options use JSON Schema keyword names (`minItems`, `maxItems`, `minimum`, `maximum`; the old names are still read) and may only tighten the column's class constraints; `describe_form` returns the form's JSON Schema (#2151).

- `--served-domain-suffix` / `ATOMIC_SERVED_DOMAIN_SUFFIX` takes a comma-separated list (`atomicserver.eu,atomic.place`), so a node can answer under two domains while it moves from one to the other.

- MCP endpoint: `POST /mcp` (Streamable HTTP) is the one implementation of the
  MCP tools, for clients that cannot run a local process, such as claude.ai, and
  for the local `@tomic/mcp`, which now only bridges to it. It is an OAuth 2.1
  resource server (RFC 9728 metadata at `/.well-known/oauth-protected-resource`)
  with the node as authorization server (`/oauth/register`, `/oauth/authorize`,
  `/oauth/token`, PKCE S256, dynamic client registration, `resource` checked).
  The person approves in the app (`/app/authorize-mcp`): which drives, and read
  only or read and edit. Reading is as an issued agent under the normal rights
  checks. If editing was allowed, `edit_resource`, `create_resource` (documents
  take Markdown as `_documentText`) and `delete_resource` exist, and the node
  signs those commits as that issued agent, never as the person. Revoking is
  removing it under Connected apps. `list_drives`, `get_resource`, `search`,
  `query`, `get_user_classes` and `get_schema` are the read tools.
  `--app-url` / `ATOMIC_APP_URL` says where the approval page lives when the app
  is not served by this node.
- The approval page only works with a node the person is already using: a link
  naming another server is refused, and the redirect back to the client must be
  exactly the one registered, so a crafted link cannot grant access to someone
  else's key or run script in the app.

- `atomic-cli connect`: connect the CLI with a key made on this machine,
  approved in the app (`/app/connect-agent`), instead of pasting your agent
  secret. Without a config file, the CLI now points you to it rather than
  asking for the secret.

- Forms (beta): guests can fill in a form without an account, and each answer
  becomes a row in a Table. New default ontology `forms`
  (`lib/defaults/forms.json`: `Form`, `FormPage`, `FormField`, `FormHeading`,
  `FormParagraph`, `FormInfoBox`, `FormCondition`, `FormInviteCode` and their
  properties). New public endpoints: `GET /form/{id}` (the form page),
  `GET /form/{id}/definition`, `GET /form/{id}/challenge` (a self-hosted
  proof-of-work captcha, ALTCHA), `GET /form/{id}/image` and
  `POST /form/{id}/submit`. `{id}` is a short publish slug or the form's
  identifier. Only published forms inside their open/close window answer
  (others get `410`); invite-only forms need a single-use code. Submissions
  are validated against the form's questions and branching conditions
  (answers to hidden questions are dropped), rate-limited per client address,
  and written by the server's agent; a form can only write into, and show
  visitors resources from, its own drive. A class extender adds
  `form-submission-summary` to a Form for readers who may see it.
  `server/build.rs` embeds the `browser/form-app` bundle.
  [#875](https://github.com/ontola/atomic-server/issues/875)
- Collection `/query`: the rights walk no longer full-decodes ancestors (memoize by subject + `get_resource_shallow`). Denied members still do not consume `page_size`, so a readable row after a private streak is returned.
- Commits whose Loro update depends on ops the server does not have are now
  refused ("parked as pending") instead of being accepted without effect; the
  browser resends a self-contained update.
- `/download/files/{hash}` and blob URLs serve the File's stored mimetype.

- A plain `GET /ws` that is not a WebSocket upgrade (a crawler, a pasted URL) now answers 400 instead of 500, so it no longer shows up as an incident in error reporting.
- A commit is also sent to WebSocket subscribers of the resource's parent. A
  resource shared out of a drive the recipient can't read (a chatroom) can only
  be subscribed to on its own, and a new child is a new subject, so its new
  messages reached neither that subscription nor a drive subscription the
  recipient could hold. Read rights are checked per subscriber against the
  resource when it is sent, and a connection already reached through the
  resource or its drive doesn't get it twice.
- End-to-end encrypted conversations. `atomic_lib::conversation` derives an
  agent's X25519 `encryptionKey`, keeps a conversation's keys in a keyring
  wrapped to each member, and seals and opens messages; the WASM build exports
  it. New default ontology `conversations` (`lib/defaults/conversations.json`)
  with the `Conversation` and `SealedMessage` classes. New endpoint
  `/conversations` lists the conversations on the server the requesting agent
  is a member of. See `planning/encrypted-conversations.md`.

- New default ontology `notifications` (`lib/defaults/notifications.json`):
  the `Inbox` and `Notification` classes, and an `inbox` property the private
  drive points to its Inbox with.

- Removed range-based set reconciliation (RBSR, `lib/src/sync/rbsr.rs`). The
  server rebuilt a drive's whole inventory for every `RBSR_FP` round trip, so
  the descent cost more than the one full version-vector `SYNC` it replaced.
  `RBSR_FP` is now answered with `{"drive","unsupported":true}` and no
  fingerprints, which makes an older browser fall back to the full `SYNC`
  immediately. `RBSR_ITEMS` stays as the drive inventory, and a `SYNC` with
  `subjects` is still honoured. The `rbsr` capability is no longer advertised.

- The server raises its own file-descriptor soft limit to its hard limit at
  startup. It already budgeted HTTP connections against the soft limit and kept
  a reserve, but HTTP is not the only tenant of that pool: the database, Iroh's
  QUIC sockets and every open websocket draw on it too, so on a stock soft limit
  of 1024 the process can run out while the HTTP budget still looks healthy.
  Staging did, for twenty-three minutes, with 2,655 `error accepting connection:
  No file descriptors available`, Iroh unable to bind its hairpin probe, and a
  panic at the tail. A process may raise its own soft limit as far as the hard
  limit without privileges, and the connection budget is computed from whatever
  is in force afterwards, so a refused raise is logged and not fatal.

- Publishing a plugin release that is already recorded on the server (the
  same zip, uploaded by someone else) now grants the new publisher read on
  the `Release` and its package File. Before, their Installation could not
  resolve the release and activation failed with a 401.

- Version 2 request signatures (ontola/atomic-plugins#54). A request sent
  with `x-atomic-signature-version: 2` is checked against
  `atomic-request-v2\n{METHOD}\n{full URL}\n{timestamp ms}\n{sha-256 hex of
  the body}` instead of v1's `"{url} {timestamp}"`, so a captured proof can
  no longer be replayed with a different method or body within its five
  minutes. v2 is opt-in: a request without the header is checked as v1
  exactly as before, and a v2 request that fails is refused, never retried as
  v1. `/app-agent` and `/plugin-view-token` accept v2 (they do not require it
  yet); every other endpoint refuses a v2 signature with a 401 that says to
  sign with v1, as do an unknown version and a v2 header without the
  `x-atomic-*` headers. Cookies and WebSocket `AUTH` stay v1. `atomic_lib`
  exports `request_signature_message_v2`, `RequestBinding` and
  `client::get_authentication_headers_v2`; shared test vectors live in
  `lib/src/authentication_v2_vectors.json`.
- Identifiers are now emitted as `atomic:` (`atomic:{genesis}`,
  `atomic:agent:`, `atomic:commit:`, `atomic:blob:`, `atomic:node:`). The
  previous `did:ad:` spelling is accepted forever and names the same
  resource. New genesis certificates still encode the v1 header byte
  (`0x01`) so `GenesisCert` literals in downstream crates keep compiling;
  `GenesisCert::new_v2` canonicalizes parent/drive strings to `atomic:`.
  Decode accepts a `0x02` header. Existing v1 certificates and the
  personal-drive singleton stay v1. Pairing is
  `atomic:node:{id}?v=1&drives=*`; `/resource?subject=` is the HTTP
  endpoint (`/atomic` and `/did` remain aliases). The store canonicalizes
  subjects and identifier-shaped values on write and on query filters.
  Opening a pre-rename database rewrites leftover `did:ad:` keys in every
  subject-keyed tree (resources, snapshots, DID mapping keys and hint
  values, envelopes, tombstones, the outbox), streaming each tree, and
  rebuilds indexes. A v2 certificate that carries a `did:ad:` string is
  refused on decode; a v1 certificate's parent and drive are compared with
  the resource in one spelling. Sync advertises `canonical-scheme` and
  emits `did:ad:` to peers that do not list it on every frame that names a
  subject, over WebSocket and Iroh alike; a client canonicalizes what an
  old server echoes back. The in-memory store keys resources canonically
  (#1584).

- The causality guard no longer refuses a commit whose writes lost an honest
  race. It asked whether the merge kept what the commit sent, which an unseeded
  client and a client that simply lost to a newer peer both answer no, so a
  client with a perfectly good doc was told to refetch and retry, and could only
  resend the same bytes. It now asks what it means to ask: whether the incoming
  update's version vector carries any peer the stored state also has. A doc
  seeded from the server does, however far behind it has fallen, and losing
  last-writer-wins from there is accepted. A doc built from scratch does not,
  and its vanished writes are still refused, as before. The version comes from
  the blob header via `update_range`, so the check costs a parse and not a
  second document build.

- A causality rejection now names the writes it dropped. The error a client
  gets when its Loro update lost every write to LWW reports each mismatching
  property as `sent <x>, stored <y>`, in place of the full list of values sent
  and the bare list of stored keys. Which write lost, and to what, previously
  lived only in the server's own `[causality-guard] rejecting` log line. The
  `Commit's Loro update produced no state changes` prefix that
  `classify_commit_error` and the client outbox match on is unchanged, and so
  is the condition for accepting or rejecting a commit.

- Fix: a stale authentication proof no longer fails a request that needed no
  authentication. A browser keeps its proof in the `atomic_session` cookie, and
  until `AUTH_MAX_AGE_MS` arrived in 0.41 a proof never expired, so a stale one
  is the ordinary state of any tab left open. Every request such a tab made was
  answered 401, public ones included: on staging one tab polling the public
  `GET /server` endpoint produced 4,215 rejections, all carrying the same
  `signed at` timestamp. An HTTP request, and the headers a socket is opened
  with, now treat a proof that has aged out as no proof at all and continue as
  the public agent, leaving the rights check to decide whether that matters for
  what was asked. A signature that does not verify is still refused outright,
  and so is a stale proof in an `AUTH` frame or a peer handshake, where the
  caller asked to be authenticated and is owed the answer
  (`get_agent_from_auth_values_or_public` beside the existing
  `get_agent_from_auth_values_and_check`).

- Sentry no longer records every server error twice. `sentry_actix` captures a
  handler's 5xx with the request attached, and `tracing_actix_web` separately
  logs "Error encountered while processing the incoming HTTP request" at
  `error!`, which the Sentry tracing layer turned into a second event; the two
  staging floods of September arrived as paired issue groups of 6313 and 6312
  events for the same incidents. The tracing layer now ignores the
  `tracing_actix_web` target and delegates every other target to
  `default_event_filter`, so background work reports as before and the stdout
  log line is unchanged (`server/src/trace.rs`).

- Plugin install path, three fixes after the runtime convergence (#1571):
  - A publish refused for claiming the wrong `world` used to have already
    stored the package bytes and cached the release record. The claim is now
    checked before the first write, so a refusal leaves nothing behind
    (`POST /plugin-release-package`).
  - A JS plugin whose Installation could not be read, or whose `grants` could
    not be, ran with everything its own manifest declared. Only a legacy draft
    with no Installation still reads the manifest; anything else grants nothing
    and logs why. Reading which classes a resource has also went through
    `Value::to_subjects`, which errors on the scalar `isA` encodings, so an
    encoding alone could widen a plugin's grants. `Resource::class_subjects`
    and `Resource::has_class` are the one encoding-tolerant reader, shared
    with `ClassExtender`.
  - An Installation's `release` is declared an `atomicURL` and now holds one.
    The browser's two zip paths dropped the `Release` subject the publish
    response carries and stored the bare `blake3:` id, which meant writing the
    property with datatype validation switched off. `release::resolve` still
    accepts a bare id, for Installations written before this.
- `atomic_lib`: a signed destroy commit now removes the resource (and its
  cascade-deleted children, Loro snapshot, index and search rows) in the same
  redb transaction that stores its envelope and commit row. `Db::apply_commit`
  used to call `remove_resource`, which applied a transaction of its own, so a
  crash between the two left a deleted resource with no signed destroy for
  `SYNC_DIFF.removeCommits` to carry; tombstones are now recorded once that
  single transaction has landed. The destroy branch also returns an error on a
  malformed commit instead of panicking the request.
- Security hygiene, from the September 2026 audit (`planning/security-audit-2026-09.md`
  D, C16, F):
  - CORS: any origin may still read (Atomic is a headless CMS), but
    `Access-Control-Allow-Credentials` is now sent only to origins this
    server answers for — the configured domain, a subdomain of the base
    domain, loopback, and the desktop webview origins (`tauri://localhost`,
    `http://tauri.localhost`) — by the same rule `RequestContext` uses for
    trusting `Host`. Before, every origin was told it could attach the
    session cookie; `SameSite=Lax` was the only thing stopping it
    (`server/src/cors.rs`).
  - Client errors are answered as client errors instead of 500: a request
    body that does not parse is 400 (`AtomicErrorType::ParseError` maps to
    `BadRequest`; malformed commits are parse errors), a signature that does
    not verify, an unknown signer, or authentication headers that do not
    parse are 401 (`Commit::validate_signature` and
    `get_agent_from_auth_values_and_check` type every failure as
    unauthorized, and `get_client_agent` no longer flattens the type into a
    string). These no longer reach Sentry as crashes.
  - `/upload` returns 400 when the multipart body cannot be read (no
    boundary, truncated part) instead of ending its loop quietly and
    answering 200 for the files that made it through.
  - `atomic_lib`: the "importing from a peer" flag and the import source are
    a tokio task-local scope (`sync::ws_apply::import_scope`) instead of
    process-wide statics, so two peer connections importing at once no
    longer clear each other's flag or stamp each other's peer id on their
    writes (audit C16). The live push loop no longer consults a global mute;
    it skips the one peer a change came from, via the `source_id` the scope
    stamps on the `DbEvent`, which now also covers `COMMIT` frames applied
    for a live peer. `CommitIngestOpts::suppress_live_echo` is gone: a peer
    commit is attributed to the connection's import scope instead.
    `sync::peer::is_importing()` is now per task; a listener on another
    task should read the event's `source_id` (the Flutter binding does).
  - `collections::sort_resources` is a total order (missing values last in
    both directions, numbers compared numerically with `NaN` in a fixed
    place, numbers before strings), so a collection sorted through the
    `sort_by` query parameter can no longer panic `sort_by` on Rust 1.81+.
  - `sync::peer`: the live peer map recovers from a poisoned lock instead of
    unwrapping it, so one panic no longer stops live broadcast for the rest
    of the process.
- `atomic_lib`: `DbEvent::Destroyed` for a cascade-deleted child is sent only
  after the removal has been applied. `Db::recursive_remove` announced each
  child while it was still queueing the deletes into a transaction the caller
  had yet to apply, so a listener (`atomic-server`'s `CommitMonitor`, which
  fans removals out to WebSocket subscribers; a peer transport) heard of a
  deletion that could still fail or roll back, and heard of the children
  before their parent. The callers (`remove_resource`, the destroy branch of
  `apply_commit`) now announce every removed subject once the transaction has
  landed; the destroyed subject itself is still announced exactly once, wrapped
  in its signed destroy commit. `remove_resource` now also announces the
  subject it was called for, which it never did. Follow-up to #1544.

- `classify_commit_error` classifies "Commits cannot be edited." (a write whose
  subject is itself a Commit) as the new `IMMUTABLE_COMMIT` (10) error code, on
  the WS `ERROR` frame and the HTTP `/commit` error body's `errorCode` alike.
  It was going out as `UNKNOWN`, leaving clients to match the message text to
  know the refusal is terminal. The Rust outbox drops such entries as terminal.
- Query index: a drive-scoped, sorted, class-filtered collection could list
  and count fewer rows than the store held, with nothing to show for it
  (`planning/silent-failures.md`). Rows whose `isA` read back as a plain
  `String` were in the index and then hidden, because the built-in
  collection class extender could not parse the value and
  `Db::resolve_query_member` dropped any row an extender check errored on;
  an extender that cannot decide is now skipped with a warning and the row
  is listed. Rows whose `isA` was a `String` holding the JSON array were
  never indexed under their class and never matched it; the index keys and
  the matcher now read the array's elements from one helper
  (`Value::to_reference_index_strings`, `Value::contains_value`). New
  `Db::check_query_index(&Query)` compares a query's member index with a
  scan of the store and reports the missing and stale subjects; the first
  build of a filter cross-checks the equality constraints the planner did
  not scan (bounded by its 512-entry scan cap), warns with the filter and
  the subjects, and files them. DID resources stamped into another drive no
  longer enter a drive's watched query on commit or build: the `Db` resolves
  each watched filter's `drive` subject to its drive root and compares
  stamps (security audit C17; the filter's identity is unchanged).
- Startup store-size diagnostics and automatic redb compaction. Opening the
  store now logs the file's size and open duration (a warning above 1 GiB,
  naming `atomic-server compact`) and, from redb's `DatabaseStats`, how much
  of the file is live, fragmented and reclaimable (bytes on disk minus pages
  in use; redb's sparse growth headroom does not count). When the file is at
  least 256 MiB on disk and at least 30% of that is dead, `Db::init_redb_file`
  compacts it before the server listens and logs the before/after sizes and
  duration; the outcome is kept in the store and readable through
  `Db::last_compaction`. A compaction failure is a warning, never a refused
  start. New options `--auto-compact` (`ATOMIC_AUTO_COMPACT`, default
  `true`), `--auto-compact-min-mb` (`ATOMIC_AUTO_COMPACT_MIN_MB`, `256`) and
  `--auto-compact-min-reclaimable-percent`
  (`ATOMIC_AUTO_COMPACT_MIN_RECLAIMABLE_PERCENT`, `30`); `atomic_lib` callers
  pass a `db::compaction::CompactionPolicy` to
  `Db::init_redb_file_with_policy`. Not applied to the OPFS (browser) or sled
  backends. See `planning/disk-storage-and-persistence-optimization.md`.

- CI: the `:develop` docker image is published by its own job instead of a
  step tacked onto the end of the CI job. As a step it inherited whatever the
  CI step had already spent (a wedged Dagger engine on the runner burned the
  ten minute connect timeout and the publish was skipped without trying), and
  it could not be re-run on its own, so recovering a missed image meant
  re-running a pipeline that takes hours. `develop` went 2026-09-15 to
  2026-09-18 without an image that way. The gate is unchanged: `needs: ci`,
  so a red pipeline still publishes nothing. A new manual
  "Publish :develop image" workflow covers the case where the pipeline cannot
  go green for reasons unrelated to whether the binary builds; it refuses
  `latest` and `v*` tags, which release.yml owns.

- Error-handling hygiene on the commit and read paths. The legacy
  `set`/`push`/`remove` rejection in `sync::engine::ingest_commit` now checks
  the parsed commit's properties instead of substring-matching the raw body,
  so a commit whose subject is one of those Property resources (or whose
  values quote their URLs) is no longer refused. `Db::get_resource` warns
  (with the subject and error) when a stored Loro snapshot cannot be read or
  applied instead of silently serving the stale propvals. The sled
  `Db::init` wraps a migration failure in its error message (`.map_err`, not
  `.map`). `AppState::init` drops its own core-models bootstrap branch: its
  "store did not exist" check ran after the store directory had been
  created, and `Db::init_redb_file` already seeds a fresh store on open.

- `atomic_lib`: host-to-Drive mappings are reconcilable, so a control plane can
  install hosted vanity subdomains without an agent that can sign on the
  Drive's behalf. `Db::sync_drive_mappings` adds, repoints and removes a
  desired set idempotently and scopes removal to the hosts it installed
  itself (so `/bind-drive` bindings and the `localhost` entries from setup
  survive); `Db::list_drive_mappings` and `Db::managed_alias_hosts` read the
  table, which had no read path beyond a single-host lookup. Mapping keys are
  now normalized, so a mixed-case `Host` header resolves the Drive it was
  bound to instead of falling through to the store root.
- A host bound to a Drive now serves that Drive or answers 404. It used to
  fall through to the store root when the bound Drive was missing — not synced
  yet, or moved to another node — which on a multi-tenant server answers one
  tenant's hostname with another namespace's content.
- New `--served-domain-suffix` / `ATOMIC_SERVED_DOMAIN_SUFFIX`: answer for
  `*.<suffix>` so the request origin follows the hostname the visitor used,
  without `--base-domain`'s other effect of also becoming the store's base
  domain (which changes how subjects are normalized and migrated, and is not
  something to switch on for a server that already holds data).

- The `/version` and `/all-versions` endpoints are removed. Resource history
  is read from the Loro oplog on the client now (`resource.getLoroHistory()`,
  with signers from `/history-attribution`), which is what the History route
  has used for a while; these endpoints were the older server-side path to the
  same data, reachable only from a single "All versions" link. `atomic_lib`
  loses `history::encode_version_id` and `history::decode_version_id` with
  them -- they existed to carry an opaque `VersionID` through an HTTP query
  parameter. `history::versions`, `history::at_version`,
  `Resource::get_history` and `Resource::view_at` are unaffected.
- The outbox drains over a live Iroh link too (`sync::peer::LivePeerCommitTransport`):
  a device with no hub in reach delivers its queued writes to a paired peer as
  signed `COMMIT` frames, which the peer validates and applies like a hub
  would, and a freshly registered live link drains on connect. The Flutter
  binding falls back to it when no WebSocket session is open. This is the
  sending half of serverless sync (`planning/serverless-p2p.md` P4).
- `atomic_lib` has a durable outbox (`sync::outbox`, `Tree::Outbox`): local
  commits mark their subject dirty per signing agent, a drain exports the
  Loro delta since the version the hub holds, signs one commit per subject
  in parent-before-child order and sends it as a `COMMIT` frame over any
  `CommitTransport` (the WebSocket client implements it). Refusals back off
  exponentially, park the entry after repeated authorization failures, and
  drop it only when the hub says it can never apply. The Flutter binding
  records every local save in it and drains on save and on session open, so
  an edit made offline on Android now survives an app kill and reaches the
  hub on the next connection (`planning/unified-sync.md`, Outbox
  modernization item 6).
- Desktop: the app window now runs under a Content Security Policy
  (`desktop/tauri.conf.json`; security audit B7). Scripts only from the
  bundle plus WebAssembly, connections to the embedded and remote servers
  over HTTP and WebSocket, Google Fonts, no plugins or objects. Tauri hashes
  the bundle's inline scripts itself, so `dangerousDisableAssetCspModification`
  is off. A script injected through synced content can no longer reach the
  IPC surface.
- CI: a `v*` tag now publishes `@tomic/*` to npm through Trusted Publishing
  (`release.yml` `npm` job). Tags only published crates.io and GitHub assets
  before, which is why npm `latest` stayed on 0.40.0 and `beta` on
  0.41.0-beta.0 through v0.41.0-beta.7. Pre-releases get the `beta` (or
  `rc`, …) dist-tag, not `latest`; `@tomic/plugin` and `@tomic/edit-mode`
  are marked public for their first publication.
- Signed history now replicates. `SYNC_PUSH` carries the retained envelopes
  of the subjects it pushes (flag `0x02 ENVELOPES`, a trailer old decoders
  never read) over WebSocket, Iroh and browser peer links, and Cloud Vault
  packs carry them per entry. Receivers verify each envelope's signature and
  subject before keeping it, honouring their own `--envelope-retention`. A
  restored or newly invited device therefore shows who signed each change
  instead of "Unattributed" (`planning/auditability-loro-history.md`).
- Security: `POST /commit` charged the per-agent write budget to the signer
  the body *named* before verifying the signature, so anyone who knew an
  agent's public DID could flood the endpoint with forged commits naming that
  agent and lock them out of writing with `429`s. The signature is now
  verified first and the budget is charged to the signer it proves; a body
  that proves no signer spends the peer address's anonymous budget, like any
  other unsigned write. GHSA-f9rw-g3gr-3jw5, reported by
  [hackchang](https://github.com/hackchang).
- Rate-limit the write endpoints. `POST /commit` (HTTP and the WebSocket
  `COMMIT` frame), `/upload`, `PUT /blob`, `/iroh-sync`, `/forget-peer` and
  resource posts spend a per-agent token (`--write-rate-limit`, default 6000
  per minute, `ATOMIC_WRITE_RATE_LIMIT`); requests without a signed agent
  share a per-peer-address budget (`--anonymous-write-rate-limit`, default
  60 per minute). Over budget answers `429 Too Many Requests` with a
  `Retry-After`; `0` disables either limit.
- Fix: writes made through a directly opened file store (the Flutter/Android
  binding) were never made durable. Every redb commit skips the fsync and
  relies on a periodic flush that only the server, desktop and WASM hosts
  ran, so on Android an app kill rolled back every edit since the last drive
  switch. `Db::init_redb_file` now owns the 100ms durable-flush tick for every
  binding, and an idle tick no longer writes anything.
- Fix remaining `clippy` warnings in `wasm/src/lib.rs` blocking `develop`'s pre-commit hook ([#1508](https://github.com/ontola/atomic-server/issues/1508)).

## [v0.41.0-beta.7] - 2026-09-12

- Store hosted files in S3 without silently falling back to node-local storage.
- Fix stale collection queries bringing deleted sidebar resources back.
- Improve browser database durability and resource save-state handling.
- Isolate E2E shard state and simplify local test tooling; full develop CI passes on the release base.

- Add drive-scoped authenticated browser peer sessions; subscription-independent signaling and optional temporary TURN credentials are provided by the managed signaling service ([#1396](https://github.com/ontola/atomic-server/issues/1396)).

## [v0.41.0-beta.6] - 2026-09-09

- Desktop restore discovers reachable workspace sources and supports an explicit server address when automatic discovery does not find one.

- **Security audit fixes** (`planning/security-audit-2026-09.md`, #1384).
  `POST /iroh-sync` requires a signed agent with write on the drive and only
  answers POST; `SYNC_PUSH` entries are checked against the admitted drive;
  `https://host/agents/{key}` subjects bind the path key to the signing key
  and are never fetched from other hosts; a genesis can no longer append to
  a parent through its own `write` array, squat another agent's
  `did:ad:agent:` resource, or reserve top-level server paths; the request
  origin used for token binding honours `Host`/`X-Forwarded-*` only for the
  configured domain, its tenants and loopback; Iroh `AUTH` proofs name the
  responder node (`drive#nodeId`, unbound proofs accepted only from paired
  peers); `/forget-peer` needs write on a drive the peer was paired for;
  path-only auth signatures are refused; plugin zips and bookmark bodies go
  through the SSRF guard with size caps; blob responses are hash-checked;
  ephemeral relays require a subscriber; ACME errors instead of panicking
  and certificates are renewed daily on disk (restart to serve); the
  desktop and Android builds bind `127.0.0.1`; `config.toml` is written
  0600; wasmtime 47. API change: `/plugin-list` and the plugin UI files are
  read as the calling agent, so clients must sign that request (the
  data-browser does) or carry the session cookie.
- Fix: live collaboration stopped for the author of a document after a peer
  edited it. The server stamps `lastCommit` under its own Loro peer after
  applying a commit; the fan-out only forwarded the author's own bytes and
  never echoed to the author, so an edit built on the stored snapshot could
  not apply there. The `UPDATE` now carries everything the apply added and
  reaches the author too (`CommitResponse::fanout_delta`).
- Commits are signed envelopes, not a queryable event log. Ordinary content
  commits are not stored as resources after apply (genesis and
  rights/parent/destroy stay). Loro binaries are not KV-index keys. The
  `/commits` collection is not created. UI reads author/dates from the
  resource, not by fetching `did:ad:commit:` rows. A creation commit is
  retained whether or not the client flagged `isGenesis`. Clients no longer chain
  `previousCommit`; apply no longer has a previous-commit validation gate.
  History no longer offers a "Show Commit" link at a discarded envelope.
- **Signed envelopes live on the resource (`Tree::Envelopes`).** Every
  signed commit's JSON-AD is kept per resource, keyed by createdAt and
  signature, in the same transaction as the state it signs. Not a
  resource, not indexed. `--envelope-retention` / `ATOMIC_ENVELOPE_RETENTION`
  is `latest` (the envelope that produced the current state; default) or
  `all` (every envelope: a signed audit log). `GET /history-attribution?subject=`
  (read-gated) answers who signed which Loro change, verified with the
  apply code, plus whether every change is covered. Rust builder commits
  and `create_did` now tag their Loro change like the browser does, so
  History maps versions to signers. The destroy envelope on the tombstone
  (added for `SYNC_DIFF.removeCommits`) is now the subject's latest row
  in this tree. Envelopes do not yet travel in bulk sync or the vault.

- **Missing-drive bootstrap is no longer a free pass (OQ5).** A
  `SYNC_PUSH` or live write for a drive this node has never stored goes
  through `admit_unknown_drive`: `Public` never creates one (even on
  `OpenPolicy`); Owner mode enrolls only the owner; an authenticated
  first-sync on an open node still works. AUTH-before-`SYNC_PUSH` already
  closed the unauthenticated wire; this closes the library path.
- **`SUB` / `UNSUB` are engine-owned.** Parse and `check_read` live in
  `handle_frame_full`; the WebSocket handler registers the connection
  with the commit monitor only when the engine admits the subscription.
  The `0x20` / `0x21` wire is unchanged (anonymous `SUB` on a public
  share link still works).
- **One subscription actor.** `LoroSyncBroadcaster` is gone; Loro
  ephemera and drive presence fan out from `CommitMonitor` (one mailbox,
  one `UnsubscribeAll` on socket close). Wire and behaviour unchanged.
- **Bulk `SYNC_DIFF.remove` can carry a signed destroy.** When the sender
  still holds the destroy commit on the tombstone, `removeCommits` maps
  that subject to the JSON-AD envelope and the receiver applies it as a
  peer `COMMIT`. A bad signature does not fall back to the unsigned
  tombstone path. Senders without the envelope still send a subject-only
  `remove[]` entry (admission-gated). The envelope is only handed to a
  session that may read the drive; a signed destroy that is already
  stored here, or that predates the current resource's genesis, is
  refused as a replay. The browser applies the envelope as a local-cache
  write and removes the resource either way. Requiring an envelope on
  every delete still waits on `Tree::Envelopes`.
- **`AtomicTransport` / `SyncSession` first slice.** The engine loop is
  callable over any byte-pipe (`lib/src/sync/transport.rs`,
  `SyncSession::serve`). Iroh and WebSocket still have their own
  lifecycles; the outbox port and FRB `open_sync_session` are not this
  change.

## [v0.41.0-beta.5] - 2026-09-04

- **Local full-text search** in `atomic_lib` (`lib/src/search/`): a KV inverted
  index on the existing redb / sled / BTreeMap (OPFS) store. Indexes title,
  description, and Loro document body on every commit; queries AND tokens,
  rank with BM25, and match 1-edit prefix-fuzzy (`avacado` finds `avocado`).
  Exact `property:"value"` filters reuse the PropValSub index (empty `q` +
  `isA` is the file picker); there is no query language and no key escaping.
  `Db` / `AtomicNode` / WASM `ClientDb.search` expose it. Hosted `/search`
  is the same engine — Tantivy is removed.
  The browser uses this index (MiniSearch is gone) and merges with `/search`
  when online. Scale benches:
  `cargo bench -p atomic_lib --bench search_bench --features db-redb`.
  See `planning/local-search.md`.
- **Live collaboration is one binary frame on both transports.** Edits in
  progress, cursors and drive presence cross the WebSocket as
  `EPHEMERAL (0x40)`, the frame the Iroh link already used, in both
  directions; the text frames `LORO_SYNC_UPDATE`, `LORO_EPHEMERAL_UPDATE`
  and `PRESENCE_UPDATE` (base64 in JSON) are removed, the four subscribe /
  unsubscribe text frames stay. The server ignores the agent a client puts
  in the frame and stamps the connection's authenticated identity on every
  copy it fans out. Between nodes the payload is now the raw bytes rather
  than their base64 text, so cursors from a pre-2026-09-04 peer do not
  decode on this build (and vice versa); nothing persistent is affected.
  `WsClient::send_loro_sync_update` / `send_loro_ephemeral_update` /
  `send_presence_update` send the binary frame. Capability `ephemeral`.

- **Drive sync is one binary frame on both transports.** The browser's
  hash-first probe and its reduced reconcile now arrive as `SYNC (0x30)`
  with `"probe": true` or `"subjects": [...]` in the JSON tail
  (`encode_sync_probe`, `encode_sync_filtered`), handled by the shared sync
  engine; a stale probe is answered with the new `SYNC_RESEND (0x38)`.
  The text `SYNC_VV` request, its text `SYNC_RESEND <drive>` answer and the
  server handler's private copy of the reconcile are removed. Capability
  `sync-probe`. `WsClient` reports `WsMessage::SyncResend`.

- **One WebSocket subscription frame.** `SUB <subject>` registers a
  drive-wide subscription when the subject is a drive and a per-resource one
  otherwise; the per-resource text frame `SUBSCRIBE <subject>` (which also
  registered a spurious drive fan-out entry that delivered URL subjects'
  commits twice) and the filter subscription `SUBSCRIBE_QUERY` (sent by
  nothing outside the Rust integration tests) are removed, along with the
  commit monitor's third subscription map, the `MembershipNotification`
  fan-out and `WsClient::subscribe_query`. `WsClient::subscribe_resource`
  sends `SUB`. The lib's watched-query index (`QueryFilter::watch`,
  `DbEvent::QueryMembershipChanged`) is unchanged; the Flutter event stream
  still consumes it.

- **`atomic_lib::runtime::AtomicNode` is cut down to what binds to it.** The
  WASM `ClientDb` is the only adapter on the node and uses `from_db`, `db`,
  `query` and `apply_commit`; those, plus the agent accessors and
  `IngestPolicy::{Hub, Peer, LocalCache}`, are what remains. `open` /
  `NodeConfig` / `NodeStorage`, `get`, `mutate` / `ResourceEdit`, `subscribe`
  and `sync_with_peer` are removed (each was one line over `Db`, with no
  consumer three days after landing). The seam stays and grows again from
  what the next binding actually calls (`planning/atomic-lib-runtime.md`).

- **Sync stack cleanup.** No wire changes. `WsMessage` lost its `Commit` and
  `Resource` variants and the client no longer parses the pre-v2 `COMMIT `,
  `RESOURCE `, `AUTHENTICATED` and `ERROR ` text frames (nothing has sent
  them since the binary protocol); `IngestPolicy::Replica` went with them.
  `CommitIngestOpts::hub` / `::peer` are the two validation presets that were
  copied in three places; `ws_apply::apply_destroy_checked` (a byte-identical
  twin of `apply_destroy`) is merged into it; the server's three copies of
  "encode an `UPDATE`/`DESTROY` for a change" are one `encode_change_frame`.
  Iroh: the dead `sync_drive_with_peer` wrapper and the private `_forced`
  indirection are gone, the live-peer registry is a `LazyLock<Mutex<HashMap>>`
  holding the pinned QUIC connection alongside the stream (a peer registered
  before the registry was initialised used to be dropped silently), and the
  sync-event debounce map is pruned instead of growing for the life of the
  process. Test-only helpers `engine::drive_items` / `drive_sync_hash` and
  `OwnerPolicy::{owner_agent, hosted_drive_subjects}` are removed.

- **Sync protocol follow-ups** (see `docs/src/websockets.md`, "Changed in
  2026-09"):
  - Challenge-bound `AUTH` over WebSocket: the server's first frame is
    `CHALLENGE (0x42)` with a per-connection nonce; a client signs
    `requestedSubject = "{origin}#{nonce}"` and the proof is good on that
    socket only, so a captured frame can no longer be replayed elsewhere
    inside the five-minute window. Nonce-less proofs are still accepted
    (`engine::AuthChallenge::Issued`); `AuthChallenge::Required` is the
    strict mode, not yet wired to an option. Capability `auth-nonce`.
  - The WebSocket handler reads a client `HELLO` (capability `client-hello`)
    and answers `COMMIT` with a slim `COMMIT_OK` of `[request_id] [commit_id]`
    for a client that listed `commit-ok-slim` (the browser and the Rust
    `WsClient` both do). `protocol::decode_commit_ok` reads both forms.
  - Subscriptions follow the connection's identity: when an `AUTH` changes
    it, the commit monitor re-runs `check_read` for every subject, drive and
    filter subscription the connection holds and drops the unreadable ones
    (`RebindAgent`, capability `rebind-on-auth`). Until now a `SUB` accepted
    as the owner kept delivering after the socket re-authenticated as a
    stranger.
  - `WsMessage::Error` is a struct (`request_id`, `code`, `message`);
    `WsClient::post_commit` settles only on its own `request_id` and returns
    the commit id, so several commits can be in flight on one connection.
    Unknown text frames surface as `WsMessage::Unrecognized` instead of an
    error. `WsClient` sends a `HELLO` on connect and answers the server's
    challenge automatically (`WsClient::auth_subject`).
  - New error code `INVALID_SIGNATURE (9)` for a `COMMIT` whose signature
    does not verify; it went out as `UNKNOWN` before.
  - Iroh: `LIVE_CONNECTIONS` is keyed by peer and pruned when the peer is
    removed. It was an append-only list that pinned every QUIC connection
    ever dialed for the life of the process.
  - `ws_apply::apply_commit_json` (the replica applier that skips rights
    checks, audit finding F6) is gone: its only route was the pre-v2 `COMMIT`
    text frame, which no server sends. The server's rights-checked
    `handlers::commit::apply_commit_json` is the only function of that name.
  - New integration tests: `ws_errors` (ERROR format, `request_id` echo and
    codes), the nonce, the identity re-bind, and the slim ack.

- **Sync protocol hardening** (WebSocket and Iroh; wire reference rewritten in
  `docs/src/websockets.md`, see its "Changed in 2026-09" section):
  - `AUTH` proofs expire: a signed authentication older than five minutes
    (`atomic_lib::authentication::AUTH_MAX_AGE_MS`) is refused, on WebSocket,
    Iroh and the HTTP auth headers alike. Until now only future-dated
    timestamps were rejected, so a captured proof never expired.
  - Over WebSocket, `AUTH.requestedSubject` must name the server: either the
    origin the socket was opened on or the configured server URL
    (`AuthBinding::Origins`, the same tolerance the HTTP auth headers have); a
    proof signed for another server, or for the agent's own subject, no
    longer opens a session. A refused `AUTH` answers
    with the new error code `AUTH_FAILED (8)`. The Rust `WsClient` now signs
    the server origin (it signed the agent subject before). The Iroh
    initiator only accepts an auth-back signed for its own node id.
  - The hash-first `SYNC_VV` probe and the `RBSR_FP` / `RBSR_ITEMS` frames
    are gated by `check_read` per subject, like the full `SYNC_VV` exchange.
    Previously any socket could enumerate every subject and version vector of
    any drive it could name.
  - On the Iroh live link, destroys travel as the signed destroy `COMMIT`
    (`DbEvent::Destroyed` now carries `commit_json`); a naked `DESTROY` frame
    from a peer is ignored instead of applied on the connection's drive-level
    write verdict.
  - Capability advertisement: `AUTH_OK` carries a JSON array of capability
    names (`atomic_lib::sync::protocol::CAPABILITIES`), `HELLO` carries the
    same list after the device name. Both are optional trailing bytes.
  - `UNSUB (0x21)` now actually cancels a drive subscription (it previously
    edited a set nothing read). `KEEPALIVE (0x41)` is echoed over WebSocket so
    browsers can detect a dead socket.
  - Shared golden wire vectors (`lib/src/sync/protocol_vectors.json`, mirrored
    at `browser/lib/src/protocol_vectors.json`) pin the Rust and TypeScript
    codecs byte-for-byte.
  - Integration tests bind the test server to `127.0.0.1` and fall back to an
    OS-assigned port when `portpicker` finds none (hosts without IPv6).
- Tauri Android: ship `arm64-v8a` only. The sideloadable universal APK was ~369 MB because it bundled four copies of `libatomic_server_tauri.so` (armeabi-v7a / x86 / x86_64 as well). Phones and tablets we install on are arm64; override with `cargo tauri android build --target …` for an Intel emulator.
- CI: tag releases publish `@tomic/*` to npm. They previously only published
  crates.io and GitHub assets, which is why npm `latest` stayed on 0.40.0 and
  `beta` on 0.41.0-beta.0 through v0.41.0-beta.4. Pre-releases use the `beta`
  (or `rc`, …) dist-tag, not `latest`.

- Docs / planning: Atomic as an MCP server — local stdio signs writes as the
  user's Agent; remote Streamable HTTP is read-only until issued-agent
  writes. OAuth Bearer never hits `/commit`. See
  [`planning/mcp-endpoint.md`](planning/mcp-endpoint.md).

## [v0.41.0-beta.4] - 2026-09-03

- Fix: with `ATOMIC_HOME_DRIVE` set, `GET /server` answered 500 for plain JSON and JSON-LD (`Accept: application/json`): the `homeDrive` property the endpoint sets was never defined in the default store, so rendering tried to fetch it from atomicdata.dev. JSON-AD (what the data-browser asks for) was unaffected. The property is now part of the defaults.

## [v0.41.0-beta.3] - 2026-09-01

- Git / CI: one integration branch (`develop`) plus stable `v*` tags. Staging
  follows `develop`; production and live docs follow a tagged release. `master`
  is no longer a deploy or docs trigger, and `main` is not introduced as a
  copy of the latest tag.
- Fix: Atomic Canvas no longer returns to the gallery when the screen rotates.
  Android was treating the rotation as a back press.
- Fix: built-in defaults (`lib/defaults/*.json` + base models) now reach
  existing stores. The store records a fingerprint of the embedded defaults;
  every open (server and browser/OPFS) re-seeds add-only when the fingerprint
  changed, so a Property or Class added in a new release no longer 404s against
  a store seeded by an older one. Existing values, including user edits to
  default resources, are never overwritten. `--repopulate-defaults` remains as
  a forced re-run with the same add-only semantics.
- `atomic_lib`: `atomic_lib::runtime::AtomicNode` — a named node surface over
  `Db` (`open`, `get`, `query`, `apply_commit(json, IngestPolicy)`, `mutate`,
  `subscribe`, `sync_with_peer`). Thin delegation, no behaviour change; the
  WASM `ClientDb` is the first adapter on it. `IngestPolicy::{Hub, Peer,
  Replica, LocalCache}` names the four commit-validation profiles.
  `sync::engine::ingest_commit` returns the `CommitResponse` that
  `ingest_commit_json` serializes; `sync::ws_apply::apply_commit_json` now
  returns the `CommitResponse` instead of `()`. See
  `planning/runtime-boundary-decision.md`.

## [v0.41.0-beta.2] - 2026-08-01

**This is the local-first release.** Atomic Data no longer needs a server to exist.

It is also the first release with new features since **v0.40.0 in October 2024** — v0.40.2 and v0.40.3 were security-only patches. That is 1,222 commits and ~334,000 lines. The highlights below cover the whole 0.41 line; per-release detail continues in the v0.41.0-beta.1 and v0.41.0-beta.0 sections of [the changelog](https://github.com/atomicdata-dev/atomic-server/blob/develop/CHANGELOG.md), and everything front-end is in [the browser changelog](https://github.com/atomicdata-dev/atomic-server/blob/develop/browser/CHANGELOG.md).

### Highlights

**Your data works without us.** Create a drive, write to it, and read it back with no server in reach. Every write is a signed CRDT commit against a local database, so the app is fully usable offline and syncs when it can. This is not a cache in front of a server — the browser runs the same Rust storage and query engine through WASM, which is why an offline table computes the same totals as an online one.

**`did:ad` — identifiers that don't belong to a hostname.** Resources are addressed by a decentralized identifier rather than a URL on someone's domain, and resolved peer-to-peer over the Mainline DHT. No DNS, no certificate authority, no hosting company in the trust path. Combined with self-verifying genesis certificates, a resource proves who created it on its own terms. Your agent is now just a private key: no account on any server, nothing to be locked out of.

**Peers, not clients.** A sync protocol (#1178) and Iroh/Mainline peer sync let two devices converge directly. Pair a phone by scanning a QR code, mount a drive, and edits flow between them. A server, when you use one, is now described as just another device you sync with — it is a convenience, not the source of truth.

**Live everything.** Live queries (#1174) mean a collection updates as the data does, rather than when you reload. On top of that sits a full presence layer (#1229): see who else is here as avatars, follow someone through the app, watch "typing…" appear in chats and comments, and see live cursors while co-editing a document. Presence rides a drive-scoped ephemeral relay, so it never touches your stored data.

**A new document editor.** A ground-up rich text editor backed by a Loro CRDT, so two people can edit the same document at once without a lock or a merge conflict — with slash commands, resource mentions, tables, math and a collaborative canvas alongside it. And peer-to-peer **video and audio calls** in the meeting panel, where media never passes through a server at all.

**Tables became apps.** A **Kanban board** (#1198) with drag-and-drop and custom card ordering, plus **calendar** and **timer** views — all the same grid underneath, so cells stay editable and columns sortable whichever way you look at them. Then: **dashboards** that compose numbers, charts and embedded tables over your data; **computed columns** (a live duration, days-since, quantity × price); **totals** computed by the store across every matching row rather than the page on screen; **row actions** and **one-tap create** buttons that turn a table into something you press rather than something you fill in; and **thirteen ready-made templates** — issue tracker, CRM, expenses, grocery list, plant care, workout log and more. None of it ships a custom renderer: a mini-app is configuration, so the built-in assistant can build and reshape one for you.

**Private by default.** The browser's local database is now one encrypted store per agent (XChaCha20-Poly1305 at rest), so switching accounts or signing out genuinely closes the door. Account backup is passkey-first — one prompt, no secret to write down — and a device lock can seal the keypair after inactivity or when the browser closes.

**And it got much faster.** A query and indexing rework cut a 1000-member collection query by ~88% at the Rust level and ~70% over HTTP.

Also in this line: content localization with a `LocalizedText` datatype and locale-routed site templates, a desktop app that mounts your drives as a real **virtual drive** in Finder or your file manager, emoji and cover images on any resource, favorites, stateless invites, and the removal of `SERVER_URL` so a server can answer on several domains at once.

Beta, and honest about it: the storage format changed, so your database migrates on first run — **take a backup first**. See [STATUS.md](https://github.com/atomicdata-dev/atomic-server/blob/develop/server/STATUS.md) for what is expected to stay stable.

### Security

All four fixes documented under [v0.40.3](#v0403---2026-07-06) are present here — they reached this line through the `develop` merge, not through that tag. One deliberate divergence:

- The commit-level `check_server_managed_properties` guard that accompanied the `/download` arbitrary-file-read fix is **not** part of this line. It rejected any commit writing `internalId`, which breaks local-first uploads — here the client legitimately assigns that content hash at genesis. `/download` resolves `internalId` as an opaque content-addressed blob key rather than a filesystem path, so the path-traversal primitive the guard defended against does not exist. The `download.rs` hardening itself is retained.

### Added

- `Dashboard` and `Block` classes in the default store, with `dashboard-blocks` / `dashboard-layout` and `block-kind` / `block-source` / `block-view` / `block-query` / `block-aggregate` / `block-chart-spec`. One `Block` class carrying a kind string, the way `View` does, so a new block kind needs no ontology change. This is the schema behind the browser's new dashboards; the numbers themselves come from the aggregation engine already in `Query`.
- A `view-row-actions` property in the default store: the buttons a view puts on each row, as a JSON array of `{ id, label, kind, property, value }`. `kind` is a closed vocabulary of patches (`setNow` / `setValue` / `toggle` / `increment`) rather than code, so a person can edit one in a dialog and an assistant can write one, and each press stays an ordinary commit.
- A `view-quick-add` property in the default store: the button a view offers for creating a row, as a JSON object `{ label, field?, placeholder?, presets? }`. Each preset is `{ kind, property, value? }` using the same closed patch vocabulary as `view-row-actions`, applied to the row being created — so a button can stamp the current time and create in one press.
- `dashboard-layout` holds `{ subject, w, h }` — sizes only. It previously also carried `x`/`y`, which no renderer read.
- A `block-quick-add` property and a `'create'` block kind, so a Dashboard can carry a create button. It holds the same JSON shape as `view-quick-add`, which is what lets the table and the dashboard describe one button identically.
- Aggregate queries: a `Query` can carry an `aggregation`, and the store answers it by walking its own index instead of returning rows for the caller to add up. Sum, count, average, min and max over every row a query matches — filters included, paging excluded — plus an optional breakdown giving one subtotal per distinct value of a column, with day and month buckets resolved in the caller's timezone. Results arrive on the Collection's new `collection/aggregates` property. Because the browser's local database runs this same code through wasm, a table shows identical totals with no server in reach. Note that `count` counts the rows the asking agent may actually read, which can be lower than `totalMembers` — that one counts raw index hits, before rights are applied.
- Argon2id key derivation in `atomic-lib` as `vault::keys` (`argon2id_derive_key`), exposed to the browser as `argon2idDeriveKey`. This backs the passkey-wrapped ("envelope v2") backup of the agent secret: AES-GCM runs natively in WebCrypto, and Argon2id is the one primitive the Web platform's crypto API is missing. Defaults to ~64 MiB / 3 iterations / 1 lane.
- `EncryptedBackend` wraps any redb `StorageBackend` and encrypts data at rest with XChaCha20-Poly1305 (4 KiB blocks, a fresh random nonce per write, block-index AAD, key-check header), so resources, Loro snapshots, blobs and derived indexes are all ciphertext. Backs the browser's per-agent OPFS databases.
- A `coverImage` property in the default store — an image File shown as a decorative banner at the top of a resource's page — and a `coverImageFocus` float (0-1) holding that banner's vertical focal point, since a wide crop of a photo rarely has its subject in the middle.

### Changed

- Vector search is now opt-in (pass `--enable-vector-index` / `ATOMIC_ENABLE_VECTOR_INDEX`) instead of on by default. Loading embedding models and indexing every write on a plain create/edit had a real, measured performance cost that most deployments don't need.
- BREAKING (build): `vector-search` is no longer a default cargo feature — build with `--features vector-search` for semantic search. It was already opt-in at runtime and already absent from every released binary, but `cargo install atomic-server` still compiled the whole fastembed/lancedb/arrow/ort stack for a feature that stays switched off unless asked for: a very large build, requiring `protoc`, and failing outright on musl where `ort` has no prebuilt ONNX Runtime binary. Default now matches both the runtime default and what actually ships. Passing `--enable-vector-index` to a build without the feature warns instead of silently doing nothing.
- Query/index performance rework (`atomic-lib`): collection queries now read materialized rows instead of decoding a Loro CRDT snapshot per member, permission checks are memoized per request, and the query-members index uses compact query ids with typed, order-preserving sort keys. Verified paired before/after: a 1000-member collection query dropped ~88% at the Rust level (52ms → 6–7ms) and ~70% over HTTP in a single round trip (~104ms → ~30ms). See `planning/index-performance.md`.
- Live-query index updates are routed by `(drive, property)`, and multi-constraint (AND) queries pick their starting index by estimated selectivity — commits and first-time index builds touch far fewer filters/resources.
- Sorted collections now include members that lack the sort property (they sort first). Previously such members were silently dropped from sorted listings.

### Fixed

- A row edited until it no longer satisfies a filter now leaves that filter's results. Filtered queries are answered from a cached member list per watched query, and the whole-resource write path (`add_resource`, used by the browser's local database for every write it makes, and by imports) evicted the previous values' entries **against the new resource** — so it asked whether the new value still matched the filter, and a row edited out of the view answered no, skipping the one deletion that mattered. The row then stayed listed until the index was rebuilt, a reload included. The same mistake also listed a row **twice** when an edit kept it in the view but changed its sort value: the entry was filed under the old key and deleted under the new one, so the stale entry survived alongside the fresh one. It now evicts against the resource being replaced, the way commit application and recursive deletes already did. Commits were never affected, which is why this only ever showed up in the browser.
- [#287](https://github.com/atomicdata-dev/atomic-server/issues/287) Sorting collections by numeric properties (integers, floats, timestamps) now orders numerically instead of lexicographically ("2" no longer sorts after "10").
- `/search?filters=` actually filters again. Tantivy only scopes a JSON-field query to a path when the clause carries the field's own name, so the documented bare `<property-uri>:<value>` syntax silently matched nothing (no parse error) — `filters=isA:File`, used by the file picker, never found anything. Each AND/OR clause is now rewritten with the `propvals.` prefix before parsing, so the documented syntax works without any client change.
- Fixed a deadlock in `Db::apply_commit`: the per-subject lock was held across the after-commit handler loop, so a plugin's `after_commit` issuing its own follow-up commit to the same subject re-entered `apply_commit` and waited forever on a lock only it could release. The lock is now released before handlers run.
- `ATOMIC_REPOPULATE_DEFAULTS` now repopulates the base models (genesis, drive, the Commit class and the other fixed base-model properties/classes) as well as the JSON ontologies. Previously a store seeded before a base model was added could never receive it short of wiping the database.
- `_new:` placeholder resources no longer loop stuck-commit drops. If anything cleared `Resource.new` before a client-only `_new:<random>` subject completed its genesis save, the next local edit reached the outbox's incremental-commit path with an unresolved subject, which the server rejects.
- `atomic-cli` compiles again: the interactive `new` prompt's exhaustive `DataType` match had no arm for `LocalizedText` (added for #1069). Like the existing `LoroDoc` arm it now returns `Ok(None)`, since a per-language map isn't something a CLI prompt can collect as one string.

### Dependencies

- Bumped wasmtime/wasmtime-wasi/wasmtime-wasi-http (45.0.0 → 45.0.3, RUSTSEC-2026-0182 and -0188, the WASM plugin sandbox), quinn-proto (0.11.14 → 0.11.16, RUSTSEC-2026-0185), crossbeam-epoch (0.9.18 → 0.9.20, RUSTSEC-2026-0204) and plist (1.9.0 → 1.10.0, RUSTSEC-2026-0194 and -0195). The remaining cargo-audit findings (hickory-proto, rustls-webpki) trace to the deferred iroh 0.35 transport migration — see `planning/rust-dependency-upgrade-audit.md`.

## [v0.41.0-beta.1] - 2026-07-22

- [#1069](https://github.com/atomicdata-dev/atomic-server/issues/1069) Internationalization / content localization: new `LocalizedText` datatype storing per-language values as a native Loro map, with a fallback-chain resolver (exact locale → primary subtag → configured default language → first available).
- [#1069](https://github.com/atomicdata-dev/atomic-server/issues/1069) Fixed a DID-import bug where any string value equal to a reserved local ID was rewritten, not just values in reference positions — this could silently corrupt content (e.g. the website template ontology's own `shortname`, which equals its own local ID). Values now only resolve local IDs in reference positions; keys are still rewritten.
- Add `GET /drive-usage?subject=<drive>` — per-drive resource and byte usage (from `per_drive_usage`), signed by the requesting agent and gated on read access to the drive. Generic node metadata, available to self-hosted nodes too (not just managed ones).
- Add a `favorites` property to the default store, so clients can keep a per-user favorites list (alongside `drives` / `sharedWithMe`) on the user's private drive.

## [v0.41.0-beta.0] - 2026-06-22

- [#1139](https://github.com/ontola/atomic-server/issues/1139) AtomicServer can now create data without being dependent on a server! AtomicServer is now Local-First, using the new `did:ad` schema. Instead of relying on HTTP, Atomic can resolve resources over DHT Mainline. It combines true decentralization, cryptographic proof of ownership and high performance. User's agents are now also truly decentralized, relying solely on a private key.
- #584 Replace ureq with reqwest (async HTTP calls)
- #481 Drive scoped queries
- #1178 Sync protocol
- #1174 Live queries / real-time queries
- #1164 #1166 New Agents get private drives, shared resources through invites listed there
- #420 Fix OTLP / OpenTelemetry, update docs from Jaeger to SigNoz, add metrics
- Added self-verifying genesis certificates, including server-minted genesis support and dual-acceptance of the new certificates during migration.
- Stamp drives at resource creation and check write rights drive-first. This fixes resources being assigned the wrong drive and prevents drive-scoped commit fan-out from leaking cross-tenant updates.
- Added drive-scoped commit log diffing by accumulating Loro state before computing deltas, so history diffs reflect the actual resource state.
- Preserve cosmetic datatypes through the Loro round-trip and migrate away from stringified JSON datatype metadata in Loro properties.
- Reworked signed local commits so the outbox owns signed-but-not-acknowledged commits and drains them with per-agent scoping, retry backoff, and unrecoverable-commit parking.
- Added and hardened Iroh/Mainline peer sync, including smaller sync frames, faster version-vector decoding, and better websocket drop handling.
- Added vector search and made the vector-search stack optional. The server now uses rustls-backed FastEmbed/ORT features and disables the heavy vector stack for ARM64 musl builds.
- Relaxed redb durability with periodic flushes for better write performance.
- Speed up server development builds by skipping asset pre-compression in debug builds and parallelizing release asset work.
- Fixed WS/HTTP auth for agents whose key uses a different base64 alphabet.
- Fixed the default Commit class/genesis property population.
- [#590](https://github.com/ontola/atomic-server/issues/590) Get rid of the `SERVER_URL` env var, which makes moving & setup easier. All resources are now relative to the hosted domain, and AtomicServer can be available from multiple domains at once.
- [#544](https://github.com/ontola/atomicdata-dev/atomic-server/issues/544) Stateless invites, using JWTs. Server setup now requires you to check the logs for the invite token.
- We changed the binary format in which resources are stored. This means your data will be migrated the first time you run the server. This could take some time depending on the size of your database.
- [#1048](https://github.com/ontola/atomic-server/issues/1048) Fix search index not removing old versions of resources.
- [#1056](https://github.com/ontola/atomic-server/issues/1056) Switched from Earthly to Dagger for CI. Also made improvements to E2E test publishing, cross-target builds, and multi-architecture Docker images.
- Fixed Dagger CI workspace mounting after adding the `tools/cargo-bin` workspace member.
- [#979](https://github.com/ontola/atomic-server/issues/979) Fix nested resource deletion, use transactions
- [#1057](https://github.com/ontola/atomic-server/issues/1057) Fix double slashes in search bar
- [#986](https://github.com/ontola/atomic-server/issues/986) CLI should use Agent in requests - get
- [#1047](https://github.com/ontola/atomic-server/issues/1047) Search endpoint throws error for websocket requests
- [#958](https://github.com/ontola/atomic-server/issues/958) Fix search in CLI / atomic_lib
- [#658](https://github.com/ontola/atomic-server/issues/658) Added JSON datatype.
- [#1024](https://github.com/ontola/atomic-server/issues/1024) Added URI datatype.
- [#998](https://github.com/ontola/atomic-server/issues/998) Added YJS datatype.
- [#851](https://github.com/ontola/atomic-server/issues/851) Deleting file resources now also deletes the file from the filesystem.
  BREAKING: [#1107](https://github.com/ontola/atomic-server/issues/1107) Named nested resources are no longer supported. Value::Resource and SubResource::Resource have been removed. If you need to include multiple resources in a response use an array.
  BREAKING: `store.get_resource_extended()` now returns a `ResourceResponse` instead of a `Resource` due to the removal of named nested resources. Use `.into()` or `.to_single()` to convert to a `Resource`.
- [#415](https://github.com/ontola/atomic-server/issues/415) Mutli-filter queries.
- fix property sort order when importing + add tests #980
- auto-run `initialize` if server URL has changed #273

## [v0.40.3] - 2026-07-06

Security patch release, tagged from `develop` — so it carries the 0.41 development line's code, not v0.40.0's, despite the version number. All four fixes below are included, and all four are also present in the 0.41 line (see UNRELEASED for the one deliberate divergence).

- Guard outbound fetches (`/bookmark`, `/import`) against SSRF: reject loopback, RFC1918/CGNAT, and link-local (incl. cloud metadata) targets on every connection and redirect hop, plus a scheme check. Escape hatch: `ATOMIC_ALLOW_PRIVATE_FETCH=1`. Reported by Ray Sabee / Whitehat Security (@raysabee).
- Close two bugs undermining the single-use guarantee of the bootstrap `/setup` invite: an inverted expiry check that rejected valid invites and let expired ones through, and a TOCTOU race on `usagesLeft` that let concurrent requests both redeem what's meant to be a single-use invite. Reported by luuhung1217.
- Block arbitrary file read via `internalId`: a signed Commit could set this server-managed property directly, and `/download` trusted it verbatim as a filesystem path (traversal / absolute path). `internalId` is now denied in externally-submitted commits, and `/download` independently sanitizes and confines the resolved path to the uploads directory. GHSA-8vc4-8hjq-988p, reported by luuhung1217.
- Prevent stored XSS via uploaded files: `/download` now forces `Content-Disposition: attachment` and `X-Content-Type-Options: nosniff`, so an uploaded HTML/SVG file can no longer render inline in the app's own origin. GHSA-x277-3wcg-g9r2, reported by luuhung1217.

## [v0.40.2] - 2026-07-03

Security patch release on the **v0.40.0 stable line** (tagged from the v0.40.0 commit), superseded three days later by v0.40.3. Note that v0.40.3 is *not* a descendant of this tag — the two were cut from divergent lines, so v0.40.2 contains none of the 0.41 development work that v0.40.3 does.

- Guard outbound fetches (`/bookmark`, `/import`) against SSRF. Reported by Ray Sabee / Whitehat Security (@raysabee). Superseded by v0.40.3, which carries this fix plus three more.

## [v0.40.0] - 2024-10-07

- Speed up Commits by bundling DB transactions #297
- Introduce `Db::apply_transaction` and `Storelike::apply_commit`
- Deprecate `add_atom_to_index` and `remove_atom_from_index` as public methods.

## [v0.39.0] - 2024-08-21

- The download endpoint can now optimize images on the fly. This is controlled via query parameters. #257
- Added export endpoint for exporting resources to other formats. Currently only supports exporting tables to csv. [#925](https://github.com/atomicdata-dev/atomic-server/issues/925)

## [v0.38.0] - 2024-06-08

- Remove `process-management` feature #324 #334
- Add `atomic_lib::client::search` for building queries #778
- Add `atomic-cli search` command #778
- Migrate atomic_cli to use the derive API #890

## [v0.37.0] - 2024-02-01

- Refactor `atomic_lib::Resource` propval methods (e.g. `set_propval` => `set`), make them chainable. #822
- Make `set_propval` and `set_propval_shortname` chainable #785
- Deterministic serialization JSON AD #794
- Use `musl` + `alpine` builds for docker images, way smaller images #620
- Support multi-platform docker builds #731
- Remove deprecated ENV vars #732
- Fix no Agent as drive
- Add `clear` option to error component (resets all front-end state)
- Add `Agent::from_secret` #785
- Don't use default agent when fetching with Db #787
- Fix HTTPS / TLS setup #768

## [v0.36.1] - 2023-12-06

- Fix locally searching for atomicdata.dev resources in external servers #706
- Use Earthly for CI: building, testing, pushing Docker images #576
- Host @tomic NPM docs [on Netlify](https://atomic-lib.netlify.app/) #707
- Deprecate Tauri Desktop build #718
- Merge Docs repository into this one #719

## [v0.36.0] - 2023-11-02

- **Requires `--rebuild-index`**
- Switch to monorepo. Include `atomic-data-browser` in this repo #216
- Add Tables (edit, keyboard support, sorting, more) #638
- The `parent` query param in `/search` has changed to `parents` and accepts an array of Subjects #677
- Improve query performance, less index storage #678

## [v0.34.3] - 2023-06-27

- Remove `tpf` queries from `atomic-cli` #610
- Fix `pageSize` property in Collections not using persistence
- Add Table Ontology #25
- Fix Post endpoints not including search params in returned `@id` field.
- Rebuilding indexes done on separate thread, only once #616 #615
- Don't require building index for populate commands
- Refactor `for_agent` arguments to use the new `ForAgent` enum #623
- Add support for Bearer token authentication, find in `/app/token` #632
- Add a `query` endpoint that allows performing collection queries via an endpoint instead of repurposing the collections collection.
- `resource.destroy` now recursively destroys its children.
- Update JS assets, add History view

## [v0.34.2] - 2023-03-04

- **Requires `--rebuild-index`**
- Improve full-text search, use JSON fields #335
- Rename `setup-env` to `generate-dotenv` and build it from clap #599
- Remove `remove_previous_search` and `asset_url` options
- Parse multiple auth cookies #525
- Fix `--script` flag
- Add `Storelike::post_resource`, which allows plugins to parse HTTP POST requests #592
- Move Server-Timing header to crate `simple-server-timing-header`
- Add `POST` + `body` support for Endpoints #592
- Refactor `Endpoint` handlers, uses a Context now #592
- Re-build store + invite when adjusting server url #607
- Use local atomic-server for properties and classes, improves atomic-server #604

## [v0.34.1] - 2023-02-11

- Improve query performance, refactor indexes. The `.tpf` API is deprecated in favor of the more powerful `.query`. #529
- Replace `acme_lib` with `instant-acme`, drop OpenSSL dependency, add DNS verification for TLS option with `--https-dns` #192
- Improved error handling for HTTPS initialization #530
- Add `--force` to `atomic-server import` #536
- Fix index issue happening when deleting a single property in a sorted collection #545
- Update JS assets & playwright
- Fix initial indexing bug #560
- Fix errors on succesful export / import #565
- Fix envs for store path, change `ATOMIC_STORE_DIR` to `ATOMIC_DATA_DIR` #567
- Refactor static file asset hosting #578
- Meta tags server side #577
- Include JSON-AD in initial response, speed up first render #511
- Remove feature to index external RDF files and search them #579
- Add staging environment #588
- Add systemd instructions to readme #271

## [v0.34.0] - 2022-10-31

- Add parent parameter to search endpoint which scopes a search to only the descendants of the given resource. #226
- Bookmark endpoint now also retrieves `og:image` and `og:description` #510
- Give server agent rights to edit all resources, fix issue with accepting invites in private drives #521
- Add cookie based authentication #512
- `Store::all_resources` returns `Iterator` instead of `Vec` #522 #487
- Change authentication order #525
- Fix cookie subject check #525

## [v0.33.1] - 2022-09-25

- Change how the sidebar resources are created
- Update JS assets

## [v0.33.0] - 2022-09-03

- Use WebSockets for fetching resources and authentication. Faster than HTTP! #485
- Added JSON-AD Importer
- Add HTML Bookmarks features
- Update Atomic-Data-Browser
- Improve CLI errors for Atomic-Server #465
- Fix default config directory, set it again to `~/.config/atomic`. This accidentally was `~` since v0.32.0.
- Fix flaky query test #468
- Don't subscribe to external resources #470
- Improve frequency search indexing #473
- Add HTML importer / bookmarks endpoint #432
- Allow new `Drive` resources without a parent
- Refactor end-to-end tests

## [v0.32.2] - 2022-06-20

- Upgrade to stable tauri #451
- Improve performance of invites #450
- Update JS bundle:
  - Fix Dropdown input bug
  - Fix autogrow textarea bug

## [v0.32.1] - 2022-06-15

- Fix issue when creating invite for chatroom #413
- Add OpenTelemetry suport #416
- Fix `remove` Commit command #417 (thanks @rasendubi!)
- Make tests less flaky by removing the `Store` in `Agent:to_resource` #430
- Update JS bundle

## [v0.32.0] - 2022-05-22

- **Warning**: Various default directories have moved (see #331). Most notably the `data` directory. The location depends on your OS. Run `show-config` to see where it will be stored now. If you have data in `~/.config/atomic/db`, move it to this new directory. Also, the search index will have to be rebuilt. Start with `--rebuild-index`.
- Updated various dependencies, and made `cargo.toml` less restrictive.
- Handle `previousCommit`. This means that Commits should contain a reference to the latest Commit.
- Remove `async-std` calls from `upload.rs`
- Added `reset` and `show-config` commands to `atomic-server`.
- Added `data-dir` flag
- Replaced `awc` with `ureq` #374
- Get rid of `.unwrap` calls in `commit_monitor` #345
- Make process management optional #324 #334
- Auto-update desktop distributions using Tauri #158
- Internal migration logic for inter-version compatibility of the database. Makes upgrading trivial. #102
- Use commits in populate and init
- Fix bug when opening the same invite twice with the same agent
- Update atomic-data-browser, deal with new commits, add chatrooms
- Add `Store::set_handle_commit`. Changes how Commits are internally processed. Now, users of `atomic_lib` can pass a custom handler function. This can be used to listen to events. #380 #253
- Added ChatRoom functionality. #373
- Add `push` option to Commits, which allows for efficient manipulation of ResourceArrays. Remove `Resource::append_subjects` method in favor of `push_propvals` #289.
- Add `append` right, only allows creating children #381.
- Fix logic for updating indexes. Sometimes atoms were ignored. #392 #395

## [v0.31.1] - 2022-03-29

- Host the data-browser assets / JS bundles from `atomic-server`'s binary #185
- Allow reading Commits #307
- Upgrade `actix`, `clap` and `tauri` dependencies #301
- No `Mutex` for `Appstate` in server #303
- Removed system tray from `atomic-server`, since I only want to maintain the Tauri version
- Rename `src-tauri` to `desktop` and make the tauri code part of the cargo workspace
- In Queries, respect a `limit` of `None` and `include_external` #317
- Run end-to-end tests from `atomic-data-browser` in `atomic-server` CI #204
- Use `nextest` for testing #338
- Improve and monitor test coverage #337
- Fix commit indexing #345

## [v0.31.0] - 2022-01-25

- Huge performance increase for queries! Added sortable index, big refactor #114
- Added `store.query()` function with better query options, such as `starts_at` and `limit`. Under the hood, this powers `Collection`s,
- `Resource.save` returns a `CommitResponse`.
- Refactor `Commit.apply_opts`, structure options.
- Remove the potentially confusing `commit.apply` method.
- `store.tpf` now takes a `Value` instead of `String`.
- Improved sorting logic. Still has some problems.

## [v0.30.4] - 2022-01-15

Run with `--rebuild-index` the first time, if you use an existing database.
Note that due to an issue in actix, I'm unable to publish the `atomic-server` crate at this moment.
You can still build from source by cloning the repo.

- Improve performance for applying commits and updating index (from ca. 50ms to <1ms), refactor value index #282
- More tracing / logging insights
- More search results for authorized resources #279
- Fix panic on unwrapping multipart upload
- Improve tauri dev UX

## [v0.30.3] - 2021-12-31

- Fix HTTPS initialization
- Add `--server-url` option
- Improved logs (better fitting level options, less verbose by default)
- rename `base_url` to `server_url`

## [v0.30.2] - 2021-12-30

- Update to actix v4, get Tauri to work again #246

## [v0.30.1] - 2021-12-28

- Replace `log` with `tracing` for structured logging and add tracing to `atomic-lib`, enables better (performance) diagnostics #261
- Add `--log-level` option #261
- Add `--trace-chrome` option #261
- Correct 404 status code
- Server-Timings header #256
- Added various endpoints as resources #259
- Show version, author and description in cli tool
- Fix indented welcome message in generated Drive

## [v0.30.0] - 2021-12-22

- Add file uploading and downloading #72
- Reverted to earlier Actix build, which unfortunately also means you have to wait longer for the Tauri desktop version of Atomic-Server #246
- Stricter authorization checks for Invites #182
- Add expires at check to Invites #182
- Add github CI action for Tauri Builds #221
- Add `append_subjects` method to Resource, helps dealing with arrays
- Running `--initialize` is non-destructive - rights to the Drive are only added, not removed.
- Stricter collection authorization #247
- Improved `check_rights` API #247
- Make Agents public by default, required for authentication process #247

## [v0.29.2] - 2021-12-10

- Desktop build (using Tauri) with system tray, icon, installers, menu items. #215
- Upgraded Actix to latest (needed for Tauri due to usage of Tokio runtime) #215
- Allow Agents to write and edit themselves #220
- Less collections for first-time users #224
- Sort collections by subject by default
- Set default port to 9883 instead of 80 #229

## [v0.29.0]

- Add authentication to restrict read access. Works by signing requests with Private Keys. #13
- Refactor internal error model, Use correct HTTP status codes #11
- Add `public-mode` to server, to keep performance maximum if you don't want authentication.

## [v0.28.2]

- Full-text search endpoint, powered by Tantify #40
- Add RDF-Search usecase (enables re-use of this server as search service for Solid pods)
- Add `enum` support using the `allows-only` Property. #206

## [v0.28.1]

- Fix docker env issue #202
- Fix docker image by switching `heim` with `sysinfo` #203
- Fix path ENV variables
- Fix logging while terminating existing process

## [v0.28.0]

- **IMPORANT**: before upgrading to this version, export your database using your previous version: `atomic-server export`. The database could become corrupted when running the new version.
- Refactor internal `Value` model and add Nested Resource parsing #195
- Added tests, improved some documentation
- Fix indexing commits #194
- Add more control over adding resources with `Store.add_resource_opts()`

## [v0.27.2]

- Make HTTPS optional #192
- Fix parsing .env file

## [v0.27.1]

- Fix bootstrapping issue #193

## [v0.27.0]

- **IMPORANT**: before upgrading to this version, export your database using your previous version: `atomic-server export`. The database could become corrupted when running the new version.
- Include Resources in Collection responses, improving performance dramatically for collections #62
- Introduce `incomplete` resources
- Update `get_resource_extended`, allow specify whether to calculate nested resources.
- Sort `children` in hierarchies.
- Sort `export` output - first export Properties, fixing #163
- Add `only-internal` to `export` CLI command in `atomic-server`.

## [v0.26.3]

- Many `atomic-server` CLI improvements. Add options as flags, without needing environment variables. #154

## [v0.26.2]

- Add `setup-env` command to `atomic-server` for creating a `.env` file #154 #187
- Remove analytics in server
- Make `asset-url` and `script` in HTML template customizable. #189

## [v0.26.1]

- Improved error message for hierarchy authorization check #178
- Fix Property `recommends` #177
- Refuse commits with query parameters in their subjects #179
- Add `resource.destroy()` method, which uses commits
- Improve killing existing processes - wait until other process has stopped #167
- Make `atomic-cli` smaller (don't use `db` feature from `atomic-lib`)

## [v0.26.0]

- Added WebSockets support for live synchronization / real-time updates with the front-end #171
- Update index after `destroy`ing a resource #173

## [v0.25.7]

- Improve process ID functionality #167
- Improve invite URL

## [v0.25.6]

- Fix domain .env #169
- Fix HTTPS port bug

## [v0.25.5]

- Check and terminate running instances of `atomic-server` when running instance #167

## [v0.25.4]

- Add flags for `reindex` and `init`
- Improve CI for automated tests & builds #165

## [v0.25.3]

- Improve ease of initial setup with initial invite on `/setup` #159 and welcoming descriptions for first Drive and Invite.

## [v0.25.2]

- Fixes caching bugs for collections introduced by #14
- Fix external resources in Collections #161

## [v0.25.1]

- Add Value indexing, which speeds up TPF queries / collections tremendously #14
- Add models for Document editor
- Improve commit authorization checks - allow new resources with existing parents

## [v0.24.2]

- Fix `/path` endpoint return values #143
- Add ASCI logo in terminal on boot
- Fix getting resources from server's `/commit` path #144
- Fix cache-control header issue when opening a closed tab #137
- Add collection properties `name`, `sortBy` and `sortDesc` #145
- Extract `apply_changes` from `apply_commit`, make versioning safer and more reliable #146
- Remove AD3 remnants, clean up code #148
- TPF endpoint supports JSON-AD #150
- Custom serializations in `atomic-cli tpf`

## [v0.24.1]

- Add write rights to Agent itself on accepting Invite
- Fix RDF serialization for dynamic resources #141
- Update and check Usages for Invites #134
- Make names for agents optional
- Move shortname property always to first one

## [v0.24.0]

- [Hierarchy](https://docs.atomicdata.dev/hierarchy.html) with breadcrumbs and easy to use navigation #134
- Authorization using Hierarchy, which means you can add write & read permissions anywhere in a hierarchy.
- Invites to invite new and existing users to read / edit a bunch of resources. Test it [here](https://atomicdata.dev/invites/1).

## [v0.23.5]

- Build using esbuild instead of webpack #31
- Some documentation improvements
- Remove `createdAt` from Agent model required fields
- Fix `n-triples` content type negotiation

## [v0.23.4]

- Fix deadlock in `cli new` command #124
- Added boolean, timestamp and unsupported fallback to `cli new` command #30
- Fix CLI input `server` - no subcommand required for running

## [v0.23.3]

- Added import / export to server and lib #121
- Added basic cli functionality with Clap to server #125
- Added multi-resource JSON-AD array parsing #123
- Use JSON-LD as default store #79

## [v0.23.2]

- Removed all HTML rendering from `atomic-server` (since we're using `atomic-data-browser`).
- Changed how config paths are calculated and shared.
- Remove the need for having the `./static` folder #118 when running `atomic-server`, moved to config dir.
- Add `open config` to tray icon
- Updated `atomic-cli` path, no longer requires quotes

## [v0.23.0]

- Added versioning #42
- Added endpoints #110 #73
- Moved `/path` logic to `atomic-lib` as endpoint #110
- `get_extended_resource` is now DB only #110
- Correct response codes (404) #105
- Improved .html page (+PWA support and Matomo tracking)
- Upgraded various dependencies

## [v0.22.4]

- Reject commits if they are editing a non-owned resource #106
- Correct response codes (404) #105

## [v0.22.3]

- Use atomic-data-browser js frontent by default #103

## [v0.22.2]

Warning: existing databases will _not_ work with this version.

- Fix deleting items #101
- Add a datatype for floats #93.

## [v0.22.1]

- Switch to JSON-AD parsing & serialization for Commits #100

## [v0.22.0]

Warning: existing Agents and Commits will no longer work. Be sure to create new ones.

- Change Commit serialization to [match atomic-data-browser](https://github.com/atomicdata-dev/atomic-data-browser/issues/3) implementation #98.

## [v0.21.1]

- Permissive CORS #92

## [v0.21.0]

- Add JSON-AD serialization #79, use it in Commits
- Servers are aware of their own URL #51
- Improved CLI edit feature, more flexible (create new resources if none exist, fix newlines)
- Add `resource.save_locally()`

## [v0.20.4]

- Fix array length bug in paths
- Add docker link to homepage
- Add system tray icon #75
- Removed `ResourceString`
- Improved WASM compliance #76
- Add ARM Docker compatibility #80
- Remove dead dependency #82
- CLI commit commands shortname fix #83
- rename `set_propval_by_shortname` to `set_propval_shortname`

## [v0.20.3]

- Added persistence to server docker image #70
- Improved default Agent setup for server

## [v0.20.1]

- Improved error handling in cli
- Added tests for cli #67
- Fixed generated addresses `localhost/collection` vs `localhostcollection`
- Added dockerfile for server #69

## [v0.20.0]

- Huge refactor of internals. Got rid of all string representations for Atoms, so store should only contain valid data. All Resources have all required props, and data is of the correct datatype.
- `Resource.save()` can be called! Easy way to store changes, both locally and externally.
- Added collection sorting #63

## [v0.19.0]

- Added table view for `atomic-server` #53
- Changed many methods from the `Resource` API to fix some ownership / trait object issues #45. `Resource` no longer has an internal reference to `Store`, so it needs an explicit store in most methods.

## [v0.18.0]

- Atomic-cli 0.18.0 allows for instantiating new Resources, whilst creating commits! It also re-introduces the TPF query.

## [v0.17.1]

- Atomic-server 0.17.1 now automatically renews HTTPS certificates on boot, if needed.

## [v0.17.0]

- `atomic-cli` can now edit data securely on an `atomic-server` #41 #13
- Root agent is automatically generated #38
- Convenient Collections (such as a list of all Commits, Classes, Agents, etc.) are generated for every store on `populate()`. #43
- Fixed some props for Collections and Commits

## [v0.15.0]

- Add dynamic collections with pagination #36 #17
- Refactor Db to use native values, for allowing nested resources #16
- Atomic Commits using deterministic serialization and cryptographic signatures #26 #24 #27 #31
- Recognize filetypes in URL #33

## [v0.13.0]

- Save reference to Store inside Resource #19
- No more &muts #18 #15

## [v0.12.1]

- Adds HTTPS auto certificate support
