import 'dart:async';
import 'dart:convert';

import 'package:atomic_chat/atomic_chat.dart'
    show
        ActivityEntry,
        BackgroundState,
        BlockedPerson,
        AssistantJson,
        ChatEntry,
        ChatMessage,
        ChatPage,
        ChatPart,
        ChatRoomMessage,
        ChatSummary,
        ConversationMessage,
        ConversationRow,
        DriveInfo,
        NotificationItem,
        RecentResource,
        SearchHit,
        TaskItem,
        TaskTimer;
import 'package:atomic_chat/atomic_chat.dart' as chat show driveKey;
import 'package:flutter/foundation.dart';
import 'package:flutter_rust_bridge/flutter_rust_bridge_for_generated.dart'
    show PlatformInt64Util;
import 'package:http/http.dart' as http;
import 'package:atomic_sync_flutter/atomic_sync_flutter.dart'
    show HomeServerDiscovery;
import 'package:atomic_sync_flutter/bridge/api/assistant.dart' as assistant;
import 'package:atomic_sync_flutter/bridge/api/context.dart' as context;
import 'package:atomic_sync_flutter/bridge/api/embed.dart' as embed;
import 'package:atomic_sync_ui/atomic_sync_ui.dart'
    show
        DriveSyncState,
        DriveSyncStatus,
        Translate,
        sameOrigin,
        shouldAdoptHostedServer,
        tEn;
import 'account_store.dart';
import 'drive_server.dart';
import 'node_origin.dart';
import 'session.dart';
import '../screens/store_recovery_screen.dart' show StoreRecoveryNotice;
import 'package:atomic_sync_flutter/bridge/api/simple/agent.dart' as ffi;
import 'package:atomic_sync_flutter/bridge/api/simple/drive.dart' as ffi;
import 'package:atomic_sync_flutter/bridge/api/simple/files.dart' as ffi;
import 'package:atomic_sync_flutter/bridge/api/simple/peers.dart' as ffi;
import 'package:atomic_sync_flutter/bridge/api/simple/presence.dart'
    as presence_ffi;
import 'package:atomic_sync_flutter/bridge/api/simple/resource.dart' as ffi;
import 'package:atomic_sync_flutter/bridge/api/simple/store.dart' as ffi;
import 'package:atomic_sync_flutter/bridge/api/simple/sync.dart' as ffi;
import 'package:atomic_sync_flutter/bridge/api/simple/ws_sync.dart' as ws_ffi;
import 'package:atomic_sync_flutter/bridge/api/simple/types.dart'
    show AgentInfo, VersionMetadata;

export 'package:atomic_sync_flutter/bridge/api/simple/types.dart'
    show AgentInfo, VersionMetadata;

/// Atomic Data SDK — local-first with optional sync.
///
/// Groups:
///   1. Database  — openDb()
///   2. Agent     — setup(), loadAgent(), getActiveAgent(), clearAgent()
///   3. Drive     — createDrive(), listDrives(), getActiveDrive(), setActiveDrive()
///   4. Resource  — getProperty(), setProperty()
///   6. History   — warmResourceHistory(), getResourceHistory()
///   7. Peer      — startPeer(), getPeerId(), peerSync()
///
/// Networking (group 7) is explicit. Nothing in groups 1-6 touches the network.
class AtomicClient {
  // ── 1. Database ──────────────────────────────────────────────────────────

  /// Where the store was opened, for a second handle on the same file.
  static String? dbPath;

  /// [allowCompaction] is false for a start somebody waits for, when a later
  /// open can do it: see `BackgroundSync.compactsTheStore`.
  static Future<void> openDb(String path, {bool allowCompaction = true}) async {
    await ffi.openDb(path: path, allowCompaction: allowCompaction);
    dbPath = path;
  }

  /// Set when `openDb` found the store damaged and set it aside.
  static StoreRecoveryNotice? storeRecovery() {
    final r = ffi.storeRecovery();
    if (r == null) return null;
    return StoreRecoveryNotice(
        keptPath: r.keptPath, reason: r.reason, repaired: r.repaired);
  }

  /// What the host does in the background right now (see
  /// `BackgroundActivity` in atomic_chat). Sync, cheap.
  static BackgroundState backgroundActivity() {
    final a = ffi.backgroundActivity();
    return BackgroundState(
      total: a.total,
      byKind: Map<String, int>.of(a.byKind),
      lastError: a.lastError,
      lastOkMs: a.lastOkMs?.toInt(),
      drives: [
        for (final d in a.drives)
          DriveSyncStatus(
            drive: d.drive,
            state: DriveSyncState.byHostName(d.state),
            otherSide: d.otherSide,
            connected: d.connected,
            received: d.received,
            expected: d.expected,
            lastOkMs: d.lastOkMs?.toInt(),
            retrying: d.retrying,
            connectToGet: d.connectToGet,
          ),
      ],
    );
  }

  /// Make every write so far durable (the app is going to the background).
  static Future<void> flushDb() => ffi.flushDb();

  /// Whether this process has the store open: Android can run `main` again in
  /// a process that is still alive.
  static Future<bool> storeIsOpen() async {
    try {
      await ffi.flushDb();
      return true;
    } catch (_) {
      return false;
    }
  }

  // ── 2. Agent ─────────────────────────────────────────────────────────────

  /// Create an agent + personal drive. Pure local.
  static Future<
          ({String agentSecret, String agentSubject, String driveSubject})>
      setup(String name) async {
    final r = await ffi.setup(name: name);
    return (
      agentSecret: r.agentSecret,
      agentSubject: r.agentSubject,
      driveSubject: r.driveSubject,
    );
  }

  /// Load an agent from a secret. Pure local.
  static Future<String> loadAgent(String secret) =>
      ffi.loadAgent(secret: secret);

  /// Stop signing as the agent, in this process.
  static Future<void> clearAgent() => ffi.clearAgent();

  static Future<AgentInfo?> getActiveAgent() => ffi.getActiveAgent();

