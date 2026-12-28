import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:atomic_chat/atomic_chat.dart';
import 'package:atomic_sync/atomic_sync.dart'
    show JsonValue, Props, StoreException, StringValue, Value;
import 'package:atomic_sync_flutter/atomic_sync_flutter.dart'
    show propsToBridge, storeExceptionFromBridge;
import 'package:atomic_sync_flutter/bridge/api/assistant.dart' as bridge
    show ActivityEntry, shellToolDescription;
import 'package:atomic_sync_flutter/bridge/api/error.dart' show AtomicError;
import 'package:atomic_sync_flutter/bridge/api/resources.dart' show AtomicStore;
import 'package:flutter/foundation.dart'
    show Listenable, ValueNotifier, protected;
import 'package:flutter/services.dart' show Clipboard, ClipboardData;
import 'package:flutter_rust_bridge/flutter_rust_bridge_for_generated.dart'
    show PlatformInt64Util;

/// A call the store refused. It reads as the store's message alone: the chat
/// shows it, and the model gets it.
class StoreCallException extends StoreException {
  StoreCallException(StoreException e)
      : super(e.kind, e.message, subject: e.subject);

  @override
  String toString() => message;
}

/// The [AssistantApi] over a store on this device: everything that is plain
/// reading and writing of it. A host adds its AI ([hostedAi]) and overrides
/// what it does another way: accounts, settings pages, servers, presence and
/// the drives themselves ([forgetDrive], [setActiveDrive]) are not here.
abstract class StoreAssistantApi extends AssistantApi {
  /// [store] gives the store's handle: `() => node.handle` of
  /// `AtomicFlutter.open`, or `AtomicStore.defaultStore` for an app that opened
  /// the default store. It is asked at every call, so it may throw while no
  /// store is open.
  ///
  /// [chatParent] gives the drive or folder a new AI chat is made in; without
  /// it, or when it gives null, that is the person's private drive, as in the
  /// web app. Who may read that parent can read the chat.
  ///
  /// With [shellMayWrite] false, the assistant's scripts can only read.
  StoreAssistantApi({
    required AtomicStore Function() store,
    this.chatParent,
    this.shellMayWrite = true,
  }) : _store = store;

  final AtomicStore Function() _store;
  final Future<String?> Function()? chatParent;
  final bool shellMayWrite;

  static const _aiChat =
      'https://atomicdata.dev/01jtjxtsa9syxmfca2zx5gcnmj/class/ai-chat';

  /// Every write goes through here. A host overrides it to refuse one, such as
  /// what still runs for an account that was left.
  @protected
  Future<T> write<T>(Future<T> Function() change) => change();

  /// A script or a page made or removed resources: the lists read the store
  /// again now ([storeChanges]). A host with a signal of its own overrides both.
  @protected
  void notifyStoreChanged() => _revision.value++;

  final _revision = ValueNotifier(0);

  @override
  Listenable? get storeChanges => _revision;

  Future<T> _ask<T>(Future<T> Function(AtomicStore store) call) async {
    try {
      return await call(_store());
    } on AtomicError catch (e) {
      throw StoreCallException(storeExceptionFromBridge(e));
    }
  }

  T _askNow<T>(T Function(AtomicStore store) call) {
    try {
      return call(_store());
    } on AtomicError catch (e) {
      throw StoreCallException(storeExceptionFromBridge(e));
    }
  }

  Future<T> _change<T>(Future<T> Function(AtomicStore store) call) =>
      write(() => _ask(call));

  // ── Drives and lists ─────────────────────────────────────────────────────

  @override
  Future<List<DriveInfo>> drives() => _ask((s) async => visibleDrives([
        for (final d in await s.listDrivesInfo())
          (
            subject: d.subject,
            name: d.name,
            emoji: d.emoji,
            picture: ResourcePicture.fromJson({'emoji': d.emoji}),
          ),
      ], active: s.drive()));

  @override
  Future<DriveChildren> driveChildren(String parent) async =>
      AssistantJson.parseDriveChildren(
          await _ask((s) => s.listChildren(parent: parent, limit: 200)));

  @override
  Future<void> moveResource(String subject, String newParent, int index) =>
      _change((s) =>
          s.moveResource(subject: subject, newParent: newParent, index: index));

  @override
  Future<List<RecentResource>> recentResources(String drive) async =>
      AssistantJson.parseRecentResources(
          await _ask((s) => s.listRecentResources(drive: drive, limit: 20)));

  @override
  void noteOpened(String drive, String subject) =>
      _askNow((s) => s.noteResourceOpened(drive: drive, subject: subject));

