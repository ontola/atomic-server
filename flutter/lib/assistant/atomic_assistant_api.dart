import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:atomic_chat/atomic_chat.dart';
import 'package:atomic_sync_ui/atomic_sync_ui.dart'
    show AtomicAiUsageTotal, chosenAgentName;
import 'package:flutter/foundation.dart' show Listenable, debugPrint;
import 'package:flutter/material.dart'
    show BuildContext, MaterialPageRoute, Navigator;
import 'package:flutter/services.dart' show Clipboard, ClipboardData;

import '../atomic/account_store.dart';
import '../atomic/atomic_client.dart';
import '../atomic/invite_link.dart';
import '../atomic/new_drive_server.dart';
import '../atomic/notifications.dart';
import '../atomic/own_ai.dart';
import '../atomic/own_profile.dart';
import '../atomic/session.dart';
import '../screens/ai_settings_screen.dart';
import 'package:atomic_sync/atomic_sync.dart' show JsonValue;
import 'package:atomic_sync_flutter/atomic_sync_flutter.dart' show propsToBridge;
import 'package:atomic_sync_flutter/bridge/api/assistant.dart' as ffi_assistant;
import 'package:atomic_sync_flutter/bridge/api/resources.dart' as bridge;
import 'package:atomic_sync_flutter/bridge/api/simple/drive.dart' as ffi_simple;
import 'fake_ai.dart';
import 'sentry_feedback.dart';

/// Where reports go (`--dart-define=SENTRY_DSN=...`); none: no sending.
const _sentryDsn = String.fromEnvironment('SENTRY_DSN');

/// The app's [AssistantApi]: the local node through [AtomicClient] (the Rust
/// bridge), and the linked account from [AccountStore].
///
/// It belongs to the account signed in when it is made. The bridge signs as
/// whoever is signed in now, so what still runs for an account that was left
/// (an answer, a page handing over its edits) can write nothing any more.
class AtomicAssistantApi extends AssistantApi {
  AtomicAssistantApi();

  final Object _account = AtomicClient.account;

  Future<T> _mine<T>(Future<T> Function() write) async {
    if (!identical(_account, AtomicClient.account)) {
      throw StateError('Another account is signed in now');
    }
    return write();
  }