  static Future<({String subject, String secret})?> activeIdentity() async {
    final agent = await getActiveAgent();
    return agent == null
        ? null
        : (subject: agent.subject, secret: agent.secret);
  }

  /// Stands for the account the app works as. Another object once `Accounts`
  /// left it, so that what still runs for it can tell.
  static Object account = Object();

  /// The active agent's profile as JSON `{subject, name, description, emoji?,
  /// imageUrl?, iconFile?}`.
  static Future<String> getOwnProfile() => ffi.getOwnProfile();

  /// The bytes of a File resource (a profile picture) this device holds, else
  /// null (the File or its bytes have not arrived).
  static Future<Uint8List?> readFileBytes(String file) =>
      ffi.readFileBytes(file: file);

  /// The bytes of a File resource: from this device, else downloaded from the
  /// connected server (signed, checked against the blob's hash, an image of at
  /// most 16 MB) and kept. Throws with the reason (HTTP status included).
  static Future<Uint8List> fetchFileBytes(String file) =>
      ffi.fetchFileBytes(file: file);

  /// Save the active agent's name and description (a commit by the agent).
  /// [icon] is the subject of the picture's File (empty removes the picture,
  /// null leaves it).
  static Future<void> setAgentProfile(String name, String description,
          {String? icon}) =>
      ffi.setAgentProfile(name: name, description: description, icon: icon);

  /// Keeps a picked picture as a File in the active workspace; returns the
  /// File's subject (for [setAgentProfile]'s `icon`).
  static Future<String> uploadAgentPicture(
          String filename, String mimetype, Uint8List bytes) =>
      ffi.uploadAgentPicture(
          filename: filename, mimetype: mimetype, bytes: bytes);

  static AgentInfo createAgent(String name) => ffi.createAgent(name: name);

  static AgentInfo agentFromSecret(String secret) =>
      ffi.agentFromSecret(secret: secret);

  /// What this build and platform are: `{version, os, arch}`.
  static Map<String, dynamic> deviceInfoJson() {
    try {
      return jsonDecode(ffi.deviceInfo()) as Map<String, dynamic>;
    } catch (_) {
      return const {};
    }
  }

  /// How much of the person's data this device holds: the bridge's
  /// `store_stats` JSON (`resources`, `loro_bytes`, `blob_bytes`,
  /// `disk_bytes?`, `drives`). Counted on the Rust async pool.
  static Future<Map<String, dynamic>> storeStatsJson() async =>
      jsonDecode(await ffi.storeStats()) as Map<String, dynamic>;

  // ── 3. Drive ─────────────────────────────────────────────────────────────

  static Future<String> createDrive(String name) => ffi.createDrive(name: name);

  static Future<List<String>> listDrives() => ffi.listDrives();

  /// The agent's drives with their names (empty when a drive has none yet),
  /// as [visibleDrives] keeps them.
  static Future<List<DriveInfo>> listDrivesWithNames() async =>
      AssistantJson.parseDrives(await ffi.listDrivesWithNames(),
          active: getActiveDrive());

  /// The identifier without its scheme: `did:ad:X` and `atomic:X` are one drive.
  static String driveKey(String subject) => chat.driveKey(subject);

  static String? getActiveDrive() => ffi.getActiveDrive();

  /// Every switch of drive in the app comes through here. The connection to the
  /// drive's own server follows in the background: it can take many seconds.
  static Future<void> setActiveDrive(String subject) async {
    await ffi.setActiveDrive(subject: subject);
    unawaited(connectDriveServer());
  }

  /// The server the edits of [drive] go to; null when it has none yet.
  static String? driveServer(String drive) => ffi.driveServer(drive: drive);

  /// The drives on this device whose server is [serverUrl].
  static List<String> drivesOnServer(String serverUrl) =>
      ffi.drivesOnServer(serverUrl: serverUrl);

  // ── 4. Resource ──────────────────────────────────────────────────────────

  static Future<String> getProperty(String subject, String property) =>
      ffi.getProperty(subject: subject, property: property);

  static Future<void> setProperty(
          String subject, String property, String value) =>
      ffi.setProperty(subject: subject, property: property, value: value);

  // ── 4b. Assistant reads (AI chats, search, web view) ─────────────────────
  // The JSON of `atomic_lib::host` is read by `AssistantJson` (atomic_chat).

  /// The person's newest AI chats, across all drives. [offset] skips that many newer chats, to page through all of them.
  static Future<List<ChatSummary>> listAiChats(
          {int limit = 50, int offset = 0}) async =>
      AssistantJson.parseChats(
          await assistant.listAiChats(limit: limit, offset: offset));

  /// Remember that this device opened [subject]; local, nothing is synced.
  static void noteResourceOpened(String drive, String subject) =>
      assistant.noteResourceOpened(drive: drive, subject: subject);

  static Future<List<RecentResource>> recentResources(String drive,
          {int limit = 20}) async =>
      AssistantJson.parseRecentResources(
          await assistant.listRecentResources(drive: drive, limit: limit));

  /// The person's favorites (all drives), newest added first. `openedAt` is 0.
  static Future<List<RecentResource>> favorites({int limit = 100}) async =>
      AssistantJson.parseRecentResources(
          await assistant.listFavorites(limit: limit));

  /// The notifications of the Inbox in the private drive, newest first.
  static Future<List<NotificationItem>> notifications({int limit = 50}) async =>
      AssistantJson.parseNotifications(
          await assistant.listNotifications(limit: limit));

  /// Marks a notification read (and its copies), synced like any other edit.
  static Future<void> markNotificationRead(String subject) =>
      assistant.markNotificationRead(subject: subject);

  /// What is new since the person was last told, for system notifications:
  /// `{token, agent, items}` (`atomic_lib::host::news`).
  static Future<Map<String, dynamic>> listNews() async =>
      jsonDecode(await assistant.listNews()) as Map<String, dynamic>;

  /// The news of [token] was shown.
  static Future<void> acknowledgeNews(int token) =>
      assistant.acknowledgeNews(token: token);