  @override
  Future<List<RecentResource>> favorites() async =>
      AssistantJson.parseRecentResources(
          await _ask((s) => s.listFavorites(limit: 100)));

  @override
  Future<List<RecentResource>> sharedWithMe() async =>
      AssistantJson.parseRecentResources(
          await _ask((s) => s.listSharedWithMe(limit: 100)));

  @override
  Future<List<RecentResource>> ontologies(String drive) async =>
      AssistantJson.parseRecentResources(
          await _ask((s) => s.listOntologies(drive: drive)));

  @override
  Future<List<RecentResource>> apps(String drive) async =>
      AssistantJson.parseRecentResources(
          await _ask((s) => s.listApps(drive: drive)));

  @override
  Future<List<NotificationItem>> notifications() async =>
      AssistantJson.parseNotifications(
          await _ask((s) => s.listNotifications(limit: 50)));

  @override
  Future<void> markNotificationRead(String subject) =>
      _change((s) => s.markNotificationRead(subject: subject));

  @override
  Future<void> openNotification(String subject) =>
      _change((s) => s.openNotification(subject: subject));

  @override
  Future<List<ActivityEntry>> activity(int limit) => _activity(limit, false);

  @override
  Future<List<ActivityEntry>> activityWithMine(int limit) =>
      _activity(limit, true);

  Future<List<ActivityEntry>> _activity(int limit, bool includeOwn) async => [
        for (final a in await _ask(
            (s) => s.listActivity(limit: limit, includeOwn: includeOwn)))
          _activityEntry(a),
      ];

  @override
  Future<List<ActivityEntry>> activityPage(
          {ActivityEntry? before,
          int limit = AssistantApi.activityPageSize,
          bool includeOwn = false}) async =>
      [
        for (final a in await _ask((s) => s.listActivityPage(
            beforeAt: before == null ? null : PlatformInt64Util.from(before.at),
            beforeSubject: before?.subject,
            limit: limit,
            includeOwn: includeOwn)))
          _activityEntry(a),
      ];

  static ActivityEntry _activityEntry(bridge.ActivityEntry a) =>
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

  // ── Search ───────────────────────────────────────────────────────────────

  @override
  Future<List<SearchHit>> search(String query, {String? drive}) =>
      searchClasses(query, drive: drive, classes: const []);

  @override
  Future<List<SearchHit>> searchClasses(String query,
          {String? drive, required List<String> classes}) async =>
      AssistantJson.parseHits(await _ask((s) =>
          s.search(drive: drive, query: query, limit: 20, classes: classes)));

  @override
  Future<void> warmSearch() => _ask((s) => s.warmSearch());

  // ── Tasks ────────────────────────────────────────────────────────────────

  @override
  Future<List<TaskItem>> myTasks() async =>
      AssistantJson.parseTasks(await _ask((s) => s.listMyTasks()));

  @override
  Future<void> setTaskDone(String subject, bool done) =>
      _change((s) => s.setTaskDone(subject: subject, done: done));

  @override
  Future<void> addSubtask(String parent, String title) =>
      _change((s) => s.addSubtask(parent: parent, title: title));

  @override
  Future<bool> snoozeTask(String subject,
          {required String from, required String to}) =>
      _change((s) => s.snoozeTask(subject: subject, from: from, to: to));

  @override
  Future<bool> skipTask(String subject, String id) => _change((s) => s.skipTask(
      subject: subject,
      id: id,
      at: PlatformInt64Util.from(DateTime.now().millisecondsSinceEpoch)));

  @override
  Future<bool> undoSkipTask(String subject, String id) =>
      _change((s) => s.undoSkipTask(subject: subject, id: id));

  @override
  Future<TaskTimer?> taskTimer() async =>
      AssistantJson.parseTaskTimer(await _ask((s) => s.taskTimer()));

  @override
  Future<TaskTimer?> startTaskTimer(String subject) async =>
      AssistantJson.parseTaskTimer(
          await _change((s) => s.startTaskTimer(subject: subject)));

  @override
  Future<void> pauseTaskTimer() => _change((s) => s.pauseTaskTimer());

  @override
  Future<bool> hasOnboardingBoard() => _ask((s) => s.hasOnboardingBoard());

  @override
  Future<bool> syncOnboarding() => _change((s) => s.syncOnboarding());

  // ── AI chats ─────────────────────────────────────────────────────────────

  @override
  Future<List<ChatSummary>> chats() =>
      chatsPage(offset: 0, limit: AssistantApi.chatsPageSize);