  @override
  Future<List<DriveInfo>> drives() => AtomicClient.listDrivesWithNames();
  @override
  Future<String> privateDriveSubject() => ffi_simple.privateDriveSubject();
  @override
  Future<void> forgetDrive(String subject) =>
      _mine(() => ffi_simple.forgetDrive(subject: subject));
  @override
  Future<DriveChildren> driveChildren(String parent) async =>
      AssistantJson.parseDriveChildren(
          await ffi_assistant.listChildren(parent: parent, limit: 200));
  @override
  Future<void> moveResource(String subject, String newParent, int index) =>
      _mine(() => ffi_assistant.moveResource(
          subject: subject, newParent: newParent, index: index));
  @override
  Future<void> setActiveDrive(String subject) => _mine(() async {
        await AtomicClient.setActiveDrive(subject);
        await AtomicSession.saveDrive(subject);
      });
  @override
  Future<List<ChatSummary>> chats() =>
      AtomicClient.listAiChats(limit: AssistantApi.chatsPageSize);
  @override
  Future<List<ChatSummary>> chatsPage(
          {required int offset, required int limit}) =>
      AtomicClient.listAiChats(limit: limit, offset: offset);
  @override
  Future<List<ChatMessage>> messages(String chat) =>
      AtomicClient.readChat(chat);
  @override
  Future<List<SearchHit>> search(String query, {String? drive}) =>
      AtomicClient.search(query, drive: drive);
  @override
  Future<List<SearchHit>> searchClasses(String query,
          {String? drive, required List<String> classes}) =>
      AtomicClient.search(query, drive: drive, classes: classes);
  @override
  Future<void> warmSearch() => AtomicClient.warmSearch();
  @override
  Future<List<RecentResource>> recentResources(String drive) =>
      AtomicClient.recentResources(drive);
  @override
  Future<List<RecentResource>> favorites() => AtomicClient.favorites();
  @override
  Future<List<NotificationItem>> notifications() =>
      AtomicClient.notifications();
  @override
  Future<void> markNotificationRead(String subject) =>
      _mine(() => AtomicClient.markNotificationRead(subject));
  @override
  Future<List<TaskItem>> myTasks() => AtomicClient.myTasks();
  @override
  Future<void> setTaskDone(String subject, bool done) =>
      _mine(() => AtomicClient.setTaskDone(subject, done));
  @override
  Future<void> addSubtask(String parent, String title) =>
      _mine(() => AtomicClient.addSubtask(parent, title));
  @override
  Future<bool> snoozeTask(String subject,
          {required String from, required String to}) =>
      _mine(() => AtomicClient.snoozeTask(subject, from, to));
  @override
  Future<bool> skipTask(String subject, String id) =>
      _mine(() => AtomicClient.skipTask(
          subject, id, DateTime.now().millisecondsSinceEpoch));
  @override
  Future<bool> undoSkipTask(String subject, String id) =>
      _mine(() => AtomicClient.undoSkipTask(subject, id));
  @override
  Future<TaskTimer?> taskTimer() => AtomicClient.taskTimer();
  @override
  Future<TaskTimer?> startTaskTimer(String subject) =>
      _mine(() => AtomicClient.startTaskTimer(subject));
  @override
  Future<void> pauseTaskTimer() => _mine(() => AtomicClient.pauseTaskTimer());
  @override
  Future<bool> hasOnboardingBoard() => AtomicClient.hasOnboardingBoard();
  @override
  Future<bool> syncOnboarding() => _mine(() => AtomicClient.syncOnboarding());
  @override
  Future<List<RecentResource>> sharedWithMe() => AtomicClient.sharedWithMe();
  @override
  Future<List<RecentResource>> ontologies(String drive) =>
      AtomicClient.ontologies(drive);
  @override
  Future<List<RecentResource>> apps(String drive) => AtomicClient.apps(drive);
  @override
  Future<List<ConversationRow>> conversations() => AtomicClient.conversations();
  @override
  Future<List<ConversationMessage>> conversationMessages(String subject) =>
      AtomicClient.readConversation(subject);
  @override
  Future<void> sendConversationMessage(String subject, String text) =>
      _mine(() => AtomicClient.sendConversationMessage(subject, text));
  @override
  Future<void> followConversation(String subject) =>
      AtomicClient.followConversation(subject);
  @override
  bool get canBlock => true;
  @override
  Future<List<BlockedPerson>> blockedPeople() => AtomicClient.blockedPeople();
  @override
  Future<void> blockPerson(String agent) =>
      _mine(() => AtomicClient.blockPerson(agent));
  @override
  Future<void> unblockPerson(String agent) =>
      _mine(() => AtomicClient.unblockPerson(agent));
  @override
  Listenable? get storeChanges => AtomicClient.storeRevision;
  @override
  Future<List<PresenceItem>> presence(String drive) async =>
      (await AtomicClient.presence(drive)).map(PresenceItem.fromJson).toList();
  @override
  Listenable? get presenceChanges => AtomicClient.presenceRevision;
  @override
  Future<void> announcePresence(String drive,
          {String? resource,
          String? following,
          String? session,
          Map<String, Object?>? extra}) {
    unawaited(Notifications.instance.opened(resource));
    return _mine(() => AtomicClient.setPresence(drive, {
          ...?extra,
          'resource': resource,
          'following': following,
          'session': session,
        }));
  }