  /// Everything on this device counts as told.
  static Future<void> skipNews() => assistant.skipNews();

  /// What [setAppForeground] said last, in any isolate of this process.
  static bool isAppInForeground() => ffi.isAppInForeground();

  /// My tasks: the open things assigned to this agent, in every drive on
  /// this device, in the web app's order.
  static Future<List<TaskItem>> myTasks() async =>
      AssistantJson.parseTasks(await assistant.listMyTasks());

  /// Marks a resource done or open again, synced like any other edit.
  static Future<void> setTaskDone(String subject, bool done) =>
      assistant.setTaskDone(subject: subject, done: done);

  /// Adds a subtask to the task [parent], synced like any other edit.
  static Future<void> addSubtask(String parent, String title) =>
      assistant.addSubtask(parent: parent, title: title);

  /// Marks a task done for a tap at [at] (ms) on the watch, once per [id].
  static Future<bool> checkOffTask(String subject, String id, int at) =>
      assistant.checkOffTask(subject: subject, id: id, at: at);

  /// Opens a task again for a tap at [at] (ms) on the watch, unless it was done
  /// after that.
  static Future<bool> reopenTask(String subject, int at) =>
      assistant.reopenTask(subject: subject, at: at);

  /// Moves a due date that is still [from] to [to] ('' is no date).
  static Future<bool> snoozeTask(String subject, String from, String to) =>
      assistant.snoozeTask(subject: subject, from: from, to: to);

  /// Adds a task said at [at] (ms) on the watch to the person's own drive,
  /// once per [id]. Throws while that drive is not on this device.
  static Future<bool> addTask(String text, String id, int at) =>
      assistant.addTask(text: text, id: id, at: at);

  /// Improves the task that [addTask] made of [text]; "" is no [due] date or
  /// [repeat]. False when someone changed the task since.
  static Future<bool> refineTask(String text, String id,
          {required String title,
          required String due,
          required String repeat}) =>
      assistant.refineTask(
          text: text, id: id, title: title, due: due, repeat: repeat);

  /// Skips the period of a repeating task that [at] (ms) is in, once per [id].
  static Future<bool> skipTask(String subject, String id, int at) =>
      assistant.skipTask(subject: subject, id: id, at: at);

  static Future<bool> undoSkipTask(String subject, String id) =>
      assistant.undoSkipTask(subject: subject, id: id);

  /// The newest interval of the person's Task time table; null without one.
  static Future<TaskTimer?> taskTimer() async =>
      AssistantJson.parseTaskTimer(await assistant.taskTimer());

  /// Starts the timer on [subject]; null when there is no Task time table yet.
  static Future<TaskTimer?> startTaskTimer(String subject) async =>
      AssistantJson.parseTaskTimer(
          await assistant.startTaskTimer(subject: subject));

  static Future<void> pauseTaskTimer() => assistant.pauseTaskTimer();

  /// Whether the person has the practice tasks of the getting started board.
  static Future<bool> hasOnboardingBoard() => assistant.hasOnboardingBoard();

  /// Marks the practice tasks done that the person has done; true when that
  /// changed any.
  static Future<bool> syncOnboarding() => assistant.syncOnboarding();

  /// What other people shared with this person, newest first.
  static Future<List<RecentResource>> sharedWithMe({int limit = 100}) async =>
      AssistantJson.parseRecentResources(
          await assistant.listSharedWithMe(limit: limit));

  static Future<List<RecentResource>> ontologies(String drive) async =>
      AssistantJson.parseRecentResources(
          await assistant.listOntologies(drive: drive));

  static Future<List<RecentResource>> apps(String drive) async =>
      AssistantJson.parseRecentResources(
          await assistant.listApps(drive: drive));

  /// The person's conversations (DMs and group chats), titled by who is in
  /// them, newest message first.
  static Future<List<ConversationRow>> conversations({int limit = 100}) async =>
      AssistantJson.parseConversations(
          await assistant.listConversations(limit: limit));

  /// The messages of a conversation, oldest first, read from the local store.
  static Future<List<ConversationMessage>> readConversation(
          String subject) async =>
      AssistantJson.parseConversationMessages(
          await assistant.readConversation(subject: subject));

  /// Sends [text] in a conversation as this device's agent (sealed, signed,
  /// synced like any edit); returns the message's subject.
  static Future<String> sendConversationMessage(String subject, String text) =>
      assistant.sendConversationMessage(subject: subject, text: text);

  /// The people this person blocked, newest first.
  static Future<List<BlockedPerson>> blockedPeople() async =>
      AssistantJson.parseBlockedPeople(await assistant.listBlockedPeople());

  /// Blocks [agent] for this person, on all their devices.
  static Future<void> blockPerson(String agent) =>
      assistant.blockPerson(agent: agent);

  static Future<void> unblockPerson(String agent) =>
      assistant.unblockPerson(agent: agent);

  /// The chat of a meeting or chat room, oldest first, from the local store.
  static Future<List<ChatRoomMessage>> readChatRoom(String subject) async =>
      AssistantJson.parseChatRoomMessages(
          await assistant.readChatRoom(subject: subject));

  /// Sends [text] in a meeting or chat room as this device's agent.
  static Future<String> sendChatRoomMessage(String subject, String text) =>
      assistant.sendChatRoomMessage(subject: subject, text: text);

  /// Gets a conversation onto this device and follows its new messages over
  /// the open sync session. Best effort: throws when there is no session.
  static Future<void> followConversation(String subject) =>
      assistant.followConversation(subject: subject);

  /// The emojis (`{subject: emoji}`) of those of [subjects] that have one.
  static Future<Map<String, String>> resourceIcons(
          List<String> subjects) async =>
      AssistantJson.parseIcons(
          await assistant.resourceIcons(subjects: subjects));

  /// What changed lately in every drive, newest first, by whom.
  static Future<List<ActivityEntry>> activity(
          {int limit = 100, bool includeOwn = false}) async =>
      [
        for (final a in await assistant.listActivity(
            limit: limit, includeOwn: includeOwn))
          _activityEntry(a),
      ];

