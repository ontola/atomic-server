## Unreleased

* The feedback and report dialogs say that the app version and platform are sent
  along.
* `BackgroundState.devicesOnly` tells that `lastError` is only about reaching the
  person's other devices. `adjusted` gives the same state without the error or
  with other `drives`, for a host that keeps the data safe in another way.
* The drive list has a folded "Removed from your list" with "Put back" per drive,
  when the host implements `AssistantApi.removedDrives` and `putBackDrive`.
* `AssistantApi.openNotification` is called when the person opens a notification,
  instead of `markNotificationRead`. By default it only marks it read; a host that
  tells about shares (kind `access-granted`) also adds what was shared to the
  person's lists there, and nowhere else.
* The app builder works in a drive that was made in a Flutter app: the drive gets
  its default ontology when the page with the web app's tools first opens.
* On macOS a tool of the web app no longer stops halfway: the system suspended its
  hidden page.
* `WebViewToolBridge` makes one page when its tools and prompt are asked for at
  the same time, not two.
* `HostedAi.maxToolRounds` sets how many rounds of tool calls an answer may take
  (8 by default). After one answer waited in vain for the web app's tools, the
  next ones do not wait for them. `linkSubject` is public.
* `HostedAi.forSession` takes the host's own account `client`, a wrapper around
  the `requests` to the model, and `acceptsImages`. `mediaTypeOf` gives the
  media type of a file name. The title of an AI chat is as wide as its text, so
  the rest of the bar moves a desktop window.
* `ChatScreen.changes` holds the edits of the host's own tools: they are in the
  same bar as those of the web app's tools. With `ChatScreen.undoOnly` the person
  does not have to decide: the bar only has Undo.
* `SelectedToolBridge` gives the assistant only the named tools of the web app
  (another `WebToolBridge`), such as the app builder, and keeps, replaces or
  drops the web app's system prompt.
* A task names its drive before its project, on the home and in search.
  `taskDetailLine` and `resourceDetailLine` take that `drive`, and cut it off
  before it pushes the project out.
* `ChatScreen.stopAnswers` and `ResourceView.flushAll` end the answers being
  written and hand over the last edits of open pages: for a host that signs in as
  somebody else.
* `BackgroundState.drives` holds the sync status of each drive.
  `BackgroundState.otherWork` (null when there is nothing to say) replaces
  `summary` and `caption`, and `directoryLookups` is gone.
* My tasks on the home lists the open drive or all drives, as chosen on the My
  tasks page (its `taskScope` call). A task of another drive names that drive.
* Search, favorites and the drive picker show a task with its circle
  (`ResourceRow.taskDone`), and search and the picker its project, progress,
  due date and assignees (`ResourcePicture.task`, from the `task` of a host
  row). `classLabel` is empty for an identifier; such a row names its table or
  folder (`ResourcePicture.parentName`). Recents and hits are read again when
  search opens and after a result was opened.
* My tasks on the home shows a task's project before its progress and due date,
  and each row has a button for the web app's Reassign dialog
  (`showResourceMenu(reassign: true)`). A transparent page of
  `showResourceMenu` that shows nothing within 10 seconds, or cannot load,
  closes by itself.
* My tasks: the box that completes a task is the same as in the web app and on
  the watch, and shows its green check for a moment before the row leaves.
* Hooks for an app with its own tools and pages: `ChatScreen.actions` (title
  bar buttons), `attachActions` (rows of the attach sheet) and `toolLook` (what
  a step of the app's own tools says and which icon it has; what is stored
  stays the call itself). `AttachmentPicker.keeps` lets a file be attached that
  the AI cannot read, such as a PDF, and `AssistantApi.connectAccount` lets the
  app sign in to the AI's account on its own page.
* Web search and web pages for the assistant when the web app's tools are not
  there (`WebTools` of `atomic_agent_tools`).
* While a meeting call fills the screen, the keyboard and a screen reader skip
  the pages behind it.
* Hardening: a link in a chat message is handed to the OS only when it is
  `http`, `https`, `mailto` or `tel` (`launchableLink`); any other scheme
  shows "Could not open". The embedded page stays on its own origin, compared
  as a parsed origin (`isSameOrigin`) rather than by prefix.

## 0.1.0

* Extract the atomic.place assistant screens (home, AI chat, conversations,
  search, resource views, voice, shell) from the app behind `AssistantApi`.
