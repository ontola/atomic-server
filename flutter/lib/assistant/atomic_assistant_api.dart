import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:atomic_chat/atomic_chat.dart';
import 'package:atomic_chat_store/atomic_chat_store.dart';
import 'package:atomic_sync_ui/atomic_sync_ui.dart'
    show AtomicAiUsageTotal, chosenAgentName;
import 'package:flutter/foundation.dart'
    show Listenable, debugPrint, defaultTargetPlatform, kIsWeb;
import 'package:flutter/material.dart'
    show BuildContext, MaterialPageRoute, Navigator;

import '../atomic/account_store.dart';
import '../atomic/atomic_client.dart';
import '../atomic/invite_link.dart';
import '../atomic/new_drive_server.dart';
import '../atomic/notifications.dart';
import '../atomic/own_ai.dart';
import '../atomic/own_profile.dart';
import '../atomic/removed_drives.dart';
import '../atomic/session.dart';
import '../atomic/vault_backup_host.dart';
import '../atomic/watch_offer.dart';
import '../screens/ai_settings_screen.dart';
import 'package:atomic_sync_flutter/bridge/api/simple/drive.dart' as ffi_simple;
import 'fake_ai.dart';
import 'sentry_feedback.dart';

/// Where reports go (`--dart-define=SENTRY_DSN=...`); none: no sending.
const _sentryDsn = String.fromEnvironment('SENTRY_DSN');

/// The app's [AssistantApi]: the store through [StoreAssistantApi], and what is
/// the app's own: the linked account from [AccountStore], servers, presence,
/// the AI settings.
///
/// It belongs to the account signed in when it is made. The bridge signs as
/// whoever is signed in now, so what still runs for an account that was left
/// (an answer, a page handing over its edits) can write nothing any more.
class AtomicAssistantApi extends StoreAssistantApi {
  AtomicAssistantApi({WatchOffer? watchOffer})
      : _watchOffer = watchOffer ?? WatchOffer(),
        super(store: AtomicStore.defaultStore);

  final WatchOffer _watchOffer;
  VaultBackupHost get _vault => VaultBackupHost.instance;

  final Object _account = AtomicClient.account;

  @override
  Future<T> write<T>(Future<T> Function() change) async {
    if (!identical(_account, AtomicClient.account)) {
      throw StateError('Another account is signed in now');
    }
    return change();
  }

  // The app's own lists: with the picture of a drive, and its name while it is
  // arriving.
  @override
  Future<List<DriveInfo>> drives() => AtomicClient.listDrivesWithNames();
  @override
  Future<String> privateDriveSubject() => ffi_simple.privateDriveSubject();
  @override
  Future<void> forgetDrive(String subject) =>
      write(() => ffi_simple.forgetDrive(subject: subject))
          .whenComplete(() => unawaited(syncRemovedDrives()));
  @override
  Future<List<DriveInfo>> removedDrives() async =>
      AssistantJson.parseDrives(await ffi_simple.listRemovedDrives());
  @override
  Future<void> putBackDrive(String subject) =>
      write(() => ffi_simple.putBackDrive(subject: subject))
          .whenComplete(() => unawaited(syncRemovedDrives()));
  @override
  Future<void> setActiveDrive(String subject) => write(() async {
        await AtomicClient.setActiveDrive(subject);
        await AtomicSession.saveDrive(subject);
      });
  @override
  Listenable? get storeChanges => AtomicClient.storeRevision;
  @override
  void notifyStoreChanged() => AtomicClient.notifyStoreChanged();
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
    return write(() => AtomicClient.setPresence(drive, {
          ...?extra,
          'resource': resource,
          'following': following,
          'session': session,
        }));
  }

  @override
  Future<void> clearPresence(String drive) =>
      write(() => AtomicClient.clearPresence(drive));
  @override
  Stream<List<String>>? get resourceChanges =>
      AtomicClient.resourceChanges.stream;
  @override
  Future<Uint8List?> fileBytes(String file) => AtomicClient.readFileBytes(file);
  @override
  void noteOpened(String drive, String subject) {
    unawaited(Notifications.instance.opened(subject));
    super.noteOpened(drive, subject);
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
  Future<HostedAi?> hostedAi() => write(() async {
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
      write(() => AccountStore.signUpWithAgent(email));

  @override
  bool get canSendFeedback => parseSentryDsn(_sentryDsn) != null;
  @override
  Future<void> sendFeedback(
      {required String message, String? email, String source = 'app'}) {
    final dsn = parseSentryDsn(_sentryDsn);
    if (dsn == null) throw StateError('Feedback is not set up in this build');
    return postSentryFeedback(dsn,
        message: message,
        email: email,
        source: 'flutter-$source',
        appVersion: AtomicClient.deviceInfoJson()['version'] as String?,
        os: kIsWeb ? 'web' : defaultTargetPlatform.name);
  }

  @override
  Future<ChatPage<ChatRoomMessage>> chatRoomMessagesPage(String subject,
          {String? before, int limit = 50}) =>
      _opened(subject, before,
          super.chatRoomMessagesPage(subject, before: before, limit: limit));
  @override
  Future<ChatPage<ConversationMessage>> conversationMessagesPage(String subject,
          {String? before, int limit = 50}) =>
      _opened(
          subject,
          before,
          super.conversationMessagesPage(subject,
              before: before, limit: limit));

  /// Reading the newest messages takes the notification about them away.
  Future<T> _opened<T>(String subject, String? before, Future<T> page) {
    if (before == null) unawaited(Notifications.instance.opened(subject));
    return page;
  }

  @override
  Future<String> embedCall(String method, String argsJson) => write(() async {
        switch (method) {
          // What the page cannot do itself: it knows no server to point a link
          // at.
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
            final drive = args[0] as String;
            // Its server keeps it, so it does not also go to Cloud Vault.
            await _vault.driveMade(drive, here: false);
            try {
              await putDriveOnServer(drive, args[1] as String);
            } catch (_) {
              unawaited(_vault.driveMade(drive));
              rethrow;
            }
            return 'true';
          // A page that makes a drive: the new drive page, the Welcome drive, an
          // assistant's tool.
          case 'applyCommit':
            final answer = await super.embedCall(method, argsJson);
            unawaited(_vault.commitMade(argsJson));
            return answer;
          // The line on My tasks that offers the watch app.
          case 'watchNeedsApp':
            return jsonEncode(await _watchOffer.showsLine());
          case 'openStoreOnWatch':
            return jsonEncode(await _watchOffer.openStore());
          case 'hideWatchOffer':
            await _watchOffer.hide();
            return 'true';
          default:
            return super.embedCall(method, argsJson);
        }
      });
}