  static ActivityEntry _activityEntry(assistant.ActivityEntry a) =>
      ActivityEntry.withPictures(
        subject: a.subject,
        drive: a.drive,
        kind: a.kind,
        at: a.at.toInt(),
        actor: a.actor,
        name: a.name,
        className: a.className,
        classUrl: a.classUrl,
        pictures: a.pictures,
      );

  /// One page of the full Activity feed, newest first: the entries after
  /// [before] (null for the first page).
  static Future<List<ActivityEntry>> activityPage(
          {ActivityEntry? before,
          int limit = 50,
          bool includeOwn = false}) async =>
      [
        for (final a in await assistant.listActivityPage(
            beforeAt: before == null ? null : PlatformInt64Util.from(before.at),
            beforeSubject: before?.subject,
            limit: limit,
            includeOwn: includeOwn))
          _activityEntry(a),
      ];

  /// Starts an AI chat named [name] in the private drive; returns its subject.
  static Future<String> createAiChat(String name) =>
      assistant.createAiChat(name: name);

  /// Imports a whole AI chat in one go: [entriesJson] is a JSON array of
  /// `{role, parts, c}`, oldest first. Returns the chat's subject.
  static Future<String> importAiChat(String name, String entriesJson) =>
      assistant.importAiChat(name: name, entriesJson: entriesJson);

  /// Creates a resource of [classUrl] named [name] ("Untitled" when empty)
  /// in [drive], signed here and synced like any other edit; returns its
  /// subject.
  static Future<String> createResourceOfClass(
          String drive, String classUrl, String name) =>
      assistant.createResourceOfClass(
          drive: drive, classUrl: classUrl, name: name);

  /// Adds a text message by [role] (`user` or `assistant`) to [chat]; returns
  /// the entry's id. Signed here and synced like any other edit.
  static Future<String> appendChatEntry(
          String chat, String role, String text) =>
      assistant.appendChatEntry(
        chat: chat,
        role: role,
        partsJson: AssistantJson.textParts(text),
      );

  /// Adds a message by [role] with all its [parts] (text, files, tool calls,
  /// in the web app's format) to [chat]; returns the entry's id.
  static Future<String> appendChatEntryParts(
          String chat, String role, List<ChatPart> parts) =>
      assistant.appendChatEntry(
        chat: chat,
        role: role,
        partsJson: jsonEncode([for (final p in parts) p.toJson()]),
      );

  /// Readable text of [subject] from the local store (title, class,
  /// properties, children, document text), at most [maxChars] long.
  static Future<String> resourceText(String subject, {int maxChars = 4000}) =>
      context.readResourceText(subject: subject, maxChars: maxChars);

  /// What a model is told about the assistant's `sh` tool; null when the
  /// store is not open.
  static String? shellToolDescription() {
    try {
      return assistant.shellToolDescription(write: true);
    } catch (_) {
      return null;
    }
  }

  /// One script of the assistant in the agent shell, as this device's agent
  /// (`run_shell` in the bridge): what it printed. It runs on a thread of the
  /// bridge, not on the UI isolate.
  static Future<String> runShell(String script,
      {String? drive, List<String> drives = const []}) async {
    final ran = jsonDecode(await assistant.runShell(
        script: script, drive: drive, drives: drives, write: true)) as Map;
    // A resource the script made: the lists read the store again now.
    if ((ran['changed'] as List? ?? const []).isNotEmpty) notifyStoreChanged();
    return ran['text'] as String;
  }

  static Future<List<ChatMessage>> readChat(String subject) async =>
      AssistantJson.parseChatMessages(
          await assistant.readChat(subject: subject));

  /// A window of an AI chat: the newest [limit] messages before [before]
  /// (null: the newest of all), with cursors for the windows around it.
  static Future<ChatPage<ChatEntry>> readChatEntriesPage(String subject,
          {String? before, int limit = 50}) async =>
      AssistantJson.parsePage(
          await assistant.readChatPage(
              subject: subject, before: before, limit: limit),
          'entries',
          AssistantJson.parseChatEntries);

  /// The messages of an AI chat after the cursor [after].
  static Future<ChatPage<ChatEntry>> readChatEntriesAfter(
          String subject, String after, {int limit = 100}) async =>
      AssistantJson.parsePage(
          await assistant.readChatAfter(
              subject: subject, after: after, limit: limit),
          'entries',
          AssistantJson.parseChatEntries);

  /// A window of a meeting or chat room (see [readChatEntriesPage]).
  static Future<ChatPage<ChatRoomMessage>> readChatRoomPage(String subject,
          {String? before, int limit = 50}) async =>
      AssistantJson.parsePage(
          await assistant.readChatRoomPage(
              subject: subject, before: before, limit: limit),
          'messages',
          AssistantJson.parseChatRoomMessages);

  /// The lines of a meeting or chat room after the cursor [after].
  static Future<ChatPage<ChatRoomMessage>> readChatRoomAfter(
          String subject, String after, {int limit = 100}) async =>
      AssistantJson.parsePage(
          await assistant.readChatRoomAfter(
              subject: subject, after: after, limit: limit),
          'messages',
          AssistantJson.parseChatRoomMessages);

  /// A window of a conversation; only its messages are decrypted.
  static Future<ChatPage<ConversationMessage>> readConversationPage(
          String subject,
          {String? before,
          int limit = 50}) async =>
      AssistantJson.parsePage(
          await assistant.readConversationPage(
              subject: subject, before: before, limit: limit),
          'messages',
          AssistantJson.parseConversationMessages);

  /// The messages of a conversation after the cursor [after].
  static Future<ChatPage<ConversationMessage>> readConversationAfter(
          String subject, String after, {int limit = 100}) async =>
      AssistantJson.parsePage(
          await assistant.readConversationAfter(
              subject: subject, after: after, limit: limit),
          'messages',
          AssistantJson.parseConversationMessages);

