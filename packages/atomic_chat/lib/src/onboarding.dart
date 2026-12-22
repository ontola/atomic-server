import 'package:flutter/widgets.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'app_shell.dart';
import 'assistant_api.dart';
import 'chat_screen.dart';
import 'home_sections.dart';
import 'native_views.dart';
import 'resource_view.dart';
import 'warm_resource_web_view.dart';

/// Where tapping a practice task (the web's getting started board) leads: the
/// app's own place for what it teaches.
enum PracticeTarget {
  /// The editor of the person's own profile.
  profile,

  /// The person's page: identity, sync and account.
  settings,

  /// The Welcome drive itself, whose title can be edited in place.
  drive,

  /// The web's New page, with the dialog for a table or a form open on it.
  create,
  messages,
  aiChat,
  share,

  /// The task on its board: its instructions, its circle and its timer.
  task,
}

/// The place for the practice step [step] (a row's `onboarding`): the app's
/// counterpart of the web's `openTaskGuide`. A step without one opens as any
/// other task does.
PracticeTarget practiceTargetOf(String step) => switch (step) {
      'profile' => PracticeTarget.profile,
      'save' => PracticeTarget.settings,
      'name' => PracticeTarget.drive,
      'table' || 'form' || 'create' => PracticeTarget.create,
      'message' => PracticeTarget.messages,
      // An app is asked for in an AI chat.
      'ai' || 'app' => PracticeTarget.aiChat,
      'invite' => PracticeTarget.share,
      _ => PracticeTarget.task,
    };

/// The web's New page for [drive]; a `create` in the route starts making that
/// (`NewRoute`).
String practiceNewPath(String step, String drive) =>
    Uri(path: '/app/new', queryParameters: {
      if (drive.isNotEmpty) 'parentSubject': drive,
      if (step == 'table' || step == 'form') 'create': step,
    }).toString();

/// Opens what the practice step [step] teaches, from the home and from the
/// web's own task pages alike. [push] shows a page and completes when it is
/// left. Null when the task itself is the place, or this app has none.
Future<void>? openPracticeStep(
  AssistantApi api,
  ShellController? shell, {
  required String step,
  required String task,
  required String drive,
  required Future<void> Function(Widget page) push,
}) {
  Future<void> web(String path) =>
      push(ResourceView(api: api, drive: drive, path: path));
  final page = shell?.onUser;
  switch (practiceTargetOf(step)) {
    case PracticeTarget.profile when shell?.editProfile != null:
      return shell!.editProfile!(push).whenComplete(shell.refreshIdentity);
    case PracticeTarget.profile || PracticeTarget.settings:
      if (page == null) return null;
      page();
      return Future.value();
    case PracticeTarget.drive:
      return drive.isEmpty
          ? null
          : push(
              ResourceView(api: api, drive: drive, subject: drive, task: task));
    case PracticeTarget.create:
      return web(practiceNewPath(step, drive));
    case PracticeTarget.messages:
      return _openMessages(api, shell, web, drive);
    case PracticeTarget.aiChat:
      return push(ChatScreen(api: api, subject: null, title: ''));
    case PracticeTarget.share:
      return drive.isEmpty
          ? null
          : push(ResourceView(
              api: api, drive: drive, subject: drive, task: task, share: true));
    case PracticeTarget.task:
      return null;
  }
}

/// The list of messages, or the form for the first one: the list only lists.
Future<void> _openMessages(AssistantApi api, ShellController? shell,
    Future<void> Function(String path) web, String drive) async {
  var none = false;
  try {
    none = (await api.conversations()).isEmpty;
  } catch (e) {
    debugPrint('Messages not read: $e');
  }
  if (shell != null && !none) {
    shell.openHomeSection(HomeSection.messages);
    return;
  }
  await web(Uri(path: '/app/new', queryParameters: {
    'classSubject': chatRoomClass,
    if (drive.isNotEmpty) 'parentSubject': drive,
  }).toString());
}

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
