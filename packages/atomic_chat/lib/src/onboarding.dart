import 'package:flutter/foundation.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'assistant_api.dart';
import 'warm_resource_web_view.dart';

/// Where tapping a practice task (the web's getting started board) leads: the
/// app's own place for what it teaches.
enum PracticeTarget { settings, create, messages, aiChat, myTasks, share, task }

/// The place for the practice step [step] (a row's `onboarding`): the app's
/// counterpart of the web's `openTaskGuide`. A step without one opens as any
/// other task does.
PracticeTarget practiceTargetOf(String step) => switch (step) {
      // The person's profile and the sync settings are one screen here.
      'profile' || 'save' => PracticeTarget.settings,
      // The web's New page, which lists tables and forms.
      'table' || 'form' || 'create' => PracticeTarget.create,
      'message' => PracticeTarget.messages,
      // An app is asked for in an AI chat.
      'ai' || 'app' => PracticeTarget.aiChat,
      'timer' || 'finish' || 'desktop' || 'mobile' => PracticeTarget.myTasks,
      'invite' => PracticeTarget.share,
      _ => PracticeTarget.task,
    };

/// Adds the practice tasks with the web app's own code, in the pool's hidden
/// page: their texts, their table and its upkeep exist once, on the web.
///
/// A new account is marked with [markPending] where it is made. The mark goes
/// once the tasks are there, so an install that was cut short (the app was
/// closed) is taken up again at the next start. The web's install continues
/// where it stopped and never makes a second board.
abstract final class PracticeTasks {
  static const _pendingKey = 'onboarding_pending_';
  static const timeout = Duration(seconds: 60);

  /// Running installs by personal drive: a second ask joins the first.
  static final _running = <String, Future<void>>{};

  /// [personalDrive] names the account: its subject follows from the
  /// person's key.
  static Future<void> markPending(String personalDrive) async =>
      (await SharedPreferences.getInstance())
          .setBool('$_pendingKey$personalDrive', true);

  static Future<bool> isPending(String personalDrive) async =>
      (await SharedPreferences.getInstance())
          .getBool('$_pendingKey$personalDrive') ??
      false;

  static Future<void> clearPending(String personalDrive) async =>
      (await SharedPreferences.getInstance())
          .remove('$_pendingKey$personalDrive');

  /// Adds the tasks for the account of [personalDrive], through [pool] or,
  /// without one, a pool of its own. Throws when that fails or takes longer
  /// than [timeout].
  static Future<void> install(
          AssistantApi api, String personalDrive, WarmResourceWebView? pool) =>
      _running[personalDrive] ??=
          _install(api, personalDrive, pool).whenComplete(() {
        _running.remove(personalDrive);
      });

  static Future<void> _install(
      AssistantApi api, String personalDrive, WarmResourceWebView? pool) async {
    final used = pool ?? WarmResourceWebView(api: api);
    try {
      await used.runHidden('window.atomicEmbed.startOnboarding()',
          answer: 'onboardingInstalled', timeout: timeout);
    } finally {
      if (pool == null) used.dispose();
    }
    try {
      await clearPending(personalDrive);
    } catch (e) {
      debugPrint('Practice tasks mark not cleared: $e');
    }
  }
}