  /// Every message of an AI chat with all its parts, oldest first.
  static Future<List<ChatEntry>> readChatEntries(String subject) async =>
      AssistantJson.parseChatEntries(
          await assistant.readChat(subject: subject));

  /// Searches every drive; only in [drive] when it is given. With [classes]
  /// (`drive`, `aichat`, `conversation`, `chatroom`) only resources of those
  /// classes, chosen before the [limit] cuts the list.
  static Future<List<SearchHit>> search(String query,
          {String? drive,
          int limit = 20,
          List<String> classes = const []}) async =>
      AssistantJson.parseHits(await assistant.search(
          drive: drive, query: query, limit: limit, classes: classes));

  /// Reads the search index once so the first keystroke is not cold.
  static Future<void> warmSearch() => assistant.warmSearch();

  /// Where the connected server's web app shows [subject]. Throws when no
  /// server is connected.
  static String resourceWebUrl(String subject) =>
      assistant.resourceWebUrl(subject: subject);

  // ── 6. History ───────────────────────────────────────────────────────────

  static Future<void> warmResourceHistory(String subject) =>
      ffi.warmResourceHistory(subject: subject);

  static Future<List<VersionMetadata>> getResourceHistory(String subject) =>
      ffi.getResourceHistory(subject: subject);

  // ── 7. Peer / Sync (explicit, opt-in) ────────────────────────────────────

  /// Start the Iroh peer. Returns the NodeID. Call before any sync operations.
  static Future<String> startPeer() => ffi.startPeer();

  /// Get this device's NodeID, or null if peer not started.
  static Future<String?> getPeerId() async => ffi.getPeerId();

  /// Sync the active drive with a peer by NodeID.
  static Future<PeerSyncResult> peerSync(String nodeId) async =>
      PeerSyncResult.fromJson(
        jsonDecode(await ffi.peerSync(nodeId: nodeId)) as Map<String, dynamic>,
      );

  /// What the search for this account's other devices is doing: the bridge's
  /// `peer_search_status` JSON (state, message, detail, retry_in_secs).
  static Map<String, dynamic> peerSearchStatus() {
    try {
      return jsonDecode(ffi.peerSearchStatus()) as Map<String, dynamic>;
    } catch (_) {
      return const {};
    }
  }

  /// Look for the other devices now: a Search again button, a network change.
  static void peerSearchAgain() {
    try {
      ffi.peerSearchAgain();
    } catch (e) {
      debugPrint('peerSearchAgain: $e');
    }
  }

  /// The app is in the foreground (true) or the background (false). In the
  /// background the search for other devices and the announcing stop (no
  /// requests to the device directory); coming back looks again at once.
  static void setAppForeground(bool foreground) {
    try {
      ffi.setAppForeground(foreground: foreground);
    } catch (e) {
      debugPrint('setAppForeground: $e');
    }
  }

  /// Start Iroh, sync known peers + pkarr. Use on app open and Settings → Retry.
  static Future<SyncConnectivityReport> syncConnectivityNow() async {
    final json = await ffi.syncConnectivityNow();
    final m = jsonDecode(json) as Map<String, dynamic>;
    return SyncConnectivityReport(
      imported: (m['imported'] as num?)?.toInt() ?? 0,
      livePeers: (m['live_peers'] as num?)?.toInt() ?? 0,
      message: m['message'] as String? ?? '',
      server: m['server'] as String?,
      details: [for (final d in (m['details'] as List? ?? const [])) '$d'],
      kind: m['kind'] as String?,
    );
  }

  /// Finds the server that hosts [drive] from the DID alone and connects to it.
  ///
  /// pkarr names candidate origins (anyone may add one), each is asked for the
  /// drive's genesis certificate, and only one whose certificate verifies
  /// against the DID is trusted. The asking is done here, with the platform's
  /// own HTTPS stack, in parallel with a short deadline each, so a dead origin
  /// cannot hold up the rest. Returns the origin, or null when none verified.
  /// What the last [discoverHomeServer] did, one line per step, for showing
  /// to the person when it did not work out.
  static final List<String> discoveryLog = [];

  static Future<String?> discoverHomeServer(
    String drive, {
    http.Client? client,
    Future<List<String>> Function(String drive)? resolve,
    bool Function(String body, String drive)? verifies,
    Future<void> Function(String origin)? connect,
    Duration timeout = const Duration(seconds: 4),
    int maxOrigins = 3,
  }) async {
    // The logic lives in the package (HomeServerDiscovery); this keeps the
    // app's log and its default-store connect.
    final discovery = HomeServerDiscovery(
        resolve: _publicOrigins(resolve ?? _resolveOrigins),
        verifies: verifies ?? _verifies,
        client: client,
        timeout: timeout);
    discoveryLog.clear();
    try {
      return await discovery.discover(drive,
          connect: connect ?? (origin) => _connect(origin, chosen: false),
          maxOrigins: maxOrigins);
    } finally {
      discoveryLog.addAll(discovery.log);
    }
  }

  /// Every https origin [drive]'s pkarr record names whose `/genesis`
  /// answer verifies against the DID: the servers that host it, found without
  /// being typed in. Same checks as [discoverHomeServer], all of them kept.
  static Future<List<String>> verifiedDriveOrigins(
    String drive, {
    http.Client? client,
    Future<List<String>> Function(String drive)? resolve,
    bool Function(String body, String drive)? verifies,
    Duration timeout = const Duration(seconds: 4),
    int maxOrigins = 6,
  }) =>
      HomeServerDiscovery(
              resolve: _publicOrigins(resolve ?? _resolveOrigins),
              verifies: verifies ?? _verifies,
              client: client,
              timeout: timeout)
          .verifiedOrigins(drive, maxOrigins: maxOrigins);

  /// Records keep earlier announcements: an old name is checked by its new one.
  static Future<List<String>> Function(String drive) _publicOrigins(
          Future<List<String>> Function(String drive) resolve) =>
      (drive) async => publicNodeOrigins(await resolve(drive));