  @override
  Future<void> clearPresence(String drive) =>
      _mine(() => AtomicClient.clearPresence(drive));
  @override
  Future<Set<String>?> currentMeetings(String drive) async {
    // The drive's `currentMeetings`, read the way the page reads a resource.
    final raw =
        await AtomicClient.embedCall('getResource', jsonEncode([drive]));
    final json = jsonDecode(raw);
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

  @override
  Future<ProfileIdentity?> identityOf(String agent) async {
    final name = await AtomicClient.getProperty(
            agent, 'https://atomicdata.dev/properties/name')
        .catchError((Object _) => '');
    return name.isEmpty ? null : ProfileIdentity(name: name, subject: agent);
  }

  /// The existing direct conversation with [agent]. Starting a new one
  /// needs the conversation keys the app cannot make yet, so none is created.
  @override
  Future<String?> conversationWith(String agent) async {
    String key(String s) => s.replaceFirst(RegExp(r'^(atomic|did:ad):'), '');
    final rows =
        jsonDecode(await ffi_assistant.listConversations(limit: 200)) as List;
    for (final row in rows.cast<Map<String, dynamic>>()) {
      final peer = row['peer'];
      if (peer is Map && key('${peer['subject']}') == key(agent)) {
        return row['subject'] as String?;
      }
    }
    return null;
  }

  @override
  Stream<List<String>>? get resourceChanges =>
      AtomicClient.resourceChanges.stream;
  @override
  Future<List<ChatRoomMessage>> chatRoomMessages(String subject) =>
      AtomicClient.readChatRoom(subject);
  @override
  Future<void> sendChatRoomMessage(String subject, String text) =>
      _mine(() => AtomicClient.sendChatRoomMessage(subject, text));
  @override
  Future<List<ActivityEntry>> activity(int limit) =>
      AtomicClient.activity(limit: limit);
  @override
  Future<List<ActivityEntry>> activityWithMine(int limit) =>
      AtomicClient.activity(limit: limit, includeOwn: true);
  @override
  Future<List<ActivityEntry>> activityPage(
          {ActivityEntry? before,
          int limit = AssistantApi.activityPageSize,
          bool includeOwn = false}) =>
      AtomicClient.activityPage(
          before: before, limit: limit, includeOwn: includeOwn);
  @override
  Future<Map<String, String>> resourceIcons(List<String> subjects) =>
      AtomicClient.resourceIcons(subjects);
  @override
  Future<Uint8List?> fileBytes(String file) => AtomicClient.readFileBytes(file);
  @override
  void noteOpened(String drive, String subject) {
    unawaited(Notifications.instance.opened(subject));
    AtomicClient.noteResourceOpened(drive, subject);
  }

  @override
  Future<String?> agentName() async =>
      (await AtomicClient.getActiveAgent())?.name;

  @override
  Future<ProfileIdentity?> ownIdentity() async {
    final agent = await AtomicClient.getActiveAgent();
    if (agent == null) return null;
    try {
      final p = await OwnProfile.load();
      return ProfileIdentity(
          name: chosenAgentName(p.name ?? agent.name),
          subject: agent.subject,
          imageUrl: p.imageUrl,
          imageBytes: p.imageBytes,
          emoji: p.emoji,
          pendingImage: p.pendingImage);
    } catch (e) {
      debugPrint('Own profile not read: $e');
      // Not read now: the shell keeps the picture it has and asks again.
      return ProfileIdentity(
          name: chosenAgentName(agent.name),
          subject: agent.subject,
          pendingImage: true);
    }
  }

  /// The linked account's AI. With no session saved, the active agent signs
  /// the account in first (as the web app does).
  @override
  Future<HostedAi?> hostedAi() => _mine(() async {
        if (fakeAiEnabled) return fakeHostedAi();
        // The person's own provider, when they switched to it.
        final own = await OwnAi.hostedAi();
        if (own != null) return own;
        var saved = await AccountStore.read();
        if (saved == null && await AccountStore.signInWithAgent()) {
          saved = await AccountStore.read();
        }
        if (saved == null) return null;
        final ai = await HostedAi.forSession(saved);
        if (ai != null) return ai;
        // Signed in once, but the portal no longer takes that session: sign in
        // again with the identity instead of saying there is no account.
        if (!await AccountStore.renewExpired()) return null;
        final renewed = await AccountStore.read();
        return renewed == null ? null : HostedAi.forSession(renewed);
      });

  @override
  Future<AtomicAiUsageTotal?> chatUsage(String chat) async =>
      (await AccountStore.aiUsage())
          ?.chats
          .where((c) => c.id == chat)
          .firstOrNull;

  @override
  bool get canOpenAiSettings => true;
  @override
  Future<void> openAiSettings(BuildContext context, {AiChatSettings? chat}) =>
      Navigator.of(context).push(MaterialPageRoute<void>(
          builder: (_) => AiSettingsScreen(chat: chat)));

  @override
  bool get canSwitchAiSource => true;
  @override
  Future<bool> usesOwnAi() => OwnAi.enabled();
  @override
  Future<void> setUsesOwnAi(BuildContext context, bool own) async {
    if (own && await OwnAi.apiKey() == null) {
      // No key yet: the settings page asks for it and switches on saving.
      if (context.mounted) await openAiSettings(context);
      return;
    }
    await OwnAi.setEnabled(own);
  }

  @override
  bool get canSignUpForAi => !fakeAiEnabled;
  @override
  Future<void> signUpForAi(String email) =>
      _mine(() => AccountStore.signUpWithAgent(email));

  @override
  bool get canSendFeedback => parseSentryDsn(_sentryDsn) != null;
  @override
  Future<void> sendFeedback(
      {required String message, String? email, String source = 'app'}) {
    final dsn = parseSentryDsn(_sentryDsn);
    if (dsn == null) throw StateError('Feedback is not set up in this build');
    return postSentryFeedback(dsn,
        message: message, email: email, source: 'flutter-$source');
  }

  @override
  Future<String> newChat(String name) =>
      _mine(() => AtomicClient.createAiChat(name));
  @override
  Future<String> createResource(String drive, String classUrl, String name) =>
      _mine(() => AtomicClient.createResourceOfClass(drive, classUrl, name));
  @override
  Future<void> addMessage(String chat, String role, String text) =>
      _mine(() => AtomicClient.appendChatEntry(chat, role, text));
  @override
  Future<List<ChatEntry>> chatEntries(String chat) =>
      AtomicClient.readChatEntries(chat);
  @override
  Future<ChatPage<ChatEntry>> chatEntriesPage(String chat,
          {String? before, int limit = 50}) =>
      AtomicClient.readChatEntriesPage(chat, before: before, limit: limit);
  @override
  Future<ChatPage<ChatEntry>> chatEntriesAfter(String chat, String after,
          {int limit = 100}) =>
      AtomicClient.readChatEntriesAfter(chat, after, limit: limit);
  @override
  Future<ChatPage<ChatRoomMessage>> chatRoomMessagesPage(String subject,
          {String? before, int limit = 50}) =>
      _opened(subject, before,
          AtomicClient.readChatRoomPage(subject, before: before, limit: limit));

  /// Reading the newest messages takes the notification about them away.
  Future<T> _opened<T>(String subject, String? before, Future<T> page) {
    if (before == null) unawaited(Notifications.instance.opened(subject));
    return page;
  }

  @override
  Future<ChatPage<ChatRoomMessage>> chatRoomMessagesAfter(
          String subject, String after,
          {int limit = 100}) =>
      AtomicClient.readChatRoomAfter(subject, after, limit: limit);
  @override
  Future<ChatPage<ConversationMessage>> conversationMessagesPage(String subject,
          {String? before, int limit = 50}) =>
      _opened(
          subject,
          before,
          AtomicClient.readConversationPage(subject,
              before: before, limit: limit));
  @override
  Future<ChatPage<ConversationMessage>> conversationMessagesAfter(
          String subject, String after,
          {int limit = 100}) =>
      AtomicClient.readConversationAfter(subject, after, limit: limit);
  @override
  Future<void> addEntry(String chat, String role, List<ChatPart> parts) =>
      _mine(() => AtomicClient.appendChatEntryParts(chat, role, parts));
  @override
  Future<String> resourceText(String subject, {int maxChars = 4000}) =>
      AtomicClient.resourceText(subject, maxChars: maxChars);
  @override
  String? shellToolDescription() => AtomicClient.shellToolDescription();
  @override
  Future<String> runShell(String script,
          {String? drive, List<String> drives = const []}) =>
      _mine(() => AtomicClient.runShell(script, drive: drive, drives: drives));
  @override
  String webUrl(String subject) => AtomicClient.resourceWebUrl(subject);
  @override
  Future<String> embedCall(String method, String argsJson) => _mine(() async {
        switch (method) {
          // What the page cannot do itself: it knows no server to point a link
          // at, and its web view may refuse the clipboard.
          case 'createInviteLink':
            final args = jsonDecode(argsJson) as List;
            return jsonEncode(await createInviteLink(
                target: args[0] as String,
                drive: args[1] as String,
                write: args[2] as bool,
                maxUsages: args[3] as int?));
          // Whether people reach this drive through a server, or only through
          // a device that has it open. The Share dialog says which.
          case 'driveOnServer':
            final drive = (jsonDecode(argsJson) as List).first as String;
            return jsonEncode(await serverOfDrive(drive) != null);
          // The new drive page: which servers it can offer, and moving the drive
          // it made on this device to the one that was chosen.
          case 'newDriveServers':
            return jsonEncode(await newDriveServers());
          case 'putDriveOnServer':
            final args = jsonDecode(argsJson) as List;
            await putDriveOnServer(args[0] as String, args[1] as String);
            return 'true';
          case 'copyText':
            await Clipboard.setData(ClipboardData(
                text: (jsonDecode(argsJson) as List).first as String));
            return 'true';
          default:
            return AtomicClient.embedCall(method, argsJson);
        }
      });

  @override
  Future<void> setJson(String subject, String property, Object json) =>
      _mine(() => bridge.saveResourceChanges(
          subject: subject,
          changes: propsToBridge({property: JsonValue.encode(json)}),
          remove: const []));

  @override
  Future<void> renameResource(String subject, String name) =>
      _mine(() => AtomicClient.setProperty(
          subject, 'https://atomicdata.dev/properties/name', name));
}