  @override
  Future<List<ChatSummary>> chatsPage(
          {required int offset, required int limit}) async =>
      AssistantJson.parseChats(
          await _ask((s) => s.listAiChats(limit: limit, offset: offset)));

  @override
  Future<String> newChat(String name) => write(() async {
        final parent = await chatParent?.call();
        return _ask((s) => parent == null
            ? s.createAiChat(name: name)
            : s.createResourceOfClass(
                drive: parent, classUrl: _aiChat, name: name));
      });

  @override
  Future<List<ChatMessage>> messages(String chat) async =>
      AssistantJson.parseChatMessages(
          await _ask((s) => s.readChat(subject: chat)));

  @override
  Future<List<ChatEntry>> chatEntries(String chat) async =>
      AssistantJson.parseChatEntries(
          await _ask((s) => s.readChat(subject: chat)));

  @override
  Future<ChatPage<ChatEntry>> chatEntriesPage(String chat,
          {String? before, int limit = 50}) async =>
      AssistantJson.parsePage(
          await _ask((s) =>
              s.readChatPage(subject: chat, before: before, limit: limit)),
          'entries',
          AssistantJson.parseChatEntries);

  @override
  Future<ChatPage<ChatEntry>> chatEntriesAfter(String chat, String after,
          {int limit = 100}) async =>
      AssistantJson.parsePage(
          await _ask((s) =>
              s.readChatAfter(subject: chat, after: after, limit: limit)),
          'entries',
          AssistantJson.parseChatEntries);

  @override
  Future<void> addMessage(String chat, String role, String text) =>
      _change((s) => s.appendChatEntry(
          chat: chat, role: role, partsJson: AssistantJson.textParts(text)));

  @override
  Future<void> addEntry(String chat, String role, List<ChatPart> parts) =>
      _change((s) => s.appendChatEntry(
          chat: chat,
          role: role,
          partsJson: jsonEncode([for (final p in parts) p.toJson()])));

  // ── Conversations, meetings and people ───────────────────────────────────

  @override
  Future<List<ConversationRow>> conversations() async =>
      AssistantJson.parseConversations(
          await _ask((s) => s.listConversations(limit: 100)));

  @override
  Future<List<ConversationMessage>> conversationMessages(
          String subject) async =>
      AssistantJson.parseConversationMessages(
          await _ask((s) => s.readConversation(subject: subject)));

  @override
  Future<ChatPage<ConversationMessage>> conversationMessagesPage(String subject,
          {String? before, int limit = 50}) async =>
      AssistantJson.parsePage(
          await _ask((s) => s.readConversationPage(
              subject: subject, before: before, limit: limit)),
          'messages',
          AssistantJson.parseConversationMessages);

  @override
  Future<ChatPage<ConversationMessage>> conversationMessagesAfter(
          String subject, String after, {int limit = 100}) async =>
      AssistantJson.parsePage(
          await _ask((s) => s.readConversationAfter(
              subject: subject, after: after, limit: limit)),
          'messages',
          AssistantJson.parseConversationMessages);

  @override
  Future<void> sendConversationMessage(String subject, String text) =>
      _change((s) => s.sendConversationMessage(subject: subject, text: text));

  @override
  Future<void> followConversation(String subject) =>
      _ask((s) => s.followConversation(subject: subject));

  /// The existing direct conversation with [agent]. Starting a new one
  /// needs conversation keys an app cannot make yet, so none is created.
  @override
  Future<String?> conversationWith(String agent) async {
    String key(String s) => s.replaceFirst(RegExp(r'^(atomic|did:ad):'), '');
    final rows = jsonDecode(await _ask((s) => s.listConversations(limit: 200)));
    for (final row in (rows as List).cast<Map<String, dynamic>>()) {
      final peer = row['peer'];
      if (peer is Map && key('${peer['subject']}') == key(agent)) {
        return row['subject'] as String?;
      }
    }
    return null;
  }

  @override
  Future<List<ChatRoomMessage>> chatRoomMessages(String subject) async =>
      AssistantJson.parseChatRoomMessages(
          await _ask((s) => s.readChatRoom(subject: subject)));

  @override
  Future<ChatPage<ChatRoomMessage>> chatRoomMessagesPage(String subject,
          {String? before, int limit = 50}) async =>
      AssistantJson.parsePage(
          await _ask((s) => s.readChatRoomPage(
              subject: subject, before: before, limit: limit)),
          'messages',
          AssistantJson.parseChatRoomMessages);

  @override
  Future<ChatPage<ChatRoomMessage>> chatRoomMessagesAfter(
          String subject, String after, {int limit = 100}) async =>
      AssistantJson.parsePage(
          await _ask((s) => s.readChatRoomAfter(
              subject: subject, after: after, limit: limit)),
          'messages',
          AssistantJson.parseChatRoomMessages);