  static Future<List<String>> _resolveOrigins(String drive) =>
      ffi.resolveDriveOrigins(drive: drive);
  static bool _verifies(String body, String drive) =>
      ffi.genesisAnswerVerifies(body: body, drive: drive);
  static Future<void> _connect(String origin, {required bool chosen}) =>
      ffi.connectHomeServer(origin: origin, chosen: chosen);

  /// One call from the embedded renderer's page to the store: a method and its
  /// arguments as JSON, answered as JSON (see `planning/flutter-resource-webview.md`).
  static Future<String> embedCall(String method, String argsJson) async {
    final answer = await embed.embedCall(method: method, argsJson: argsJson);
    // A resource the page made or destroyed: the lists (the sidebar's tree,
    // the home) read the store again now, not on the next 20 s tick. Once for
    // a page that makes several, like a table with its columns and views: a
    // refresh for each of them holds up the next one.
    if (method == 'addTask' ||
        method == 'applyCommit' && _addsOrRemoves(argsJson)) {
      _refreshLists ??= Timer(const Duration(milliseconds: 500), () {
        _refreshLists = null;
        notifyStoreChanged();
      });
    }
    return answer;
  }

  static Timer? _refreshLists;

  static bool _addsOrRemoves(String argsJson) {
    try {
      final args = jsonDecode(argsJson);
      final commit = args is List && args.isNotEmpty ? args.first : null;
      final map = commit is String ? jsonDecode(commit) : commit;
      if (map is! Map) return false;
      return map['https://atomicdata.dev/properties/isGenesis'] == true ||
          map['https://atomicdata.dev/properties/destroy'] == true;
    } catch (_) {
      return false;
    }
  }

  // ── 8. Known peers ──────────────────────────────────────────────────────

  /// Devices connected now that are not paired: [{node_id, name}]. Display
  /// only; the name is what they said in HELLO, '' if nothing.
  static Future<List<Map<String, String>>> liveUnsavedPeers() async {
    try {
      return (jsonDecode(ffi.liveUnsavedPeersJson()) as List)
          .map((e) => {
                'node_id': (e['node_id'] ?? '') as String,
                'name': (e['name'] ?? '') as String,
              })
          .toList();
    } catch (_) {
      return [];
    }
  }

  /// Get all known peers (persisted in DB).
  /// Returns list of {node_id: String, name: String, last_synced: String}.
  /// `last_synced` is unix millis as a string, or '' if never synced.
  static Future<List<Map<String, String>>> getKnownPeers() async {
    final json = ffi.getKnownPeersJson();
    try {
      String text(dynamic value) => value == null ? '' : '$value';
      return (jsonDecode(json) as List)
          .map((e) => {
                'node_id': text(e['node_id']),
                'name': text(e['name']),
                'last_synced': text(e['last_synced']),
                'last_sent': text(e['last_sent']),
                'last_received': text(e['last_received']),
                'relay_url': text(e['relay_url']),
                'drives': '${(e['drives'] as List?)?.length ?? 0}',
                // Recorded by newer hosts (planning/flutter-pairing-other-agents.md):
                // whose device it is. Empty when the host does not say.
                'agent': text(e['agent']),
                'agent_name': text(e['agent_name']),
                'relation': text(e['relation']),
              })
          .toList();
    } catch (_) {
      return [];
    }
  }

  /// The person pairs with this device: see [PairBackend.sync]. Not for a
  /// plain sync.
  static void choosePeer(String nodeId) => ffi.choosePeer(nodeId: nodeId);

  /// Add a peer with optional device name.
  static Future<void> addKnownPeer(String nodeId, [String name = '']) async =>
      ffi.addKnownPeer(nodeId: nodeId, name: name);

  /// Remove a peer by NodeID.
  static Future<void> removeKnownPeer(String nodeId) async =>
      ffi.removeKnownPeer(nodeId: nodeId);

  // ── 10. WebSocket sync (server-backed) ───────────────────────────────────

  /// Optional LAN hub (e.g. `http://192.168.x.x:9883`). Empty = device-to-device only.
  static const defaultServerUrl = '';

  /// Connect to Atomic Server over WebSocket; SUB active drive; apply remote updates.
  /// [chosen]: the person, or their account, named this server for the active
  /// drive, so it may replace the server that drive has. Throws when there is no
  /// connection, and when the server does not keep the active drive.
  static Future<void> openWsSync(String serverUrl, {required bool chosen}) =>
      ffi.openWsSync(serverUrl: serverUrl, chosen: chosen);

  /// The person removed [serverUrl]: edits stop waiting for it.
  static Future<void> forgetServer(String serverUrl) =>
      ffi.forgetServer(serverUrl: serverUrl);

  static Future<void> closeWsSync() => ffi.closeWsSync();

  /// The server signed in to, when it asks for client timings; else null.
  static String? clientTelemetryServer() => ws_ffi.clientTelemetryServer();

  /// Push the active drive to `serverUrl`, so it is hosted there too.
  /// Returns the number of resources pushed.
  ///
  /// [openWsSync] fetches a drive this device lacks and pushes commits made
  /// from now on; a drive made here before any server was connected has never
  /// been offered to one. This offers it — and it is the only way a workspace
  /// made here reaches a browser, which is not a peer and cannot be paired
  /// with.
  static Future<int> syncDriveToServer(String serverUrl) =>
      ffi.syncDriveToServer(serverUrl: serverUrl);

