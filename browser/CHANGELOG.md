# Changelog

This changelog covers all five packages, as they are (for now) updated as a whole

## UNRELEASED

- Desktop app: opening the app no longer says "The server disconnected before confirming this save". What the app saves by itself at start now waits until its own server runs. Before, it could also make your personal drive again and put this computer's choice of sidebar panels over the one you saved.
- The assistant building apps refuses a link column to a class that is not there, warns when an app hides that saving failed, and tells a local model why Ollama broke off its answer before it asks again.
- Apps: `store.ui.resourceMenu` opens its menu. Nothing happened.
- Apps: `name` works as the key for the name of a row, in `newResource`, `set`, `get` and `store.apply`.
- A local model hears why Ollama broke off its answer. In the built app that message arrived empty.
- Apps: `store.getResource`, `store.subscribe` and `store.files.read` take a whole row too, where they wanted its subject.
- The assistant understands the whole id of a resource with a `#` in front of it, without `atomic:`.
- `@tomic/lib`: `expandSubject` and `tryExpandRef` take a whole subject with a `#` in front of it.
- Apps: `store.getRows({ rowClass })` finds the table, and `store.ui.list` shows a row's values when `render` returns nothing.
- The assistant making a table takes a column "Naam" for the name of a row, says which links can go to anything, and says when an app declares a function twice.
- The assistant building apps may send its steps and edits as text.
- Lines that Atomic posts in a chat by itself, such as "Started the meeting." and "Started recording.", now always appear in the order they happened.
- The due date field of a task in Safari no longer saves a year you are still typing: "20" and Enter used to give the task the year 0020. Enter now keeps the field open, and leaving it keeps the old date. A day picked in a calendar you opened with the space bar is saved right away, and a due date in another year shows that year ("Due 31 Mar 2028") wherever a due date is shown, such as on an assigned comment and in My tasks.
- Two people, or two devices, who open the same new, empty document before either has the other's body no longer hide each other's text. Each made a body of its own and after syncing only one showed; now both make the same empty body (a seed, like the private drive's lists), and what each types shows in it. This also holds for an edit by the AI to a document that is not open.
- The history of your private drive no longer lists versions dated 1 January 1970, made from its start content (#3408) or from putting back drives it had hidden, in the app and in the shell's `log` and `revert`, and restoring one of them can no longer take away the drive's name and class. The same holds for the empty body of a new document, which also no longer hides who made an older document without a genesis certificate. `isSeedChange` and `isHiddenFromHistory` in `@tomic/lib` tell such changes apart; Rust's `genesis_change` skips seeds too.
- The **New** row under a drive in the sidebar, and its New Table, New Document and other buttons, no longer jump up a line when "Syncing…" goes away right after you open a new or empty drive. A click that fell in that moment did nothing. The sync and loading lines now come below the row.
- Opening a document that nobody opened yet, in a drive or page you may only read, no longer tries to save an empty text, which the server refused ("No write right"). Someone who may write still gets the empty text on opening, as before.
- My tasks in the Android app: when your Wear OS watch doesn't have the tasks app yet, the page says so in one line. **Install** opens its Play Store page on the watch, so you don't have to look for it there. The cross hides the line for good.
- Turning on Cloud Server for a drive that is on another server works. It ended with "drive not held here", and of a large drive only a part arrived. **Use Cloud Server** first copies what changed on the old server since. `@tomic/lib`: new `createReplicationProof`.
- Drives that disappeared from your list because an earlier version made your private drive again on another device come back by themselves in the web app. What you removed from the list or deleted stays away. A drive made while that happened is no longer listed twice.
- When something was made (`createdAt`) can no longer be changed by an app: the date in the signed genesis certificate always wins, in the resource and in lists sorted by it. `@tomic/lib`: `store.newResource` takes a `createdAt` for that certificate; setting the property has no effect on a resource that has one.
- An app in a marketplace can have several tables, such as tasks, lists and workspaces. Installing it makes them under the app, and updating it adds the ones a new version needs. Your rows and your own columns stay. It works in a drive without a server too. [#3362](https://github.com/ontola/atomic-server/issues/3362)
- For app authors: an app declares its tables in a manifest next to its module, which the catalog entry links to with `app-manifest` and `app-manifest-integrity`. Each table names a published class, so rows have the same types in every drive. `app-schema` in the entry, which made types in each drive, is no longer read. See `docs/src/plugins/publishing-apps.md`.
- Error reports and feedback from the atomic.place apps go to our own GlitchTip server in Germany instead of Sentry. Feedback now arrives as an ordinary event with a `feedback` tag, each as its own issue titled only with where it was written, and no longer carries the address of the page you were on as its request URL.
- `@tomic/lib`: `createApp` and `createLocalFirstApp` take a `manifest` (`AppManifest`) instead of `rowSchema`. A `CatalogApp` has `manifest` instead of `rowSchema` too.

## [v0.42.7] - 2026-12-30

- Making a drive or accepting an invite in a browser that does not have your private drive yet, or while you are offline, no longer hides the drives you already had, and the new drive always gets on your list. `@tomic/lib`: `store.ensurePrivateDrive` and `store.createDrive` need no private drive that was loaded first.
- Going back after making a drive on the **New drive** page no longer makes another empty drive. Back now goes to where you were before.
- Dragging an item onto the name of an open folder in the sidebar puts it in that folder. It often landed above the folder instead.
- Changing a due date with the keyboard no longer makes the page crash in Safari and the Mac app. The date is saved with Enter or when you leave the field, and Escape cancels.
- "Buy AI credits" and "Get more credits" open the AI credits tab of your atomic.place account.
- When you sign in with your key, or open a drive in the desktop app, and only the public record of the drive says where it is, a server this device does not know is only used after you agree. If you choose not to, signing in goes on with Cloud Vault or your other device, and signing in again asks again. The desktop app now looks there too when you sign in and neither your account nor Cloud Vault has the drive. Before, it said "Couldn't open your drive".
- Devices that sync directly with each other check each other's sign-in more strictly.
- A drive that another of your devices brought to a new browser opens from that browser right away on atomic.place, also before the app knows whether the drive has a server. The app asked its own web address for parts of it, and the drive page said "Server not found yet". `@tomic/lib`: new `Store` option `runsServer` and method `store.readsLocally(drive)`.
- The assistant with Ollama goes on by itself when a model stops after only thinking. The reply looked finished, with nothing in it.
- Apps: `store.getRows`, `store.query`, `store.newResource` and `store.apply` take a whole table or resource where its subject is meant, a new row in a table without `isA` gets the class of that table, and `columns.Name` finds `columns.name`. What cannot be sent to Atomic is refused at once, with what to give instead.
- When you share a page or give an app key access right after opening the page, that access could get lost, or yours could. Both are now kept. `@tomic/lib`: call `resource.loadRights()` before you change `read`, `append` or `write` yourself.
- You can connect a service such as Notion again. After you agreed on the consent page, the account was not added, and the page said that the app may only write its own data.
- When someone shares a drive or page with you by your Atomic ID, you get a notification: "Joep shared Household with you", also on your phone. Opening it adds it to your drives and to **Shared with me**. Until then nothing is added, so a stranger cannot fill your lists.
- When you let an app change a table right after opening the page, that permission could get lost. It is now kept.
- A page that did not load twice within 30 seconds stayed on "Loading AtomicServer…". It now tries again each time.
- Flutter app: a page opened from a notification about a comment shows its comments, at that comment.
- Flutter app: the message box no longer fills half the screen when you open a comment from a system notification.
- Flutter app: a direct message that you open from a system notification has the name of the sender above it, no longer "Conversation".
- A comment or chat message that you open from a notification or My tasks stays in view, also when it is an older one. The list went back to the newest message.
- Error reports and feedback from the atomic.place apps are now stored in the EU. Versions you installed earlier keep sending them to the United States until you update. A server you host yourself still reports nothing by default.
- You can move a drive with an app in it from your device to a server or to Cloud Server. It stopped with "The server is still missing 1 item(s)", and the drive stayed on your device only.
- An app you just made can save right away, also when you reload the page before the server is done setting it up. Now and then such an app could not save anything, and said that the server holds no key for it.
- A page of another drive than the selected one now shows changes live, such as new comments in its Comments panel. They only appeared after you pressed Set Drive.
- When you let an app change a table and the server does not hold the app's key, you see that reason, and the app keeps the key it has elsewhere. It got a new key, and could then no longer save on the other server.
- The assistant asks you before it deletes something: one question that says how many things it wants to delete, their names, and how many rows or items are in them. They go to the Trash, where you can restore them. It does not ask for what it made itself in the same chat, except when that is in the Trash already and would be gone for good. It could not delete rows or pages before, and it deleted a drive without asking; a drive you now only delete yourself.
- Avatars of people who are no longer there go away. You are shown on a page while you use it, and no longer after your tab has been in the background for a minute, or after five minutes without touching anything. You are back as soon as you return. During a meeting you stay visible.
- The assistant no longer deletes for good what is in the Trash already when it names that together with something else.
- The assistant building apps: a column "Naam" is the name that every row has, a check says so when an app takes a row for a table or uses colours that the theme does not have, and a try waits for a drawing that is being saved.
- Search lists what is near the top of your drive first among similar matches: "atomic educ" finds the project "Atomic Education" before the items inside it. A long description no longer pushes a page with a matching name down.
- Right-click in a document for a menu: cut, copy and paste, ask the AI about the text, comment on it, make a task of a line (or of several lines at once), and add, open, change or remove a link. Shift + right-click opens the menu of your browser, with its spelling suggestions.
- The assistant can get a piece of text from a document as context, next to whole resources. It shows as a quote above the chat box, where you can remove it.
- An open task looks calmer: the circle that completes it is in front of its title, and the due date, assignees and time are plain lines below it. The assignees moved there from above the comments. The box to add a comment is no longer cut off.
- The close button of a dialog is a plain icon, like the buttons beside it.
- The new-drive dialog asks servers as you are signed in, so a server that takes drives only from its owner and members is offered to them. It was hidden from the people it would accept a drive from.
- When the assistant tries an app and Atomic refuses to save something, the assistant hears it, also when the app keeps the error to itself. It said the app worked while nothing was saved.
- The check of an app the assistant made waits until the app has drawn its first screen. It called an app empty that was still reading its rows.
- When the server you are connected to does not really have your drive (it has nothing, or an incomplete copy that it refuses you), the web app looks up which server does, and opens the drive there if you may read it. A server this device does not know is only used after you say so. If you choose not to, the Sync page can ask you again. My tasks said that you had no access, and new tasks were refused. Changes that were refused before are sent to the right server.
- `@tomic/lib`: HTTP queries to `https://atomicdata.dev` are signed, like those to any other server you use. They went out without your identity, so a private drive there looked empty.
- The check of an app the assistant made fails when most of a drawing or game board is cut off in a window that is not high, and says what to change.
- An app keeps its style when it draws over it. White and black chess pieces looked the same in an app that did.
- When the assistant tries an app, the form for a row has the names and buttons you see, in your language. It can also choose from a list that the app made.
- A table whose column setup is missing shows its rows again, in every view, with columns taken from those rows. **Restore columns** makes the setup again. Such a table showed no rows at all.
- For app authors: `store.query` takes a `pageSize` above 100. `column.property` gives the property of a column, for code that expects an object.
- The Share dialog no longer says that anyone can open something public when its drive is not on a server. It says that other people cannot open a public link to it.
- When the assistant checks an app, it also opens the app with made-up rows in its tables, so an app that breaks as soon as you add something is found before you do.
- Sign in on a new device while another device of yours is open: your drives come over by themselves, also without a server or a backup.
- In a drive that you can only read, New says so, and a title that you may not change no longer opens for editing. In the mobile app a refused change now shows a message and is undone; it said nothing. For library users: `useWriteAccess` tells what someone may do with a resource.
- A message that comes up while a dialog is open is now shown above that dialog. It was blurred behind it.
- An invite to edit a drive on no server also works when you could already read that drive. It changed nothing.
- A browser and the desktop app sync your drives directly while both are open, without a server. The Sync page says how many devices are connected, no longer how many browsers.
- A drive that you open through an invite to a drive on no server goes on your list of drives, so your other devices get it too. Drives you opened that way before are added when both the drive and your private drive are in this browser.
- Devices that sync directly with each other compare only when something changed, and otherwise about every half minute, instead of every two seconds.
- Desktop app: after signing in on a new computer the app first says that it is looking for your drive. It said "Couldn't open your drive" for a few seconds, also when another device was about to bring it.
- On atomic.place without a server the sidebar says "No other device connected" when none of your other devices is open. It said "No server connected".
- For library users: `onStatus` of `BrowserPeerSync` gets the number of connected devices as a second argument. Its text says "device" where it said "browser".
- For library users: `readDriveOrigins` finds the servers that announced a drive, like `resolveDriveOrigins`, and throws when it could not find out.
- Browsers that connect directly also find each other on a computer without IPv6. They kept waiting for a list of addresses that never ended.
- Two browsers, or a browser and the app, that each made one edit while apart always exchange them. Now and then both thought that they were level.
- The first edit you make in something that came from another device directly no longer breaks the connection for a few seconds.
- When a try fails and the app saved nothing at all, the assistant hears that. When the same step fails three times in a row, it hears to look somewhere else.
- In a long chat the assistant no longer puts notes about its own shortened history in the code of your app.
- The assistant's instructions are almost a third shorter, and the same from one message to the next. A model on your own computer starts to answer sooner, and has more room for your chat.
- Boards, tables and calendars show when a repeating task is due now, the same date as My tasks. They showed the date the task had before it repeated, or none. When you change that date in a table, the task repeats on the new day; for a task that repeats daily, or an interval after the last time, the date follows from the schedule and cannot be changed there.
- For app authors: a resource has its subject as `resource['@id']` too. It was `undefined`, so an app that compared rows by it took every row for the same one. `store.query`, `store.getRows` and `store.ui.list` refuse a value that is `undefined`, instead of finding everything.
- An open app shows a row that was added, changed or deleted outside it, such as by the assistant or by somebody else. It showed a new row only after you opened the app again.
- Apps the assistant makes show the name of an option instead of an id or nothing. For app authors: `row.text(column)` gives any value as a person reads it, for a select, a relation, a date, a number or yes and no. `store.getData()` has the `options` of each select column.
- An open folder shows items right away when you drag them into it in the sidebar, and lets go of items you drag out. The sidebar changed, but the folder could keep its old list until you reloaded the page.
- For app authors: reading or setting a column that a table does not have says so by name, with the columns there are and the table that does have it. In the check of the assistant it is an error: an app looked right while it never showed the number of seats of a table.
- For app authors: a select column also takes the name of an option, and a column for several things also takes one. A form that began with one category opened with an error.
- For app authors: `onChange` of `store.ui.list` is called again right after the app has started, so a total is right too in an app that begins with an empty screen.
- Moving a card to Done marks the task as done on a board you add to a table without a status column. It only changed the column before, so the task stayed open in My tasks. Boards you already have do not change: for a status of the table's own, choose in the column menu which column completes a task.
- The form for a row without a name is called after its table, such as "Edit Recipe", and not after its id.
- When all styles of an app are for a class that nothing in it has, the check of the assistant fails and names that class. The app looked bare, and the check said it was fine. The assistant also hears when an app shows an id.
- For app authors: `store.getData()` gives the `columns` of each table, and `tables` also for an app with one table of its own.
- Drives: "Remove from my list" only takes a drive off your list, on all your devices. With an atomic.place account you can put it back under "Removed from your list" in the Drives settings; saving it or joining it again also brings it back. "Delete drive" is now a separate choice for every drive you made, and says that it deletes the drive for everybody who uses it. For a drive with Cloud Server it also says that Cloud Server and any subscription stay on until you stop them in your account. Delete in the menu of a drive itself asks the same and takes the drive off your list; your personal drive and drives that somebody else made can't be deleted there.
- An app can show the rows of its table with one call, `store.ui.list({ root })`: a list with buttons to add, edit and delete, in light and dark, on a phone too. Apps the assistant makes start from it, so what you can add you can also correct.
- `store.ui.form` edits a row that is there (`{ subject }`), as well as making a new one. The form shows only the columns of the table, by the names you gave them, with the options of a select column in sight. A file or linked item you add there is kept with the row.
- An app without a style of its own looks like Atomic instead of like a bare web page. An app with one looks as it did, and can ask for the same look with the class `atomic-ui`.
- An open tab no longer shows an error page for a moment when it reloads for a new version of the app; it shows the loading screen. Opening a document no longer runs into an error while its editor is starting.
- When the assistant tries an app, it can fill in Atomic's form too. When the app works, it hears once what it did not see the app do, such as changing or deleting a row, and to tell you only what it saw. Not for a list that has buttons for that already: it made the same buttons again next to them.
- `store.search` in an app with several classes gives results of each of them, also when one of them has many.
- An app you made, yourself or with the assistant, can change a table you already have. Atomic asks you once per table whether the app may add, change and delete rows in it. An app that reads the table as well asks for both at once. This works in drives without a server too.
- Shared read only (#3371): "Add description" (and every `ValueFormAddButton`) shows only to whoever may write the resource; the drive page names the server a shared drive was read from instead of "Server not found yet"; the embedded page's path (`BreadCrumbs`) ignores the drive the app opened a page in once the page answers that it may not be read, and names an ancestor without a name by the name the app passed, "Drive" for a readable drive, "Untitled" for another readable resource, or "Shared with me" when nothing of it could be read. `useShareRights` joins the read, append and write lists with `sameAgent`, so one agent in two spellings is one row in the Share dialog.
- An app that is a tab on a table can change the rows of that table, but no longer the table itself or its other views.
- What you let an app read and change is in one list under **What it can read and change** in the menu of the app, where you can take it back. When that list cannot be loaded, it says so and you can try again.
- Only you change what an app may do: who may read and write it, where it is, its grants and scopes, whether it is active, and which release or catalog it came from. Only you delete it. The app itself changes the rest of its own data.
- Drives made on the **New drive** page get a number again ("My drive 2") when you already have a "My drive". The page chose the name before your drives were loaded.
- Only you change who may add things to a page or table. An app does so in its own data only.
- For app authors: `propVals` in `store.ui.form` can have a value that is no column: the person sees it in the form. A property that has no field, such as `drive`, `localId` or a calculated column, is refused.
- Adding a task on a device that is still receiving a drive no longer makes a second task table. When a table is there but its columns are not, the app says that it is still arriving and that you can try again in a moment. It waits for a day at most.
- With several tabs open, a tab from before an update no longer takes the local database away from the other tabs. It could not load its database script any more and kept the database anyway, so the tabs took it from each other about once a minute, reads timed out and Cloud Vault could not sync.
- `@tomic/lib`: the standard folders and tables of a drive can be [slots](../docs/src/schema/slot-ids.md), which two offline devices cannot make twice: `standardSlots`, `ensureTaskTable`, `aiChatsParent`. With it on, new AI chats go in an AI Chats folder in your personal drive; the list of chats stays the same, and **Space usage** counts them as one entry. Making slots is still off (`setSlotMinting`), so that a release that can read them goes out first. `getOrCreateDriveLocation` now takes one of `standardSlots` and an options object.
- Desktop app: **Settings > Backup folder** keeps an encrypted copy of your drives in a folder you choose and says per drive when it was last backed up and what is missing. **Restore from a folder** brings them back, also on a new computer. It says when a whole backup did not work and why, and lists drives that could not be restored apart from those that are back.
- Cloud Vault also backs up and restores files over 4 MB that were saved in the virtual drive of the desktop app, also from an earlier snapshot. They open and download in the browser without a server.
- If the connection drops just as a new item reaches the server, deleting it offline after reopening the app now removes the server copy when you reconnect.
- Folders added on another device through Cloud Vault now appear in the sidebar when you reconnect, without reloading the page.
- Files over 4 MB from the virtual drive of the desktop app come along when you open, move or disconnect a drive in the browser. They counted as missing, and a drive with such a file could not be moved to a server or kept on this device.
- `@tomic/lib`: `vaultFileChunks` of the local database lists every file of a drive, with an empty list for one that is not in chunks. `vaultFileHashes` is gone.
- `@tomic/lib`: `localFileBytes` reads the bytes of a File from this device, also when they are stored in chunks. `@tomic/react`: `useBlobObjectUrl` takes the `chunks` of a File.
- Desktop app on Linux and Safari: the formatting toolbar shows again when you select text in a Markdown field whose text ends with a list, a table or a code block. Opening such a field no longer adds an empty line to it.
- Plugins: when the code changed after you turned on a schedule or trigger, the plugin page says so right away and has one button to approve the current code. It also says when the code changes again before you approve it, and when a waiting run has to be discarded first.
- Websites are ordinary HTML and CSS pages. The Assistant writes them in any design, and they show your tables, documents and pictures as they are now, also in a drive without a server. It checks its work: links and columns that do not exist, things in the Trash, rows that could not be read, pictures without a description, pages too wide for a phone. Existing websites keep their pages and show the same content; the search box above a table is gone. What is already published stays as it is until you publish again.
- A website fills the page, with one bar above it. You go to another page by clicking in the site. **Edit** lets you change texts, prices and documents where they are, also in Safari and on a phone. While an agent is still building you see the site grow, and a mistake in it is one line with **Fix with AI**. The page picker, **AI edit** and **Add content** are gone; **Design with AI** is in the More menu.
- Websites: **Publish** puts your website online in one click and then shows its link, to copy, open or scan, and what of your drive is on it. It first asks when something new on it comes from another drive, or when someone else, such as an AI agent, made or changed the website. **Online** shows that link again, and **Update** appears when you changed something. In a drive without a server, or on a server that cannot publish websites, **Publish** explains what is needed. **Versions** shows dates instead of numbers. **Prepare release**, **Show release** and **View site** are gone; **Download website** downloads what you see now.
- The Assistant changes the pages of a website only with its website tools, which check them. A script it runs can no longer write them.
- You are asked before an app makes Atomic contact another server, once for each server. The same goes for a plugin that is still being written, by you or by the assistant: you are asked before it runs or gets a schedule. What you allowed is under **What it can read and change** in the menu, where you can take it back.
- Apps: a form that an app opens (`store.ui.form`) asks before it loads something from another server, such as a linked item or a picture. In the preview of a Markdown file you chose in a form, a picture from another server shows as its address. The same goes when an app lets you choose a file (`store.ui.pickFile`), and a file on a server you did not allow shows no preview there. You can still choose it. An app also asks before it saves a file, icon or cover that is on another server, a relation to something there, or Markdown with a picture from there, as Atomic loads those wherever it shows them. An ordinary link needs no question.
- The built-in Atomic Data Agent gets the date and time in your own time zone, at the end of your message instead of at the start of its instructions. AI providers can then reuse what they read before, which makes a first answer faster and cheaper. `{{timestamp}}` in your own prompts works as before.
- A page or app that was still loading something when it got deleted no longer waits ten seconds to show that.
- When the server does not have an attachment, you no longer get the red error "Blob not found". Pages that were loading and changes that were being saved at that moment no longer fail along with it.
- When you let a plugin work in the background, the question says which servers it may show things from, or that it saves nothing that is loaded from other servers.
- A list of changes shows a picture from another server as its address, and a mention by the name in the text, so looking at a change loads nothing from another server.

## [v0.42.6] - 2026-12-26

- **Sync & devices** has much less text. A drive that is not on Cloud Server gets one clear offer on the page, with what it adds and the price. Each device says only whether it is connected and when it last synced. The line at the top is gone, unless the drive has no backup. Node IDs moved to **Developer**.
- My tasks: the "This week" tab is now called **Time spent**. It lists every interval you timed, per day, and you can go back to earlier weeks. Press the time of an interval to change its start, end or duration, or to delete it. The totals per project and per task are still there. Works in every drive, also without a server.
- Deleting your newest interval no longer makes the whole time report look empty.
- Which panels you show in the sidebar is now saved with your other settings on your personal drive, so it is the same on all your devices. What you had turned on or off on a device moves along.
- Searching (⌘K, or the search window of the desktop app) puts your other drives near the top when their name matches, and choosing one switches to that drive. Before, it only opened the drive's page and you stayed in the drive you were in. Drives that are not loaded on this device are found by name too.
- My tasks names the drive before the project under each task. On a phone a long drive name is cut off, so the project stays in view.
- Long task lists open faster, in My tasks and in the task list of a table: the first 50 tasks show at once and the rest follow as you scroll.
- Desktop app: a drive that is on this computer opens from this computer, unless your account or the list of shared drives says that a server hosts it. The app could open an old copy instead, on a server that once had the drive, and go back to that copy after every restart. What you made since was then missing.
- Desktop app: Messages shows your conversations from every server that keeps your drives, whatever drive is open. It only asked the server of the open drive, so with a drive on your own computer open the list could be empty. You can also read and answer those conversations without opening another drive first. A server that is down does not hide what the others have.
- Desktop app: a notification about something in another drive than the open one opens it, also when that drive is on another server. It said that the page could not be found. Chats and comments there show their messages.
- Messages keeps the conversations of a server that cannot be reached for a moment. When none could be loaded, it says so and offers a retry, instead of "No messages yet.".
- My tasks no longer brings back a task that is deeper inside the Trash, such as in a deleted folder, when that task changes.
- Desktop app: **Sync & devices** also lists devices that connected by themselves, such as your phone. It only showed devices you had paired on that page.
- A profile picture that somebody chose in the native app no longer shows up in the sidebar, on the drive page and between the files you can pick. When you upload an image for a document, cover, form or canvas, your device now only offers images.
- Uploading an image or file works again in the pages of the native app.
- A dialog stays open when you close the file chooser of your device without picking a file. The whole dialog used to close.
- The form for an image in a document fits on a phone. The caption, the alt text and part of the text flow fell off the screen.
- Pictures and files that were added on a phone without a server now load from your own server when they are not on this device. Some of them made the page crash or stayed empty. An image in a table cell also shows in a drive without a server.
- `@tomic/lib`: `store.getClientDb()` returns a `StoreDatabase`. Methods that only the database in the browser has, such as `exportCsv` and `vaultExport`, are optional on it. `pageDatabaseOf(store)` gives you the full `ClientDbWorker`. `resolveDownloadUrl` turns the `downloadURL` of a File into an address you can load.
- Comments you open right after following a link stay open. The panel could close by itself a second later, with the reply you were typing.
- **Assign to me** is now also next to the Assignees of an opened task, and above its comments when only someone else is assigned. One click adds you. The button in the property table has the same name; it was called "Assign me".
- **Next week** as a due date is 7 days from today. It used to be the coming Monday, so on a Saturday it was only two days away. If you use Next week as the default for new tasks, that changes too.
- Enter picks the highlighted option of the `/` and `@` menus on a checklist item in a document. It started a new item instead. Typing `/as` now lists Assign before Task List, and the menu has **Assign to me**.
- An assigned checklist item in a document has a button that opens the task itself, with its due date, assignees and details. The task page links back to the item.
- Cmd/Ctrl+Z brings back an assignment you removed from a checklist item, with the same people, due date and done state. The removed task is kept in the Trash instead of deleted.
- My tasks also shows tasks this device still has to send to the server. Right after a page load it could say there were none.
- The people in the Assign window have a focus outline that is no longer cut off, and it only shows when you use the keyboard.

- Notifications in the sidebar look like the other rows there: one line, with the same height and colors. They say "Someone" or "an item" instead of a long id such as `atomic:agent:...` when a name is not known. My tasks in the sidebar no longer shows the large box about drives that could not be loaded; that box is on the My tasks page.

- Whether you are signed in to your account now reads the same everywhere: in the sidebar, your profile, the settings and Sync & devices. An account this device knows but is not signed in to says **Sign in again**. When the account service cannot be reached, the app says that instead of "Not signed in".
- **Sign in** first tries the secret this app is already open with, so there is often nothing to fill in. When no account recognises that secret, the app says so and offers the other ways to sign in, without asking for the same secret again. A secret that could not be checked no longer gets the message that it belongs to no account.
- Signing out first looks for a backup of your secret in your account. When there is none, the app asks before it removes the key from this device, and helps you make a backup. **Saved as** is only shown once your account has this identity.
- The sign-in dialog is shorter: the QR code, adding a server and signing in with another secret are under **Advanced**. The explanation of each way to sign in is translated.
- The sync status looks the same everywhere: the same arrows, words and colours in the sidebar, the drive menu, on the drive page and in the settings, and a click opens the Sync settings. The arrows stand still when your system asks for less motion.
- You can see that your drives are still being fetched after you sign in. The sync button at the bottom of the sidebar spins as long as anything syncs, also for drives that come from Cloud Vault, and it opens the Sync settings. There you see how many drives are done, which one is under way, and which ones failed and why, with **Try again**.
- When another tab of the app keeps your data from being read, the app says so and what to do about it. The sidebar used to say "404 Not found.". Your data comes back by itself once that tab is closed.
- A drive that is being restored from Cloud Vault in one tab is no longer cut off after ten seconds by another open tab of the app. `@tomic/lib`: `ClientDbWorker` has `isBlocked` and the option `onBlockedChange`, and `DATABASE_HELD_ERROR_NAME` names the error.

- Apps read only their own data unless you allow more. An app on a tab also reads the table of that tab. When it needs something else, you are asked first, about one table or page and everything in it. What you allowed is under "What it can read" in the menu of the app, where you can take it back.
- For app authors: `store.query` and `store.search` leave out what the app may not read, a refused read has the code `forbidden`, and `store.callExport` first asks the person to let the app read the drive. See the docs on custom views.

- Signing in with your email: the email now also has a 6-digit code. Type it where you asked for the email and you are signed in there, also when you read the mail on another device. The code works once, for 10 minutes. The link in the email keeps working as before.

- The local database keeps working after a full page load to another address in the desktop app on a Mac, and in other browsers based on WebKit such as Safari. The page you left kept the database file locked, so offline support stayed off until a restart. When you go back to that page, it opens the database again.
- Desktop app, when you chose another server than the one in the app: you can keep editing while that server cannot be reached. Changes wait on your device, also after a restart, and are sent once the server is back. They used to be refused, but were still shown after a restart, so the app and the server stayed different. When a change really cannot be kept, you get a message and it is no longer shown as saved.
- `@tomic/lib`: with `requireOnlineWrites`, a save is only refused when the Store has no usable client database. The message now says "The server is not connected".
- With the app open in several tabs, a tab that stops answering no longer causes "ClientDb leader changed; please retry the operation" in the others. A tab that takes over the local database could take it from itself, and then failed everything that was waiting for it. Now it takes over once, and reads that were waiting are answered by the tab that has the database. You only get a message when no tab can open it.
- When another tab takes the local database over while the built-in definitions are being stored, they are stored again on the next start. They used to count as stored.
- When the local database crashes again while it restarts, the tab keeps its hold on it, so no other tab opens the same database at the same time.
- When a server does not have some items of a drive, the message now speaks of all of them. It named one item, and was not shown for the next.

- Accepting an invite on a server in owner mode keeps the invited drive selected and saved in your drives, also for a folder invite. Your private drive, which such a server refuses to host, is kept in this browser instead (Cloud Vault and paired devices still sync it). `@tomic/lib`: `createDrive` keeps a private drive the server refuses as a drive no server hosts, and the owner-mode refusals count as "not enrolled" (`isNotEnrolledRefusal`), so the app can move other refused drives to this browser too. (#3162)
- Plugin views and drive apps can tell who created a resource: the resources they read (`getResource`, `getMany`) now have `createdBy`, taken from the genesis signature, also when the resource has no such property. (#3273)
- A link in a Markdown text to another resource, such as `[Plan](atomic:…)` or `[Plan](did:ad:…)`, opens that resource in the app. The editor now lets you make such a link and keeps it when you edit the text; before, it refused those schemes, and a shown link led nowhere. (#3275)

- Opening a website on a server that cannot publish websites, such as the desktop app's own, or in a drive that no server hosts, no longer shows two red errors. The page says next to **Publish site** that publishing is not possible there. Editing and previewing keep working.

- When the assistant tries an app about a table you already have, that table has a few made-up rows ("Example 1"), so the assistant finds a button that does not work before you do. It never sees your own rows that way. It is also told of values the app changed but did not save, and to remove test rows it put in your tables.
- In an app, a `<form>` now works: its `submit` handler runs when you press the button or Enter. `store.search` takes a list of classes as `isA`, as well as one.
- When an app saves a value that a column does not take, such as a number in a date column, the error says what the column takes and what it was given.

- When the assistant tries an app, an app that shows new rows as soon as they are saved no longer counts as broken, and a message such as "Oma saved" no longer counts as proof that Oma is still there after opening the app again. A button that appears a moment later is found. A try takes two minutes at most, and **Stop** in the chat stops it.
- A model in Ollama keeps enough room for its answer in a long chat. When a model cannot even read the assistant's instructions, such as one with a context of 8k or 16k, the chat says so. Before, it answered without having seen them.
- In a long reply, the assistant still knows which scripts it ran, so it does not add the same rows twice.
- When an app the assistant makes looks bare because its styles reach nothing, the assistant hears that, with the likely cause. The same goes for code that uses `eval`: it now hears that this does not work and what to do instead, not a message about a security policy.
- An app can keep a number, yes or no, or a list as a personal setting (`store.ui.setPreference`), not just text. If a setting cannot be kept, the error says why.
- A new app that you make yourself with **New app** no longer lists the saved views of its table as if they were rows. Apps the assistant makes do not either.
- Ask the assistant for an app about a table you already have, and it is told to use the rows of that table, not to copy them. It also lets you change and delete what you can add.

- A model in Ollama that can think now does so when it answers in the assistant chat. Apps it builds work more often that way. Chat titles, summaries and other small jobs stay without thinking, so those are as quick as before.
- "Review edits" is now part of the assistant chat, above the input. It used to lie on top of the Send button, and on top of other pages.
- When an app in a drive without a server tries to save something its table does not allow, nothing is kept. Before, you saw an error but the row was there after a reload.
- When the assistant tries an app, it now hears about buttons with their action in the HTML (`onclick="…"`), which never work in an app, and what to write instead. It also hears that `store.query` gives subjects and which call gives the rows, and after five failed tries of the same code that trying again does not help.
- Ask the assistant for an app, or for a tool to do something with, and you get an app. Before, "make a seating plan" could end with two tables and an empty dashboard. The assistant no longer makes dashboards with blocks that have nothing to show.
- When the assistant changes an app you have open and the new version works, the app shows it by itself. If there is still text you typed in a field of the app, it asks you to refresh first, as before.
- Apps the assistant makes save their values in the right columns. `store.getColumns` knows a column by the name it shows (`columns['Paid by']`) as well as by its shortname. Before, all values of a row could end up under one name that is no column, and only the last one was kept. An app that saves a value under such a name now gets an error that lists the columns.
- The assistant can make a relation column that links to several rows, such as the people an expense is for. Before, it silently made one that holds a single link.
- After trying out an app, the assistant is reminded to fix or tell you what failed, and that what it saved while trying is not in your tables. Typing and pressing Enter counts as one step of a try.

- Desktop app: the assistant can now read and change single resources, and read back the code of an app it is making, in drives that are on your computer. Before, it said that scripts need the local database, which is off there. You see each edit and can undo it, as in the browser. In a drive on another server it says why it can't: the copy on your computer may be old.
- `@tomic/lib`: `setShellRunner` lets an app without a local database run `runShell` scripts on its server.

- Desktop: the frames of apps and plugin views now only load from the app itself, also when the drive is on a server. The same goes for a web app that is connected to a server on another address. In such a frame a view shows images and fonts it has in its code or gets from the app, not ones it links to on the server.

- The assistant tries out an app it made the way you would use it: it presses buttons, fills in fields, types keys, drags, looks for a text and opens the app again to see whether what it saved is still there. It also sees which rows were saved. It can let time pass at once, for an app with a timer, and an app that asks random questions asks the same ones in every try, so it can answer them. Before, it only knew that no button gave an error. As with the check, nothing of this touches your data.
- An app the assistant made can save a choice from a fixed list again when the assistant wrote that choice in short form (`#…`) in the code. Before, every save gave an error. Such an app is repaired the next time the assistant changes it.
- When an app saves something and one of the values is refused, nothing is saved. Before, in a drive without a server, half a row could stay behind.
- When something goes wrong in an app, the bar above it says so in plain words. The technical text is under **Details**, and **Fix it** still sends all of it to the assistant.
- A message or question from an app that is too long is cut off with "…". Before, it was not shown at all, which could hide what went wrong.
- When the assistant tries an app, it also hears which buttons never appeared or were always disabled, such as a save button that nothing shows.
- Columns, options and tags can have a name without letters or numbers, such as "½-½", "👍" or "状态". Before, making one failed with "Not a valid slug".
- An app that writes the name of an option in a select column is told what to write instead, with the options to choose from. The assistant uses that to fix its app; before, the error only said "Not an array". It also sees more of what an app shows when it tries it, and when that text was cut off.
- When Ollama breaks off a reply because it can't read what the model wrote, that step is tried once more by itself. If it fails again, the chat says why and **Try again** goes on from there. Before, the reply just stopped, as if it was finished.
- The page stays quick while the assistant writes or thinks for long. Before, it got slower with every word, until it froze.
- An answer of a local model stops when it gets very long (24,576 tokens, thinking included, or the `num_predict` of the model), as a model can keep thinking in circles. The chat says so, and **Try again** goes on from there.
- A long reply of the assistant, such as one that builds an app in many steps, stays within what the model can remember. Old steps are sent in short form once it fills up. Before, a local model could forget the start of the conversation, or use more and more memory. What you see in the chat stays complete.
- Desktop: scripts the assistant writes to use several tools in one step (`run_code`) should now run in the app too: its security policy refused the way they were started.
- When such a script calls a tool the wrong way, the assistant is told which tool and how to call it.
- When this browser and your account have a different identity, **Use the account identity** opens it at once if this browser keeps that account, instead of asking you to sign in.
- My tasks: the first task in a drive is saved before the rest of its new table is made, so closing the app right after typing no longer loses it.
- In the native app, an app that is not complete on the device opens again: its missing parts are asked of the drive's server. When they can't be found, the page says why instead of "This app has no entry point", and has a **Retry** button.

## [v0.42.5] - 2026-12-26

- Searching on the "Create something new" page works again in an app built on macOS or Windows. The page broke with "Element type is invalid" there.
- Texts load again after a page showed a text with a `$` in it. From then on, every text opened later failed with "Cannot use 'in' operator to search for 'children' in undefined".
- **Get started** opens your account when this browser is already signed in to it. It used to make a new, empty drive under your email address, without your own drives. When the account service gives no answer, the app leaves your account as it is.
- On a phone, **Get started** opens the "Start here" document full screen, without the sidebar over it.
- A drive you just made no longer warns "No confirmed backup" before its first backup had time to run, and the connection icon is only red when a server does not answer, not when there is no server.
- Dutch: the secret of your account is called "secret" everywhere, no longer "geheime sleutel" in some places. A drive is called "drive", no longer "schijf".
- My tasks: you can type the next task while the last one is still being saved. What you typed in that moment used to get lost.
- Tables made in a shared drive keep their columns and options on other people's devices, also when you make the table right after opening the app. The table's row type is then listed in the drive's ontology as well. `@tomic/lib`: `store.newResource` loads the parent when it is not in memory, to find the drive the new item belongs to.
- The "Create something new" page names the drive that the chosen folder is in, also when a link brought you to a folder in a drive you do not have open. A new Task goes into that drive too.
- Keep several accounts in one browser and switch between them, in Settings > Profile & account and in the menu at the bottom of the sidebar. Accounts stay separate, also their OpenRouter key, their own AI agents and skills, and their remote MCP servers. Local MCP servers in the desktop app, the Ollama address and the default model are shared by all accounts on the device. Locking the device covers all of them, except an account whose only key may be on this device.
- An app the assistant is making is in the sidebar from the start. Until its code works it shows that it is still being built, instead of an error, and then it opens by itself. If building stops halfway, the app says so and offers to ask the assistant to finish it.
- The assistant takes you to what it makes: an app, table, document or dashboard opens while it works on it. It stops when you go somewhere yourself, until your next message. Turn it off with **Follow along** in the chat. A chat on its own page moves to the sidebar, where the reply carries on.
- Tables the assistant makes for an app go under that app, so the app can use them. Asking for the same table twice no longer makes two.
- The assistant tries an app before it says it works: it opens it, presses its buttons, and hears which button threw what and which text the app shows. This happens without your data, and nothing the app saves meanwhile is kept. An app with more than one table no longer counts as broken when it is not, and what the check cannot see is reported as unknown instead of as an error.
- The assistant fixes an app with small edits instead of writing all its code again, which is much faster with a local model.
- When the assistant asks for a table with a mistake in it, such as an unknown column, nothing is made. Before, the row type stayed behind. It can also change the view of a table you never opened.
- Ollama gets a context window that fits the assistant's instructions (up to 65,536 tokens, or what the model's own `num_ctx` says). Before, Ollama used its default and could silently drop the start of the conversation.
- `@tomic/lib`: `createApp` works without `source`, `addAppTable` adds a table to the ones an app's view finds in `getData()`, and `appBuildingSince` and `setAppBuilding` read and set whether an app is still being built.
- My tasks in the sidebar shows the drives you chose on the My tasks page: this drive or all drives. A change on the page shows in the sidebar right away. Before, the sidebar only showed tasks of the open drive.
- My tasks and the sidebar show the name of a timed task that is not on this device, or that is still loading, instead of its id. In the native app, a page that is not on the device is now asked of its drive's server, and the page says whether it was deleted, is missing there, is not shared with you, or the server cannot be reached. `@tomic/lib`: `NativeClientDb.fetchMissing`.

- The page the native app shows resources in has a back arrow in its header when the app asks for it (`embed.html?back=1`). The edit, data, permissions and history pages leave out their own arrow then.

- The "Create something new" page offers Task (assigned to you, in the tasks of the drive), and AI chat stands near the front. Plugin is gone from the list; searching for it still finds it. Click the drive name under the heading to create in another drive, without leaving the page or losing what you typed.

- Choosing who answers in AI chats is one click: the AI settings start with atomic.place (included), Ollama and OpenRouter, and clicking one is the choice. "Included AI" is now called atomic.place. Clicking Ollama connects to the one on your computer and picks an installed model, preferably one that can use tools. The chat no longer says "Included AI isn't reachable" after you set up Ollama: it names the provider you use, and offers to switch to atomic.place when Ollama can't be reached. It notices by itself when you start Ollama or install a model. Chat titles follow the chosen provider, so their separate model setting is gone.

- You can record a voice message in an AI chat while a reply is still being written. The message is sent as soon as that reply is finished. When you chose Ollama, Ollama now also answers voice messages; before, atomic.place answered them unless you had an OpenRouter key.

- Desktop: the app remembers which server a drive is on. After a restart or refresh it goes straight there, also when atomic.place answers slowly or not at all. If the server can't be reached, you work with the copy on this computer until it answers again. What is only in that copy, such as items you made while the server was away or while an older version of the app showed you the copy, is then sent to the server, and the copy gets what was new there. Nothing is deleted on either side.
- The chat you had open in the AI side panel is open again after you refresh the page. It stays closed if you closed the panel or started a new chat.
- The page no longer stays empty while the account service does not answer: after four seconds the app opens without waiting for it.
- Several requests that fail together because a server is away now count as one failure. The app used to stop asking that server for up to ten minutes, and lists such as AI Chats stayed empty or showed an error.
- Desktop: a start without an internet connection waits longer for the server inside the app, instead of showing errors.
- Lists of a drive that is on another server than the open drive, such as AI Chats in the desktop app, no longer show "Resource not found" for items that are there. `@tomic/lib`: a `Collection` that asks another server than the connected one gets its rows along with the page, and reads a row that was left out from the server of the drive.
- An item in a list that could not be loaded is now one quiet line that says so, or that you don't have access, instead of a red technical message. AI Chats, Favorites, Shared with me and Ontologies leave such items out, and say below the list how many there are, with **Retry**.

## [v0.42.4] - 2026-12-25

- The sign-in link the web app mails you now ends in the web app, instead of on the Drives page of atomic.place. A guest who registers this way continues with the work already in this browser: opening `/app/welcome?step=signin` in a browser that holds the account's own identity goes straight into the app, without the sign-in form.

- Desktop: "Settings…" and "New Resource…" from the tray, or a pick in the Option/Alt+A launcher, close a search left open in the main window.

- The assistant can read the fields of a class also when another class in the ontology has the same name. `@tomic/lib`: `ontologyToJsonSchema` numbers the second name instead of failing, and importing the result again changes nothing.
- Errors in an app you may edit are sent to the server that hosts its drive, and nowhere else, so whoever may edit the app can fix them. Nothing is sent for an app you may only view, or for a drive without a server.

- Opening a document with tasks no longer shows "Nobody" at each task for a moment while the tasks are still being read.

- Installing an app in a drive on a server, or making a new one, opens it at once: it is saved on your device first and sent to the server while you use it. What you do in the app is saved as soon as the server has it. An app in such a drive also saves changes with one request to the server instead of two. When the server refuses the app, a message says why.
- `@tomic/lib`: `createApp` saves an app's parts together instead of one by one, and takes `values` for the app itself. `installCatalogApp` takes `onCreate`, called when the download is done. It returns once the app is stored on the device; call `deliver()` on the result to wait for the server and get the app's key. `createLocalFirstApp` does the same for an app of your own. `issueAccessAgent` takes `beforeGrant`. `store.proxy.platforms()` in an app can give an `icon` per service.

- A drive is restored from Cloud Vault only once at a time. Starting a second restore, also from another screen, joins the one that runs. Before, both downloaded everything and slowed each other down.
- A restored drive opens as soon as its documents are in. The files follow in the background, and continue the next time if you close the app halfway.
- The progress of a restore follows the size of what is downloaded, so it no longer stays at 0% while one large backup comes in.
- If part of a backup cannot be restored, the drive still opens and a message says what is missing. Nothing is removed from the backup.

- An app in a marketplace can declare the columns of its rows (`app-schema` in its catalog entry). Installing it makes them real columns in the app's table, which you can sort, filter and edit, and two people who change different fields of a row both keep their change. Updating an app adds the columns the new version needs and leaves your own alone. It works in a drive without a server too.
- `@tomic/lib`: `createApp` and `createLocalFirstApp` take `rowSchema`, the columns of the app's rows as an `OntologyInput` with one class. `parseCatalogApp` reads `app-schema` into `rowSchema`, and `updateCatalogApp` adds missing columns before it replaces the code.
- When an app sets one value and removes another in one save, and the new value is refused, the old one is no longer lost.

- Each task in My tasks and in the Task list of a table has a menu (the three dots, or a right-click) to reassign it, set its due date, start the timer, share it or move it to the Trash of its own drive. On a phone this replaces the buttons, so a task without details takes one line. A task you move to the Trash now leaves the list right away.

## [v0.42.3] - 2026-12-25

- My tasks no longer says “No open tasks assigned to you” for a drive it could not read. The desktop app looks for the server that has the drive (the one your account hosts it on, this device, or the connected server), also right after a restart, and changes to such a task go to that server. A drive that is not on this device yet is named, with what to do. Its tasks appear by themselves once it is restored or synced ([#3218](https://github.com/ontola/atomic-server/pull/3218)).
- Drives whose server can't be reached take one line per server in My tasks instead of one line each. **Remove from my list** takes them off your list together, after a confirmation with their names and addresses. Nothing in the drives is deleted ([#3218](https://github.com/ontola/atomic-server/pull/3218)).
- `@tomic/lib`: `fetchResourceFromServer` with a `drive` that another known server keeps reads from that server, signed. It went out unsigned, so a private query came back empty. New option `trustedServer`, there and on `CollectionBuilder.build`, reads only from that server, signed. A resolver given to `setDriveServerResolver` also gets the server the store remembers for the drive. A `transient` read that fails no longer returns an earlier copy ([#3218](https://github.com/ontola/atomic-server/pull/3218)).

- The desktop app gets what your other devices backed up to Cloud Vault by itself, files included, like the browser already did for everything but files. "Merge latest backup" is gone from the menu there. An edit you make while a backup is being merged is no longer lost.
- If you copy a browser profile or the desktop app's data to another computer, or put an old copy back, both keep their edits in Cloud Vault. Before, a backup from one could delete edits of the other from the vault. The first backup after this update reads the drive's backup once and adds what was missing.

- `@tomic/lib`: exports the `calendar` ontology (`CalendarFeed`), for a read-only calendar link served by AtomicServer.

- People you invite by email no longer show up loose in the sidebar. They are in one table: **Contacts** in the More menu at the bottom of the sidebar. Invites you sent earlier move there by themselves. In any table, a new row that misses a required value now shows a warning that it is not saved yet.

- A link to an app (`/app/apps?app=…`) shows only that app, also when it is experimental, with **All apps** to see the rest. Without an account it offers **Get started**, which comes back to the app.
- Installing an app in a drive on a server takes less time, and the button says what it is doing.
- Going back to an app opens it at once: the app runs from the copy in your drive instead of being downloaded from the server on every visit. When the app is updated on another device while it is open, a bar offers **Refresh**. This does not change packaged plugins.
- An app in a drive on a server now runs under the same rules as one in a drive without a server: it cannot import scripts from a web address, or load images and styles from the server. Bundle scripts into the app and use `data:` or `blob:` images. This also closes a way for an app to send data out.
- Services on the Apps page show their own logo when the integration proxy has one. Cards in a row are equally high, with their buttons on one line.
- `@tomic/lib`: `createApp` saves an app's parts together instead of one by one, and takes `values` for the app itself. `installCatalogApp` takes `onCreate`, called when the download is done. `issueAccessAgent` takes `beforeGrant`. `store.proxy.platforms()` in an app can give an `icon` per service.
- `@tomic/lib`: writes to the local database that arrive while another write is busy go out together, so many saves at once finish sooner. A write the database refuses fails alone, and a page that is hidden or closing does not hold writes back.

- The sidebar has one kind of row: your documents, Notifications, My tasks and the other sections share the same height, text and line icons, and a thin line separates them. Documents, folders and tables have line icons everywhere in the app.
- A page or drive that cannot be opened yet tries again by itself: once before it shows anything, then with growing pauses, and at once when the server connects. You no longer have to press Retry for something that was only late. These pages now look like the other loading screens, say in plain words what is going on, and keep the id, the raw error and "Report this error" under Technical details.
- A drive that comes back from Cloud Vault shows its name and a progress bar instead of "Could not open" and an error.
- After signing in on a device without your data, your workspace comes back from Cloud Vault by itself, with a progress bar and without the "Restore my workspace" button. You only choose when there are several backups and none of them is of the drive that should open. A slow download is no longer cut off after 45 seconds.
- A drive whose items are still on their way no longer looks empty. The drive and the sidebar say that they are syncing, or waiting for the server when it does not answer, and the items appear as soon as it does. While a drive that already shows some items is being restored or synced for the first time, the sidebar says so under them.
- `@tomic/react`: `useChildren` asks again when the server connects, if its list came back empty while there was no connection.

- In the desktop and Android apps and on a self-hosted server, signing in to your account is an email field, or one button, **Sign in with atomic.place**, instead of a button for each option that all opened the browser. You choose a passkey, Google or another way there. Both also work for a new account. **Sign in with secret** stays inside the app.

- Cloud Vault says when the last backup attempt failed and still shows when the last backup was made. A slow first backup no longer holds up signup. (#2558)
- File contents that are missing on this device can be recovered from Cloud Vault, without changing anything else in the drive. (#2579)
- Cloud Vault backups made in the browser include the plugins installed in the drive, and restoring a snapshot brings them back. (#3017)
- Restoring a Cloud Vault snapshot no longer fails when something in it was permanently deleted since.
- Someone who can read only part of a drive, such as one shared folder, now gets that part synced and updated live. Nothing about the rest of the drive is sent. (#2995)
- Deleting a resource now reaches everyone who has its drive open, live.
- `@tomic/lib`: subscribes to and syncs a drive of which only a part is readable. (#2995)

- The Cloud Vault row on the Sync page shows only **Back up now**. The other actions are under **More options**, with names that say what they do: **Restore an earlier version**, **Save backup as a file** (was "Download backup"), **Restore from a backup file**, **Manage storage** and **Turn off and delete backups**. While a backup file is being saved, the row no longer says "Restoring".

- A card, row, calendar item, issue, timer entry or quick-added row made in a filtered view gets the value of that filter, so it stays in view. On a board filtered on an assignee a new card is assigned to that person, and a task list filtered on someone makes tasks for them. A filter that only compares or searches, such as “more than 3”, changes nothing.

- Deleting rows in a table moves them to the Trash, with everything below them, such as subtasks, and undo puts them back in place at once. Before, undo brought back only the row itself. If you may not use the Trash of the drive, a row with something below it is deleted only after you confirm that it is permanent.
- Tasks can have subtasks. Add them on the task's own page or in its open row, tick, assign and reorder them there; My tasks, the Task list view, the board and the table show how many are done, and in the two lists that count unfolds them. Subtasks of a repeating task start over each round, and closing a task takes its open subtasks out of My tasks.

- Sign in with Microsoft (work and school accounts), where the account service offers it.
- `@tomic/lib`: `store.disconnect(false)` closes the connection without remembering it, so a next store on the same origin still connects.

- Making a new drive asks where to keep it: on this device, or on one of your servers. It starts with your last choice, not with the server of the drive you have open. With one possible place it is made at once, as before. Cloud Server is in the list where your account service sells it: the drive is made on this device and its Sync page opens, where you decide whether to turn it on. Nothing starts and nothing is paid before that. The Flutter app offers your servers too, and says so when a server does not take the drive.
- `@tomic/lib`: `store.createDrive(name, { server })` makes a drive on that server while the store stays connected to another one. If the server does not accept it, `createDrive` throws and nothing is kept.

- The search page and Cmd+K show a task's circle, open or done, with its project, progress, due date and who it is assigned to, instead of all its fields. A card no longer shows an identifier as the kind of a resource.
- Dialogs fit on a phone: they stay above the on-screen keyboard and clear of the system bars, a long title is shown in full, and only the content scrolls. In the Flutter app this includes the Reassign dialog.
- My tasks is more compact on a phone, also in the Flutter app: a task takes its title and one line with the project, progress and date, with the buttons to reassign and time it beside them. Check-ins without a count and linked edits are on the task's own page there.
- My tasks opens on your last choice between This drive and All drives, also in the Flutter app. When this drive has no tasks for you, a button shows those of all drives.

- The menu of someone else's comment has **Report comment**, where the app can send feedback: you see what is sent and it goes to the Atomic team only when you press Send. The actions of a message are always visible on a touch screen.

- **Create key** makes a separate key for a script or service, such as a GitHub Action, with rights on one folder or drive: read only, read and add, or read and edit. Its secret is shown once. It is in the account settings, where "Connected apps" is now called **Apps and keys**, and in the share dialog. Revoke also takes away the right to add, and keeps going when a key has more than 500 items. A key or app leaves the list by itself once, for every place it was given, a server that holds the place confirms it. Otherwise it stays with the reason, and you can remove it from the list yourself.
- `@tomic/lib`: `grantAgent` takes a level, `'read' | 'append' | 'write'`, instead of a boolean, and returns the targets the server does not know yet. `grantsTo` also reports `append`. `revokeAgent` removes `append` too, repeats until nothing is left, and has the servers confirm it. `known` takes places with their server, the server that holds such a place now is asked too, and the report names what is `unreachable` or `unlocated`, with `complete: false` when it could not be sure. `readServerSnapshot` takes an optional server. New: `publishKeyName`, `isGivenGrant`, `levelOfGrant`, `grantedPlaces`.

- The menu of a column on a board now does everything you expect of a column: give it another name, color or emoji, move it left or right, add a column next to it, and delete it. Deleting a column keeps its cards: they move to “No status”. On boards with the shared statuses (Todo, Doing, Blocked, Done) a new name or color applies to that table only, in every view of it. Todo, Doing and Done cannot be deleted there, because completing and timing a task use them.
- “New tasks start here by default” in that menu is a choice with a check mark, instead of “Stop starting new tasks here”.
- Deleting an option of a select column asks first, says how many rows have it, and clears it from those rows. Before, they kept pointing at a deleted option.

- Choosing a template on the New page makes the table at once, without a dialog. Rename it on its own page. The descriptions and the AI suggestions on that page are in the language of the app, no longer always in English.
- The Household chores template opens on Routines, which is now its first tab.

- Opening a link to an app, or to a table with an app tab, works while another drive is open. The app looked for its data in the open drive, so it could not find it.
- An app from someone else's drive asks once before it opens.
- An app asks again when its code changed since you last opened it, unless you changed it yourself in this browser, starting from code you had opened. An app of your own also asks the first time when someone else can edit it or made its last known edit. The same holds for **Refresh** on an app that was updated while it was open, and that bar now also shows for an app outside the open drive.
- `@tomic/lib`: `StoreEvents.AppCodeSaved` and `Store.notifyAppCodeSaved` tell which code this page saved for an app and, for an edit, which code it replaced. `publishZipRelease` also returns the package's `ui.js` as `code`.

- Assigning is simpler, mostly on a phone. With up to six people to choose from the window lists them, without a search field, and **Invite someone else** takes an email address or Atomic ID.
- Assign a task to someone by typing their email address. The app first says what they get access to: only this task, or the whole drive when no server hosts it. They are assigned once they accept, and until then the task shows that they are invited. With an atomic.place account the app mails the invite, otherwise you send the link yourself.
- `@tomic/lib`: `taskSchema.properties.invited` lists the open invites of a task.

- `@tomic/lib`: `queryLocalDb` asks the database that is attached now when the local database was replaced or detached while it was opening. It failed with a warning before, for instance right after creating a drive.
- A table whose columns are still loading, or could not be loaded, says so and offers **Retry** instead of showing only row numbers. A column that arrives later appears by itself.
- Repeating tasks can count from the last time they were done: choose **A week after the last time** (or a month, three months, a year) under Repeat. Water the plants on Sunday and the task is back next Sunday, not on Monday. A completed one shows when it returns, and its history the days between check-ins. Doing it early or late moves the next date, and you can log a time from before the task repeated. Existing tasks keep following the calendar. An older version of the app treats such a task as a calendar one.
- A new task gets its date from the same menu as existing tasks, so it can repeat from the start, also a week after the last time. This goes for the form above the list, the + beside each group and new routines. Today, Tomorrow and Next week are still remembered; a specific date or a repeat is only for the task you are adding.
- `@tomic/lib`: `isResourceDone` takes `from: 'last'` for a task that repeats an interval after the last time, `routineProgress` and `currentRoutine` return `due`, and `dueAfter` and `routineEntries` are new. `scheduleValues` gives the properties of a new task with a date or a repeat.

- In browsers without Web Locks or OPFS, saves to a server wait briefly for the connection and stop if the account or destination changes.
- When the tab managing local storage closes, the next tab keeps its database lock during a slow startup.
- Local drives wait for their own index on startup and keep list queries on this device even when another drive has a server connection.
- Restoring a Cloud Vault snapshot checks that it belongs to the selected drive. Profiles included in the backup no longer count as missing documents or get rolled back with the drive.
- Waiting edits belong to a drive and follow it when the drive gets another server. Choosing another server does not redirect them. Edits that waited since an older version find their drive again (a profile change follows your personal drive), and the Sync page says why an edit cannot be sent and offers to connect to the drive's server. If that server is gone, the server you are connected to can take the drive over with “Switch”.
- If a document arrives before its attachment, `save()` throws `SaveQueuedError` and reconnecting retries the upload. A file the server refuses, such as one that is too large, is no longer sent over and over and is named on the Sync page. The message about it names the file and says what to do. The server card says “Changes pending” instead of “In sync” while an edit or file of the drive has not been delivered.
- Connecting a drive to a server waits until the server has every document and attachment, also for large files on a slow connection. Tabs share local drive choices.
- A drive that its server refuses can be made local again when it has a queued delete.
- With a drive open in two tabs, an older read of the local database no longer undoes an update that the other tab just stored. It could make “Sync this drive with this server” fail to turn off with “could not download 1 item(s)”.
- A drive opened in another tab right after it was made no longer sometimes says “This drive could not sync”. A server update that arrives before the document it belongs to has loaded now waits for it.
- `@tomic/lib`: `OutboxEntry` has two new fields, `drive` and `queuedFor` (older stored rows are still read). New: `Store.routeOf`, `Store.heldRoute`, `Store.isDrainOwned`, `Client.hasBlob` and `Client.putBlob`. `WSClient.fetchBlobs` no longer takes `verifyOnly`, and keeps a file that arrives after the timeout.
- Cloud Vault keeps the choice to back up that was made in v0.41.5 and v0.41.6 on self-hosted sites. One document that was moved from another drive no longer stops a rollback to a snapshot; it stays as it is.
- The drive menu and Sync settings distinguish local storage, server hosting, paired devices and confirmed Cloud Vault uploads. Backup scheduling follows the drive that changed, even when another drive is open.

- Checkboxes look the same everywhere, also in the Flutter app and on the watch: round and green for completing a task, square and blue for everything else.

- The Flutter app opens the Reassign dialog of a task over its own home. If the task could not be reassigned, the dialog's page stays until the reason has been shown.

- The search page says so when matches may be missing, because very many items contain the words you put in quotes or left out, and suggests adding a word. `@tomic/react`: `useServerSearch` returns `incomplete`; `@tomic/lib`: `Store.search` has an `onIncomplete` callback.

- Get started: the tasks to try are now a checklist in the "Start here" document, under "First steps" and "Discover more". Press one to open it; it is the same task as in My tasks and is checked off in both. New accounts no longer get a separate Tasks table, and My tasks no longer unfolds by itself. On a phone, Get started opens the menu first, with "Start here" at the top. Existing accounts keep their list.
- The task of a checklist item or comment no longer shows below its document in the sidebar.
- The tasks in Get started open what they are about in one click: Register with email opens the register dialog, Invite someone the Share dialog, and Make a table, Make a form and Send a message their own dialog or page. They used to point at a button to click next. Registering now comes before inviting.
- Making a form no longer checks off "Make a table", and your name no longer disappears from the sidebar after a reload before you have an account.
- "New message" says so when nobody else is in the drive, with a button to invite someone. The drive label "Local" is now "On this device", the New Table dialog and the step that asks your name have clearer labels, and the AI panel says to set up a model instead of naming an API key.
- Sharing a drive that is not on a server shows one calm line about when invited people can open it, instead of a red warning.
- "Get the desktop app" opens atomic.place/app, with a download button for your system, instead of the list of files on GitHub.
- Accepting an invite works on a small phone: nothing falls off the screen any more. The step for your name and picture is headed "How others see you". A new account's secret is shown in the page instead of in a dialog, and says what to do with it: copy it and save it in your password manager. A button there asks your password manager to save it, and the sign-in field accepts the saved secret from it.

- Signing an app in to your account no longer says "This account has no backup yet" when the account service refused to answer, for example after too many requests. It shows the real reason, and so does the sign-in screen.
- The page that signs an app in to your account opens when another tab of the site is using the local database. It used to stop at "This browser could not open local storage".

- Sharing a drive that is on no server no longer offers a usage limit, which made copying the link fail. The invite page says the inviter needs Atomic open, since that can now be the Flutter app as well as a browser.
- New forms no longer show the identifier the app made or fields the server calculates, and a resource made from a link with `parentSubject` (a new chat room in the Flutter app) lands in that drive instead of outside it.

- Tables whose columns are defined on another server, such as the ones Syncables makes, show their columns again instead of none.
- A filter on a field that is not a column of the table shows the name of that field instead of "Unavailable column".

- On a server without an account portal, "I already have an account" on an invite now asks you to sign in and then accepts the invite. It used to open account settings and drop the invite. (#3163)
- Opening an invite you already accepted, for example on another device, opens and saves the drive it belongs to, also for an invite to a folder. Before, only an invite to a drive itself was opened, and the drive was not saved to your list. (#3162)
- Someone who can read part of a drive but not the drive itself now sees the current version of those resources after a reload. The copy stored in the browser was never refreshed, because that drive gets no live updates. (#2995)

- The New page finds apps and services: search for one by name, such as "github", to install or connect it there, also in a drive without a server ([#1867](https://github.com/ontola/atomic-server/issues/1867)). Experimental apps and services are marked as such and are only listed for a search by name. Get started has a new task, **Connect an app**, which opens the Apps page with every app in view.
- Switching drives updates the sidebar and open lists from the same selection. Collection queries in React now respect the option to include trashed items.
- `@tomic/react`: `useCanWrite` rechecks when the write rights, parent or drive that it consulted change. It keeps its last answer during that recheck, never for another resource or agent. `useCollectionPage` returns no rows for a new query or page until they have loaded, instead of those of the previous one, and accepts `undefined` while a query loads. New: `useAllMembers`, with the same rule. `useCollection` also reloads when the agent or the current drive changes and follows `include_trashed`.
- Opening an older document stops before editing it if a referenced block could not load. Editing controls follow the current agent’s write access.
- Re-created documents keep their own commit history. Sync counts a scheduled, saving and queued edit to the same resource once.
- Large local collections share page loads and bulk queries. Live lists update only changed rows, search results release old queries, and canvas undo history uses less storage.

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
- `@tomic/lib`: `createAppShell` makes an app without a table and `setAppTables` names the tables it works with, for an app that is made together with several tables. Its view finds them as `(await store.getData()).tables[key]`. `reissueAppKey` gives an app whose key is gone a new identity.
- An app's view has `store.getColumns(rowClass)` (a table's columns by shortname) and `store.getRows({ table, rowClass })`. A value set while an earlier `save()` is still on its way is kept for the next one.
- Table columns start as wide as their kind of value and heading need, instead of all equally wide, so more of them fit on the screen. Widths you set yourself stay.
- The totals under a table are filled in every view of a drive that no server hosts. They showed a dash after switching to another view, and where a count was 0.
- The totals, dashboards, choices in a form and the buttons on an empty drive are in the language of the app. An assignee without a name shows as You or Someone, and computed numbers follow your language's decimal sign.
- Reloading a table in a drive that no server hosts no longer loses columns. When the connection to a server opened while the page was still reading from this device, `Store` asked that server too, and its "not found" replaced what had just loaded. A local read slower than its deadline had the same result. No data was lost.
- Apps: **Connect** and installing a packaged app now work in drives that are not on a server, which includes every drive that only has a Cloud Vault backup. The app is stored in the drive itself, so it also comes back when the drive is restored. Before, Connect there ended in a raw "DID Resource … not found locally" error. A package with server code still needs a drive on a server, and says so. Pausing, revoking or uninstalling such an app stops it there too, also where it is already open, and an update or uninstall removes the old copy of its code from the drive. An app cannot change what is installed: its code, grants, status or agent.
- Community apps and **Upload App** are hidden in a drive that no server hosts: they put the app on a server that does not have the drive.
- Apps you made or installed in a drive that is not on a server now open in the web app. They stayed blank, because the page's Content-Security-Policy blocked their code.
- Apps you made in a drive that was not on a server can save again after the drive moves to one. The app gets a new identity at its first change there, and the earlier one loses its rights when the server takes the new key right away. If the key arrives later, the earlier identity stays listed in the app's rights (its secret was never kept, so nobody can use it) and an open app reloads once.
- `@tomic/lib`: `publishCatalogPackage`, `installCatalogPackage` and `updateCatalogPackage` handle a drive no server hosts (`Store.isUnhostedDrive`): they store the view-only package as a `Release` in the drive. New exports: `deviceReleaseSource` and `deviceViewClasses` (both only for an active Installation), `requireActive` and `removeDeviceRelease`.
- `@tomic/lib`: `readConnectionSubjects` reads a drive no server hosts from this device (new: `Store.localDriveSubjects`), and throws when the local database cannot answer instead of returning an empty list.

- A first visit shows the sidebar and the page sooner. In a browser with no local database yet, reads and lists go straight to the server instead of waiting until that new, empty database has opened, and the sidebar takes one request. The app's own code is downloaded before the database's WebAssembly. Nothing changes for a browser that has been here before: its local database still answers first.
- After signing in, the drive opens before the personal drive is prepared, and signing in no longer saves the list of drives when nothing changed. A drive that arrived before a new local database had opened is stored in batches: 1 second instead of 12 for 300 resources.
- Signing in on a link to a private resource opens the drive that resource lives in. The resource itself was taken for the drive, so the sidebar listed only what was inside it.
- `@tomic/lib`: `Store.setClientDbIsNew` declares that the local database did not exist before this page load, `Store.serverAnswersFirst` says whether a read asks the server first, and `Store.revalidate` brings a resource that is already shown up to date. `Store.parseMetaTags` returns the subjects it added. A nested resource in an HTTP answer without its Loro history is no longer added to the store, and the `incomplete` mark of a partial copy no longer ends up in a resource's Loro document.
- Signing in on a link to somebody else's drive no longer turns on a Cloud Vault backup of that drive, and it now reports a personal drive that cannot be made. A first visit falls back to the local database when the server does not answer within 5 seconds.

- The browser also asks before you leave while a pasted text or new row is still being saved, and while an edit is being signed. Those edits could be lost without a question. (#2013)
- Starting a timer with "One at a time" is faster in a table with many rows. (#2090)
- The "Verify your secret" step after signup now says so when you paste another account's secret or something that is not a secret, and lets you try again. It used to do nothing. (#2562)
- Settings > Security has "Check recovery": paste the secret you saved to test that it opens this account. It is only compared in your browser, and the date of the last successful check is shown. (#2562)

- The Flutter app now opens the full My tasks page with the drives on your device. New tasks go to the drive selected on Home, even after you view a task from another drive.

- Reloading or closing the page right after typing no longer silently drops your last edit. It is saved straight away, and the browser asks first when the edit is not stored yet. (#2013)
- Closing and reopening the Comments panel keeps your unsent comment. (#2009)
- Pasting, cutting, deleting or typing in a selected cell of a table inside a document no longer changes the document or replaces the table. (#2097)
- Pasting rows into a table fills Select columns when a cell holds the name of an existing option. (#2107)
- A computed duration whose end is before its start shows as negative (for example `-1:00:00`) instead of `0:00:00`, so the rows match the total. (#2024)
- Charts and breakdowns by a column with several values count a row under each of its values, not only the first. The groups can therefore add up to more than the number of rows. (#2026)
- Small results in computed columns no longer show as `0.00`: `0.003518` now shows as `0.00352`, in the row and in its totals. (#2030)
- "One at a time" in the Timer view also stops a running entry that a filter hides. (#2090)
- Totals of a live duration include running timers and count along with the clock, instead of dropping when a timer starts. (#2091)
- `@tomic/lib`: `store.hasUnstoredEdits()` and `resource.hasUnstoredChanges()` tell whether an edit exists only in this page's memory.

- Table edits no longer wait for the server. Closing a cell editor (Enter, Escape or moving to another cell) saves the edit right away instead of after the 200 ms typing pause, and new rows, pasted and cleared cells are done once they are stored on this device; the server receives them in the background, parents before children. If the server refuses one, the save status shows it. Without durable local storage the app still waits for the server. (replaces the local-first save part of #2857)
- `resource.save({ localFirst: true })` resolves once the edit and its outbox entry are stored together in the durable local database (receipt boundary `local-checkpoint`) and lets the outbox deliver it in the background; without durable storage it is an ordinary save. `store.createSaveScheduler` takes a `localFirst` option. A local checkpoint that overlaps the outbox's own checkpoint of the same resource now lands in order, and one cancelled by an acknowledgement no longer leaves a stale queue row that a reload would replay. (replaces part of #2857)

- Signing in no longer hangs in a browser that never shows the passkey prompt, such as one built into another app. After a few seconds you can cancel, after a minute it stops by itself, and you get the other ways to sign in, like your recovery code or secret. When you are signing in on another device, the code that device shows then works too, if your account can open the backup.

- In My Tasks, type a title in the search bar and press Enter or click New task to add it. With an empty search, New task still opens the form.
- My Tasks looks up the parent of a task on its own drive. If that fails, the task keeps its status and shows a single message with a Retry button.
- My Tasks and the sidebar show tasks from available drives first, with any loading errors and the Retry button below the list.
- A direct link to a task or chore opens the same controls as its table row. Review recent check-ins and edit the schedule without opening the underlying property list.
- Set Repeat from a task’s calendar or add the Repeat column to a task table. Choose a weekday for weekly tasks or set a date for monthly, quarterly and yearly tasks. Leave it on Any day for a flexible deadline. Add a Routines view to see recurring rows together, or start with the Household chores template. Open Check-ins on a routine to see who did it, record a skip or add an earlier time. Goals count visits or quantities together or separately for each person. A new period starts fresh and keeps the history. A check made in an older version of the app does not count once a task has this history. If two devices each make the first check-in on an existing repeating task before they sync, one of the two entries is lost.

- `@tomic/plugin`: a view can read and control its plugin's background work with `store.execution('state' | 'enable' | 'disable' | 'start' | 'cancel' | 'claim' | 'release', args?)`. `enable` is asked of the person in the app's own dialog, which says what the plugin may do unattended. The dialog names the connected service ("Notion") rather than the package, keeps the choice to change things at the service in view on a phone, and is translated (nl, de, fr, es, id). See [Host ABI: Background runs](../docs/src/plugins/host-abi.md#background-runs).
- `@tomic/plugin`: a view can write and read a document's body as Markdown with `store.documents.setMarkdown(subject, markdown)` and `store.documents.getMarkdown(subject)`, and have the drive's server download a public `https:` URL into a File with `store.files.importFromUrl({ url, parent?, filename?, mimeType? })`. `store.documents.read(subject)` answers `{ markdown, version }`, and `setMarkdown(subject, markdown, { ifVersion })` fails with the code `conflict` when the body changed since. Images, tables and note blocks (`> [!NOTE]`) survive; other tags stay text. They need a drive hosted on a server. See [Custom Views](../docs/src/plugins/custom-views.md#documents-and-files-from-elsewhere).

- Export to CSV works on a drive no server hosts (a Cloud Vault drive): Download saves a file made on the device instead of opening an error page. `@tomic/lib`: `store.exportCsv(subject)` makes a Table's CSV in the local database (`ClientDb.exportCsv`), and `store.exportsCsvLocally(subject)` says when the export dialog uses it. (#1978)
- `@tomic/lib`: `store.semanticSearch` on a drive no server hosts searches the local text index and returns the matching text as the chunk, with no `/vector_search` request; a question that has no single resource holding all its words is ranked by how many of them a resource holds. `store.semanticSearchIsLocal(parents)` tells when; the assistant's `semantic_search` tool then describes itself as a word search. (#3136)

- Large lists show "1000+" when the server stopped counting them (`totalMembersIsLowerBound`), in the usage cards and the page count of a collection page ("1 / 34+"), and next still pages on past the counted items. `@tomic/lib`: `Collection.totalMembersIsLowerBound`, `formatMemberCount` and `lowerBoundTotal` (a list grows past the count as it loads pages, and ends at the last member).

- When this device has a drive or item that the server does not have, a change to it no longer shows the same error toast after every edit and page load. It is said once, in plain words: the change is kept on this device, and the Sync page offers to connect the device that has it or to discard the change. `@tomic/lib`: new persisted `OutboxEntry.serverLacks`.

## [v0.42.2] - 2026-12-23

## [v0.42.1] - 2026-12-23

This release also contains everything under v0.42.0 below, which was never published.

- Set Repeat from a task’s calendar or add the Repeat column to a task table. Add a Routines view to see recurring rows together, or start with the Household chores template. One check completes the period for everyone assigned.
- `@tomic/lib`: `isResourceDone` takes a task's `repeat` value as an optional third argument, so a repeating task is only done in the period it was checked in. `frequency`, `frequencies`, `periodEnd` and `localDateKey` are exported too.

- `@tomic/lib`: the database worker passes the message of a WASM panic to the page (a `wasm-panic` worker message, from the WASM panic hook through `globalThis.__atomicWasmPanic`). The `ClientDb worker crashed` error, and the error of a request that trapped, end with `(panicked at <file>:<line>:<col>: <message>)`, and the page logs `[ClientDb] the local database worker panicked:`.
- The embedded page can show one resource on its own (`?lock=1`), and keep a web demo's documents in the tab (`?host=memory`). Calls show whether they go through the LiveKit server or directly between participants, and can be recorded.
- A mention in a comment or chat now shows up as a notification.

- Installations: Pause, Resume and Install show "Saving…" until the server has confirmed the change, and the status badge keeps the old status until then. The new status used to show at once, so a reload in the second before the server had it showed the old status again for several seconds (the change was not lost: it is sent after the reload).
- Signing in with email no longer ends in an error when the account service wants a bot check first, which the app cannot show. The service's sign-in page opens in your browser with your address filled in, and the app continues by itself once you are signed in.
- `@tomic/lib`: while `WSClient.receivingPull` is true, `Store` posts commits over HTTP instead of the socket, where `COMMIT_OK` arrived behind the pull, timed out after 10 s and the commit was posted again. The database worker no longer runs pulled states, envelope imports and search indexing in its one queue: they run 200 states at a time when no other request is waiting (and one step about every 250 ms when requests keep coming), so reads and `putLoroSnapshot` / `putResourceWithSnapshot` writes (the save checkpoint) are answered between them. Other requests keep their place: after the pull work that arrived before them, before what arrives later. The 150 ms pauses between envelope and search-index slices are gone. After a bulk pull, resources that were opened while their state was still queued are merged from the local database (`Store.mergeFromLocalDatabase`).
- Lenses cannot derive rights or hierarchy properties (`read`, `write`, `append`, `parent`, `retention`, `drive`, `isA`, `subject`, `publicKey`): `lensId` and `ensureLens` throw for them, and the store does not apply such a lens. New export: `NOT_DERIVABLE`. A local database that holds such a lens, or that removed a lens, checks its stored rows once, in small steps between requests.
- `@tomic/lib`: the WebSocket client lists `envelope-refs/loro-1.18` in its `HELLO` (`CLIENT_CAPABILITIES`). A server that knows it sends each signed commit in a drive sync as a short reference, which the local database (WASM) rebuilds and verifies. A test drive of 16 large folders made in a browser took 10.1 MB to pull and now takes 3.2 MB.
- `@tomic/lib`: creating a resource signs its content as a Loro update (`doc.export({ mode: 'update' })`) instead of a snapshot. The server and the browser export an update to the same bytes, so a creation can travel as a reference too; a snapshot compresses differently in the browser's 32-bit Loro. Resources created earlier keep their signed snapshot and still arrive whole. A document restored without its history still signs a snapshot.
- Installing a packaged plugin no longer adds items to the drive's sidebar and drive page: the Release it runs and that Release's package zip are hidden like its Installation (the Apps panel reaches them). What a plugin creates for you, such as a connected service, still shows.
- Apps: a service's Connect button no longer reuses a revoked Installation of the plugin that connects services; it installs the plugin again, through the review. When that Installation is paused, Connect says so and opens it to resume.
- My tasks opens instantly with the tasks it already found, and refreshes them in the background. It used to show placeholder rows and "…" counts on every visit until each drive answered again.
- `@tomic/lib`: reads no longer queue behind a drive pull on the WebSocket. From a `SYNC_DIFF` that announces pushes until the last `SYNC_PUSH`, `WSClient.receivingPull` is true and `Store` fetches over HTTP. A collection whose local database is not ready asks the server as soon as it connects (`Store.onceServerConnected`). Client telemetry: `ClientOpBreakdown` gains `wait`, `hidden`, `stall` and `behind` (KB); WebSocket requests count from before `AUTH` and split into `wait`, `server` and `local`; a timer-lag sampler reports `longtask` where the browser has no long task API; the worker's `init` counts as the new `clientdb.open`. New exports: `pageClock`, `sincePageClock`.
- `@tomic/lib`: client timing telemetry (`client-telemetry.ts`). The library counts how long resource fetches, list loads (with their server, local database and queue parts), commit acknowledgements, local database calls and long tasks take, and sends a histogram and the slowest few to `POST /telemetry/client` about once a minute, only to a server whose `AUTH_OK` lists `client-telemetry`. A local database query result carries `timing` (`queueMs`, `workMs`). New exports: `recordClientOp`, `startClientOp`, `setClientTelemetryAppVersion`, `flushClientTelemetry`, `clientTelemetryEndpoint`.
- Feedback, "Report this error" and "Report AI chat" are hidden when this install cannot send reports, instead of opening a form that says it cannot send. When sending fails (an ad blocker that blocks Sentry, for instance), the form offers a link that opens an email to info@ontola.io with your text filled in.
- `@tomic/lib`: a refusal (`Unauthorized`, `Not found`) that answers a GET after its 10 s timeout replaces the timeout's transport error on the resource instead of being dropped (`Store.applyLateReadError`).
- Starting the app shows one loader: the orbiting mark with one line under it, on the onboarding's background, in light or dark as your system or the app's setting says. Checking local storage and loading your account no longer show their own cards or spinners. The welcome screen is the mark, the wordmark, a one-line tagline and two buttons, and a storage problem shows the same layout without a card.
- Apps: each integration-proxy service card has a **Connect** button. It installs the catalog plugin that connects services (or reuses the drive's Installation) and adds a resource for the service to the drive root, which the plugin's view takes over. Services are listed only when the catalog has such a plugin (an entry with `service-class`), and the cards no longer link to the OpenAPI document.

## [v0.42.0] - 2026-12-20

- Search finds AI chats by any saved message, not only chats opened in this session: it reads the most recent chat pages, and "Search older AI chats" reads further back. The result shows the matching message and opens the chat at it. Press ⌘F or Ctrl+F in an AI chat to step through matching messages. (replaces the rest of #2977)
- On a server with a home drive (atomicdata.dev), opening or reloading any page other than `/`, such as `/ontology/core`, now shows that drive in the sidebar and breadcrumb. Before, the sidebar was empty and the drive had no name until you opened `/`.
- A live meeting can transcribe a conversation from your phone’s microphone, or a call from your microphone plus the audio of a shared tab, window or screen. Recording starts and stops are posted in the meeting chat. A level dot per input shows that it works, with guidance if the microphone stays silent. Everyone who opens the meeting sees a banner while someone records, and a publicly readable meeting asks for confirmation before listening. The transcript is kept in its own resource under the meeting, not in the meeting itself, so its editors can delete it for real with Delete transcript. It shows “You” for your microphone, the recorder’s profile name for other readers and “Others” for shared audio. Each meeting asks you to confirm you have permission to record. Review draft minutes before adding them to your notes. Meeting controls now share one row. (replaces the web part of #2959)
- Choosing an action in the desktop search panel that the main window cannot run on its current page now says so, instead of doing nothing.
- Signing in on the web to a drive someone else hosts (you are a member, not the one who pays for it) now finds the drive's server from the drive itself, as the desktop app already did. Before, only drives your own account had placed on a server were found. (replaces #2128)
- When you change local databases, the browser checks empty tables against the server until the new database has synced. A failed local write or a pending upload no longer appears as a completed drive sync, and a late answer to an earlier sync can no longer mark a newer one complete.
- On a desktop app without an account service (a self-built install), sign-in does not wait for an account: it opens or creates your personal drive as before. If opening your drive fails, the step that follows now says why.
- Desktop sign-in checks for a hosted drive before restoring a backup. If the account check fails, retry without entering your secret again. Pairing and manual server details stay under a separate option.
- An account check that is still running or failed no longer counts as an empty Cloud Vault during sign-in. Existing local workspaces still open immediately.
- An edit the server keeps refusing for a reason the app has no name for is no longer resent without end (one browser sent the same refused edit about 20 times a minute). After about 90 seconds of refusals it stops, keeps the change on this device and says it could not be synced; a new edit or a reload tries again. Edits that get no answer, because you are offline, the connection drops or the server is busy, still wait and retry as before.
- An edit the server keeps refusing as depending on changes it does not have is no longer resent without end (one edit was resent about 250 times in two hours). After the retry with the whole edit history is refused too, the app fetches the server's copy once, keeps your unsent changes on top of it and sends them again; if it cannot tell which changes are yours (for example on a copy restored without its history), it stops and says the change could not be synced.
- `store.findByLocalId` reads an unhosted drive from this device instead of asking the server's `/query`. On a hosted app such as app.atomic.place, which has no node behind it, opening Getting started logged "Could not parse JSON" errors, and on a node that does not host the drive the onboarding board was never found.
- `store.findByLocalId` also reads the resources it finds on an unhosted drive from this device. A board that was only in the local database (a drive restored from Cloud Vault on a new browser) was fetched from the server, so on a hosted app with no node behind it Getting started logged "[atomic] null is unreachable".
- The "private drive" is now called your "personal drive" everywhere in the app, and its badge in the drive list and on the drive page says "Personal" without a padlock. Any drive can be private; this one holds your own drive list, favourites, notifications and chats.
- The drive list always includes the drive that is open and the server's home drive (`ATOMIC_HOME_DRIVE`, such as the root of atomicdata.dev). The drive you signed in on was missing from it.
- Signing in from the account menu while viewing a drive (such as atomicdata.dev) keeps that drive open, instead of switching to your own.
- The drive list, drive settings and drive page name the server that hosts a drive, such as `atomicdata.dev` or `192.168.1.20:9883`, where they used to say "Remote". Its tooltip names the server too. "Remote" remains only when the app knows no server for the drive. A server the app connects to by IP address or `localhost` is named after its computer, such as `IRO`, when it reports that name. (#3018)
- The floating desktop search panel now uses a small interface that sends queries to the main window. Opening it no longer loads another copy of the app or its WebAssembly modules.
- In-app and floating search now skip an extra render per keystroke. A matching title supplies the result hint, so the list can appear without opening the whole document for an excerpt.
- In full-page team chats, messages fade as they scroll past the title or composer. The first and last messages remain fully visible at either end of the conversation.
- Assign and Reassign share one inline search field. Start typing right away, or choose from up to five suggestions for the item's drive with the mouse or arrow keys and Enter.
- Both search palettes and the search page recognize consecutive words and numbers in titles across common separators. Repeated opens on this device break ties between similar titles.
- Both desktop search windows now query the active node once for multiple drives and keep results visible during typing. Search reuses unchanged chat text and skips document extraction for other resource types.
- Desktop startup retries the visible page after a local miss if discovery finds a host. Private time logs load from their own drive, even with a team drive selected. `RetiredReadError` distinguishes reads cancelled during a WebSocket switch from interrupted saves.
- The in-app and floating search windows now group quick replies into one list, keep keyboard selection on the same item and offer to create an assigned task from an unmatched query. `useServerSearch` accepts `resetOnChange` to clear stale results when a search changes.
- My tasks and its sidebar panel now show which drives or individual tasks couldn’t load. Retry checks only the failed reads. CollectionBuilder callers can opt into server errors with `build({ throwOnError: true })`.
- Search shows chats, tasks and documents in one ranked list. Short searches check title word prefixes. Longer searches also find text in locally loaded AI messages.
- Preview a recent item or search result in the floating desktop search panel. The main window handles search and prepares just the selected preview, so opening the panel no longer loads another copy of the app or its WebAssembly modules.
- Pause a running task from another desktop drive, even while that drive is connecting. Time entries and retries stay on your private drive’s server.
- Pause a running timer directly from the collapsed My tasks panel. Hover or focus the elapsed time to reveal the pause button.
- See current assignees above the discussion, even before the first comment. On tables without a visible Assignees column, the avatar beside the row number opens its thread. Newly saved rows show their discussion controls immediately.
- Desktop opens existing Cloud Server drives before offering an upload. If a chat is still unavailable after a retry, its notification stays in the inbox. Included AI sends app and form tools without recursive schema references.
- Choose a default due date beside New task in My tasks and Task list. Pick a specific date for one task without changing the default. Opening a task now keeps the controls in a compact bar above a single editable title.
- Add a Task list view to tables with task status and assignee fields. Use the plus beside a date group in My tasks or Task list to create a task with an editable due date.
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
- Accepting an invite to a folder (or another part) of a drive whose root you cannot read now opens that drive, instead of your own private drive. The drive is saved to your drive list, so you can switch back to it, and it goes by the shared folder's name; the sidebar lists the parts of it you can read. (#2992)
- A new table row that still misses a value its class requires is no longer saved when you leave it. It stays on this device with its warning marker until you fill in the required values, then saves. Before, the server refused it and every further edit on the row showed another error. (#2994)
- Dashes stay in place while you type a shortname in the New Class and New Property dialogs of an ontology: typing `my-class` no longer gives `myclass`. A trailing dash is dropped when you save. (#2993)
- A resource whose class a view-only package names in `viewClasses` opens in that package's view, in the app frame; `store.getData()` there returns `{ resource }`. App frames no longer set the legacy `allowfullscreen` next to `allow="fullscreen"`, which made Chrome warn.
- Apps can list the services your integration proxy offers: turn on **Show experimental apps**, and each service shows its name, description and a link to its OpenAPI document. Search matches all three.
- `@tomic/lib`: `parseCatalogPackage`, `publishCatalogPackage`, `installCatalogPackage` and `updateCatalogPackage` install a packaged plugin from a catalog entry (`plugin-package` and `plugin-package-integrity`); the Apps page offers such entries with the Installation review. Entries with `listed: false` are not offered there. Only view-only packages install from a catalog (`isViewOnlyRelease`); `setInstallationRelease` and `setCatalogProvenance` let an update land in one commit.
- Drive apps added as a tab on a table may write that table: adding the tab puts the app's agent on the table's write rights, and removing the table's last tab of that app takes it off again. Before, an app could only write under itself, so an app tab on someone else's table could show its rows but not change them. The host's write check (`isWithinApp`) follows those rights too, and `DriveApps` gains optional `grantTable` and `revokeTable`.
- A packaged plugin's page may write under a resource a person granted its Installation's agent (`isWithinApp` takes the agent from the Installation's `pluginAgent`), and a confirmed install or update in the Installation review refreshes the drive's custom views, so a resource of one of the package's `viewClasses` opens in its view without a reload.

## [v0.41.6] - 2026-12-17

- A reload shows the first page about 300 ms sooner: `ImportResolutionNotice` is imported directly instead of lazily, so it no longer suspends the first render of every resource page. (#2450)
- A query page opened while the local database is busy (a reload) no longer shows an empty list: a local read that came back after the server had answered put the previous visit's page back over the fresh one. A stored query answer now never replaces one already loaded.
- `LocalOutbox`: a `CAUSALITY_CONFLICT` refusal is no longer retried with backoff. The drain calls the new `onConflict` hook once per entry (`isConflictError` classifies it); the store refetches the resource, merges it into the local Loro doc and sets the local values of the properties the refusal names as dropped (`droppedPropertiesOf`) again, as a fresh edit. A second conflict parks the entry through `onBlocked`.
- Included AI skips blank and reasoning-only assistant turns when sending a follow-up. It keeps tool calls, results and model signatures with the replies they belong to.
- Paste an Atomic ID into Share, choose Read or Write and confirm to grant access directly. You can include email addresses in the same list when email invitations are available.
- The sidebar shows up to 50 visible items at a time. **Show more** expands the list in place, even on mobile. Hidden items and repeated updates no longer inflate the count.
- Search and the desktop launcher can create a meeting, document, table, folder or chat room in the current drive. Type `new meeting`, `nieuw document` or `nieuwe vergadering` and press Enter. The macOS launcher has rounded corners, opens directly in the search field and shows recently opened items from the current drive again.
- Desktop app on Windows: the window buttons now sit in the app’s own top bar, the separate title bar and menu bar are gone, Ctrl+R and F5 still reload, and no terminal window opens next to the app.
- Search and drive startup can share an in-flight read without an unhandled timeout. A caller that stops waiting receives a resource with a transport error while the live resource can still load. The store retries timed-out WebSocket reads on reconnect.
- Connect an app or agent shows the MCP address the hosting server advertises on `/server` (`mcpUrl`), when a gateway serves it under one shared address, instead of the server's own `/mcp`. The consent page (`/app/authorize-mcp`) also accepts a request from that address, and its `?server=` (the authorization server asking) no longer becomes the app's server the way a drive link's does (`serverFromEntryUrl`).
- A packaged plugin's view can be a table tab: a View whose `view-kind` is an Installation's subject renders the `ui.js` of the Release it pins, through the same frame as drive apps, with the full `store` API and integration-proxy access as the Installation's agent. Its code is shared by every Installation instead of being copied into each drive.
- Comments and chat messages can be assigned: a message's "More actions" menu has Assign… and Assign to me (the same picker as any resource), the message then shows its assignees and a done checkbox, and My tasks lists it and opens the comments at it. `assignEntry` makes the comment's task resource; an assignment notification of a comment reads "... assigned you a comment on ...".
- Chat composer: `/assign` (or Cmd/Ctrl+J) with `@` mentions and an optional plain date (`tomorrow`, `vrijdag`, `20 dec`) sends a message as an assignment with a due date (`findAssignCommand`, `parseDueWords`). `appendToChatLog` takes `prepareEntry`, whose fields are written into the entry in the same commit; `saveEntryTask` uses it to link the comment's task. An assigned comment's due date is shown and edited with `DueDateChip`.
- Drive settings list only the apps installed in that drive, instead of every drive's installations. A query on one property and value with a drive scope (`isA = Installation` in drive A, say) no longer returns matches from other drives, on the server or from the local database (#2944).
- Tables on phones: editing a cell in a row near the bottom of a long table no longer makes the on-screen keyboard open and close in a loop. When the grid shrinks for the keyboard, the row being edited is scrolled back into view (#2943).
- Documents: `/assign` in the slash menu (or Cmd/Ctrl+J on a line) turns the line into a checklist item and opens the Assign dialog (`openAssignDialog(subject, assign)` takes what a pick does; `assignDocItem`). `AssignableTaskItem` adds the `itemId` and `task` attributes to checklist items (not kept on Enter; `task` kept on paste only when this editor cut the item and it is no longer in the document); the `docTasks` extension draws the chip (`DocTaskChip`: assignee, `DueDateChip`, remove) and keeps the checkbox and the task's `completed-at` in step both ways. `focusComment` is now `focusItem` (`helpers/focusedItem`), for comments and document items. My tasks shows such a task as "Document · <title> · <drive>" and opens the document at the item, as does its notification.
- Documents: the `@` menu offers the drive's members first, with a person icon (`findDriveMembers`, filtered with `filterAgents` like `useDriveMembers`, ranked with `rankMentions` as in the chat composer). Mentioning a person in a document is told to them by the server as a `mention` notification that opens the document.
- Custom views can list the services the integration proxy offers with `store.proxy.platforms()`, and read a service's public API document with `store.proxy.document({ platform })`, both without a connection.
- Kanban cards show each assignee’s avatar and name. Select a person to open their profile.
- Table editors skip row headers on Tab and Shift+Tab. Open the calendar with Alt+Down in date and time fields, or type a local date and time directly in tables and forms.
- Table row numbers, checkboxes and comments stay in place on hover and selection. Click a number to open its row. A small dot marks unread comments.
- Desktop settings offer retry and remount after a virtual-drive final save fails.
- Connect an app or agent: a dialog in the AI settings and under Connected apps, in the web app as well as the desktop app, with the steps to connect Claude, ChatGPT, Claude Code, Codex, Cursor, Gemini CLI or another MCP client to the server that hosts your drive, a prompt to paste into the agent, and a live check that turns to Connected when the agent makes its first request. The server marks an issued MCP agent with `used-at` on its first call to `/mcp`. New guide: [Connect AI agents (MCP)](https://docs.atomicdata.dev/app/connect-ai-agents.html).
- A drive app shown as a table tab learns which saved View that tab is: `store.getData()` returns `view` next to `table`, so an app can keep settings per tab.
- A browser with local storage can use verified Property datatypes received when a drive connects or restored from Cloud Vault.

- Desktop sign-in can open an existing Cloud Server drive directly from its account or the hosting directory. Switching back to a local drive keeps its original server.

- Desktop keeps a personal drive on its local node during startup and labels it Local. When the local server is still starting, the drive waits for it without flashing a connection error or a restore prompt. Switching nodes no longer leaves cancelled requests as red errors in the sidebar and drive lists.

- Desktop opens Cloud Server drives on the server that hosts them, including shared drives. The first page includes the contents of the drive. The app keeps the local server available when you switch back and shows a retry option if it cannot load a drive.
- Desktop uses its embedded database by default and avoids an unnecessary browser storage error. Sync & devices shows the Cloud Vault host and lets you merge the latest backup into the local drive.

## [v0.41.5] - 2026-12-15

- A menu opened from another menu, such as Switch drive from More or search, stays open instead of closing at once. Resources opened by their own address count as recent items too, so search offers the last page of a query you paged through.
- Cloud Vault: when another tab signs in as a different account while a backup pass is pulling, the pass stops quietly instead of warning "pull failed".
- Local database reads no longer report an unresponsive worker while earlier queued writes are still completing; stalled reads retain their ten-second watchdog.
- New Article preserves failed drafts and retries renamed HTTP children at the corrected subject.
- Opening a drive before it becomes active now lists its children and counts its standard folders in the displayed drive.
- The class picker (for example "Resource type" of a new Relation column) also searches your other drives, so a table's row class is found when it lives in another drive than the one selected in the sidebar. Your own classes are listed before the built-in atomicdata.dev classes, and with nothing typed they come first in the order of your drives.
- Comments and chat: the `@` picker lists the drive's people first, as soon as they are found locally, with a person icon; documents from the search are added below when the server answers. The highlighted entry stays the same when they arrive, so Enter picks what is highlighted. A mention that was picked, deleted and picked again stores the last pick. Mentions of `atomic:` subjects link to the resource and show its current name. The first comment in a thread shows right after sending instead of after the server answered. A `mention` notification reads "... mentioned you in ..." and opens the comments panel when it was a comment.
- `signInAccountWithAgent` also works in the desktop and Android apps: it asks the account service for the session as a token (`POST /api/auth/agent?bearer=true`) and keeps it as the device token. An unlinked secret leaves the account signed out without an error. `openSaveWorkDialog('sign-in')` opens the dialog as a sign-in; `AccountSignInViaBrowser` takes `offerSecret`. `SyncProviderAccount` lost `onLinked` and its inline link form.
- After the local database gives up on a crashing worker, saves go straight to the server instead of waiting forever for a local copy: a new resource no longer stays queued in the tab only (and lost on reload), and creating one no longer shows "SaveQueuedError: Save is still queued" as an error. A queued save is never reported as an error, and creating a form carries on past one.
- Cloud Vault keeps backing up local and already enrolled drives when it cannot check another drive’s enrollment. It retries the check automatically.
- `@tomic/table-page`: `TableResource` shows a single centered `Spinner` until the row class, its columns and the view resources have loaded (capped at 3 s), instead of the grid with no columns and tabs named "...". `useTableColumns` returns `columnsLoading` and `useTableData` returns `schemaLoading`.
- A tab notices an account sign-in from another tab (such as the email verification link) when you return to it. Device linking names the account by its email and explains why automatic unlock failed above the secret field. The Sync panel shows which identity signed refused changes, groups those notifications per drive and offers a retry once access is granted.
- The peer-limit message also appears on drives without a hosting service. Picking a category in the assistant's `@` menu keeps the editor focused. Starting a conversation while offline now says the recipient could not be looked up instead of claiming they have no key.
- Web and desktop drive pickers and settings show when drives are loading or syncing. You can open drives as they arrive, and empty lists and search results wait for the sync to finish.
- Articles created in Atomic drives now get their own identifier. Creating an article, collection, dashboard or ontology with Enter respects a disabled submit button. You can type hyphens in an ontology shortname.
- Document history shows read-only text previews and word changes. Typing before and after a title change appears in order. Resizing keeps the selected version and tab. Restoring document properties leaves the text unchanged.
- Folder lists and grids share creation shortcuts and context menus. Keyboard users can switch layouts and appearance preferences with the arrow keys. Sharing options now use the selected language.
- The inbox, live notifications and notification pages use the same titles and navigation. Comment replies open the discussion, task assignments link to the resource, and notifications without a destination open their details.
- Narrow windows start with the sidebar closed. Opening or dismissing it leaves the desktop preference intact.
- Documents and meeting notes share an editor that hides formatting controls from readers and reports read-only access to screen readers. Anonymous readers can open public documents without attempting a live editing session.
- File pages, cards and thumbnails agree on preview size limits. Switching files clears the previous text and resets the choice to load a large preview. A failed download shows an error in the preview.
- Query results use a short title on the page, in the breadcrumb, browser tab, search results and previews. Recent items group pages and sort orders of the same query and reopen the last one visited.
- Collection cards and tables share paging controls and the V shortcut. Sorting returns to the first page. Wide tables scroll independently of the page.
- Edit, Data, History and Permissions accept a resource address or a copied Atomic link. Permissions align the read and write columns at narrow widths. Data distinguishes unsaved edits from changes waiting to sync and keeps the selected format when requests overlap.
- Escape cancels a breadcrumb rename. Narrow desktop windows keep Back and Forward. Switch drive works in all languages and the drive switcher, settings and search group alternate addresses for the same drive.
- Drive settings accept copied Atomic links, flag invalid addresses and keep saving or forgetting a drive separate from opening it. The private drive keeps its name in the breadcrumb. The narrow sidebar closes when opening drive settings.
- Sidebar links, folder toggles and keyboard drag handles work independently. Escape restores expanded folders after a cancelled move. Opening the current resource dismisses its preview without repeating navigation.

- Property names in the row dialog and on a resource page are muted links to the property, without the extra open-in-new-tab icon after each name.
- Right-click on a Kanban card opens the resource menu again. The board on the web is now a sandboxed catalog view, which had no way to ask for the menu; collection views get `collection.openMenu(subject, at)`, and a right-click on a row marked `data-atomic-subject` opens it.
- A table row's dialog has an Open as page button and a More menu (the resource menu, which now shows above dialogs), an editable title, and the same property list as the resource's page: labels by property name, no border, and two columns whenever the dialog has room, also on a laptop.
- A resource's default page lists its properties like the row dialog, and shows Add icon / Add cover on hover on the class line instead of on a line of their own.
- Anything can be assigned, not only task rows: every resource you may change has "Assign…" (the agent picker), "Assign to me" and, once it has assignees, "Mark done" / "Reopen" in its menu and Cmd+J. A task's status decides whether it is done; anything without a status is done by the new `task/v1/completed-at` (a timestamp any resource can carry), which a status of Done also stamps and another status clears. My tasks lists anything assigned to you that is not done, a message by the start of its text.
- Table filters on an Agent column (such as Assignees) can match "me", whoever is viewing, so one view shows each person their own rows. New Issue tracker and Project tasks tables get an "Assigned to me" view next to Board.
- Property tables show a status or tag pill whole and centred on its line; it was cut off at the bottom and got a needless "Show all" chevron.
- An Agent list such as a task's assignees has a one-click "Assign me" in the property table, shown while you are not in the list yet. Rights (`read`, `write`) are left to the Share dialog.
- The Agent picker in the property table offers you first, then the people with rights on the drive, and finds them by name; it offered only app identities and found nobody by name, because people's agents live outside the drive it searched. App identities come last there and in table cells, and the picker no longer offers to create an Agent from a typed name.
- `@tomic/svelte`: built and tested with SvelteKit 3 (`@sveltejs/kit` 3.5, `@sveltejs/package` 3, `@sveltejs/vite-plugin-svelte` 7.3, Svelte 5.61). The package itself is unchanged for apps on SvelteKit 2; its config moved from `svelte.config.js` into `vite.config.ts` and its demo routes import `#lib/...`. The `sveltekit-site` template of `@tomic/create-template` moved to SvelteKit 3 as well: `svelte.config.js` became options of the `sveltekit()` plugin, `$lib` became `#lib` (declared under `imports` in `package.json`), the `PUBLIC_*` variables are declared in `src/env.ts` and read from `$app/env/public`, the error page uses `$app/state`, hook types come from `@sveltejs/kit/hooks`, and `vite-plugin-top-level-await` (with its `@swc/core` pins) is gone because Vite 8 keeps top-level `await`.
- Cloud Vault: a checkpoint export returns `contains`, the earlier checkpoint numbers it holds, and `backupDrive` publishes it with the coverage. `VaultStorage` shows snapshots as one line (count, size, and the latest as today, yesterday or its date, `toDayOrDate`); `formatBytes` follows the interface language and keeps number and unit together; the per-snapshot list and `deleteVaultSnapshot` are removed, as the control plane now removes superseded snapshots itself.
- Cloud Vault: `vaultPullPlan` takes `unsupersededCheckpoints` (`GET /state`'s `unsuperseded_checkpoints`, now on `VaultDriveState`), and `pullDrive` passes it, so a pull with nothing else to fetch catches up on one old checkpoint per pass.
- Local network access: `@tomic/lib` holds back requests that data makes to loopback, private-range and `.local` addresses from a public page until the person allows that origin (`holdLocalNetworkRequest`, `grantLocalNetworkConsent(urls)`, `hasLocalNetworkConsent(url)`, `allowedLocalNetworkOrigins`, `heldLocalNetworkOrigins`, `onLocalNetworkChange`, `localNetworkSafeUrl`). Consent is a list of origins in localStorage (`atomic.localNetwork.allowedOrigins`); the earlier single flag is ignored. `isLocalNetworkHost` also counts `0.0.0.0`, `[::]`, `fc00::/7` and `fe80::/10`, like Chrome and the WASM guard. The Store holds such subjects with a transport error and fetches each once its origin is allowed; `BrowserPeerSync` waits for consent to the signalling service's origin (`onLocalNetworkChange`, no polling) before dialling it; `useBlobObjectUrl` shows a content-addressed download from a local node via the connected server. The connected server is never held. The WASM client database no longer fetches an external subject on a loopback, private or `.local` host when a public page reads it (that read went out from the worker, unguarded, and was the prompt's main trigger). The data-browser shows `HeldLocalNetworkNotice`, which names the held hosts and allows only those; the Ollama notice allows only Ollama's origin (`LocalNetworkNotice` moved to `components/`).
- Desktop app: the sign-in check (`evaluateServerReconciliation`, `connectHostedDrive`) no longer repoints the store away from the embedded node, and on the web its repoint is stored as inferred, not chosen. `serverURLStorage.chosenOverEmbeddedNode()` decides which stored server outranks the embedded node at launch and ignores a cloud node of the account service (`isAccountServiceNode`), which heals installs that 0.41.4 left pointed at one. The Cloud Vault restore check on the desktop asks the embedded node (`embeddedNodeHasDrive`) instead of the store's server.
- Documents: Backspace on an empty bullet between two others removes it instead of splitting the list with a blank line, and Backspace at the start of a paragraph between two lists joins them again. Copied text has one line per list item (`- `, `1. `, `- [ ] `) and no runs of blank lines, and copied HTML no longer ends in an empty paragraph. Lists are indented less (1.25em instead of 3rem), nested lists no longer leave a gap below them, and two bullet lists right after each other read as one.
- AI assistant: removed the tools `describe_table`, `describe_dashboard` and `describe_app`; the system prompt, the tables skill and the tools that said "describe first" give the `cat` recipes for `sh` instead. `describe_form` stays (it computes the form's JSON Schema and what fits each column). `create_dashboard` and `configure_block` expand a `#ref` given as a block's table.
- AI assistant: `edit_document_resource` saves its edit at once and the review offers Undo and Keep, as for a script's edit; collaborators see the edit right away. Removed with the held review: `savedChanges` from `AIChangesContext` (every change in review is saved; `reportAIEdit` requires the undo), `disable` from `EditorEvents`, and the strings Revert, Accept Changes, Revert Changes and Confirm Changes. `@tomic/lib` exports `undoSpan` and `spanSince` (undo what this tab wrote to a resource since a version, leaving later changes).
- AI assistant: a new tool `sh` runs a small shell script on the data in the browser (`ls`, `cat`, `query`, `search`, `create`, `set`, `remove`, `log`, `revert`, with pipes, `jq` and text commands). Scripts act as the signed-in user and cannot delete, change grants or move a drive. What a script writes is saved at once; an edit to an existing resource is shown in the review as saved, with Undo and Keep (`AIChangesContext`: `savedChanges`, and `reportAIEdit` takes the undo). Undo takes back only the script's own changes; a change made after it, in this tab or elsewhere, stays, and a property that was set again keeps the later value. `@tomic/lib` exports `runShell` (`onEdit` gives the state before and an undo), `canRunShell` and `Agent.signingKey()`. The tools it covers are gone from the assistant (`query`, `get_atomic_resource`, `get_schema`, `edit_atomic_resource`, `create_resource`, `update_table_rows`); chats from before still show their calls. A script can name a tag by its name and a resource by its short ref. Without a local database `sh` says so.

## [v0.41.4] - 2026-12-13

- Ollama: an answer without a model list (an error, another server) no longer crashes the model picker with "Error loading resource". It shows what went wrong, and when Ollama cannot be reached it names the `OLLAMA_ORIGINS` value this app needs (`tauri://localhost` in the macOS desktop app). An error status from Ollama counts as an error, and a URL with a trailing slash works.
- Feedback form: Enter in the email field and Cmd/Ctrl+Enter in the message send it, and the address of the signed-in account is filled in (still editable).
- Drive lists: the drive picker and Settings > Drives show the same drives, in the same order (private drive first, then most recently visited), with the drive's emoji or logo and a hosting label. A drive on a Cloud Server just says "Cloud server". Right-click a drive to remove it from your list, or to delete a drive that no server hosts (asking first, and saying when it exists only on this device). Drives that fail to load show muted and can be removed. The Cloud Vault and Cloud Server card moved from Account to Sync & devices; Profile is now "Profile & account" and the rest of Account is "Security".
- When incoming changes cannot be merged into a resource that has edits not yet sent, the local document and its edits are kept and the error is reported, instead of the document being replaced.
- When the local database's WASM crashes (a Rust panic or abort in the worker), the tab starts a fresh database worker instead of leaving every later read to time out with "ClientDb worker did not answer ... within 10s". The requests the crashed worker held fail at once; after three crashes the tab stops using the local database and reads from the server.
- When the page's Loro engine crashes (`RuntimeError: unreachable` in loro-wasm), the tab now says so once and offers to reload, instead of failing every later edit and incoming update. It stops applying incoming state and draining the outbox until the reload (queued writes stay in the local database), and reports the crash to Sentry once instead of on every later Loro call. Loro (`loro-crdt`) is upgraded from 1.12.1 to 1.18.0 in the web app, which fixes a set of panics that left the engine unusable, among them lock-order checks that ran in release builds; the Rust `loro` crate stays at 1.12 (same binary formats).
- Replacing or deleting a property clears its obsolete Loro datatype tag. Reusing the property for plain text now preserves the new type when the resource is saved and reloaded.

- Cloud Vault: whether a deleted resource stays deleted no longer depends on the order of the device ids. A deletion wins over edits made without knowing of it, and a resource re-created after the deletion survives. This also holds when the deletion reached the vault in a checkpoint. Packs gain optional `recreated_after` and `deleted_at` fields that older clients ignore.
- Cloud Vault: a tab that still has a deleted resource open no longer puts the deleted content back into a resource another device re-created under the same address. The pull hands the re-created resource to the tab in place of its copy.
- Cloud Vault says when a backup is too large to store (64 MiB per object) instead of failing silently: the drive is no longer shown as backed up and the vault panel gives the reason.
- Cloud Vault now groups multipart backups consistently across the browser, native clients and the upload service. Existing backup names stay the same.
- Cloud Vault backs up a drive or a change larger than 64 MiB: it is stored in parts of 32 MiB, once the control plane says it accepts parts. The browser writes up to 256 MiB in one backup (8 parts) and reads up to 512 MiB in one object; a native client writes up to 1 GiB (32 parts). Smaller backups are stored exactly as before. Clients of 0.41.3 cannot read a backup in parts and report it as partial; they never import it. In the browser the too-large line now only appears beyond 256 MiB. The desktop app does not write parts yet.
- A manual Cloud Vault restore, also from a file, now updates the resources the tab has open, so a later save no longer writes the older copy back.
- Switching accounts while a page loads no longer leaves individual items stuck loading. The browser ignores late results from the previous database.
- Cloud Vault retries incomplete sync pulls and shows changes already applied when a later download fails.

- Tasks: the Project tasks and Issue Tracker templates have an Assignees column that picks people or agents (you and the drive's members first). My tasks, next to the Notifications bell, lists the open rows assigned to you in every drive on this device, grouped by due date, and ticks them Done. New task (Cmd+K) adds a task assigned to you in the drive's task table, creating one from the Project tasks template when there is none.
- Kanban cards show the names of the resources a field links to (an assignee, a tag, a related row) instead of their raw addresses, and label the field with the column's name rather than its shortname. Timer cells name linked resources too.
- Hardening: a customer subdomain of the account service links a device instead of using the cookie session. Downloads of local files are always saved, never opened; app frames lose their bridge when they navigate; app proxy requests are limited to the user's own delegated connections. `@tomic/lib`: new `ErrorCode.GENESIS_BEFORE_DESTROY` (`20`); a save refused with it is dropped from the outbox and reported through the store's error handler, like other writes the server can never accept.
- Hardening: a pairing link opened from outside the app asks before it pairs, naming the node and the drive it will sync; a code scanned or pasted in the app pairs as before. Error reports leave out URL fragments, token and code parameters and device codes, and a handed-over secret is taken out of the address bar before reporting starts. The form builder's preview keeps custom CSS inside the form (it is checked rule by rule and `@import` is dropped; `@tomic/form-renderer`: `wrapCustomCss` now returns `undefined` for CSS it cannot make sound, new `sanitizeCustomCss`). Apps cannot set class, parent, drive or rights through the property values of a create. The service worker keeps only the app's own pages for offline use, never exports, downloads, invite pages or URLs with a token. `@tomic/mcp` writes its token file owner-only from the first byte. Sending your identity from an app that was itself signed in through another device now points you to a signed-in browser, and an account sign-in that is too old for an unlock asks for a new sign-in. Desktop: the Virtual Drive only answers this app's own mount (a new random export path and file handle secret per session), and the confirmation for a local MCP server shows environment values that change which code runs.
- Hardening: the assistant's tools only read resources on your own server, your drives' servers and atomicdata.dev; images from other sites in an assistant reply are shown as a link instead of loaded; a new or changed app is checked without access to your data. Sending your identity to another device now shows where the request came from and asks for your passkey, recovery code, secret or the code on that device.
- `@tomic/lib`: `issueAccessAgent` (and so `createApp`) publishes the new key's Agent resource signed by that key, since the server accepts an Agent resource only from its own key. New `Store.signOwnResourceAs(agent)`, which signs that agent's own Agent resource with its key until released, and `Store.signerFor(subject)`. On a drive a server hosts, creating an app now needs a connection: offline, or when the new key's Agent resource is only queued, it fails and leaves nothing queued for it (an unhosted drive still works offline). The outbox never signs another key's Agent resource, also one with a parent, as the current agent. Removed `bindAccessAgent`, `grantAccessAgent`, `REVOKED_NAME_SUFFIX` and `isRevokedAccessAgentName`; `revokeAccessAgent` no longer renames the key to "(revoked)" or clears its recorded targets, as only the key may edit its Agent resource. Older clients cannot create a new app on a server with this version; update the client first.
- Cloud Vault recovers listed drives whose local data is missing and preserves newer items when a snapshot restore is incomplete.

- Cloud Vault now also syncs: a device that comes back online fetches only what other devices backed up since it last looked and merges it, before it backs up. A device no longer uploads again what it restored or pulled, and two tabs no longer write the same backup segment.
- Cloud Vault takes the next checkpoint number when another device published the same one first, instead of failing the backup.
- Automatic Cloud Vault restore no longer stops when signing in refreshes the session for the same account; it still stops when another account signs in.

- Cloud Vault retries a stale restore listing and requires a published checkpoint before freeing backup storage.

- Cloud Vault restores recover readable history when a backup segment is missing and preserve coverage only for history they can verify.

- Cloud Vault retries missing file chunks after an interrupted upload, even when the file plan is cached. Concurrent backups sharing a local database also wait for each other to finish sealing files.
- Cloud Vault actions stay with the selected drive, and restore refreshes cached keys when their epoch changes.
- Automatic Cloud Vault restore stops before importing after sign-out and reports unreadable history or files as an incomplete restore.
- Native Cloud Vault backups and restores include the actual bytes of files stored in the embedded node.

- Native stores read Vault-restored drives from the embedded node and ignore stale browser-only registrations.

- Cloud Vault finds backups saved under legacy drive addresses and keeps recovery available when a backup is slow, temporarily unreachable, or belongs to an older workspace.

- Opening a backed-up drive this device has no copy of (for example after signing in on a new computer) now starts the Cloud Vault restore instead of showing a raw "not found" error, and a restore that stalls fails after two minutes with a retry instead of sitting at 0%.
- Turning server sync off for a drive (keeping it only on this device) on a device that has not downloaded all of it yet now downloads the rest first, showing how many items are done, instead of refusing with "Some resources are not fully stored on this device yet". When Cloud Server setup cannot replicate a drive, the error now names the source server's reason instead of only an HTTP status.
- Moving a drive to this device (turning server sync off, creating or sharing a drive) also downloads the attached files and the resource history this device lacks, instead of failing with "An attachment is missing on this device" or "A resource is missing its local history". It only fails when that download falls short, saying how many items or files it could not get.
- Fixed sandboxed collection views timing out on the shared app host.
- Kanban: the "No status" column no longer appears during a drag.

- Adding a select column (a table template such as Expenses, or a new column) or a choice question in the form builder no longer waits on atomicdata.dev. The browser bundles the `allowsOnly` Property; it used to fetch it from the public host first, and stalled for 30 seconds where that host was unreachable.
- Table formulas can read a column of a linked row (`project.rate`, up to three links deep) and use another computed column of the same view, in cells, filters and totals alike. The formula dialog links to the new Formulas section of the tables docs. #1992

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

- Add a "Copy link" action to the resource context menu.
- After connecting an app, the Connected page has a button that takes you back to your drive, instead of only a link to account settings.
- Leaving a conversation while its change is still being sent no longer shows a 'Save is still queued' error.

## [v0.41.3] - 2026-12-07

- Signing in with an older agent secret (one issued as `https://atomicdata.dev/agents/…`) on a server or the desktop app that is not that server brings the old account's name, description and drives along again. The migration read the new, empty `atomic:agent:` profile of the agent signing in before the old server, so it found nothing to copy.
- "Only on this device" is no longer hidden by a paired Iroh node that may not hold the drive, and a guest without an account no longer triggers a 401 from the Cloud Vault status request.
- A web browser without OPFS (GNOME Web, Ladybird, older engines) no longer gets advice to leave private browsing on the welcome screen. Where a new drive would live only in the browser, it says this browser cannot store data on this device and offers another browser, the desktop app, a Cloud Server, or signing in to drives a server hosts. Where a server hosts every drive, the app opens as a thin client. The Cloud Server price in hosting hints is no longer glued to the link. #2770
- Linux desktop app (WebKitGTK) and other engines without OPFS no longer report an uncaught "undefined is not an object (evaluating 'arg0.getDirectory')" error or wait for a local cache that cannot open: the app detects it up front, logs one info line and reads from the server directly. #2770
- Creating a resource on a drive whose server does not host it (or while offline) opens the new resource; the queued first save no longer shows "Failed to save new resource". #2770
- Messages: when someone's profile cannot be loaded, the error says the lookup failed instead of "This person has no encryption key yet". #2770
- Data view: JSON, JSON-AD and JSON-LD responses are indented like the other previews. #2770
- Plugin source is a plain string property instead of markdown, so it is no longer rendered or edited as formatted text. Drives that hold the old markdown-typed property are migrated the next time the plugin schema is ensured: a string property replaces it in the drive's ontology and a lens carries the existing plugins' source across (without write rights to the ontology the old property stays in use). #2770
- `@tomic/lib`: `loro-crdt` is a regular dependency instead of an optional peer dependency, and a WebSocket loads it and counts as open only once it is loaded (signing a change already loaded it). Calling `enableLoro()` is optional. Before, a read over the socket on a fresh device dropped the server's answer and timed out after ten seconds; if Loro cannot load, a request now fails at once with what to fix.
- `@tomic/lib`: a `Store` without a `serverUrl` works. `newResource` with `noParent` (and so `createDrive`) no longer throws on the missing URL, and without a `parent` it says one is needed. Reads of `atomic:`/`did:ad:` subjects come from memory and the client database only, failing at once with "Not found in this device's store"; `https` subjects are still fetched from their own origin. `subscribe()` no longer throws "Could not open websocket", and `set()` validates only against Properties the Store holds, instead of logging a failed fetch for each one.
- `@tomic/lib`: new `StoreOpts.inMemory`. Without a client database, a save to a local-only Drive then completes in memory with receipt boundary `memory` (a new `SaveReceipt` boundary) instead of being refused. Without the option such a save is still refused.
- `@tomic/lib`, `@tomic/react` and `@tomic/svelte`: the package descriptions and READMEs now describe Atomic Sync ("a local-first data layer for apps: storage, identity, permissions and sync in one library"), and the packages have keywords so they can be found on npm. No code changes.
- After the account adopts this browser's identity, the reconcile gate also backs the personal drive up in Cloud Vault (`ensureVaultBackup`), as portal onboarding does.
- Getting started: the Save row's "Only saved on this device" follows the drive's real storage, like the sidebar note.
- The portal's email link (`/app/welcome?from_portal=true`) no longer replaces an identity this browser holds: it opens the app as that identity for the account to adopt, and asks first when the portal hands over another identity.
- A device clock more than five minutes behind no longer locks the app out: the client learns the server's offset from the "Timestamp is too old" refusal, per server origin and for authentication proofs only, and retries AUTH once. `@tomic/lib` adds `isClockRefusal`; `getTimestampNow` and `learnServerClock` take an optional origin.
- A pasted secret in quotes, with zero-width characters, in the URL-safe alphabet or as the decoded JSON signs in, and is stored in one canonical spelling. `@tomic/lib` exports `normalizeSecret`, which `decodeSecret` and `Agent.fromSecret` use.
- Conversations: the app publishes a `hybridEncryptionKey` (X-Wing) on the agent next to `encryptionKey` and wraps the keys of a new conversation hybrid when everyone in it has one. `@tomic/lib` has `conversations.properties.hybridEncryptionKey`.
- Registering by email from the app (Save your work) now stores the identity backup with the account, so signing in again on another browser opens it. The sign-in step no longer offers a backup that belongs to another account.
- Registering by email from Save your work now also turns on the free Cloud Vault backup of the drives you made as a guest (your personal drive and the Welcome drive), and signing in on another browser restores those drives along with the personal drive, so the work comes along, not only the identity. Until that backup has landed, Getting started keeps saying the drive is only saved on this device and links to its backup.

- npm releases build `@tomic/form-renderer` and the `atomic-mcp` executable before publishing. The public packages identify `ontola/atomic-server` as their source for npm provenance. The template CLI prints usage with `--help`.

- Assistant: text-like files (csv, md, json, yaml, code, ...) can be attached or dropped onto the chat with every model, including included AI, and are sent as text. Mention a CSV or TSV file with `@` and ask for a table: the assistant imports it client-side (quoted fields, `;` and tab delimiters, typed columns, up to 1000 rows) and never sends the file's rows to the model. The `@` search in the chat composer now searches the drive you are in instead of the one it was opened in.
- Table drafts keep their row, text and focus when the implicit default view
  becomes a saved view with the same filters and sort. #2748
- A newly saved table row immediately offers its comment button. Production
  compiler memoization no longer keeps the draft's hidden-button state.
- Deferred search indexing waits for the current database to open. Encryption-key
  publication observes connection and queued-delivery changes instead of a fixed
  retry window, and checks the raw server key when a save result is ambiguous.
  Identity changes cancel obsolete work; storage and permission errors stay visible.
- Localized table cells merge their edited language into the latest stored map;
  typing or clearing one translation no longer removes newer other languages.
- Saves recover when local storage opens after the initial read timeout, while
  preserving a durable checkpoint before delivery and bounded errors on failure.
- Table cell drafts and focus survive ordinary row refreshes. Replacing the row
  resource resets its editor so a draft cannot be saved onto a different row;
  opening an empty draft row no longer throws an index error.
- Forms built from an external ontology resolve its internal references against
  that ontology's host, preserving the correct property types and pickers.
- SDK callers can use `saveWithReceipt()` to see which persistence boundary accepted a save. #2742
- Pending browser creates and edits are saved locally before delivery so they can resume after reopening the page. #2741
- Updated dependencies to fix known vulnerabilities.
- Breaking rename in `@tomic/lib`: the idea of a "local-only drive" is now an "unhosted drive". It only ever meant that no server hosts the drive, so the store skips the server for it; Cloud Vault can still back it up and paired devices can still sync it. Renamed outright, no aliases: `Store.registerLocalOnlyDrive` -> `registerUnhostedDrive`, `unregisterLocalOnlyDrive` -> `unregisterUnhostedDrive`, `isLocalOnlyDrive` -> `isUnhostedDrive`, `isLocalOnlySubject` -> `isUnhostedSubject`, `logLocalOnlyCommitSettled` -> `logUnhostedCommitSettled`, the `localOnly` option of `createDrive` -> `unhosted`, `LOCAL_ONLY_NOT_FOUND_MESSAGE` -> `UNHOSTED_NOT_FOUND_MESSAGE`, and `createLocalOnlyDrive` in `@tomic/edit-mode` -> `createUnhostedDrive`. The `localOnly` option of `store.search` (skip the server) is unchanged. Stored names are unchanged (`atomic.localOnlyDrives` in localStorage, `localOnlyDrives` in stored previous identities), so older tabs and rollbacks keep working.
- The "Only on this device" note (sidebar and Sync settings) now shows only when it is true: the drive has no Cloud Vault backup and no paired device. Its tooltip says what it means. Relative times such as "Backed up 2 hours ago" follow the app language instead of the browser's.
- The sidebar no longer says "Only on this device" for a drive that has a Cloud Vault backup, and the vault panel's "Backed up ..." time is translated.
- Sync panel: other browsers linked over WebRTC show as an "Other browsers" device card and count as a connection.
- Signing in with an email link: once the link is sent, the sign-in form gives way to a short confirmation with a Back button, instead of showing the confirmation below the whole form.
- Resource context menu: Edit, History and Share come first, all other actions sit behind an "Advanced" toggle (still found by the filter), and Move to Trash / Delete permanently are always last, in red.

## [v0.41.2] - 2026-12-04

- Device link (`/app/send-identity`): a pasted secret is accepted when it is the account's linked agent or the agent signed in here, not only the (possibly stale) backup's agent, and a mismatch now names both identities and what to do.
- Send identity: when the backup does not open on its own, the page says why (the error, or that the backup belongs to another email address) above the paste form.
- Property tables (the data view, the default resource page, class pages and the table row dialog) show every value on one line: long text, links and lists end in an ellipsis, markdown shows as plain text and JSON minified, with a chevron to show the full value. Labels are muted and long values can no longer spill out of the table. Editable values light up on hover with a pencil (always visible on touch), and clicking the value starts editing. The data view's subject and genesis are rows of the same table.
- The web AI chat shows entries from other devices without a refresh.
- The drive switcher only fetches other drives once its menu is opened, so legacy drives on dead servers no longer fill the network tab on every render.

## [v0.41.0] - 2026-11-26

0.41.0 is the first stable release of 0.41, after the beta series (beta.0 to beta.9).

- Desktop app updates itself: a few seconds after launch and every 6 hours it reads `latest.json` from the latest GitHub release and, when a newer version exists, shows "Update available, restart to use version X". Nothing installs without that click. Release builds sign their update artifacts (Tauri updater, `TAURI_SIGNING_PRIVATE_KEY`); dev builds never contact anything. Pre-releases are skipped, so 0.41.0 is the first version that updates existing installs. #2661
- Next steps: a new last step "Get the desktop app" links to the download. It only shows in the web app and ticks once clicked (the `desktopDownloadOpened` preference).
- AI for guests: in a hosted build, someone without an account no longer sees the AI button or the "Included AI isn't reachable" error; AI appears once they register (or if they set their own key or Ollama). The onboarding step "Talk to the AI" moved from the basics to the Next steps (before "Build an app with AI"), and the unsaved save step and Save dialog are called "Register with email" again ("Connect a device" without an account portal).
- Get started now lands on the Start here document of the Welcome drive, written as a few lines of prose (no task list) that point at the Tasks table, the Sketch canvas and the Getting started panel. The panel's "Read Start here" step is gone (5 steps), and the Welcome drive's title, document, table and canvas names and text are made in the language the app is in, so nothing looks for them by their English names.
- Server notifier: the node that holds the data tells people about it. Every `--notify-interval` seconds (default 30, `ATOMIC_NOTIFY_INTERVAL`, 0 turns it off) it reads the changes in drives that hold something followed and writes `Notification`s into the owner's Inbox, batching edits (quiet for 10 minutes, at most 1 hour) into one unread Notification and sending daily digests. New resources in the notifications ontology (`@tomic/lib`'s `notifications.ts`): `Follow` (`about`, `followLevel`: `everything`, `newItems`, `changes` or `muted`, optional `followClasses` / `followProperties`), `Announcement` (a message to chosen `recipients` about a resource, optional `actionRequired`; only someone who may write there can send one), `PushRegistration` (`pushEndpoint`) and Inbox preferences (`notifyEmail`, `emailFrequency`, `mutedNotificationKinds`, `notifyLanguage`). Nobody hears about their own changes and only what the recipient may read is delivered. Pushes are POSTed to the registered endpoint (UnifiedPush, ntfy) without titles unless `--notify-push-content` is set; private-network endpoints are refused unless `--notify-private-push-origin` names their exact origin. Mail goes to an embedder's sink or `--notify-webhook`; `--notify-link` makes the links, and `--push-fcm-credentials` turns on `POST /push/fcm/{token}` to forward pushes to Firebase. Not yet: auto-follows, Web Push encryption, and the web client reading the Inbox. #2623
- Invites: an invite token can name the server that redeems it (signed `invite/redeemAt`, an HTTPS origin, or HTTP on loopback). Only that server spends places of a limited-use invite, the client checks the signature and origin before sending the token anywhere, and `generateInviteToken` takes a `serverOrigin`. Older limited-use invites for a DID have to be issued again with the server named; peer-only invitations are unlimited and the accepting device verifies the inviter's signature over its node ID before sending the token. Flutter: `Node.accept_invite` redeems the invite at the connected server first (`accept_invite_at_server` in `atomic_lib`), then follows the drive through the new `ServerSync.follow`; without a server, or when it refuses, it falls back to the inviter's peers. New server tests check that every way in (HTTP, search, WebSocket, sync, live updates) honours a drive's `read` list. #2622
- Save dialog without an account portal: the "An account on atomic.place" link is now a subtle "Sign in with atomic.place" button under "No second device?". It switches the dialog to the same sign-in view as everywhere else (with a Back), remembers atomic.place as the portal for the identity gate, and forgets it again if you leave without signing in. Build-time override: `VITE_DEFAULT_ACCOUNT_PORTAL`. The dialog no longer shows the Sync-page "Codes only route" note.
- Share dialog: copying an invite link is saved as an invite even when the browser refuses the clipboard write (Safari, embedded browsers), so the Invite step ticks; the "Could not copy the link" message stays. On a phone, a pending invite's role and Remove move to a line under its label so the label and date chip are no longer cut off or overlapped.
- Getting started: once the five basic steps are done the panel stays for a second round called "Next steps" ("0 of 4"): Make a table (a table of your own; the Welcome drive's Tasks table does not count), Make a form, Build an app with AI (done once the drive has an app; it asks the assistant) and Send someone a message (done once you have a conversation). It goes away when those are done or when the panel is hidden. Long panel titles in the sidebar now end in an ellipsis instead of pushing the count out of view.
- Getting started: copying an invite link in the Share dialog now counts as an invite, so "Invite someone" ticks without waiting for someone to accept (also on a server with no account portal); the step looks at the drive its panel is for. The copy is saved like an email invite, as a pending-invite Contact with an empty address in your private drive, so it is derived and follows you across devices. The Share dialog lists it as "Invite link" with the date it was copied, once per role.
- Getting started: the step list is also a section on the drive page, above Activity, so it can be found on a phone where the sidebar is closed. It has the same rows, hover and click hints and count as the sidebar panel; a step that points into the sidebar opens it first on a narrow screen.
- Getting started: the unsaved save step now shows the same open-circle checkbox as the other steps (still the accent label and "Only saved on this device" under it) and is called "Register with email" ("Connect a device" without an account portal); the Save dialog title and the share dialog's account button use the same wording.
- Get started: the Welcome drive's title is no longer put in edit mode with its text selected on arrival (the "just created" signal is only for New drive).
- Getting started: the unsaved "Save & register" step is the panel's last row (cloud-off icon, accent label, "Only saved on this device") and opens the Save dialog directly; the separate sidebar row above the account row is gone. Once saved it is a ticked step like the others.
- Save & register: a tab that waited for the email sign-in kept showing the sidebar's "Save & register" row and a Save dialog stuck on "Saving your work to your account…" while the Getting started step was ticked. The sign-in link opens in another tab, whose identity gate writes the account binding; localStorage only tells other tabs through a `storage` event, which nothing listened to. The binding and `useIsLinkedToAccount` now follow it. The Save dialog also stops waiting after 20 seconds and shows an error with a Try again button.
- Sidebar save row: the "Saved on this device" box with its button is now one plain sidebar row above the account row: a cloud-off icon, "Save & register" (or "Connect a device" without an account portal) in the accent colour and a muted "Only saved on this device" under it. The whole row opens the Save dialog.
- Getting started: a first step "Read Start here" on the Welcome drive points at the Start here row in the sidebar tree and is done once you have opened that document on this device. Hint callouts are larger (normal text size, even padding, bigger arrow) and their click animation is a clear scale pulse from the target, still none with reduced motion.
- Drive page header is one row: the title on the left, then the drive switcher, Add icon, Add cover and Drive settings as icon-only buttons on the right (the labels are the tooltips and accessible names).
- Getting started hints: hovering (or keyboard-focusing) a step shows its callout on the target right away instead of an accent ring, and moving off hides it; clicking keeps it and gives it a short nudge toward the target (none with reduced motion). The callout bubble has a 1px border, arrow included.
- Share dialog (unhosted drive, hosted app): the upgrade button is now "Read more" and opens the portal's Cloud Server page for the drive, the same page as the Sync page's upgrade button, instead of navigating to /app/sync (which did nothing when signed in). The Sync page's account row and email recovery lines show the account's address, or "Your account", never an `acct_` id.
- Getting started: "Invite someone" is also done as soon as you have sent an email invite for one of your drives (derived from the invite Contacts in your private drive), not only once someone accepted. The panel's own drive counts even if it is not in your saved drives yet.
- Getting started: step 2 is now "Make something" (add a document or table to this drive; it points at the sidebar's New row) instead of "Start a drive", and "Invite someone" is for this drive and no longer waits for a second drive. Both stay derived: Make something is done once the drive holds more than its template gave, Invite once any of your drives has another agent with rights. In the share dialog, a guest whose email invite needs an account is offered "Save your work".
- The sidebar's drive header is a split control again: the drive's icon and name open the drive's page, the chevron on the right opens the drive switcher. Both halves have rounded outer corners and their own hover.
- Sidebar account row: an identity saved to an account but without a profile name now shows the account's email (truncated, full address on hover) instead of "Signed in"; "Account" if no address is known, "Guest" if not linked. It follows sign-in and sign-out live.
- Getting started is a panel at the top of the sidebar instead of a card on the drive page. It is open by default, folds like any other panel (so it can always be brought back, and the "Show Getting started" setting in Drive settings is gone), and disappears once every step is done. Each step is one row like the other sidebar rows (an icon and the title, hints in the tooltip) instead of a title with a button; a step that cannot be done yet is dimmed.
- Save & register: the Getting started card's Save step and a fixed "Saved on this device" row at the bottom of the sidebar (shown until the identity is saved to an account) open one dialog in place (titled "Save & register" with an account portal, "Save your work" without), instead of sending a guest to the Sync page. With an account portal it shows the same sign-in options as every other screen and, once signed in, the identity gate adopts this device's key as the account's at once (no reload) and a "Saved as <email>" toast closes the dialog. Without a portal it offers connecting a device. The step and the row follow the sign-in live.
- Drive page header: the drive switcher, Add icon, Add cover and Drive settings sit in one row under the title, always visible. The "In My drives" / "Add to My drives" toggle is gone from the drive page (the star in the drives lists still saves a drive).
- New drive no longer asks for a name: it creates "My drive" at once, makes it the current drive and opens it; rename it from the drive page. `/app/new-drive` does the same on load and shows an error with a retry if it fails.
- Privacy: the drive switcher's recently used drives, drive visits and the recently opened resources of the `@` menu and search overlay are kept per identity (`driveHistory:<agent>`, `driveVisits:<agent>`, `recentResources:<agent>`), not in one list for the whole browser, so a new guest identity no longer sees what another identity opened in the same browser. The old shared lists are deleted, not migrated. `useLocalStorage` re-reads storage when its key changes.

- Websites use the fixed, embedded `website/v1` vocabulary (`websiteSchema` in `@tomic/lib`: `website-project`, `website-export`, `website-design`, `website-release`, `website-artifact`) instead of per-drive `ensureSchema` terms, so the IDs are the same on every drive. Existing websites keep working and move to the fixed terms the next time they are saved; nothing changes in the UI.
- Settings is one page: the User page (profile, account recovery, connected apps, this device), My drives and the Sync & devices page are now sections of `/app/settings`, all covered by the settings search and by the command palette. The atomic.place account (sign in, recovery, plan, Cloud Vault, Cloud Server) sits under "Account & security"; "Sync & devices" lists only devices. `/app/agent` and `/app/server` redirect there, and `?section=<id>` opens and scrolls to a section. Drive settings stay in the drive page's dialog. Settings checkboxes share one `SettingCheckbox`, the device lock uses `RadioInput`. The share dialog shows people with the clickable avatar (yours has "Edit profile"), the Messages sidebar panel appears once you have a conversation, and an app page no longer pads the app's frame. #2566

## [v0.41.0-beta.9] - 2026-11-18

- Integrations: provider credentials at the integration proxy are sealed under keys only this app holds (ontola/atomic-plugins#730). The data browser chooses each connection's id and derives its key from the agent's vault proof, sends it once when connecting, and gives each app frame a key grant (the key encrypted to the proxy with HPKE, naming the app) with its capability; the frame signs it as `x-connection-key`. The default proxy is now `https://integrations.atomic.place`, which speaks this protocol; `https://localthought.io` does not, so a setting that still names it uses the new default. Connections made at localthought.io have to be made again.
- `@tomic/lib`: removed the deprecated `timeTrackingSchema` export (unused); use `workSchema` instead.

- Fixed: the person's profile name and picture went missing on other devices and for collaborators once their drive was hosted on a node ("Signed in" in the sidebar, raw agent ids in activity). A full snapshot from a node can no longer replace a local resource that has history of its own (the node's bare agent document was overwriting the real profile), and the agent profile that onboarding kept local-only is now merged with the node's copy and pushed when the personal drive is hosted, including on the next session for accounts already in that state.

- Fix: a guest's work (started with Get started, no account) comes along when they sign up for an account afterwards. The account's new identity replaced the guest without handing its drives over, so the Welcome drive and everything in it disappeared after sign-up.
- Internal: one `isPlainObject` in @tomic/lib replaces 5 local type guards.
- Internal: one `isLoopbackHost` in @tomic/lib replaces 12 inline localhost checks.
- Removed the dead mobile-Tauri frontend code: Android back-button handling, the native QR scanner ("Scan a QR code" button) and the `@tauri-apps/plugin-barcode-scanner` dependency. The mobile app is the Flutter app; Tauri is desktop only. Pairing codes are still pasted or typed.
- `@tomic/lib`: `ErrorCode.DEPRECATED_CLIENT (14)` is a notice, logged with `console.warn` without rejecting pending requests or showing a toast. `Tag.QUERY_UPDATE_RESERVED` and the eight unread capability names are removed from `ws-v2.ts`.
- The scripted demo is removed: `/app/demo`, its simulated teammates and tour, the "Leave demo" and "Choose a template" bar, and the recording scripts that drove it. The Get started button on the welcome screen (a real identity and the Welcome drive on this device) is the way in.
- New drive: asks only for a name and opens the empty drive. An empty drive page offers what to put in it: Document, Table, Canvas and other quick-create buttons, the Student, Team and Personal starters (one click fills this drive, no preview) and, when an AI model is set up, a prompt to describe what you need. The template gallery, template preview, "Include example content" and the sign-up detour for guests are gone. Starters and the Welcome document now have real content with checklists; document template text supports `- [ ]` / `- [x]` task lines.
- `@tomic/react`: removed the `useMarkdown` and `useDate` hooks because they were unused.
- Tables opened from a link in another drive than the active one now show their rows and totals #2392
- Table templates trimmed: Grocery list opens on its List view (no By aisle board, and the Aisle column and per-aisle breakdown are gone), Plant care loses By room, Bookmarks loses By kind and the To read kind, Issue Tracker no longer ships an Issues tab (add it from Add view), Workout log drops Run and Cycle, Time tracker drops the Person column. The Team workspace keeps only Project tasks, and Personal gains a Notes document.
- Table templates (#2243): the Time tracker, Expenses, Deals, Job applications and Guest list templates bind their generic columns (start/end/project/person/billable, amount, stage, company, email) to shared, embedded `work/v1`, `money/v1`, `pipeline/v1` and `contact/v1` vocabularies, so the same template yields the same property IDs on every drive. Row classes stay in the drive's ontology. Existing tables are not migrated. New exports: `workSchema`, `moneySchema`, `pipelineSchema`, `contactSchema`; `timeTrackingSchema` is deprecated. The Deals value column is now called Amount.
- Sync: the outbox honours the server's write-load signal. A resource is sent at most once per `max(debounce, pace_ms)` (from `COMMIT_OK`, or `X-Atomic-Pace-Ms` over HTTP), so edits made meanwhile ride in one merged commit. A `BUSY` refusal (and HTTP 429 or 503 with `Retry-After`) makes the entry wait the told delay: it counts as no failure, is never retried over HTTP, and no edit is dropped. `ErrorCode.BUSY (12)`, `retryAfterMsFromMessage`, `LocalOutbox.setServerPace`.

## [v0.41.0-beta.8] - 2026-10-10

- Phones: the chat view no longer scrolls sideways by a few pixels, the "more" menu no longer opens the on-screen keyboard, and the Back button closes an open dropdown menu.
- Schemas (#2151): `ensureOntology` creates or updates an ontology with content-addressed properties, classes and class constraints, and running it twice writes nothing; `ensureSchema` is now a deprecated alias. `ontologyFromJsonSchema` and `ontologyToJsonSchema` convert JSON Schema draft 2020-12 to and from that input. New: `propertyId`, `getEffectiveConstraint`, `setClassConstraint`, `useEffectiveConstraint`, `ensureLens`, `loadLenses`, and `store.newResource({ contentAddressedProperty: true })`.
- `ad-generate ontology push | lock | check` writes the same lockfile as `atomic-cli schema` (#2151).
- Tables, kanban, the ontology editor and forms store select options, single pick, limits and linked classes on the class instead of on the Property; each property in a class card has a Constraints section. Renaming a property's shortname or changing its datatype creates a new property and a lens that keeps old values visible (#2151).
- AI assistant: `find_schema` returns matching classes as JSON Schema (replaces `get_user_classes`), and `ensure_ontology` creates an ontology from a JSON Schema (#2151).

- Calendar: the repeat "Last day" date keeps focus while you type and is saved when you leave the field or press Enter, instead of after every keystroke (#2137).
- Documents: after mentioning a resource with `@` or the toolbar button, the caret sits in a paragraph after the card (one is added if needed), so typing no longer replaces the card (#2139).

- Forms: without a server the Summary tab says that summaries need a server, instead of suggesting to check the connection (#2119).
- Dashboard: a Count over no rows shows 0 instead of an em dash (#2111).

- Share dialog: the role for new invites (email field and Copy invite link) is a single-click Read / Write switch in the same style as the Public switch, instead of a Can write dropdown.
- Calendar: changing only the start or end time of a multi-day timed event keeps its end date (#2089).
- Tables: a JSON filter value is normalized (keys sorted, no whitespace) when you leave the field, so the exact text of a saved value matches its row (#2093).
- Invites: opening an invite link uses the server in the link instead of whichever server the browser had saved, so an invitee with a stale saved server no longer gets "Unrecognized token '<'". When the link points at a host that runs no server, a plain message says so. Creating a link for a drive whose server runs no node fails up front.
- Tables: a computed duration reads a date-only start as local midnight, like a local date-and-time, so it no longer differs by the timezone offset (#2083).
- Tables: clearing a Localized Text cell removes that language, so the fallback and the missing-translation marker come back (#2084).
- Calendar: the date filter explains that a repeating entry is matched on its first date (#2087).
- Cards: a record embedded in a document shows property names instead of slugs, hides created-at, drive and sort-order, and no longer shows an empty description line (#2081).
- Tables: hiding a column no longer hides its active filter chip, so a filter that still excludes rows stays visible and removable.

- New package `@tomic/mcp`: lets Claude Code, Claude Desktop, Cursor and other
  MCP clients that run a local process read and edit your Atomic Data. It is a
  small stdio bridge to your node's own `/mcp` endpoint, which is the one
  implementation of the tools (see the server changelog). `atomic-mcp connect`
  signs in with OAuth (PKCE, a loopback redirect): the approval page in the app
  asks which drives it may reach and whether it may edit, so your own secret is
  never shared, and the token is kept in a file only you can read. Account
  settings lists connected apps under **Connected apps**, with Revoke.
- Apps with a key of their own can still connect without OAuth through
  `/app/connect-agent`: `connectAgentUrl` builds the link (optionally asking for
  edit rights or specific resources), `waitForGrant` waits for Allow, and
  `publishAgentName` sets the name the person sees. The grants are the ACLs
  themselves (`grantAgent`, `grantsTo`, `revokeAgent` in `@tomic/lib`).
  `@tomic/lib/node` has `loadOrCreateLocalAgent` for the key file. `@tomic/cli`
  gets `ad-generate connect`, so private ontologies no longer need an agent
  secret in `atomic.config.json`.
- `@tomic/lib` now also exports the data verbs behind the in-app assistant
  (`readResourceCompact`, `queryResources`, `textSearch`, `semanticSearch`,
  `listDriveClasses`, `setResourceProperty`, `createResourceFromCompact`), plus
  the compact JSON-AD helpers (`toCompact`, `fromCompact`, ...) and short subject
  refs (`shortenSubject`, `expandSubject`) that used to live in the data-browser.

- Forms (beta): build a form or survey and share a link; guests fill it in
  without an account and each answer becomes a table row. Create one with
  New > Form, or from a table with "Create form from this table" (pick its
  columns). The builder has 21 question types, pages, drag-to-reorder,
  "Show when" rules that hide questions and pages based on earlier answers,
  required fields and limits, a Results tab (the table) and a Summary tab
  (charts). Settings cover public or invite-only access, an open/close
  schedule, a thank-you message, appearance and custom CSS. Share with a
  link, QR code or embed snippet. Guests get a small separate app
  (`@tomic/form-app`, built on the new `@tomic/form-renderer`) with a
  progress bar and answers saved on their device until they submit.
  [#875](https://github.com/ontola/atomic-server/issues/875)
- Forms: share links use the server that hosts the workspace. Without one, the
  builder says forms need a server instead of offering a link guests cannot open.
- `@tomic/lib`: the forms ontology (`forms`) is exported and, like
  `notifications`, fetched from the host rather than atomicdata.dev.
- Fix: after the server refuses a commit that depends on ops it never
  received, the next save resends the whole history instead of dropping the
  edit.
- Fix: uploaded SVG files display in the data browser.

- The per-group summary under a table has column headings, such as "Sum of Plus ones" and "Rows", so a bare number says what it measures.
- Tables: deleting a row you typed in the same session no longer shows its
  neighbour twice until you reload.
- Sidebar: notifications and sync have their own icon buttons next to Settings
  (they stay in the account menu too), in the same muted color as the menu's
  items, with an unread dot on the bell. The dividers in the menu are gone.
- Share: names under "People with access" open that person's profile.
- Error toasts: long subject URLs are shortened in the message. Copy still
  copies the full text.
- Tables: right-click a row's number to get the same menu as right-clicking one
  of its cells. Select several cells with shift+click or by dragging and
  right-click them for a menu that acts on all of them: clear the values, set
  one value in all of them, or delete the rows they touch. Delete is one undo
  step.
- Tables: drag a view's tab to change the order of the views.
- Tables: tick rows to delete several at once. Hover a row's number (or look
  left of it on a touch screen) for a checkbox. Once one row is ticked every
  row shows its checkbox, and the toolbar next to the filter button shows how
  many are ticked with a delete button. Undo brings all of them back at once.

- Signing in with an account whose identity is stored under the older `atomic:agent:` spelling no longer fails to keep the previous identity on this device ("no stored key for ..."). The same agent is now recognised in either spelling.
- A link or mention that points at a table View now opens the table with that view selected, instead of the view's configuration.
- A Number column's total or average no longer shows a small nonzero value as 0, and a Number filter typed as `2.5e-5` or with trailing zeros finds the same rows as the plain number.
- The shared sign-in card no longer says "This browser does not support passkeys".
  Where a passkey cannot work it shows no passkey option at all, and the
  portal and the app now decide that the same way.
- Apps can use Atomic's own UI through `store.ui`: a confirm dialog, a toast, a
  menu at the click, the resource menu, the share dialog and opening a
  resource. Atomic draws them, names the app that asked, and a menu is no
  longer cut off at the app's edge. Ctrl/Cmd shortcuts and Escape that an app
  does not handle now reach Atomic, so search still opens while you are in one.
- Apps can also let the person pick a resource or a file (uploading one if
  they like), and open Atomic's own form for a new resource of a class.
- Plugin views and apps now share one API: `store` from `@tomic/plugin` works
  like `@tomic/lib`'s Store (`getResource`, `resource.set`, `save`,
  `newResource`, `query`, `search`, `subscribe`) and drive apps get the same
  object. Packaged plugin views get `store.ui` too. `query` takes `filters`,
  `sortBy`, `sortDesc`, `pageSize` and `page`. `RPCClient` keeps working but
  is deprecated.
- Plugin views and apps can make several writes as one change with
  `store.apply(intents)`, in the same intent format a plugin's `run()`
  returns. Everything is checked before anything is written, a failed write
  rolls back the ones before it, and `store.undo()` reverts the latest change.
- A plugin can declare the `edit-schema` capability so its view may change
  the classes and properties of what it shows without asking each time.
- The More menu has two new actions, "Reload resource" (fetches the resource you
  are viewing from the server again) and "Restart app" (reloads the whole app).
  They and the "Go to" items (settings, drives, feedback) no longer clutter the
  list: type in the menu's filter to find them.
- Someone given a chat, or anything else, out of a drive they can't open sees
  all of it. A list answered from the local database was trusted whenever it
  was non-empty, but only a drive synced to this device has its whole list
  there: the guest's own messages and the ones present when they joined were
  shown as the entire chat, and a reload asked the same database again. For a
  drive this device hasn't synced the server is now asked once per list per
  session, and anything only the local database knows (a write not yet
  confirmed) is kept.
- Things shared with you out of someone else's drive update live and notify
  you. The app only listened to the drive you had open, so a guest in a shared
  chat never received new messages from the host, and got no notifications for
  them. Everything in "Shared with me" is now subscribed for as long as the app
  runs (`Store.subscribeLive`).
- Presence works in things shared out of someone else's drive. Presence was a
  channel per drive, which a guest given one chat can't read: the server
  refused them, so host and guest never saw each other there, nor who was
  typing. A view now also announces in the channel of the shared resource it
  is in (`Store.presenceScope`: the nearest resource with its own `read`
  list), and leaves the drive channel alone when it can't read the drive. One
  tab is one session across channels (`Store.presenceSessionId`), so nobody
  shows up twice.
- Signed in to a hosted account, the app now links its identity to that
  account (`/api/agent-link`), once per session and only after the identity
  check has settled on it. Services that only ever see a signature, like the
  integration proxy, can then tell which account a request is for, also when
  the account has no drive or paid plan. An account service without agent
  links, an email that was never confirmed, or an identity linked to another
  account are left alone. Builds that know no account service make no
  requests for it.
- Messages: send someone a direct message that only the two of you can
  read. Pick "Message" on anyone's avatar, or start one from the new Messages
  section in the sidebar with their Atomic ID. The server that holds the
  conversation stores it encrypted. It can see who talks to whom and when,
  not what is said. Someone who has never opened the app since this release
  has no key yet, and the app says so.
- `@tomic/lib`: the `conversations` ontology, and `Store.subscribeLive` to
  keep a resource outside the open drive live.

- Notifications are less noisy. The Notifications page shows one row per
  conversation ("Sanne and Polle: 3 new messages in Team chat") with names and
  titles as they are now, in your language. Coming back to the window while
  already on the conversation reads what arrived while you were away, and after
  you missed something the app offers system notifications once, instead of
  only a checkbox in Settings.
- The Notifications page shows placeholder rows while it loads, instead of a
  blank page that could flash "Nothing yet" before the list arrived.
- An app asking to use one of your accounts (Google Calendar, Clockify and so
  on) now asks in a dialog instead of a bar above the app, in plainer words:
  which app, which account, and that you approve it on the next page, on the
  integration proxy's site. If you already connected that account, the dialog
  lists it with when it was connected and which apps use it, and "Use this
  account" gives it to the app without leaving the page. A failure stays in
  the dialog so you can try again; the app hears `cancelled` if you close it.
  Tests that looked for the `Connect an account` group should look for the
  dialog named `Connect <platform>`; "Use existing connection" is now "Use
  this account".

- Signing in to a hosted account can now be enough to open your identity on a
  new device (#277). When the account service offers assisted recovery
  (`assisted_recovery` in `GET /api/auth/providers`), a new account's backup is
  wrapped by the account alone, so onboarding asks for no passkey and shows no
  recovery code, and the sign-in and restore steps unlock it by themselves
  after a recent sign-in. Existing backups get the extra wrapper the next time
  a passkey or recovery code opens them. The sign-in and restore steps now
  offer the same account options as the portal's sign-in page (Google when
  configured, passkey, email link), from one shared `AccountSignIn` component
  in `@tomic/service-ui`. Builds that know no account service (the FOSS
  release, self-hosted nodes) show none of it and make no requests for it.
  Account recovery has a "Let Atomic help me recover" switch: off removes the
  assisted wrapper, so only a passkey or recovery code opens the identity. A
  wrapper records which service key made it (`kdf_params.key_id`); after the
  service rotates its key, the next unlock re-wraps with the new one. Accounts
  may now have an `acct_` id apart from their address: backups and bindings
  keep using the id, and the app shows `address` from `GET /api/me`.

- Agents, Skills and MCP servers are edited in a dialog again. Their lists stay
  on the AI settings page, but creating or editing one opens a dialog with the
  form and Cancel / Save buttons, instead of swapping the list for the form
  inside the settings section. Save stays disabled until the required fields
  are filled in.
- The sidebar's App panel is gone. Its entries (your user page, Notifications,
  Integrations, Sync, Feedback, About and Install App) now live in a dropdown
  that opens from the user row at the bottom of the sidebar, with Settings as a
  gear button beside it. A dot on the row shows unread notifications.

- The role picker next to the email field in the share dialog opens again. A
  click on it also focused the email field, which closed its option list right
  after it opened. The email field also asks password managers (Bitwarden,
  1Password, LastPass, Dashlane) not to fill it, since it holds other people's
  addresses.
- Images in documents show again instead of "Failed to load image". An uploaded
  image's address points at the server, but a browser-only workspace never
  sends its files there, so the server could not answer it. The editor now shows
  the copy this browser already holds, as file previews already did, and falls
  back to the server when there is none. New `useBlobObjectUrl` hook in
  `@tomic/react` and `blobSubjectFromDownloadUrl` in `@tomic/lib`.

- The "Could not set up your account passkey" message now also names the request that failed and its HTTP status, so a report says whether the session, the challenge or the credential was refused.
- The "Demo setup stalled" report now says where the time went. It carries how
  long each setup step took and whether the tab was in the background, and a
  demo that does finish after the notice sends a second, informational report
  with its total time. The notice fires at a fixed 45 seconds, so until now a
  slow machine and a stuck one looked the same in Sentry (`ATOMIC-BROWSER-1J`).
- Settings → Integrations: the proxy and plugin catalog URL fields only show
  a Save button below them. Resetting to the default is now a small Reset
  button at the end of the field, shown only while the value differs from the
  default.

- Pasting an agent secret that opens a different agent than the signed-in
  account no longer signs that account out on its own. The app now says which
  account is signed in, shows both agents, and lets the user stay signed in or
  use the secret and sign out.

- Starting the demo is one calm screen. From "Try Atomic" to the workspace
  the page shows only the orbiting mark from atomic.place, instead of a blank
  page, a "Checking local storage…" card and a "Setting up your demo…"
  spinner in turn. The workspace fades in once its welcome document has
  content, and the scripted teammates wait a moment before they start.
  Setup is also faster: the database's WebAssembly is fetched and compiled
  once, from the first line of the page, instead of up to twice after the app
  loaded; the demo opens only the guest's database; and it no longer waits for
  an account check it does not need.
- A second tab no longer leaves the local database locked. When a tab takes
  over the database from a tab that stopped answering (in Firefox, a throttled
  background tab), the old tab now closes its worker and carries on through the
  new one. It used to keep the file open, so the new tab failed with
  "OPFS unavailable: … NoModificationAllowedError" and ran without its local
  cache, and anything needing that cache, such as creating a drive, failed with
  "Open this drive with local storage available before disconnecting". Firefox's
  locked-file error now reads as one plain sentence, and those actions name the
  database's own reason instead of a disconnect the reader never started.
- Turning workspace sync off says what is actually in the way. All three of its
  preconditions used to answer with "Open this drive with local storage
  available before disconnecting", so someone signed out, or on a server this
  client holds no live connection to, was told to do something they had already
  done. Each one now names itself, and a socket that exists but is not open says
  so rather than leaving the attempt to fail on "WebSocket is not open". The
  local database is also waited for instead of refused: it attaches a few
  hundred milliseconds after a page load and again after every sign-in, and a
  click inside that window was rejected outright.
- A local-only workspace is recognised whatever spelling its subject is written
  in. The set of disconnected workspaces is read through the canonical form but
  was written raw, so a trailing slash or a legacy `did:ad:` identifier could
  store a key nothing found again, and a resource inside such a workspace could
  still try to reach the server.
- One Loro wasm panic no longer turns into an error every few seconds for the
  rest of a tab's life. Presence gives up the drive's ephemeral store on the
  first failed call, whichever call it is, including a peer's bytes and the
  read behind the peer list, and it now stops Loro's own expiry timer while
  doing so. That timer lives in Loro's JavaScript wrapper and keeps calling
  into the abandoned store, which is how a single panic anywhere in the shared
  wasm module produced a long stream of unhandled `RuntimeError: unreachable`
  reports from `setInterval`.
- Notifications while the app is open, on the web and in the desktop and
  Android apps: new chat messages, comments on things you made and replies to
  you show as a toast, or as a system notification when you're in another tab,
  window or app. Nothing shows for the conversation you're already looking
  at. System notifications are switched per device under Settings →
  Notifications. The desktop and Android apps get them through
  `tauri-plugin-notification`.

- Notifications page and Inbox: every notification is kept in an Inbox in
  your private drive, so it's there on all your devices. The sidebar shows
  Notifications with an unread count; the page lists them newest first, and
  opening one (or the conversation it's about) marks it read.

- Android app: the back button closes an open sidebar drawer or dialog
  instead of navigating away underneath it. With nothing open, back works as
  before (previous page, then leave the app).

- Fix: a table no longer goes to an error screen while one of its columns is
  still loading. A resource-array cell reads its own property from the store to
  decide between the select and relation pickers, and asked for that property's
  form category before the resource had arrived. A property with no datatype
  yet threw "Unknown datatype: undefined", which reached the page's error
  boundary and replaced the whole table. An absent datatype now means "no
  category yet", the cell renders as a relation until the property lands, and a
  datatype that is present but unrecognised still throws, since that is a real
  gap rather than a slow fetch.

- `@tomic/lib`: `store.createSubject()` and `store.isAliased()` are deprecated
  (they still work). The app no longer creates temporary `_new:` subjects
  that are renamed on first save: the new-resource form, new-resource dialogs
  and new table rows all create their resource with `store.newResource()`, so
  it has its final subject from the start. Use `store.newResource()` (with
  `deferGenesis: true` for a draft that is filled in before its first save)
  and read `resource.subject`. `_new:` subjects written by older builds are
  still read and synced as before.

- `@tomic/lib` answers a stale drive-sync probe (`SYNC_RESEND`) with the full
  version-vector `SYNC` instead of a range-based set reconciliation over
  `RBSR_FP` / `RBSR_ITEMS`. The range descent cost the server more than the
  full exchange. `rbsr.ts` is gone, and `WSClient.rbsrItems` is
  now `WSClient.driveInventory`.

- A workspace a Cloud Server node refuses ("not enrolled") no longer sits on
  "Connecting…" with changes pending forever. The server card says the server
  doesn't host it, and "Sync this workspace with this server" can be turned
  off even though the server won't answer, keeping it on this device. A
  suspended Cloud Server enrollment no longer counts as hosted, so the app
  stops pointing a drive at a node that will refuse it.
- Fixed opening the app while signed in to atomic.place sending you to sign
  in again, and signing in with your secret then signing you out of
  atomic.place. A backup saved before the `did:ad:` → `atomic:` rename names
  your agent in the old spelling, and the check that compares it with the
  agent on this device compared the text, so one agent looked like two. The
  gate then switched identities, and the secret sign-in ended the account
  session as if the secret belonged to someone else.
- Fixed a drive restored from Cloud Vault on a new device showing its raw
  identifier as its title, or being replaced by an empty new workspace. The
  app kept the answer it had before the restore ("not found") and trusted it
  over the data the restore had just written, so sign-in could decide there
  was nothing and create a new home over the restored one.
- A private workspace the app has to recreate is titled after whoever it
  belongs to, like the one onboarding and an accepted invitation already
  make. A returning account on a second device, and a sign-in whose cloud
  restore did not finish in time, used to land in a workspace called "My
  drive" moments after proving who they are, which reads like the wrong
  account. An account with no name set still gets the default.
- Fixed a private workspace being titled `[i18n-404:1664]`. That title is
  written when the workspace is made, so it stayed. The app composed it from
  the translation catalog while still starting up, and the catalog is not
  always loaded by then; the default is a plain string again, and the name
  beside it is deliberately kept out of the catalog for the same reason.
- The Share dialog is one screen: invite people, see who has access and change
  their role (Can write, Can read, Remove access), see who gets in through a
  parent folder, and set public access to Off, Read or Write. On hosted Atomic
  you can type email addresses and an optional message and the invite link is
  emailed to them; on a self-hosted server the invite link, with its role, is
  what you copy and send yourself. The title shows the resource's name.

- Fix: a presence announcement carrying something Loro cannot store no longer
  breaks the tab. A view's presence payload is typed as whatever that view
  likes, so a callback or a class with methods can travel in it, and Loro
  answers such a value by panicking rather than erroring: in a browser that
  arrives as a bare `RuntimeError: unreachable`, and the wasm module is unusable
  afterwards (a cyclic object corrupts its heap instead). Because the entry is
  retained and re-sent every ten seconds by the presence heartbeat, storing one
  turned into an unhandled error on a timer for as long as the tab stayed open.
  Announcements are now checked before they reach Loro, a refused one names the
  offending field in the console and leaves the last good entry in place, and a
  broadcast that fails anyway stops the heartbeat instead of repeating itself.

- Documents and meetings show a formatting toolbar above the text (block type,
  bold, italic, strikethrough, quote, code, link, lists, image and mention), so
  new users don't have to know the `/` and `@` commands. It can be hidden, which
  the browser remembers, and brought back with the small button in its place.
- Fix: editing a kanban card's title is reliable. A space or Enter typed in
  the title started a keyboard drag of the card, which swallowed the space,
  moved focus away and saved a partial title; selecting text with the mouse
  could start a drag too. The editor also had a different size than the title,
  so the card resized when editing started and the next click could land on
  another card and open it. The editor now matches the title's box and wraps
  like it, opens with the caret under the click, commits on Enter or blur,
  cancels on Escape, and shows the new title while it saves.
- AI chat options and the speech settings let you pick the microphone used for
  voice messages. The agent select in AI chat options is clickable over its
  whole width again: an inline width left its chevron outside the select.
- Fix: someone who signs up from an invitation and has no recovery backup can
  still accept it. The portal opens the restore step for an invitee whenever it
  cannot rule out an earlier identity, and with nothing to restore that step
  stopped at "No recovery backup was found". It now offers to create the
  account, keeping the invitation.
- Typing `@` in a document lists recently opened resources in that drive, topped up with the drive's own children, instead of "No results found".
- The sidebar's New button stands out for first-time users. It opens the page
  for everything you can build (apps, websites, tables, templates), but at rest
  it is a faint grey line under the tree. Until the New page has been opened
  once in this browser, it shows in the accent colour on a soft tint and pulses
  a few times after 20 seconds.
- Fix: a task added from a table's calendar, grid, quick-add button or paste
  now starts in the board's Todo lane instead of "No status". Tables carry
  `table-row-defaults` (property to starting value), which every way of adding
  a row fills in for what it does not set itself. Templates set it (Todo, Lead,
  Wishlist, Want to read, Invited), as does a Status column the board creates,
  and any board lane can be made the default from its header menu.
- Fix: a table breakdown's "n rows" counts every row in the group. It showed
  how many rows fed the first statistic, so Project tasks, which sums Estimate,
  read "0 rows" under each status until tasks had an estimate. And a select
  option's page counts the rows that use it through its column (a task's
  Status), not only through `tags`, so Doing no longer reads "0 resources".
- Move the Connections and Automations buttons above table views into the table's context menu, next to Export to CSV. They open the same dialog as before.

- App frames call the integration proxy directly, with a capability instead of a relay (ontola/atomic-plugins#54; replaces #1657's `proxy` relay and LocalThought's rotating connection codes, which the new proxy no longer issues). A frame makes its own non-extractable Ed25519 key in memory; the page checks that the connection is delegated to the app and signs a capability bound to that key (`integration-proxy-capability-v2`, 10 minutes); each request is signed by the frame key with a version 2 request signature. `store.proxy.request(...)` keeps its shape; it mints a new capability shortly before expiry and once more on a `capability_expired` refusal. View op `proxy` is gone, `proxyCapability` is new. Connecting no longer logs in at the proxy: the page redeems the handoff signed with the user key, which makes the user the connection's owner, then delegates it to the app (also signed). The connect bar offers an existing connection for the same platform, which only adds a delegation. Only apps with their own agent (made with `createApp`) can be given a connection for now; others are told so. Where WebCrypto has no Ed25519 the frame fails with a message saying so. Existing connections are not migrated: connect again.
- `@tomic/lib`: `signRequest(url, agent, headers, { method, body })` makes a version 2 request signature (ontola/atomic-plugins#54), which also covers the method and the SHA-256 of the body and sends `x-atomic-signature-version: 2`. Without `method` it signs version 1 as before, and a string fourth argument is still the legacy subject. New exports `requestSignatureMessageV2`, `sha256Hex` and `SIGNATURE_VERSION_HEADER`. `Agent.generateNonExtractable()` makes an agent whose Ed25519 key is a non-extractable WebCrypto key, with subject `atomic:agent:<public key>`; where WebCrypto has no Ed25519 it throws instead of falling back to an extractable key.
- Plugins moved to [atomic-plugins](https://github.com/ontola/atomic-plugins). The Integrations page lists what that catalog publishes (`catalog.json`, fetched at runtime; the URL is configurable under Settings > Integration) instead of plugins compiled into the app and server. The bundled GitHub issues, Notion, Pets, MT940/camt.053, Clockify and Google Calendar (Devonian) integrations, the `devonian` dependency and the `/app/devonian-demo` page are removed. The Todoist lens and the Moneybird administration picker are removed too. LocalThought connect and sync, and the "Show API plugins" toggle, are removed from the app: plugins will run in their own iframe and make proxy calls through the host.
- Tracker tables get an Issues view: open and closed issues split by the status column (or a boolean column), filtering by title or `#number`, New issue, and Close/Reopen per row. The Issue Tracker template opens it as a tab.
- Columns whose property has no name are labelled from its shortname, capitalised and with dashes shown as spaces, in the table heading, filter bar, property toggle and summary bar. A name someone typed is still shown exactly as written.
- An import that stops early (for example at the 5,000-record cap) keeps what it fetched and shows "Synced with issues" instead of failing outright.
- A plugin run that proposes no changes shows only Close, instead of a disabled "Apply 0 changes" button.
- Fix: the integration proxy may live on a `.localhost` name. `proxyOrigin`
  allowed plain http only for the bare `localhost` and `127.0.0.1`, so a proxy
  at, say, `http://atomic.localhost:19090` was rejected, and because the value
  is read during render that rejection replaced any page showing integrations,
  the settings page included, with "Error loading resource". RFC 6761 gives the
  whole `.localhost` TLD to loopback and browsers treat those names as secure
  origins, so they are accepted now, `[::1]` with them.

- Improve AI chat on phones: use the full screen width, keep the composer above the keyboard and the final response line visible as it opens, remove the bottom spacer, reduce padding, use the full message width, add the chat resource menu to its header, and move model selection and token usage into Chat options. Remove generated follow-up suggestions and rename Atomic Assistant to AI chat ([#1591](https://github.com/ontola/atomic-server/issues/1591)).

- Fix: someone joining a drive through a browser invitation is told when the
  pairing is not getting anywhere. The page showed "Connecting…" and "Waiting
  for a peer" indefinitely: `WebRtcPeer`'s 60 second pairing timeout only
  exists on a peer that has built an `RTCPeerConnection`, and the guest is the
  one waiting for an offer, so it had no timer at all. After 60 seconds without
  a peer the page now says so and points at what the inviter has to do. The
  attempt keeps running, so a slow pairing that later succeeds still does.
- Fix: the editor's slash menu no longer reaches through an unmounted renderer.
  `onStart` positions the menu again on the next animation frame, which can
  land after the suggestion was destroyed.

- Fix: someone who opens a chatroom shared from another drive sees the messages
  in it. The message list is a collection query, and a collection defaults its
  drive scope to the viewer's active drive. A guest arriving through an invite
  has their own drive selected, so the query went looking on the wrong drive and
  answered with nothing, leaving "No messages yet" on a thread that had them.
  The query now scopes to the drive the thread itself is stamped with, which
  for a shared thread is the owner's. The same hook backs the comments panel
  and the meeting chat, so those are fixed with it. Scoping to the thread's
  subject instead, as this first did, fixed the guest's first read but broke
  every later one: the local index is keyed by drive, a subject is not a key
  in it, and the panel then stopped showing messages other people sent while
  it was open.

- Identifiers are now emitted as `atomic:` (`atomic:{genesis}`,
  `atomic:agent:`, `atomic:commit:`, `atomic:blob:`, `atomic:node:`).
  `did:ad:` is accepted forever and names the same resource. Pairing is
  `atomic:node:{id}?v=1&drives=*`; a node identifier starts pairing,
  anything else navigates. The store canonicalizes at `normalizeSubject`.
  Fetch uses `/resource?subject=` (`/atomic` and `/did` are aliases).
  Sync lists the `canonical-scheme` capability and sends `did:ad:` to a
  server that does not advertise it. Blob copy, identity mint, and node
  pairing accept both spellings (#1584).

- Fix: installing a plugin works again. Since the `Installation` class started
  requiring `release`, the server refused the commit that creates one with
  "Property .../properties/release missing", the outbox dropped it as terminal
  and nothing was installed; both the integration store and a zip upload go
  through `installRelease`, so neither worked. `store.newResource` signs the
  genesis commit from the propvals it is handed and holds it until `save()`,
  so a property set between those two calls is missing from the commit the
  server validates. `release` is now one of the propvals.

- Fix: opening an AI chat no longer risks taking the page to its error
  boundary. `useEditor` replaces the tiptap editor when its dependencies change
  and destroys the old one, which nulls its `commandManager` while its last
  state stays readable, so `isEmpty` still answers and `commands` throws
  ("Cannot read properties of null (reading 'commands')"). A prefill arriving
  in that same breath is what "New automation" and "AI edit" do. Both effects
  now check `isDestroyed`, and a prefill that is skipped is re-applied to the
  editor that replaces it.

- Fix: the authentication cookie is refreshed before the proof inside it
  expires. `setCookieAuthentication` signed a proof once and stored it for a
  day, and `checkAuthenticationCookie` only asked whether a cookie existed, so
  a browser went on presenting the same proof for as long as the tab stayed
  open. Since the server started refusing a proof older than five minutes, that
  meant cookie-authenticated requests failed five minutes into every session,
  with nothing re-signing. The cookie now lives no longer than the proof it
  carries (`AUTH_PROOF_MAX_AGE_MS`), and the freshness check reads the signed
  timestamp out of the cookie and reports an ageing proof as absent
  (`AUTH_PROOF_REFRESH_MS`), which is what makes the request path install a
  fresh one.

- The data-browser no longer reports to Sentry from a dev server. Vite's hot
  reload legitimately throws while swapping modules ("\_s is not a function",
  "Cannot access X before initialization", all with `@react-refresh` frames),
  which is not a defect in anything shipped, and those arrived rated above
  every real bug in the backlog. `initSentry` returns early when the resolved
  environment is `development`; setting `VITE_SENTRY_ENVIRONMENT` still reports
  from a local build on purpose.

- Perf: creating a plugin on a drive that has no plugin schema yet no longer waits for nineteen round trips. `ensureSchema` writes the sixteen properties and three classes of `pluginSchema()` with one save each, and `ensureAll` awaited them one after another, which is most of the time between clicking "New plugin" and the page appearing, and enough to time the e2e suite out. The terms are independent resources under the same ontology and none reads another's subject, so the creates now go out together; the ontology's own list is still assembled in spec order.
- Fix: deleting a resource no longer leaves a "Resource with error" row in the sidebar. A `parent=` query keeps answering with a destroyed child for a moment (the answer was computed before the destroy landed, and `Collection.fetchPage` races the local index against the server's `/query`), and every reader that had not itself witnessed the delete put the row back — which is not cosmetic, because rendering the row asks the store for the resource and re-creates the entry the destroy removed. "This subject is destroyed" is now one fact on the `Store` (`isDestroyed` / `clearDestroyed`, the in-memory half of the tombstone `removeResource` already wrote to the local database) instead of a suppression set per reader: `Collection._removedSubjects` and `useChildren`'s `removedRef` are gone, and both read the store. A destroyed subject is never a member of a collection, incoming state for one is refused after the server ack as well as before it, and `getResourceLoading` answers for one from the tombstone instead of firing a request that can only 404. Only creating a resource again under the same subject lifts a tombstone; a stale answer no longer can.
- Toasts no longer cover the navbar's buttons when the navbar is at the bottom: the toast container is lifted by the navbar's height, so the sidebar toggle, search and context menu stay tappable while a toast is up. The sidebar's 3.8rem `OverlapSpacer`, beneath the App panel, is gone: it dated from the floating-navbar mode and guarded an overlap that cannot happen, since the sidebar's height already excludes the navbar ([#1565](https://github.com/ontola/atomic-server/issues/1565)).
- The navbar sits at the bottom by default on phones and tablets, so the sidebar toggle, the search button and the context menu stay within thumb reach. The signal is a touch-primary pointer rather than viewport width, so a landscape tablet also gets the bottom bar and a narrow desktop window does not. Desktop keeps the top bar, and a position picked in Settings is untouched ([#1565](https://github.com/ontola/atomic-server/issues/1565)).
- Fix: a local database that cannot be decrypted is no longer deleted on sight. `openClientDb` discards and recreates an undecryptable OPFS file only when the caller passes the new `discardUndecryptable`, and the data-browser passes it only when no wrapped key record exists for that agent — i.e. when the key is genuinely unrecoverable rather than merely absent from this page load. The old behaviour was unconditional, on the reasoning that the file is a cache whose contents are re-fetchable from the server; that is false for a local-only drive, whose only copy it is. Relatedly, `resolveDbKey` no longer invents a fresh key when an agent has a wrapped key record but no session key (an agent restored from a non-extractable keypair, where no secret enters JS). It returns null and no worker is started, so the store runs server-only until a sign-in with the agent secret or recovery code unwraps the real key — which is what the code's own comment already claimed it did. Minting a key in that state produced exactly the wrong-key open that triggered the delete, so a drive that existed only in the browser could be destroyed with no user action, while its key was still sitting in IndexedDB waiting to be unwrapped. New `discardUndecryptable` option on `ClientDbOptions` and the worker's `init` message, defaulting to off.
- Fix: `agentVaultProof` verifies that a live signature reproduces itself unless the signer positively declares itself deterministic. It used to double-check only signers that declared `signsDeterministically: false`, so one that said nothing was taken on trust — and a signer that randomizes (WebKit's WebCrypto does, for Ed25519) could have had a non-reproducible signature turned into the key its Cloud Vault backups are wrapped under.
- Fix: `@tomic/lib` writes the Loro `datatypes` tags in the export path shared by genesis and drain-time signing, after the user's pending ops are sealed into their own commit. The drain used to tag first, which folded a `set()` edit into the tag write's `atomic:system` commit — the canvas undo stack skips that origin, so the first edit of a `json`/reference property after a save could not be undone.
- Perf: a cold page load asks the local database (OPFS worker) for all the resources a render pass mounts in one round trip instead of one per `useResource`. `Store` coalesces the render-phase cache misses of a tick into a single `getResourcesWithSnapshots` call (chunked at 200 subjects), and a subject asked for twice while a read is pending or in flight shares that read. 50 mounted resources went from 50 worker messages to 1; the tri-state answer (`true` / `false` / no database to ask) and the "ask again once the database attaches" behaviour are unchanged.
- Fix: deleting a resource while offline no longer loses the delete. `Resource.destroy()` now goes through the durable `LocalOutbox` like every other write: the signed destroy commit is queued (`OutboxEntry.signedDestroy`, persisted in localStorage), the resource is removed locally at once, and the drain POSTs the envelope with the usual backoff and reconnect replay. Online, `await destroy()` still resolves after the server acknowledgement and rejects on a real refusal; offline it resolves with the delete queued. A resource created and deleted before either write reached the server is dropped without a POST, and a server answer that the resource is already gone counts as acknowledged instead of retrying forever. While a delete is queued, incoming state for that subject (a subscription push, a fetch that raced the delete, a stale OPFS row) no longer resurrects it. `Store.hasPendingDestroy(subject)` is new; `LocalOutbox` gains `setDestroyCommit`, `clearDestroy` and `discard`.
- Fix: the outbox decides whether a refused commit is terminal (drop it), benign (drop it quietly) or blocking (park it) from the server's structured error code first — the `ERROR` frame's `code` over WebSocket, or the `errorCode` property on the HTTP `/commit` error body — and only falls back to matching message text when the response carries no recognized code (older servers). Previously the store's "benign drop" check (`is_genesis: true, but the resource already exists`, `Commits cannot be edited`) matched message text only, so a wording change on the server would have turned a silent bookkeeping drop into an error toast per commit, and "Commits cannot be edited" had no code at all. New `ErrorCode.IMMUTABLE_COMMIT` (10) and `isBenignTerminalCommitError(message, code)` in `@tomic/lib`.
- Local Thought connections install a folder after one access check and import in the browser without a preview dialog. Opening the folder or a table refreshes automatically, with five-minute refreshes while open, visible sync status, and local-edit preservation.
- Fix: form inputs validate before writing. `InputString` and `InputURI` no longer put an invalid value into the resource while showing an error; all inputs share one validate-then-set hook (`useValidatedInput`) and surface the datatype's actual error message (e.g. "Not an integer") instead of a generic "Invalid value". `ResourceField` now accepts and forwards `commit` / `commitDebounceInterval`, and every input honours `commitDebounceInterval` (Markdown, Number, Boolean, Date, Timestamp, Resource, ResourceArray and FilePicker previously fell back to the 100 ms default). A required field whose value loads after the first render is now flagged correctly.
- Fix: `Resource.remove()` and `Resource.push()` emit `LocalChange` like `set()` does, so `useValue` / `useArray` re-render when a field is cleared or an item is appended. `useValue`'s setter clears a previously reported validation error when called with `undefined`. `useArray`'s `push` saves through the same debounced scheduler and error handling (`handleValidationError` / `store.notifyError`) as `set`, instead of an immediate `resource.save()` that only logged failures. `StoreContext` no longer defaults to a phantom `Store`: `useStore()` throws when no `<StoreContext.Provider>` is mounted.
- `@tomic/lib`: one list of server-managed properties (`server-managed-props.ts`) replaces the three copies in `resource.ts` and `store.ts` that had drifted apart; the OPFS cold-load guard now also treats an inline `genesis` certificate as skeleton, not content. One serializer (`Resource.toClientDbJsonAd()`) writes the local-database row from both `Store.addResource` and `Resource.persistToClientDb`, and a durable save now records its write in the store's dedup stamp so the next ingress does not rewrite the same row.
- Comment on a table row, like in Notion. Every row's gutter carries a comment bubble: it shows up on hover for a row with nothing on it yet, and stays put — with the count, highlighted while unseen — for a row that has comments. Clicking it opens that row's thread in the Comments panel, headed by the row's title; another row's bubble switches threads, and the same row's closes the panel. A row is a resource of its own, so its thread is the ordinary one (Messages whose `about` points at the row) and needs no setup. The Comments panel can now be aimed at a resource inside the page rather than only at the page's own; the navbar button keeps opening the page's thread.
- Fix: the fork bar no longer fetches the server root on every resource page.
  It renders above every resource and only returns `null` for a non-fork after
  its hooks have run, so `useResource(originalSubject ?? '')` fired for all of
  them; an empty subject resolves against the page origin, which serves no
  resource (no Drive is created at `/`), so each page load spent a request on a
  404 and logged a console error. It asks for `unknownSubject` instead, which
  the store answers from memory without touching the network. This is what made
  the `offline-persistence` and `offline-tables` e2e specs fail: they assert on
  unexpected browser console errors, and with the WebSocket disconnected the
  miss surfaced over HTTP as a logged 404 rather than a silent protocol answer.
- The "All versions" link is gone from the version scroller. It pointed at the
  server's `/all-versions` endpoint, which rendered the same history the
  scroller was already showing, paginated and without attribution. Both
  endpoints behind it are removed.
- Fork bar: "Review changes" opens the per-property diff (the original's current value against the fork's) and names the properties the original also changed since the fork, so a reviewer sees what a merge writes over instead of a count.
- A dashboard is reachable from its table: "Add view" offers **Dashboard**, which creates an empty Dashboard as a child of the table and shows it as a tab (`view-kind: dashboard`, `view-dashboard`). Switching an existing tab to Dashboard does the same. The Dashboard stays a resource of its own, so a Drive page or a document can still embed it.
- Fix: creating a second table column with a name that already exists in the drive's ontology (e.g. two "Status" columns) no longer mints a colliding property shortname that silently corrupts the ontology. A compatible existing property is reused instead; an incompatible one gets a disambiguated shortname (`status-2`) ([#1504](https://github.com/ontola/atomic-server/issues/1504)).
- Verified the GitHub issues (devonian) plugin keeps issue open/closed state and Atomic kanban card status in sync in both directions, including dragging a card in the real kanban board; added regression coverage for reopening and for the native drag path ([#1505](https://github.com/ontola/atomic-server/issues/1505)).
- Stop restoring stale right-side panels across sessions, accounts and drives; close meeting/comments panels when their target disappears.
- Following indicator: a tight blue ring on the followed avatar in the navbar and sidebar, expanding to a "Following" chip on hover ([#1486](https://github.com/ontola/atomic-server/issues/1486)).

- Fix: file previews and avatars wait for the local blob lookup before requesting the server, avoiding transient 404s for offline uploads. `useFileObjectUrl` accepts an optional network fallback URL and returns `undefined` while the local lookup is pending.

- Fix: `@tomic/cli` `ad-generate ontologies` works with `did:ad:` ontology subjects. A DID is not an HTTP URL: the CLI needs `serverUrl` (the Atomic Server origin) and fetches `GET {serverUrl}/did?subject=…`. Pasting the address-bar form `https://host/did:ad:…` no longer fails with `Resource has wrong subject in @id` — that URL is an alias, and the resource's `@id` is the DID. `ad-generate init` writes `serverUrl`.
- Page transition animations are now **opt-in**. They still break outside Chromium on desktop (a card-to-page morph blows up into an overlay on Firefox and on Android Chrome), so they are off until every browser we support is verified ([#1563](https://github.com/ontola/atomic-server/issues/1563)). Settings > Accessibility gains "Enable page transition animations" in place of the old "Disable" checkbox, backed by a new `viewTransitionsEnabled` localStorage key (default `false`). The old `viewTransitionsDisabled` key is no longer read: reusing it would have left transitions on for anyone who had ever toggled the old checkbox back off. The transition machinery and CSS are untouched, so turning them back on is a default flip.
- Fix: page transitions on Firefox no longer smear into a giant overlay or get skipped entirely. Snapshot sizing is scoped by `view-transition-class` (titles keep the height-based aspect-ratio rule; card→page morphs fill the group), title links that wrap a heading are `inline-block` so Firefox does not treat them as duplicate names (IB splits), and a failed or hung `startViewTransition` still navigates and skips the overlay instead of covering the page.

## [v0.41.0-beta.7] - 2026-09-12

- Add template onboarding with editable previews and consistent mobile UI.
- Prevent Cloud Vault growth on refresh and download vault objects concurrently.
- Connect the selected hosted drive before falling back to vault restore during sign-in.
- Preserve editor selection during remote updates and improve focus, table selection and save-state feedback.
- Fix deleted sidebar items returning from stale queries.

- Add peer rooms for up to eight simultaneous browsers on the Sync page with WebRTC collaboration, OPFS reconciliation and attachment sync without a Cloud subscription. Discovery defaults to the shared managed signaling service, independent of the drive’s data node. Export `BrowserPeerSync`, `WebRtcPeer` and `WebRtcTransport` from `@tomic/lib` ([#1396](https://github.com/ontola/atomic-server/issues/1396)).
- Portal Open links select their workspace; ordinary resource links keep the current drive.
- Sync distinguishes remote node data from Cloud Server enrollment, explains drive-specific plans, and refreshes account/recovery status after portal sign-in.
- Account linking explains its purpose without implying another purchase or workspace transfer.

- Reconcile the selected cloud drive after switching drives or signing in on an open connection, so Sync no longer waits for a page refresh to confirm its status.

## [v0.41.0-beta.6] - 2026-09-09

- An older server response no longer rolls back the local cache after an edit, fixing dashboard configuration reverting on reload.

- Private plugin views load authenticated assets through the parent while retaining their sandbox.
- Idempotent offline saves no longer leave the sync queue retrying an empty update.
- Navigating to sign-in no longer fetches the welcome screen as a data resource.

- Account recovery: reveal the agent secret with a recovery code when passkey authentication is unavailable, and enroll an additional passkey.
- Desktop onboarding explains workspace discovery with a dedicated loading screen, offers discovered sources and a manual server address, and retries while waiting for another device.
- Sync and Cloud Server status now describe the selected drive; linking a cloud account does not imply that its workspace has been transferred.
- Cloud Vault backups preserve drive names and emoji, run incrementally, and retry transient failures.
- Security fixes bind managed account tokens to their portal and validate links and uploaded content.

- Right-clicking a resource (sidebar link, table cell, kanban card) opens the same searchable action menu as Cmd+M: the filter input is focused, typing narrows the actions, Enter runs one.
- Fix: `Store.applyIncoming` imports the echo of this client's own commit before deduping it, so the server's `lastCommit` stamp lands locally and a collaborator's next edit applies instead of triggering a catch-up fetch that remounted the editor.
- Fix: an own commit's echo is recognised by signature (registered at sign time), not only by the `lastCommit` the ack stamps, so an echo that lands before the ack no longer re-renders the page mid-edit (the tag picker in the tables e2e closed under load).
- Fix: ops that arrive from the server are folded into the Loro save cursor as they are imported, and an ack keeps them there. Without this the echo made the resource look dirty again after every save and the client re-committed an empty delta every 130 ms until reload.
- Fix: a pending edit that Loro has to seal early (an import, a snapshot export, a server response written into the doc) is committed under the token the next drain will use, so it stays in its own History version instead of collapsing into the base one.
- Fix: automatic Cloud Vault backups failed in the browser with "Cannot convert 1 to a BigInt" — the checkpoint number is a 64-bit integer on the WASM side and must be handed over as a BigInt.
- Fix: the recovery-code step of onboarding threw `_w_ctx_ is not defined` in the dev build (the i18n extractor emitted the nested-message form for one button label without its callback); the label is a script-scope string now.
- Cmd+Up (go to parent) works in tables again: ArrowUp no longer matches
  with Ctrl/Cmd held, and the parent action fetches the resource when a
  stub has not yet materialized `parent`.
- `useCollection` resets `ready` when the query changes, so the table
  grid's `aria-busy` stays true until the new page lands.

- Commits are signed envelopes: `CommitDetail` does not fetch `did:ad:commit:`
  resources; author and dates come from the resource. History no longer
  navigates to a commit DID, and the Sync page log no longer links commit ids.
  Sequential saves no longer set `previousCommit`.
- History shows who signed each version. `Store.getHistoryAttribution(subject)`
  merges the server's `GET /history-attribution` with the local ClientDb
  (`historyAttribution`), and `VersionTitle` labels a version
  `by <agent> Verified` (signature checked), `Unverified` (envelope present,
  signature failed) or `by peer … Unattributed` (no envelope covers it).
  `attributionForVersion`, `mergeHistoryAttributions`, `parseHistoryAttribution`
  and the `HistoryAttribution` / `Attribution` types are exported from `@tomic/lib`.
- [#1232](https://github.com/ontola/atomic-server/issues/1232) Unified
  actions: the ⌘K palette shows a capped Actions section for the current
  resource, hotkeys and the shortcuts overlay/page render from the action
  registry, and simple verbs (`delete`, `favorite`, `share`, `history`)
  derive in-app AI tools.

## [v0.41.0-beta.5] - 2026-09-04

- `@tomic/lib`: `Store.search` uses the durable WASM/OPFS inverted index
  (`ClientDb.search`) for local hits, including `filters`. The MiniSearch
  in-memory index is removed. Online searches merge with hosted `/search`
  (same KV engine). Offline without ClientDb returns no local hits.
  `ClientDbWorker.search` / `NodeClientDb.search` added. Removed
  `escapeTantivyKey` — `filters=` is exact `property:"value"` pairs, no
  query language.
- Fix: [#1358](https://github.com/atomicdata-dev/atomic-server/issues/1358)
  Cloud Vault restore on Safari (and any WebCrypto signer) failed with "no
  wrapper in this envelope accepted that credential". The agent vault proof
  asked the signed-in agent's provider for a signature, which on WebKit is
  WebCrypto with a randomized nonce — a different valid signature every
  call, so the KEK never matched. The proof is now derived once with noble
  (RFC 8032, matching the server) from the raw key at sign-in and persisted
  beside the keypair. When no stored proof exists, a live signature is only
  accepted if signing twice reproduces it.
- Fix: signing in with a passkey or secret on a browser that has no
  control-plane session no longer ends on "Your data is on another device"
  with nothing to do. The connect-device step checks for a session first
  and, when there is none, offers sign-in on the portal (or the device-link
  panel in a webview that cannot hold the cookie).
- Onboarding: the connect-device screen names one way in — restore from the
  backup, sign in to the account that keeps it, or the second-device routes
  — and folds the rest under "…or bring it over from another device".
- Sidebar drive switcher is a two-part control: the drive's emoji or icon
  (home for the private drive) plus its name, both halves bordered like a
  segmented button.
- Quick-create class shortcuts reveal on hover and stay hidden on touch
  (the New page still has them).
- [#1338](https://github.com/atomicdata-dev/atomic-server/issues/1338) Title
  row on touch and narrow screens: the Add icon / Add cover ghost buttons
  next to a page title only render where the viewport can hover and is at
  least 600px wide; elsewhere they appear in the resource context menu.
- Title editor wraps like the heading (a textarea that grows with the text)
  instead of becoming a single-line input that scrolls sideways. Clicking a
  title places the caret under the pointer instead of selecting the whole
  title (a freshly created resource still selects its placeholder). The
  go-to-parent arrow on narrow nav bars is gone.
- The unsaved-changes asterisk is gone. Autosaving editors set the dirty
  flag between every keystroke and its commit, so it blinked on every tap
  and told the user nothing; the sidebar sync item already spins while
  commits are in flight.
- `@tomic/lib` live collaboration speaks binary `EPHEMERAL`. Edits in progress, cursors and drive presence are sent and received as `EPHEMERAL (0x40)` frames (`encodeEphemeral` / `decodeEphemeral`, `EphemeralKind`), raw bytes instead of base64 JSON in the `LORO_SYNC_UPDATE` / `LORO_EPHEMERAL_UPDATE` / `PRESENCE_UPDATE` text frames, which are gone. `WSClient.sendLoroSyncUpdate`, `sendLoroEphemeralUpdate` and `sendPresenceUpdate` now take `(subject, bytes)`; `Store.__handleLoroSyncMessage`, `__handleLoroEphemeralMessage` and `__handlePresenceMessage` take `(subject, bytes)`. The subscribe / unsubscribe frames are still text.
- `@tomic/lib` drive sync speaks binary `SYNC`. The hash-first probe on connect and the reduced reconcile after the RBSR descent are sent as `SYNC (0x30)` with `"probe": true` / `"subjects": [...]` in the JSON tail, and a stale probe is answered with the new `SYNC_RESEND (0x38)` (`decodeSyncResend`, `Tag.SYNC_RESEND`). The text `SYNC_VV` request and text `SYNC_RESEND` answer are gone; the `RBSR_FP` / `RBSR_ITEMS` descent is still text. Servers advertise `sync-probe`; an older server ignores the two keys and runs a full reconcile.
- `@tomic/lib` cleanup. Switching drives now `UNSUB`s the previous drive's fan-out (until now every drive opened in a session kept pushing its commits to the socket). `Store.waitForServerConnected(timeoutMs)` is public and is the one implementation of a wait that existed four times over (`Collection` and two data-browser helpers now use it). Removed: the write-only `serverHasCapability` / `getServerWsCapabilities` cache (the live list is `WSClient.serverCapabilities`), `Store.logIncomingCommit`, the `debugFrame` codec helper and the exported `supportsWebSockets` (all without callers), and a skipped integration test targeting APIs that no longer exist. Liveness constants moved to `liveness.ts`.
- `@tomic/lib` sync protocol follow-ups. The WebSocket client introduces itself with a `HELLO` on open (`CLIENT_CAPABILITIES`, today `commit-ok-slim`), and a server that honours it answers `COMMIT` with a slim `COMMIT_OK` carrying only the commit id; `postCommit` resolves with the commit it signed plus that id, and still accepts the full-JSON ack from older servers. The AUTH proof is bound to the socket: the client signs `{origin}#{nonce}` with the nonce from the server's `CHALLENGE` frame (falling back to the timestamp-only proof after 300 ms on a server that sends none), so a captured proof cannot open a session anywhere else. The outbox drain is pipelined: subjects of one ordering tier (agents, then the drive, then children by depth) are drained up to eight at a time with a barrier between tiers, instead of one round trip per subject (`OutboxDrainContext.tierOf`, `DEFAULT_DRAIN_CONCURRENCY`). A `SYNC_DIFF` no longer pushes raw bytes for a subject the outbox still owns, and the RBSR reconcile no longer offers such subjects; the drain delivers them signed. `ErrorCode.INVALID_SIGNATURE (9)` added. New `websockets.test.ts` exercises the client against a fake socket.
- `@tomic/lib` sync protocol: the WebSocket client now detects a silently dead socket. When the server advertises the `keepalive` capability (in its `AUTH_OK` payload), the client sends a `KEEPALIVE` after 20 s without any inbound frame and closes the socket after 45 s of silence so the reconnect loop takes over; before, a dropped connection stayed "connected" until the next write failed and every push in between was lost. The server's advertised capabilities are exposed as `WSClient.serverCapabilities`. New `WSClient.unsubscribeFromDrive` sends the binary `UNSUB`, which the server now honours. Removed the dead `WSClient.subscribeResource` / `unsubscribeResource` (no callers; the browser is drive-`SUB` only, and the text `UNSUBSCRIBE` frame they sent was never handled). `encodeSync` now writes the length-prefixed hex hash the Rust decoder expects. `ErrorCode.AUTH_FAILED (8)` added. A shared golden-vector test (`protocol_vectors.json`, generated by the Rust codec and mirrored into `browser/lib/src/`) pins the TypeScript and Rust codecs byte-for-byte.

## [v0.41.0-beta.4] - 2026-09-03

- Desktop & mobile apps: the Sync page now offers "Sync with AtomicServer.eu" and Cloud Vault, and "Restore account" works from inside the app. The apps embed their own node, which names no provider, so the store builds now bake in the AtomicServer.eu address. A webview cannot hold the portal's session cookie, so instead of being sent to the portal's sign-in page (a dead end: the magic link opened in another browser), the app links to the account by device code — the same flow the Sync page uses — and the restore check re-runs in place once linked. The welcome-screen button is now labelled "Forgot it? Restore from AtomicServer.eu".
- Fix: signing in with a recovery code on the hosted app (an origin without a node) ended on "/" with "Offline: resource not available locally", and the Sync page said there was no backup. The drive defaulted to the origin, which nothing serves there; boot and sign-in now open the account's key-derived personal drive instead (node-backed origins such as atomicdata.dev keep the origin as their main drive). When the vault has nothing for that drive, the connect-device step says why, and offers the account's most recently backed-up drive if it has another one.
- Fix: a returning account on a device whose key was stored before the derived personal-drive subject was recorded beside it failed with "Cannot work out this account's private drive: its key signs non-deterministically…" as soon as it needed its home (sign-in, creating a drive). The non-extractable key cannot recompute the subject, but the Agent resource carries the pointer, so the Store now reads it from there (local copy, then the server) and caches it for the session.
- Fix: a Commit resource could end up in the sync outbox and stay there for good. Commits are immutable, so the server refused every attempt ("Commits cannot be edited."), the Sync page kept showing "Changes pending", and each reload retried. The Loro subscriber already skipped `did:ad:commit:` subjects but not the older `https://host/commits/<sig>` form; `@tomic/lib` now recognises both (`isCommitSubject`), never queues them, drops any that an older build persisted, and treats "Commits cannot be edited" as a terminal error.
- **Cloud Vault is on for everyone.** On a managed origin, every account's personal drive now gets an encrypted backup without asking: signing in (with a secret, a recovery code or a passkey) enrols the drive and backs it up, the app backs it up again a minute after the last edit and when the tab goes to the background, and an account that was already signed in is enrolled at the next load. A second browser that signs in and finds none of the data restores it from the vault before showing "your data is on another device"; the error page for a drive this device never held offers the same restore. Turning backup off on the Sync page is remembered, so the next sign-in does not switch it back on. Self-hosted installs are unaffected (no control-plane session, nothing to enrol). Every pass still seals the whole drive; incremental export is next.
- Fix: the hosted build no longer treats the origin it is served from as its server when that origin runs no atomic-server. The managed deployment serves the app from a shared static origin; someone on the free tier has no node, and the app kept retrying a WebSocket to that origin (with an error toast on the first screen), polled `/server` for a JSON document that came back as `index.html`, parked every commit in the outbox, and the Sync page counted the origin as "1 other device" and called Cloud Server "a migration, not a backup". The hosted build now asks its origin once at boot (`GET /server`); when the answer is not a node, the Store keeps the URL but opens no socket (`StoreOpts.connect: false`, `@tomic/lib`; the choice sticks to that URL, so the drive defaulting to it through `setDrive` does not open one after all), a new identity and its personal drive are registered local-only from their first save (the same routing the demo uses), and switching Cloud Server on promotes both to the assigned node. Source builds and the desktop shell are unaffected: only the hosted distribution probes.

## [v0.41.0-beta.3] - 2026-09-01

- Fix: opening a v1 document no longer shows a read-only page with an "Update Document" button that throws. Writable v1 documents migrate silently to the Loro-backed editor. Leftover Yjs-era V2 bodies still convert, but `yjs` is loaded only when those bytes are present.
- Fix: opening an adopted HTTP drive no longer moves the home server. A bare origin (`https://host`) is still a server switch; an HTTP subject with a path is a workspace and is fetched cross-origin, so a pre-DID drive on `atomicdata.dev` cannot take the session with it (websocket, DID auth, every later fetch).
- Fix: opening a filled table no longer flashes rows (or sidebar children) in the wrong order. Local queries are unsorted; hydrating each member used to optimistic-add them in arrival order before the client-side sort landed. The sidebar also listed every table row until the resource's class arrived. OPFS cold-load could shuffle array properties the same way by merging a JSON-AD-seeded LoroList with the stored snapshot. Reloading a table after a cell edit no longer leaves the page stuck loading: an OPFS snapshot replace was importing the same bytes twice and could drop `isA`. Table totals now re-query after the edit is queued to OPFS, so a sum follows a cell change without a reload.
- Dev: React Compiler now runs through native `oxc-transform-react` instead of `babel-plugin-react-compiler`. JSX/TS and Fast Refresh share that pass. styled-components `displayName` comes from Oxc's built-in plugin on Vite's oxc pass, so Babel is gone (`babel-plugin-react-compiler`, `babel-plugin-styled-components`, `@rolldown/plugin-babel`). Vite dev no longer pays a Babel tax per module (files that used to take ~100ms now land around ~10ms). Oxlint 1.79's compiler-powered Rules of React (`react/immutability`, `react/purity`, `react/error-boundaries`, …) are on; `set-state-in-effect` / `refs` / `static-components` stay warn until those call sites are cleaned up.
- Fix: clicking a button in the navbar no longer draws a blue outline around the whole bar. The bar used `:has(:focus)`, which matched mouse clicks; keyboard focus still shows on the button itself.

## [v0.41.0-beta.2] - 2026-08-01

### Atomic Browser

- Fix: asking the assistant to point a dashboard block at a different table left its view, its measured column and its chart's buckets pointing at the old one — so the block kept filtering and aggregating against a table it no longer showed, quietly answering nothing rather than visibly breaking. Those three are now cleared when the table changes, unless the same request replaces them. The Configure dialog already did this; the tool did not.
- Fix: asking the assistant to change what a block measures without naming a column — "average it instead of summing" — emptied the block instead. It now keeps the column the block already measures and changes only the function, and says so plainly when there is no column to keep. The same gap in the Configure dialog is closed too: Save is disabled while a sum or average has nothing to measure, rather than saving a block that renders as an em-dash.
- Fix: a dashboard's stored layout is now only what the page actually honours. It held `x`/`y` coordinates alongside each block's size, and nothing ever read them — so a layout the assistant computed, or a position implied by the block menu, was silently ignored while the blocks simply flowed in order. Layout is now size plus order, which is what both the menu and the grid can express; coordinates will come back with drag-and-drop, together with a renderer that honours them. Dashboards created before this keep their sizes.
- Fix: creating a dashboard from the New menu dropped you into the generic resource form, which renders its blocks and layout as raw JSON fields — a create screen asking you to hand-write a layout before any blocks exist to lay out. It now asks for a name and takes you to the dashboard, which is where blocks are added.
- **A dashboard can have the button too.** A new **Button** block puts a create button on a dashboard — press it and the numbers beside it move, on the page you are already looking at, which is what makes a dashboard something you use rather than something you read. It stores exactly what a table's own create button does and is configured through the same form, so there is one thing to learn. (A number updates immediately; a table block embedded beside it shows the new row after a reload.) Note that an embedded table block already carries its view's row-action buttons and its quick-add bar, so those needed no block of their own.
- **One-tap create.** A button above the rows that makes one: type "Milk" and press, or press once and the moment is recorded. Configure it from a view's tab menu — a label, optionally a field to type into, and optionally one value the new row starts with, which reuses the same four verbs the row actions use (so "Log set" can stamp today's date and create in a single press). With no field it is the whole interaction; with one it clears after each press, and Enter works, so a shopping list can be filled at speed. Stored on the View as `view-quick-add`, so two views of a table can offer different buttons, and `create_table` / `configure_view` take `quickAdd`. Shipped on the Grocery list ("Add item"), Plant care ("Add plant") and Workout log ("Log set").
- **Row actions: a button on every row, as configuration rather than code.** The verb a mini-app is mostly made of — "Watered", "Mark done", "+1", "Got it". Four kinds, and deliberately only four: stamp the current time into a date column, write one fixed value, flip a checkbox, or add a fixed amount to a number (use −1 for a "one fewer" button). Add one from **Add column → Action**, edit or remove it from its column heading. A button that records state reads as engaged once it has, so it doubles as the readout, and it goes busy then confirms while the commit is in flight. Every press is an ordinary commit on that row: rights-checked, synced, in history, undoable — and no buttons render at all for someone who cannot write, since an action that is going to be rejected is worse than none. Stored on the View as `view-row-actions`, so two views of a table can offer different buttons. The Plant care template now ships **Watered**, Inventory **+1 / −1**, and the Grocery list **Got it**. `create_table` and `configure_view` take `rowActions`, and `describe_table` reads them back.
- Fix: a computed column now updates as soon as the column it derives from changes. It used to show whatever it computed when it was first drawn — edit the quantity and its "Quantity × Unit price" stayed put until you reloaded the page; press a row action that stamps a date and the "days since" beside it did not move. The React Compiler was caching the computation against a resource identity that never changes, because the store mutates resources in place. Computed columns are now functions of the values they read, and each cell subscribes to exactly those. The timer's Start/Stop button had the same latent problem and is fixed with it. (A computed cell is still blank on the trailing row you are typing into, until that row is saved and redrawn.)
- Fix: the Grocery list template could not be created at all. Its "Meat & fish" aisle option became the shortname `meat--fish`, which the slug rule rejects — `stringToSlug` stripped the `&` only _after_ collapsing repeated dashes, leaving the two dashes it had been sitting between. Any name with punctuation between words hit this.
- Fix: a dash could not be typed into a shortname field. The slug rule above is a _final_ form — it drops leading and trailing dashes — and the input applied it to every keystroke, so the `-` you were typing was trailing for exactly as long as it took to press the next key: "is-valid" came out as "isvalid". Hyphenated shortnames were untypeable, in the ontology editor and every New Resource form. The field now keeps a single trailing dash while you type and settles it on blur, validating the settled value so no "Invalid Slug" flashes between the words of a name.

- **Dashboards.** A new kind of page that composes blocks over your data: a number, a chart, an embedded table, a note — arranged on a grid. Four block kinds in v1. A **number** is a sum, count, average, min or max computed by the store over _every_ row a view matches, so it is exact regardless of paging, and it can measure a computed column (a total duration, quantity × price) as well as a stored one. A **chart** is the same number per bucket, drawn as horizontal bars, bucketed exactly or per day or month. A **table** block embeds the real table — cells stay editable, columns sortable — rather than a snapshot. A **note** is markdown. Blocks are resources of their own, so the same dashboard can be built by hand and by the assistant: `create_dashboard` builds one in a call (resolving column and view names, laying blocks out automatically), `describe_dashboard` reads it back, and `configure_block` changes one field without disturbing the rest — everything the tools can write, the per-block Configure dialog can change. A stat or chart block points at one of the table's _views_ and borrows its filters, so "open issues" is the open-issues view plus a count instead of a filter restated in two places. Create one from the New menu.

- Fix: a filtered view kept a row whose value had stopped matching it. Raise a "Quantity at most 3" row to 40 and it stayed in the Low stock view — across a reload, because the local database's index still listed it as a member. Editing a row out of a filtered view now removes it, editing one into a filter still adds it in the right sorted position, and an edit that keeps a row in the view but changes what it sorts by no longer lists it twice.

- [#1236](https://github.com/ontola/atomic-server/issues/1236) [#1238](https://github.com/ontola/atomic-server/issues/1238) **A computed column can be totalled.** Sum a table's Durations, average a days-since, add up quantity × price — and break any of it down per day, month or category. The store evaluates the column as it aggregates, so the number covers every row the view matches rather than the page on screen, and a running timer entry counts its time so far. Totals of a computed column read the way the column does: a sum of durations is `5:30:00`, not `19800000`. This closes the gap that made the Time tracker's day totals impossible, and that template now ships them. `create_table` and `configure_view` take `computedColumn` next to `column`, so the assistant can total one too.
- Fix: when an AI request failed, the chat did nothing at all — no message, no error, just silence, with the only evidence a line in the browser console. An unreachable Ollama, a rejected API key or a model that doesn't exist now says so under the input, naming the provider and quoting its reason, with a Try again button. A turn that dies mid-answer shows its error too: the failure was already recorded on the message, but nothing ever rendered it.
- [#1238](https://github.com/ontola/atomic-server/issues/1238) **Eleven new table templates**, and not one of them ships a renderer: Expenses, Deals (CRM), Job applications, Project tasks, Reading list, Grocery list, Workout log, Plant care, Inventory, Guest list and Bookmarks, next to Issue Tracker and Time tracker. Each arrives configured — kanban and calendar layouts, computed columns (days since you last contacted a deal, when a plant is next due, quantity × price), totals broken down per month or category, its own column order, and a filtered view like Inventory's "Low stock". They are available to the assistant through `list_table_templates` / `create_table_from_template`, which now also reports what each view already computes, so it can start from the closest one and adapt it rather than deriving a schema from scratch. The New Table dialog gives each an icon and scrolls, instead of pushing the name field off the dialog.
- Columns can be `decimal`, not just whole `number`: money, prices, hours and measurements keep their cents. It's a float carrying the FormattedNumber shape the property form writes, so switching one to a currency or a different precision afterwards works as usual. `create_table` takes it too — an amount asked for as `number` would have silently rounded.
- [#1236](https://github.com/ontola/atomic-server/issues/1236) Timer view for tables, alongside table / kanban / calendar. It **is** the table: the same grid, so cells stay editable, columns sortable, resizable and reorderable, keyboard navigation works and long histories stay virtualised. On top of it the timer adds a toolbar — name a thing and hit Start — and two columns: a live-ticking Duration and a Start/Stop button. "One at a time" (on by default) stops the running entry when another starts; turn it off to track several things at once. Its start property lives in the View's `view-group-by` slot, its end in the new `view-end-prop`, and the toggle in `view-timer-exclusive`; a class without timestamp properties gets "Start" and "End" created for it.
- [#1238](https://github.com/ontola/atomic-server/issues/1238) **The assistant can now change a table, not just create one.** Five tools: `describe_table` reads back the row class, every column and every view's settings (sort, filters, visible columns, computed columns, totals); `configure_view` changes a view in place and touches only the fields it's given, so setting a sort can't drop the filters; `add_table_columns` adds columns to an existing class _and_ appends them to the views that keep an explicit column list (a column missing from that list is hidden, which is why adding a property alone wasn't enough); and `list_table_templates` / `create_table_from_template` start from the catalogue instead of re-deriving a schema. `create_table` grew to match: per-view `sortByColumn` / `sortDesc` / `filters` / `columns` / `columnOrder`, and `relation` columns can name their target class so the cell picks from that class instead of searching everything. Column names are resolved case-insensitively by name, shortname or subject throughout, and a select filter accepts an option's name. The whole chain is covered end-to-end by an e2e test that scripts the model and lets the tools run for real.
- **Column order is per-view configuration now**, and covers every kind of column. Drag any heading — including a computed column or the timer's Start/Stop — and the order is saved on the View (`view-column-order`, a list of column keys), so two views of the same table can arrange the same columns differently. A column added after the order was saved appears at the end rather than disappearing, and a LocalizedText property split per language still moves as one column. The timer view now leads with its Duration and Start/Stop: timing something is the point of that view, so its controls sit where the eye starts instead of past four columns of data.
- Fix: columns a view adds (a computed column, the timer's Start/Stop) could not be resized, and rendered at the 300px default rather than the width they asked for. Two separate bugs: the table re-imposed their default width on every render, throwing away the resize it had just stored; and the grid's size list, when the column count and the stored widths changed in the same commit, appended defaults over the widths using a stale copy. Their heading also matched the header cell's bold instead of a property heading's regular weight, and the grid's 100px minimum column width made dragging a 70px button column snap wider instead of resizing it — the floor is now 40px. Default widths themselves are unchanged: narrow is right for a duration or a button.
- Fix: switching between views whose column counts differ painted the previous view's column widths for a frame, which churned the grid while it settled. The width list is now ignored when it doesn't match the columns on screen, rather than rendered.
- Fix: a totals cell's menu could stop opening after it had been used once. Its trigger button was built fresh on every render, so React remounted it constantly — and the totals re-render on every store event, so a click landing in that window hit a button that no longer existed. The trigger is now one stable component that reads its contents from context. A computed column's totals cell, which genuinely has nothing to offer (the store aggregates stored values), now says so on hover instead of ignoring the click.
- Totals rows read as a summary rather than more data: their own raised background, a firm line above, and each extra row separated from the one before. The value is bold in the regular text colour with a small grey label — in dark mode the label used the near-black `textLight2`, which made "AVERAGE 14,50" almost invisible.
- **More than one totals row.** Add rows from the totals menu and give a column a different statistic in each, so Amount can show a sum on one line and an average on the next. Stored per aggregate as a `row` index; `configure_view` takes it too. A row you add holds nothing until you fill a cell in it, so an empty one is never persisted.
- **Totals now live in a footer row under the grid**, each under the column it describes — click a column's footer cell and pick Sum / Average / Min / Max / Count, the way a spreadsheet does. The row is always in view (the rows scroll inside their own box) and scrolls sideways with the columns, so a total stays under its column. Its left cell shows how many rows the view matches and carries the "break down by…" menu. This replaces the Σ button in the top-right corner and the free-floating totals strip: a number is much easier to read directly beneath its column than in a labelled list somewhere else.
- Fix: totals didn't update when the data changed — they came from the row collection, which patches its pages surgically on an edit rather than re-querying. They now ride a small query of their own (one row plus the numbers), re-read on save/delete with a short debounce. That also means refreshing them no longer clears the grid's pages under the cursor.
- [#1238](https://github.com/ontola/atomic-server/issues/1238) **Totals under the table**, computed by the server: a sum, count, average, min or max over **every** row a view matches — filters included, paging excluded — plus an optional breakdown giving one subtotal per distinct value of a column (per project, per status, per day, per month). This is a new query capability rather than a client-side add-up: `Query` carries an `aggregation`, the store walks its own index and returns a handful of numbers on the Collection's new `collection/aggregates` property, and because the browser's local database runs the same Rust code, an offline table shows the same totals. Configure it from the Σ button next to the table's filters, or ask `create_table` for `aggregates` / `breakdownColumn`. Day and month buckets use your timezone, not UTC. Stored on the View as `view-aggregates` / `view-group-by-column` / `view-group-granularity`. Note that a `count` counts the rows you can actually read, which can be lower than `totalMembers` (that one counts raw index hits). Aggregating a _derived_ column isn't possible yet — those aren't stored.
- [#1238](https://github.com/ontola/atomic-server/issues/1238) **Derived columns**: a table view can show columns computed from each row rather than stored on it — a live duration, a days-since, an amount, a next-due date. They are configuration, not code: the View lists them in the new `view-derived-columns` (JSON), any view kind renders them, and `create_table` can build them, so a mini-app that needs one is a template rather than a renderer. Five fixed generators, deliberately not a formula language: `difference` (to − from), `elapsed` (the ticking variant, stopping once its end is stamped), `daysSince`, `product` (either factor may be a literal, e.g. a rate) and `offset` (a date plus a number of days). The timer's Duration is now one of them — an `elapsed` over the two timestamps the view already knew about, seeded by the Time tracker template — so it renders in a plain table view too, and the timer keeps only its Start/Stop column. Add one from **Add column → Computed**: the dialog is generated from the generator itself, so it only offers columns that fit each argument (date columns for a duration, number columns for a multiplication) and lets you type a fixed number where one makes sense. Its heading carries the menu that edits or removes it again. See `planning/table-templates-and-mini-apps.md`.
- Table columns may now be **virtual** — rendered by the view rather than read off a Property (`TableColumn.virtual`). The grid stack was already generic over its column type, so this cost the editor nothing, and it's the seam that future derived columns and row actions plug into. See `planning/table-templates-and-mini-apps.md`.
- The table's filter and property menus are both plain dropdowns now, instead of one dropdown and one popover full of checkboxes. Each has a header saying what it does, whole rows are the click target rather than a small checkbox, shown properties are marked with a check, and both label properties by their human title. Toggling a property leaves the menu open — `DropdownMenu` items take a new `keepOpen` for menus that toggle state rather than navigate away. Properties a view is structurally built on (a timer's name/start/end, a kanban's or calendar's group-by) are shown locked with a reason instead of offering a toggle that the view would ignore.
- A table's active view is now in the address bar (`?view=`), so a view is linkable, survives a reload, and Back/Forward moves between views instead of leaving the page. It used to be session-only React state.
- Fix: creating a column did nothing in a view that had ever had its columns reordered or toggled. `view-columns` treats any property it doesn't list as hidden, so a newly created one landed on the class and was immediately invisible. New properties are now added to the active view's columns as they're created — same for adding an external property.
- Fix: adding the first filter (or sort) to a table sometimes silently discarded it. Doing so lazily creates the View that stores it, which flips the active view and re-reads its config — racing the write that prompted the creation, and hydrating local state back to empty when it won. The freshly created View is now excluded from that re-read: it exists to hold what's already in local state.
- Fix: typing into a table cell could eat the first character. That keystroke both opens the editor and is written to the resource, but the write is async, so the editor mounted with the pre-keystroke value and the rest of the typing replaced it. The editor is now seeded with the character synchronously, and hands control back to the resource on its next edit.
- [#1236](https://github.com/ontola/atomic-server/issues/1236) A **Time tracker** table template, next to Issue Tracker: Start / End / Project columns with a timer view ready to go. `create_table` can now also build `calendar` and `timer` views (it was limited to table and kanban, so the assistant could never make a calendar), with a new `endColumn` for the timer's end property.
- Fix: an entry started from the timer toolbar was saved but not shown until a reload. The grid holds its member count in a ref, so bumping it renders nothing on its own; the collection is refreshed too now. The failure path also no longer swallows errors silently — it logs and shows a toast.
- Fix: filters did nothing in the kanban and calendar views. The filter dropdown is offered for every view kind, but the row of filter chips was rendered only inside the table branch, so a filter added anywhere else had nowhere to appear and silently never applied.

- Passkey-first account backup. Managed onboarding no longer hands you a second secret to write down: a passkey (WebAuthn PRF) wraps the backup by default, so the common path is a single prompt. The agent secret isn't shown at all when a backup exists, since it stays recoverable from Settings. Only a device-bound passkey (BE flag clear) interrupts to offer a recovery code — the one case where losing the device really does lose the account. PRF is evaluated during credential creation, so enrolling costs one prompt on browsers that support it, falling back to a second assertion where they don't.
- Device lock (Settings → This device): never, on browser close, or after 15 minutes or 1 hour of inactivity. Enforced by withholding the stored keypair at boot rather than via `sessionStorage`, which browsers restore along with tabs — a restart used to come back unlocked.
- Per-agent encrypted local databases. The single per-origin `atomic_data.redb` is split into one OPFS database per agent (a shared plaintext anonymous DB when signed out), each encrypted at rest with XChaCha20-Poly1305. A random 256-bit key per agent is wrapped by HKDF of the agent's private key — the agent key wraps, it never encrypts bulk data. After sign-out or an agent switch a session can no longer read the previous agent's cached private data, without wiping the cache.
- Peer-to-peer video and audio calls in the meeting panel, via Trystero (WebRTC with Nostr signaling). The meeting subject is hashed into the room id and doubles as the signaling password, so only participants can join or read the handshake, and media never touches a server. The call UI ships in a lazy chunk, so the ~24 kB gzipped library is only fetched when someone starts a call. Mentioned in [#1127](https://github.com/atomicdata-dev/atomic-server/issues/1127).
- [#1235](https://github.com/atomicdata-dev/atomic-server/issues/1235) Emoji v1: give any resource an emoji glyph from its context menu or title, shown in the sidebar, search results, cards and inline references.
- Cover images: set an image File as a decorative banner at the top of a resource's page, with an avatar cropper and client-side image resizing. Drag the banner to reposition it and release to save — a wide crop rarely has its subject in the middle — and pick an image you've already uploaded instead of adding a new one.
- The search overlay's "Start AI Chat with ..." now sends your query as the chat's first message. It previously used the query as the chat's title and opened an empty chat, so the thing you asked for was never actually asked.
- Fix: the table grid is sized to the space actually below it rather than a flat `80vh`, which overflowed the viewport and pushed the last rows out of reach once a cover image sat above the table.
- Colorful mode — a new appearance setting that tints the sidebar and navbar with tones of the main color instead of the neutral grey ramp, so no grey sits on a colored surface. Content and text stay neutral for readability. Off, the theme is byte-identical to before. The main-color presets are now also the default tag palette, replacing the neon tag colours.
- Dark mode for the static loading screen, and dark-aware `theme-color` metas so OS and browser chrome match the app.
- The sidebar drive header is unified into a single component.
- Meetings now start from their own page rather than the top bar or the More menu.
- Added an `/app/new-drive` route, for the managed portal's "+ New drive".
- Copy / duplicate a resource. New `copyResource` in `@tomic/lib` carries a resource's content (propvals and classes) into an independent new resource under a chosen parent, without its identity, ACL or history. Unlike `forkResource` the copy has no link back to the source and can't be merged into it; copying a fork yields a plain resource. The name gets a " (copy)" suffix so a duplicate sitting next to its source is tellable apart.
- Fix: only origins that answer `/server` are registered as known servers. The managed deployment serves the SPA from a shared app origin that isn't a node, and listing it offered a "Switch" pointing the store at something that couldn't answer. A non-answer also removes entries that older builds added blindly.
- Fix: Kanban view polish — the column header is merged into one rounded card, plus icons, a header pill, a clearer add-card affordance and an empty-column state.
- Fix: restored the New Meeting quick-create button.
- Fix: genesis and other internal properties are hidden from the resource form and property lists.
- Fix: the slash-menu suggestion handlers are guarded against an unset component.
- Fix: DOM prop leaks, missing list keys, and Enter-to-submit in New Table.
- Fix: editor state updates that ran during the render phase moved into effects.
- Fix: the ClientDb's lock-steal recovery got a realistic settle budget.
- Patched 45 real npm vulnerabilities via scoped pnpm overrides.

## [v0.41.0-beta.1] - 2026-07-22

### Atomic Browser

- [#1069](https://github.com/atomicdata-dev/atomic-server/issues/1069) Content localization / i18n: a new `LocalizedText` property type with a per-language input (`InputLocalizedText`), a table-editor cell with a language switcher and column-language chip, a New Column category + datatype picker, and a read-only view that resolves the visitor's preferred language. `@tomic/cli` codegen maps the datatype to the `LocalizedText` TS type.
- [#1069](https://github.com/atomicdata-dev/atomic-server/issues/1069) The Next.js and SvelteKit site templates (`create-template`) now scaffold two-locale sites out of the box: locale-prefixed routing, a translation-sibling switcher, hreflang tags, group-fallback listings, and a footer language switcher.
- Add `@tomic/edit-mode`: turn any page rendered from Atomic Data into a guest-editable, local-first clone — an "Edit this page" affordance backed by a guest agent and a local-only drive in the visitor's browser. Every edit is a signed CRDT commit; nothing reaches a server.
- Renamed the hosted product from AtomicCloud to AtomicServer.eu.
- Fix: the meeting side panel's title no longer collides with the main page title's view-transition (which silently skipped the transition when both were on screen).
- Fix: the demo's guest identity no longer flashes "Error loading resource" across the UI.
- Fix: the "Sign in to your account" onboarding button no longer sends self-hosted users to a hardcoded dev portal URL.
- Cloud Sync: the Sync page now shows the connected node's per-drive usage (resources + bytes, from the generic `/drive-usage` endpoint), with plan quota for managed nodes, plus a "Manage account & plan" link for managed nodes. The redundant Drive row was removed.
- Cloud Sync identity: when signed in to Cloud Sync with a device agent that differs from the account, the app now converges **silently** — it adopts the device agent (when the account has none) or restores the account's agent — instead of blocking on a "resolve identity mismatch" screen that surfaced agent DIDs.
- Favorites: favorite any resource from its context menu and find it back in a new sidebar **Favorites** panel.
- The per-user index lists — `favorites`, `sharedWithMe` and saved `drives` — are now stored on the user's **private drive** (the per-user home index) instead of on the Agent identity resource. They hold pointers to resources that may live on any drive, resolved per-pointer.
- The **Favorites** and **Shared with me** panels now sit at the bottom of the sidebar (above App settings) rather than scrolling with the active drive's tree.
- Updating any of these lists now surfaces an error toast on failure instead of failing silently.

## [v0.41.0-beta.0] - 2026-06-22

### Atomic Browser

- Search UI is redesigned, now as an overlay, feels like a command bar, shows preview of selected item.
- New navbar design. Always access to important features & hierarchy.
- New onboarding UX for new users & drives.
- Switch to OxLint
- #1178 Sync protocol
- Client persistence & indexing with wasm #1175
- Simplify agent & drive creation in client APIs #1177
- Add `drive` to Store. This used to be a React API, but it's useful in far more contexts.
- #1163 New settings page design with search
- #1160 Switch to Oxlint + Oxfmt
- Comment all the things - chatrooms for every resource #898
- #1198 Kanban view, issue template and Calendar view
- #1229 Presence, see what users are looking at and follow their activity
- [#741](https://github.com/atomicdata-dev/atomic-server/issues/741) New feature: A brand new document editor with realtime collaboration and a fast and efficient editing experience.
- [#741](https://github.com/atomicdata-dev/atomic-server/issues/741) New feature: A brand new document editor with realtime collaboration and a fast and efficient editing experience.
- [#951](https://github.com/atomicdata-dev/atomic-server/issues/951) New feature: Atomic Assistant, AI chat interface with support for custom agents, MCP servers and more. Bring your own OpenRouter key or use Ollama to host your own models.
- [#459](https://github.com/atomicdata-dev/atomic-server/issues/459) New feature: Add tags to your resources to better organize your data. Search for resources with specific tags in the search bar with `tag:[name]`.
- [#1118](https://github.com/atomicdata-dev/atomic-server/issues/1118) New feature: AtomicServer is now also available in German, Spanish and French. Change your language on the settings page.
- [#981](https://github.com/atomicdata-dev/atomic-server/issues/981) Fix bug where the service worker would not update cache with updated code.
- [#989](https://github.com/atomicdata-dev/atomic-server/issues/989) Added an edit button to the resource selector inputs.
- [#992](https://github.com/atomicdata-dev/atomic-server/issues/992) Fix Searchbox overflowing when displaying long names.
- [#999](https://github.com/atomicdata-dev/atomic-server/issues/999) Fix parseMetaTags character escape issue.
- [#1014](https://github.com/atomicdata-dev/atomic-server/issues/1014) Fix date input always showing required error even when filled in.
- [#1008](https://github.com/atomicdata-dev/atomic-server/issues/1005) Showcase standard properties in the resource selector
- [#1008](https://github.com/atomicdata-dev/atomic-server/issues/1008) Add 'New Property' button to the property list in the ontology editor.
- [#1008](https://github.com/atomicdata-dev/atomic-server/issues/1008) Fix disabled resource selectors still get highlighted on hover.
- [#1008](https://github.com/atomicdata-dev/atomic-server/issues/1008) Add 'open' option to classes and properties in the ontology edit view.
- [#1008](https://github.com/atomicdata-dev/atomic-server/issues/1008) Updated the look of the resource selector and made it more responsive.
- [#1008](https://github.com/atomicdata-dev/atomic-server/issues/1008) Add info dropdowns to different sections of the ontology editor for more information about the section.
- [#1219](https://github.com/atomicdata-dev/atomic-server/issues/1219) Add filters to tables
- [#1219](https://github.com/atomicdata-dev/atomic-server/issues/1219) Persist table views
- Persist table views across sessions and fix table sorting, drag-and-drop, and column-width resizing.
- Add inline AI model selection with optional models, slash commands, latest-used models, improved keyboard input, and clearer checking/blocking states.
- Save AI chats in the user's personal drive and fix chat title generation, sticky scrolling, creator/date refresh, and indexing submission.
- Add a clipboard fallback for insecure local origins so onboarding secrets can still be selected/copied when `navigator.clipboard` is unavailable.
- Improve insecure-context behavior by falling back visibly when Web Locks or OPFS are unavailable.
- Improve offline and local-first UX, including spinner behavior in offline mode and server-only fallback paths.
- Fix resources and collections rendering blank when a snapshot arrives before Loro WASM is ready.
- Fix theme setting persistence, tag queries in the navbar, and long-name search overflow.

### @tomic/lib

- `resource.props` is now writeable: `resource.props.name = 'New Name'`.
- Added `store.preloadResourceTree()` method, see docs for more info.
- Fix generated ontologies not working in a Next.js server context.
- Fix types masquerading as esm module in cjs build.
- `store.search()` now handles multiple values for the same property correctly.
- [#1077](https://github.com/atomicdata-dev/atomic-server/issues/1077) Fix bug where resource.new would not be set back to true when saving fails.
- Added `ResourceEvents.LoadingChange` event on `Resource` to listen for changes to the loading state of the resource.
- Added `resource.stable` property to `Resource` to get a stable reference to the resource, even when it is proxied.
- Added `resource.merge()` method to merge a resource into another resource while preserving local changes on the current resource.
- `store.addResources()` now merges incoming resources with resources already present in the store instead of replacing them.
- SEMI BREAKING CHANGE: When using generated types by cli, @tomic/lib now requires them to be generated by @tomic/cli v0.41.0 or above.
- BREAKING CHANGE: The `StoreEvents.ResourceRemoved` event callback now only receives the subject of the resource instead of the resource itself.
- Add a WASM-backed ClientDb with OPFS persistence and indexing.
- Fix ClientDb offline durability by flushing OPFS writes in the browser worker.
- Release the ClientDb leader lock on destroy, fixing stale Firefox leaders.
- Degrade gracefully when browser persistence APIs are unavailable, including no-OPFS/no-Web-Locks server-only mode.
- Fix local edits persisting across the ClientDb drain.
- Fix `lastCommit` preservation during `Resource.merge()` to avoid accidental genesis saves.
- Preserve cosmetic datatypes and migrate JSON/resource datatype tags through Loro serialization.
- Migrate to URL-safe Base44 for generated identifiers and auth compatibility.

### @tomic/react

- BREAKING CHANGE: `useCanWrite` now only returns a boolean. There is no longer a message returned.
- BREAKING CHANGE: `useCanWrite` does not take an agent as argument any more and only checks the agent set in the store. If you need to explicitly check a different agent, use `await resource.canWrite(agent)`.
- BREAKING CHANGE: `useDebounce` and `useDebouncedCallback` are no longer exported.
- BREAKING CHANGE: @tomic/react now requires React 19.2.0 or above.
- Added `useDebouncedSave` hook.
- Added `VirtualizedCollectionList` component.
- Add a cjs build.

### @tomic/cli

- [#983](https://github.com/atomicdata-dev/atomic-server/issues/983) Give clear error when name collisions are found in an ontology.
- Generates class definitions that enables doing: `resource.props.name = 'New Name'`;
- [#1071](https://github.com/atomicdata-dev/atomic-server/issues/1071) Fix bug where classes and properties with 'name' props would lead to invalid generated typescript code.
- Generated ontologies now base import extensions on the tsconfig.json file. (moduleResolution: bundler will remove the .js extensions in imports)
- Fix generated ontology output for Next.js server contexts.

### @tomic/svelte

- [#700](https://github.com/atomicdata-dev/atomic-server/issues/700) Update to Svelte 5. There are significant changes to the API.
- BREAKING CHANGE: Dropped support for Svelte 4 and below.
- BREAKING CHANGE: `getResource()` now returns a reactive proxy instead of a readable store.
- BREAKING CHANGE: `getResource()` now takes a function returning a subject instead of the subject directly. e.g. `getResource(() => 'https://my-atomicserver.com/my-resource');`.
- BREAKING CHANGE: Removed `getValue()`. It is no longer needed. Instead use `resource.props.name` directly or do `const name = $derived(resource.get(core.properties.name));`.
- BREAKING CHANGE: Removed `initStore()`. You now need to set your store on a context using `createAtomicStoreContext()`.
- BREAKING CHANGE: Removed `loadResourceTree()`. It is now a method on `store`: `store.preloadResourceTree()`.
- Added `createAtomicStoreContext()` and `getStoreFromContext()`.

### @tomic/create-template

- [#700](https://github.com/atomicdata-dev/atomic-server/issues/700) Update SvelteKit-site template to Svelte 5 and the new @tomic/svelte.
- [#966](https://github.com/atomicdata-dev/atomic-server/issues/966) Add NextJS template.
- [#1036](https://github.com/atomicdata-dev/atomic-server/issues/1036) Provide clearer errors when resources couldn't be fetched.
- [#993](https://github.com/atomicdata-dev/atomic-server/issues/993) Fix template not working when the drive subject has a path after the origin.

## [v0.40.0] - 2024-10-07

### Atomic Browser

- [#952](https://github.com/atomicdata-dev/atomic-server/issues/952) Add templates containing pre made ontologies and resources.
- [#970](https://github.com/atomicdata-dev/atomic-server/issues/970) Add "show commit" button in History
- [#968](https://github.com/atomicdata-dev/atomic-server/issues/968) Allow users to pick files by entering a subject into the file picker search bar.
- [#969](https://github.com/atomicdata-dev/atomic-server/issues/969) Fix markdown editor sometimes doesn't update the value after saving.
- [#975](https://github.com/atomicdata-dev/atomic-server/issues/975) Add create button to resource selector without classtype.
- Fix markdown editor closing the edit page when a button is clicked.
- Add an edit button to the default resource view.

### @tomic/lib

- BREAKING CHANGE: removed the `importJsonAdString` function.
- Added `store.importJsonAD()` method.
- Added support for commonJS modules.

### @tomic/cli

- Fix shortnames in externals.ts are not converted to camelCase.
- Filter out duplicate classes and properties in generated types.

### @tomic/create-template

- Added `@tomic/create-template` package to create new templates.

## v0.39.0

### Atomic Browser

- [#855](https://github.com/atomicdata-dev/atomic-server/issues/855) Add a dialog that shows how to fetch and use the current resource in your code.
- [#896](https://github.com/atomicdata-dev/atomic-server/issues/896) Fix an issue where sidebar items require a double tap on iOS.
- Updated look of the default resource form.
- [#896](https://github.com/atomicdata-dev/atomic-server/issues/896) Fix an issue where sidebar items require a double tap on iOS.
- Updated the look & feel of the sidebar a bit.
- [#893](https://github.com/atomicdata-dev/atomic-server/issues/893) Fix tables not showing any rows when viewing from a different server.
- Fix an issue where the resource-array properties would be set to an empty array instead of removing the property when removing all items in the input.
- Fix an issue where dropdown menus sometimes jump from the upper left corner of the screen.
- Added a full page view for tags.
- Redesigned the ontology page.
- Moved the resource context menu to the top of the page.
- [#861](https://github.com/atomicdata-dev/atomic-server/issues/861) Fix long usernames overflowing on the share page.
- [#906](https://github.com/atomicdata-dev/atomic-server/issues/906) Reset changes after clicking the cancel button in a form or navigating away.
- [#914](https://github.com/atomicdata-dev/atomic-server/issues/914) Fix an issue where changing the subject in a new resource form could update the parent of existing resources if their subject matched the new subject.
- [#925](https://github.com/atomicdata-dev/atomic-server/issues/925) Added export to CSV option to tables.
- [#919](https://github.com/atomicdata-dev/atomic-server/issues/919) Automatically sort classes and properties in the ontology editor.
- [#936](https://github.com/atomicdata-dev/atomic-server/issues/936) Updated the address bar to make it clearer it's also search bar.

### @tomic/lib

- Added `LocalChange` event to `Resource`.
- Added `resource.refresh()` method.
- Removed `cross-fetch`, if your environment does not support fetch make sure to add a polyfill or inject one using `store.injectFetch()`.

### @tomic/react

- BREAKING CHANGE: Removed the `useLocalStorage` hook.
- When using any `useValue` type hook, values will now update when local changes are made to the resource from elsewhere in the app.
- [#257](https://github.com/atomicdata-dev/atomic-server/issues/257) Added `<Image />` component that automatically optimizes images for the web.

### @tomic/svelte

- [#257](https://github.com/atomicdata-dev/atomic-server/issues/257) Added `<Image />` component that automatically optimizes images for the web.

## v0.38.0

### Atomic Browser

- [#845](https://github.com/atomicdata-dev/atomic-server/issues/845) Add option to create instances and tables from the ontology view.
- [#845](https://github.com/atomicdata-dev/atomic-server/issues/845) Add default Ontology option to drives.
- [#841](https://github.com/atomicdata-dev/atomic-server/issues/841) Add better inputs for `Timestamp` and `Date` datatypes.
- [#842](https://github.com/atomicdata-dev/atomic-server/issues/842) Add media picker for properties with classtype file.
- [#850](https://github.com/atomicdata-dev/atomic-server/issues/850) Add drag & drop sorting to ResourceArray inputs.
- [#757](https://github.com/atomicdata-dev/atomic-server/issues/757) Add drag & drop sorting to sidebar.
- [#873](https://github.com/atomicdata-dev/atomic-server/issues/873) Add option to allow multiple resources in relation columns (Tables).
- [#825](https://github.com/atomicdata-dev/atomic-server/issues/825) Folder display styles are now saved locally instead of on the resource. The display style property will now act as the default view style.
- [#884](https://github.com/atomicdata-dev/atomic-server/issues/884) Add new markdown editor.

### @tomic/lib

- [#840](https://github.com/atomicdata-dev/atomic-server/issues/840) Added `store.search()`.
- Deprecated `resource.getSubject()` in favor of `resource.subject`.
- Deprecated `store.getResouceAsync()` in favor of `store.getResource()`.
- Deprecated `resource.pushPropval()` in favor of `resource.push()`.
- Deprecated `resource.removePropval()` in favor of `resource.remove()`.
- Added `resource.matchClass()` method.
- Added `resource.setVersion()` method.
- Added `collection.getMembersOnPage()` method.
- Added `collection.totalPages`.
- Fix lib not working in non-secure browser contexts.
- BREAKING CHANGE: Renamed `resource.getCommitsCollection` to `resource.getCommitsCollectionSubject`.
- BREAKING CHANGE: `resource.getChildrenCollection()` now returns a `Promise<Collection>` instead of a subject.
- BREAKING CHANGE: `resource.createSubject()` no longer accepts a class name as an argument and defaults to a fully random subject.
- BREAKING CHANGE: Resource now keeps a reference to store internally, therefore all methods that required you to pass a store have been changed to not require a store.
  These methods are:
  - `resource.canWrite()`
  - `resource.getHistory()`
  - `resource.getRights()`
  - `resource.destroy()`
  - `resource.save()`
  - `resource.set()`
  - `resource.removeClasses()`
  - `resource.addClasses()`

# @tomic/react

- Added `useCollectionPage` hook.
- Fix bug where `useCollection` would fetch the collection twice on mount.
- `useServerURL` no longer stores the server url in localstorage.

### @tomic/cli

- [#837](https://github.com/atomicdata-dev/atomic-server/issues/837) Fix timestamp is mapped to string instead of number.
- [#831](https://github.com/atomicdata-dev/atomic-server/issues/831) Give clear error when trying to generate types from a non ontology resource
- [#830](https://github.com/atomicdata-dev/atomic-server/issues/830) Create output folder if it doesn't exist
- Use type import in generated files.

## v0.37.0

### Atomic Browser

- [#747](https://github.com/atomicdata-dev/atomic-server/issues/747) Show ontology classes on the new resource page.
- [#770](https://github.com/atomicdata-dev/atomic-server/issues/770) Display more info on the search result page.
- [#771](https://github.com/atomicdata-dev/atomic-server/issues/771) Tables: Don't paste in multiple rows when focused on an input
- [#758](https://github.com/atomicdata-dev/atomic-server/issues/758) Fix Relation column forms to close when clicking on the searchbox
- [#780](https://github.com/atomicdata-dev/atomic-server/issues/780) Use tags in ontology editor to create enum properties.
- [#810](https://github.com/atomicdata-dev/atomic-server/issues/810) Add button to resource selectors to navigate to the selected resource.
- [#764](https://github.com/atomicdata-dev/atomic-server/issues/764) Add option to format numbers as currency in tables.
- [#819](https://github.com/atomicdata-dev/atomic-server/issues/819) Fix number input always shows 'required' even when it's optional.
- [#816](https://github.com/atomicdata-dev/atomic-server/issues/816) Fix bug where editing a column in a table would not submit when pressing enter.
- Fix server not rebuilding client when files changed.
- Added persistent scrollbar to table
- Improved table header UX
- Numbers in tables now respect user locale

### @tomic/lib

- [#798](https://github.com/atomicdata-dev/atomic-server/issues/798) Add `store.newResource()` to make creating new resources more easy.
- Always fetch all resources after setting + authenticating new agent with websockets #686
- Add progress callback to `resource.getHistory()` And increased its performance for resources with a large number of commits [#745](https://github.com/atomicdata-dev/atomic-server/issues/745)
- Fix websocket bug on port localhost with port 80

## v0.36.1

### @tomic/svelte

- Add support for types generated by @tomic/cli

### @tomic/react

- Proxy resource objects instead of cloning them for reactivity.

### @tomic/cli

- Fix bug where an externals.ts file was generated for properties that are already available through @tomic/lib.

### @tomic/lib

- `Collection` is now an async iterator
- Added `getAllMembers` method to `Collection`
- Fix `set` call with equal arrays #715
- Fix ontologies export bug #728

## v0.36.0

### Atomic Browser

- Add table editor #639. Add resource instances using table columns, add properties as rows, paste and copy CSV, keyboard support, sorting.
- Add ontology editor #648. Easily create classes, properties and visualize their relationships.
- Show resource usage (incoming links) in data view.
- New resource selector that uses searchbox #677
- Sidebar redesign
- Switch to current drive button #681

### @tomic/lib

- Add support for typed resources through `resource.props`, powered by `@tomic/cli` (see below)
- When saving a resource whose parent has not yet been saved we now add them to a batch that gets saved later when the parent is saved.
- The `scope` option in `SearchOpts` has changed to `parents` and now accepts an array of subjects instead of a single subject.
- BREAKING: Removed `getCommitBuilder()` method from `Resource`
- Added `hasUnsavedChanges()` method to `Resource`
- Fix bugs in state management: proxy resources instead of clone (for react) #682 #675 #657

### @tomic/cli

- **NEW**
- Generate typescript files from ontologies #665

## 0.35.1

### Atomic Browser

- Improve performance collapsed sidebar items.
- Add article view #319
- Add resource history view
- New subjects have nested paths by default

### @tomic/lib

- BREAKING: `buildSearchSubject` now takes a serverURL instead of the store.
- Fix bug where @tomic/lib would not work in a non-browser context.
- Add `resource.getHistory` method that returns a list of previous versions of the resource.
- Add `store.getResourceAncestry` method, which returns the ancestry of a resource, including the resource itself.
- Add `resource.title` property, which returns the name of a resource, or the first property that is can be used to name the resource.
- `store.createSubject` now accepts a `parent` argument, which allows creating nested subjects.

## v0.35.0

### @tomic/browser

- Move static assets around, align build with server and fix PWA #292
- Add `useChildren` hook and `Store.getChildren` method
- Add new file preview UI for images, audio, text and PDF files.
- Add new file preview types to the folder grid view.
- Fix Dialogue form #308
- Refactor search, escape query strings for Tantivy
- Add `import` context menu, allows importing anywhere

### @tomic/react

- Add more options to `useSearch`

### @tomic/lib

- Add `Store.parseMetaTags` to load JSON-AD objects stored in the DOM. Speeds up initial page load by allowing server to set JSON-AD objects in the initial HTML response.
- `store.createSubject` allows creating nested paths
- Add `Store.postToServer` method, add `endpoints`, `importJsonAdString`
- Add `store.preloadClassesAndProperties` and remove `urls.properties.getAll` and `urls.classes.getAll`. This enables using `atomic-data-browser` without relying on `atomicdata.dev` being available.
- Fix Race condition of `store.getResourceAsync` #309
- Add `buildSearchSubject` in `search.ts` which allows you to build full text search queries to send to Atomic-Server.
- Add `importJSONADString` function, allowing you to import resources from external sources.

## v0.35.0-beta.1

### @tomic/react

#### Breaking changes

- Remove `initAgentFromLocalStorage()`.
- No longer save agent to local storage.

### @tomic/lib

- Add the ability to change the `fetch` function used to fetch resources over http.
- `store.addResource` is depricated in favor of `store.addResources`.
- Add `AgentChange` event on store that is fired whenever the stores agent changes.
- `store.fetchResourceFromServer` now returns the requested resource.
- Add `postCommit` method to `store` that respects the injected `fetch` function.

#### Breaking Changes:

- `uploadFiles()` has moved to `store.uploadFiles()`.
- Remove `Agent.fromJSON()`
- `tryValidURL` and `isValidURL` are now static methods on `Client` and have been renamed to `tryValidSubject` and `isValidSubject`.
- Rename `store.fetchResource` to `store.fetchResourceFromServer`.
- Rename `store.handleError` to `store.notifyError`.
- Rename `agent.checkPublicKey` to `agent.verifyPublicKeyWithServer`.
- Remove `store.errorHandler` and replace with new `StoreEvents.Error` event.

## v0.34.10

- Don't use WebSocket in Node context #280

## v0.34.9

- Fix @tomic/lib exports for non-ts contexts #270
- Fix back / forward buttons in desktop build #263
- Fix `isOffline` for node

## v0.34.0

- Add folders with list & grid views, allow drag & drop uploads #228
- Show icons in sidebar
- Add scoped search, funded by NGI NLnet Discovery #245 #254
- Make web app installable #30
- Add cookie based authentication #241
- Get rid of `useWindowSize` #256
- `canWrite` check should succeed for `publicAgent` #252
- Improve error look & text

## v0.32.1

- Lock ed25519 version #230

## v0.32.0

### Breaking changes

- Changed `null` to `undefined` in many places
- `useTitle` returns an `array` with a `setTitle` function, similar to `useState`
- `resource.getError()` is deprecated in favor or `resource.error`

### New

- Add Hierarchy in sidebar #75
- Add DriveSwitcher #209
- Add `new drive` option
- Add `EventManager` to run custom functions when resources are added / edited / etc.
- Add dialog / modal view #24 #181
- Add bookmark import / reader mode #187

### Fixes & improvements

- Stricter non-null checks, improved typings #220
- Switch from `yarn` to `pnpm` #210
- Various improvements to Dropdown forms #194
- Fix crash in circular parent rendering
- Fix race condition #189
- Make all titles editable #199
- Don't subscribe to search endpoint #200
- Refactor e2e tests
- Render floats
- Hide unsortable items in tables
- Fix dropdown resource select input #222

## v0.31.1

- Fix Dropdown input bug
- Fix autogrow textarea bug

## v0.31.0

- Add ChatRooms #153
- Improve UX for creating new Resources, instantly open new ChatRooms and Documents
- Refer to `previousCommit`s in Commits #140
- Disable websockets out of browser context for `@tomic/lib`
- Fix NPM builds for `@tomic/lib` and `@tomic/react` in non-ts environments #155
- tauri back buttons, new tab external links #115
- Fix concurrency issue with commits #91
- Make bugsnag optional #133
- Add `parseCommit` function
- Use `href` attribute in sidebar menu #148
- Use relative links in About page #149
- Show `CommitDetail` that displays audit info (creator, edit date) #145
- Prevent using `localhost` Agents for external Servers
- Implement `push`, for appending new Resources to (existing) Arrays in Commits.
- Replace snowpack with vite #156
- Use yarn v2 and replace lerna #105
- Prevent default actions for keyboard shortcuts
- Improve cross-OS keyboard shortcuts compatibility (cmd & ctrl, option & alt)
- Fix markdown being shown shortly

## v0.30.6 to 9

- Don't use WebSockets if they're not supported #131
- Fix `@noble` build issues

## v0.30.5

- Switch to `dnd-kit` for drag and drop #92
- Improved views for external resources in Documents
- Add upload dropzone to documents
- Replace `react-helmet` with `react-helmet-async`

## v0.30.4

- `@tomic/react` can now be used without `@tomic/lib` - it re-exports the library
- More performant subject updates in new resource form
- Allow `@tomic/lib` to be used in non-browser (Node) context #128
- Add `useMarkdown` function to `@tomic/react`
- Make search result previews smaller
- Fetch full collections when showing CollectionCard
- `useResource` defaults to not accepting incomplete resources
- Add `sign in` button to invite form
- Rename `baseUrl` to `serverUrl`
- Add `useServerSearch` to `@tomic/react`
- Improve UX in Tauri (desktop) mode
  - Regular Links open in your browser, instead of in Atomic

## v0.30.0

- Add File management views. Preview images and videos, download them. #121
- Add `uploadFiles` method to @tomic/lib. #121
- Add upload field to forms #121
- Fix bug resourcearray input #123
- Add WebMonetization support #124

## v0.29.2

- Add Share settings screen where you can see & edit rights / access control #113
- Add Invite form #45
- Convert Classes to typescript interfaces. Show button for this in Class view. #118
- `Create new resource` button on Drive
- Show multiple parents in breadcrumbs
- Refresh collection on opening page
- Don't auto-accept invites
- Improve server switcher design
- Change default port of localhost to 9883 ([issue](https://github.com/atomicdata-dev/atomic-data-rust/issues/229))

## v0.29.1

- Small fix

## v0.29.0

- Add authentication: sign requests, so the server knows who sent it. This allows for better authorization. #108
- Refactor Error type, improve Error page / views
- Automatically retry unauthorized resources (but I want a prettier solution, see #110)
- `useResource` no longer returns an array, but only the resource.
- Improved EndpointPage (show results, useful for Search, for example)

## v0.28.2

- Added server-side full text search #106
- Add a seperate document show page #2, improved performance in Documents
- Improved `canWrite` hook (more stable, faster)
- Improved sidebar performance (less re-renders)

## v0.28.0

- Improve styling tables and sort dropdown
- It's mostly an `atomic-server` version bump :)

## v0.27.2

- Fix setting Agent bug
- Add constructor to Store

## v0.27.1

- Include all Properties and Classes in the initial view, speeding up the app even further. #65

## v0.27.0

- Parse nested, named JSON-AD resources #98
- Refactor resource status - remove `Resource.status`, prefer `.loading` and `.error`
- Add loading and error status to Property class, include in `useProperty`
- Improve loading and error states for various components
- Refactor `store.getResourceLoading`, `store.fetchResource`, `useResource` - add option to `acceptIncomplete`.

## v0.26.2

- Add [Typedoc documentation](https://atomic-docs.netlify.app/) #100
- Fix bug not showing resource form fields
- Fix circular parent handling in `canWrite`
- Update references to changed resources #102
- Use `ws` instead of `wss` for HTTP connections

## v0.26.1

- Fix `wss` websockets
- Update typescript type exports

## v0.26.0

- Added WebSockets for live synchronization with server #80
- Add Commit parsing #80
- Custom fonts
- Prevent re-applying locally defined commits #90
- Fix race condition commits #91
- Added `opts` parameter to react hooks
- Simplify internal Value model (better performance, less bugs) #88

## v0.25.4

- Fix bugs when setting Agent, validate public key before setting
- Add integration / end to end tests #70

## v0.25.0

- Add Document editor ([demo](https://atomicdata.dev/invite/ycj661fdce8)) #2
- Improved performance and less concurrency bugs while quickly saving resources
- Improve styling (soft background on light mode)
- Add baseURL settings page + edit function in top left

## v0.24.2

- Improve resource selector dropdown, show previews, remove dependency #60
- Add toast notifications #63
- Enable `resource.save()` with custom agent
- Add JSON AD array parser
- ~~Add `default_store.json` resource to the browser to make things snappier~~ removed
- Improve type checking for value initialization and serialization types
- Improve view for nested resources

## v0.24.0

- Match version number of [atomic-data-rust](https://github.com/atomicdata-dev/atomic-data-rust)
- Add Version button to menu
- Disable menu buttons that are not usable
- Improve error view in cards
- Only show plus icon in suitable collections

## v0.0.12

### atomic-data-browser

- Fix tests
- Cleaned up Resource form #51
- Handle usages left in Invites #45
- Add social meta tags #44
- Add fetch as JSON / JSON-AD / Turtle and more to data pages
- Fix bug with invites
- Various styling improvements
- Add Atomic Data Logo
- Dark mode syncs with user
- Scroll to top on page change #47
- Improve keyboard shortcuts for edit / data view #52
- Move Agent settings to sidebar item
- Add rights check
- Change routes and settings structure
- Add Disabled state to form fields
- Improved hotkey handling
- Fix edit subject in resource form

### @tomic/react

- Resources will update when properties change (notify listeners on update)
- clean up package.json / dependencies
- Add rights check hook

### @tomic/lib

- Add `getCommitBuilder` and `hasChanges` function to `resource` and `commitBuilder`
- Add rights check to resource

## v0.0.11

- Split packages, switch to monorepo
- Publish `@tomic/lib` and `@tomic/react` libraries to npm
- Add changelog