  @override
  Future<void> sendChatRoomMessage(String subject, String text) =>
      _change((s) => s.sendChatRoomMessage(subject: subject, text: text));

  @override
  bool get canBlock => true;

  @override
  Future<List<BlockedPerson>> blockedPeople() async =>
      AssistantJson.parseBlockedPeople(
          await _ask((s) => s.listBlockedPeople()));

  @override
  Future<void> blockPerson(String agent) =>
      _change((s) => s.blockPerson(agent: agent));

  @override
  Future<void> unblockPerson(String agent) =>
      _change((s) => s.unblockPerson(agent: agent));

  @override
  Future<String?> agentName() async {
    final agent = _askNow((s) => s.agentSubject());
    return agent == null ? null : (await identityOf(agent))?.name;
  }

  @override
  Future<ProfileIdentity?> identityOf(String agent) async {
    try {
      final data = await _ask((s) => s.getResourceData(subject: agent));
      for (final p in data.props) {
        if (p.property == Props.name && p.value.text.isNotEmpty) {
          return ProfileIdentity(name: p.value.text, subject: agent);
        }
      }
    } catch (_) {}
    return null;
  }

  // ── Resources ────────────────────────────────────────────────────────────

  @override
  Future<Map<String, String>> resourceIcons(List<String> subjects) async =>
      AssistantJson.parseIcons(
          await _ask((s) => s.resourceIcons(subjects: subjects)));

  @override
  Future<Uint8List?> fileBytes(String file) =>
      _ask((s) => s.readFile(file: file));

  @override
  Future<String> resourceText(String subject, {int maxChars = 4000}) =>
      _ask((s) => s.readResourceText(subject: subject, maxChars: maxChars));

  @override
  Future<String> createResource(String drive, String classUrl, String name) =>
      _change((s) => s.createResourceOfClass(
          drive: drive, classUrl: classUrl, name: name));

  @override
  Future<void> setJson(String subject, String property, Object json) =>
      _set(subject, property, JsonValue.encode(json));

  @override
  Future<void> renameResource(String subject, String name) =>
      _set(subject, Props.name, StringValue(name));

  Future<void> _set(String subject, String property, Value value) =>
      _change((s) => s.saveResourceChanges(
          subject: subject,
          changes: propsToBridge({property: value}),
          remove: const []));

  @override
  String webUrl(String subject) =>
      _askNow((s) => s.resourceWebUrl(subject: subject));

  // ── The shell and the embedded page ──────────────────────────────────────

  @override
  String? shellToolDescription() {
    try {
      return bridge.shellToolDescription(write: shellMayWrite);
    } catch (_) {
      return null;
    }
  }

  @override
  Future<String> runShell(String script,
      {String? drive, List<String> drives = const []}) async {
    final ran = jsonDecode(await _change((s) => s.runShell(
        script: script,
        drive: drive,
        drives: drives,
        write: shellMayWrite))) as Map;
    if ((ran['changed'] as List? ?? const []).isNotEmpty) notifyStoreChanged();
    return ran['text'] as String;
  }

  @override
  Future<String> embedCall(String method, String argsJson) => write(() async {
        // The page's web view may refuse it the clipboard.
        if (method == 'copyText') {
          await Clipboard.setData(ClipboardData(
              text: (jsonDecode(argsJson) as List).first as String));
          return 'true';
        }
        final answer =
            await _ask((s) => s.embedCall(method: method, argsJson: argsJson));
        // Once for a page that makes several resources, like a table with its
        // columns and views: a refresh for each of them holds up the next one.
        if (method == 'addTask' ||
            method == 'applyCommit' && _addsOrRemoves(argsJson)) {
          _refreshLists ??= Timer(const Duration(milliseconds: 500), () {
            _refreshLists = null;
            notifyStoreChanged();
          });
        }
        return answer;
      });

  Timer? _refreshLists;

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

  @override
  Future<Set<String>?> currentMeetings(String drive) async {
    // The drive's `currentMeetings`, read the way the page reads a resource.
    final json = jsonDecode(await _ask((s) =>
        s.embedCall(method: 'getResource', argsJson: jsonEncode([drive]))));
    if (json is! Map) return null;
    final list = json['https://atomicdata.dev/properties/currentMeetings'];
    return {
      if (list is List)
        for (final e in list)
          if (e is String)
            e
          else if (e is Map && e['@id'] is String)
            e['@id'] as String
    };
  }
}