  /// Boot / auto-login: load agent, WS sync, fetch drive, optional Iroh discover.
  /// Returns `ok` or `needs_sync`. A drive with a server of its own is resumed
  /// there; [serverUrl] is for one that has none.
  ///
  /// [switching]: to another account, so [drive] is the one to open whatever
  /// is open now. Any other resume does nothing once that account was left.
  static Future<String> resumeSession({
    required String serverUrl,
    required String secret,
    String? drive,
    bool switching = false,
  }) async {
    final before = getActiveDrive();
    final status = await oneSessionAtATime(() async {
      if (!switching) {
        if (await AtomicSession.superseded(secret)) return 'needs_sync';
      }
      // Another drive can be opened while this waits for its turn.
      final now = getActiveDrive();
      final status = await ffi.resumeAppSession(
        serverUrl: serverUrl,
        secret: secret,
        driveHint: switching || now == before ? drive : now,
      );
      final active = getActiveDrive();
      final server = active == null ? null : driveServer(active);
      if (server != null &&
          !sameOrigin(server, await AtomicSession.activeServer())) {
        await AtomicSession.useDriveServer(server);
      }
      return status;
    });
    // No server in use, but known ones (paired with a code, say): the drive is
    // very likely on one of them. Looked for in the background.
    final active = getActiveDrive();
    if (status == 'ok' && serverUrl.trim().isEmpty && active != null) {
      unawaited(connectKnownServer(active).catchError((Object e) {
        debugPrint('Known server lookup failed: $e');
        return null;
      }));
    }
    return status;
  }

  /// When no server is in use, finds the known server that hosts [drive] (its
  /// genesis verifies against the DID), connects to it and makes it the one in
  /// use. Which drives of the person it also hosts is then fetched from it.
  /// Returns the server, or null.
  ///
  /// One lookup at a time: the boot path and the sign-in screen both resume the
  /// session, and a second connect would close the first one's WS session.
  static Future<String?>? _knownServerLookup;

  static Future<String?> connectKnownServer(
    String drive, {
    Future<String?> Function()? activeServer,
    Future<List<String>> Function()? knownServers,
    Future<void> Function(String origin)? setActiveServer,
    http.Client? client,
    bool Function(String body, String drive)? verifies,
    Future<void> Function(String origin)? connect,
  }) {
    final running = _knownServerLookup;
    if (running != null) return running;
    final lookup = oneSessionAtATime(() => _connectKnownServer(
          drive,
          activeServer: activeServer,
          knownServers: knownServers,
          setActiveServer: setActiveServer,
          client: client,
          verifies: verifies,
          connect: connect,
        )).whenComplete(() => _knownServerLookup = null);
    return _knownServerLookup = lookup;
  }

  static Future<String?> _connectKnownServer(
    String drive, {
    Future<String?> Function()? activeServer,
    Future<List<String>> Function()? knownServers,
    Future<void> Function(String origin)? setActiveServer,
    http.Client? client,
    bool Function(String body, String drive)? verifies,
    Future<void> Function(String origin)? connect,
  }) async {
    if (await (activeServer ?? AtomicSession.activeServer)() != null) {
      return null;
    }
    final servers = await (knownServers ?? AtomicSession.knownServers)();
    if (servers.isEmpty) return null;
    final origin = await discoverHomeServer(
      drive,
      resolve: (_) async => servers,
      client: client,
      verifies: verifies,
      connect: connect,
    );
    if (origin != null) {
      await (setActiveServer ??
          (o) => AtomicSession.setActiveServer(o, chosen: false))(origin);
    }
    return origin;
  }

  /// Moves the session to the server the person's atomic.place account says
  /// hosts [drive] (its Cloud Server enrollment, `hostedDriveOrigin`), unless
  /// the person picked the server in use themselves: a hand-picked server
  /// always wins, a server the app found by itself (pkarr's first answer, an
  /// older build's guess) gives way. The account is asked before pkarr: pkarr
  /// names every server that announced the drive, and the first to answer is
  /// not the one that holds the person's other drives.
  ///
  /// Connecting checks that the server sends [drive]; only then is it saved,
  /// as found rather than chosen. On a failed connect the previous server is
  /// opened again. Returns the server moved to, or null. Bounded: the account
  /// lookup by [AccountStore.hostedServer]'s timeout, the connect by the
  /// bridge's `HOME_SERVER_CONNECT_TIMEOUT`.
  static Future<String?> adoptAccountServer(
    String? drive, {
    Future<String?> Function(String? drive)? hostedServer,
    Future<String?> Function()? activeServer,
    Future<bool> Function()? serverChosen,
    Future<void> Function(String origin)? connect,
    Future<void> Function(String origin)? reconnect,
    Future<void> Function(String origin)? remember,
    String? Function()? activeDrive,
  }) async {
    final isChosen = serverChosen ?? AtomicSession.serverChosen;
    if (await isChosen()) return null;
    final hosted = await (hostedServer ?? AccountStore.hostedServer)(drive);
    // The person may switch while the account or the server is slow to answer,
    // so what is in use is read after each wait. The answer is about [drive].
    return oneSessionAtATime(() async {
      if (drive != null && (activeDrive ?? getActiveDrive)() != drive) {
        return null;
      }
      final chosen = await isChosen();
      final current = await (activeServer ?? AtomicSession.activeServer)();
      if (!shouldAdoptHostedServer(
          current: current, chosen: chosen, hosted: hosted)) {
        return null;
      }
      try {
        // The account knows where it hosts this drive, so this may replace an
        // earlier guess in the store too.
        await (connect ?? (origin) => _connect(origin, chosen: true))(hosted!);
      } catch (e) {
        debugPrint('[home] the account\'s server $hosted: $e');
        if (current != null && !await isChosen()) {
          await (reconnect ??
                  (origin) => openWsSync(origin, chosen: false))(current)
              .catchError((Object e) {
            debugPrint('[home] reconnecting to $current failed: $e');
          });
        }
        return null;
      }
      if (await isChosen()) return null;
      await (remember ??
          (o) => AtomicSession.setActiveServer(o, chosen: false))(hosted);
      notifyStoreChanged();
      return hosted;
    });
  }

  /// Block until a DB event (changed / destroyed / query membership). Null on timeout.
  static Future<Map<String, dynamic>?> pollDbEvent(
      {int timeoutMs = 60000}) async {
    final json = await ffi.pollDbEvent(timeoutMs: timeoutMs);
    if (json == null || json == 'null') return null;
    try {
      return Map<String, dynamic>.from(jsonDecode(json));
    } catch (_) {
      return null;
    }
  }

  // ── 11. Live queries ────────────────────────────────────────────────────

  /// Get persisted device name.
  static Future<String> getDeviceName() async => ffi.getDeviceName();

  /// Set device name (persisted in DB).
  static Future<void> setDeviceName(String name) async =>
      ffi.setDeviceName(name: name);

  /// Get the node IDs of currently connected live peers.
  static Set<String> livePeerIds() => ffi.livePeerIds().toSet();

  /// Bumped when data may have arrived from elsewhere (a background sync
  /// finished): lists and open conversations read the store again.
  static final ValueNotifier<int> storeRevision = ValueNotifier(0);

  static void notifyStoreChanged() {
    storeRevision.value++;
  }

  /// The subjects a peer changed in the store, as its frames arrive.
  static final resourceChanges = StreamController<List<String>>.broadcast();

  /// Tells [drive] what this device shows (the web's presence entry: `resource`,
  /// `following`). Rust stamps the agent and keeps it alive while it stands.
  static Future<void> setPresence(String drive, Map<String, Object?> entry) =>
      presence_ffi.setPresence(
          drive: drive,
          entryJson: jsonEncode({
            for (final e in entry.entries)
              if (e.value != null) e.key: e.value,
          }));

  static Future<void> clearPresence(String drive) =>
      presence_ffi.clearPresence(drive: drive);

  /// The other sessions on [drive]'s presence channel, as the web's entries.
  static Future<List<Map<String, dynamic>>> presence(String drive) async =>
      (jsonDecode(await presence_ffi.presence(drive: drive)) as List)
          .cast<Map<String, dynamic>>();

  /// Bumped when presence changed in any drive: Rust counts, this asks it
  /// once a second while something listens.
  static final presenceRevision = _PresenceRevision();

  static void notifyResourcesChanged(List<String> subjects) {
    resourceChanges.add(subjects);
    notifyStoreChanged();
  }
}

/// Result of [`AtomicClient.syncConnectivityNow`].
class SyncConnectivityReport {
  final int imported;
  final int livePeers;
  final String message;

  /// The server the drive was found on through pkarr, when it was.
  final String? server;

  /// The raw lines behind a failure [message] (which starts with a short
  /// summary line), for a "Details" panel. Empty when nothing failed.
  final List<String> details;

  /// `no_peers_answered`, `lookup_failed`, or null.
  final String? kind;

  const SyncConnectivityReport({
    required this.imported,
    required this.livePeers,
    required this.message,
    this.server,
    this.details = const [],
    this.kind,
  });
}

/// What a sync did, in both directions.
///
/// A count of imports alone says "0" for the two things that most often
/// happen — sending a workspace somewhere that has none, and both sides
/// already holding the same thing — and "0" reads as failure.
class PeerSyncResult {
  const PeerSyncResult({
    required this.imported,
    required this.pushed,
    required this.inSync,
    this.peerName,
  });

  /// Resources taken from the other device.
  final int imported;

  /// Resources handed to it.
  final int pushed;

  /// Both sides already held the same thing. Nothing moved, nothing needed to.
  final bool inSync;

  /// What the other device calls itself, if it said.
  final String? peerName;

  factory PeerSyncResult.fromJson(Map<String, dynamic> json) => PeerSyncResult(
        imported: (json['imported'] as num?)?.toInt() ?? 0,
        pushed: (json['pushed'] as num?)?.toInt() ?? 0,
        inSync: json['in_sync'] == true,
        peerName: json['peer_name'] as String?,
      );

  /// What moved, without who: under a "Paired with Polle's iPhone" title.
  String counts([Translate t = tEn]) {
    if (imported > 0 && pushed > 0) {
      return t('Received {received}, sent {sent}',
          {'received': imported, 'sent': pushed});
    }
    if (imported > 0) {
      return imported == 1
          ? t('1 resource received')
          : t('{n} resources received', {'n': imported});
    }
    if (pushed > 0) {
      return pushed == 1
          ? t('1 resource sent')
          : t('{n} resources sent', {'n': pushed});
    }
    return inSync ? t('Already in sync') : t('Nothing to sync');
  }

  /// What happened, as a person would say it.
  String describe([String? fallbackName, Translate t = tEn]) {
    final name = peerName?.isNotEmpty == true ? peerName : fallbackName;
    final args = {'name': name, 'sent': pushed, 'received': imported};

    if (name == null) {
      if (imported > 0 && pushed > 0) {
        return t('Synced: sent {sent}, received {received}', args);
      }
      if (pushed == 1) return t('Sent 1 resource');
      if (pushed > 1) return t('Sent {sent} resources', args);
      if (imported == 1) return t('Received 1 resource');
      if (imported > 1) return t('Received {received} resources', args);
      return inSync ? t('Already in sync') : t('Nothing to sync');
    }
    if (imported > 0 && pushed > 0) {
      return t('Synced with {name}: sent {sent}, received {received}', args);
    }
    if (pushed == 1) return t('Sent 1 resource with {name}', args);
    if (pushed > 1) return t('Sent {sent} resources with {name}', args);
    if (imported == 1) return t('Received 1 resource with {name}', args);
    if (imported > 1) {
      return t('Received {received} resources with {name}', args);
    }
    return inSync
        ? t('Already in sync with {name}', args)
        : t('Nothing to sync with {name}', args);
  }
}

class _PresenceRevision extends ChangeNotifier {
  Timer? _poll;
  BigInt _seen = BigInt.zero;

  @override
  void addListener(VoidCallback listener) {
    super.addListener(listener);
    _poll ??= Timer.periodic(const Duration(seconds: 1), (_) {
      final now = presence_ffi.presenceRevision();
      if (now == _seen) return;
      _seen = now;
      notifyListeners();
    });
  }

  @override
  void removeListener(VoidCallback listener) {
    super.removeListener(listener);
    if (!hasListeners) {
      _poll?.cancel();
      _poll = null;
    }
  }
}
