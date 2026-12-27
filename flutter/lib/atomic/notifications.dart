import 'dart:async';
import 'dart:convert';

import 'package:atomic_chat/atomic_chat.dart' show LinkedPage, driveKey;
import 'package:atomic_sync_flutter/atomic_sync_flutter.dart' show sameAgent;
import 'package:atomic_sync_ui/atomic_sync_ui.dart'
    show AtomicLocale, Translate, tFor;
import 'package:flutter/foundation.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'atomic_client.dart';

/// SharedPreferences key of the on/off switch (default on).
const notificationsEnabledKey = 'notifications_enabled';

/// SharedPreferences key: the person was asked for the permission.
const notificationsAskedKey = 'notifications_asked';

/// The two kinds a person can silence separately in the system settings.
enum NewsChannel { messages, tasks }

/// One notification as the system shows it.
typedef ShownNews = ({
  /// The same for the same conversation, chat, comment or task: a newer one
  /// replaces the older.
  int id,

  /// The page a tap opens, in one spelling ([driveKey]); what
  /// [Notifications.opened] finds it by.
  String about,
  NewsChannel channel,
  String title,
  String body,

  /// Small text next to the app's name ("" for none).
  String note,

  /// When it happened (ms).
  int at,
  String payload,
});

/// The system's notifications; the seam for tests.
abstract class NotificationTray {
  /// [onTap] gets the payload of one tapped while the app runs.
  Future<void> start(void Function(String payload)? onTap);

  /// The payload of the one whose tap started the app.
  Future<String?> openedWith();
  Future<bool> allowed();

  /// The system's own question. False when refused, and at once when it no
  /// longer asks.
  Future<bool> ask();
  Future<void> openSettings();
  Future<void> show(ShownNews news, Translate t);
  Future<void> removeAbout(String about);
  Future<void> removeAll();
}

/// Tells the person what is new while they are not looking at the app: direct
/// messages, chats, comments addressed to them and tasks others gave them.
///
/// The host decides what is new and remembers what was told
/// (`atomic_lib::host::news`); this shows it. [lookForNews] is the one way in,
/// for the background sync, for a change in the store while the app is in the
/// background, and for whatever wakes the app later (a push message).
class Notifications {
  Notifications({
    NotificationTray? tray,
    Future<Map<String, dynamic>> Function()? list,
    Future<void> Function(int token)? acknowledge,
    Future<void> Function()? skip,
    bool Function()? inForeground,
    Future<String?> Function()? activeAgent,
    Translate Function()? translate,
    bool? supported,
  })  : _tray = tray ?? PluginTray(),
        _list = list ?? AtomicClient.listNews,
        _acknowledge = acknowledge ?? AtomicClient.acknowledgeNews,
        _skip = skip ?? AtomicClient.skipNews,
        _inForeground = inForeground ?? AtomicClient.isAppInForeground,
        _activeAgent = activeAgent ??
            (() async => (await AtomicClient.getActiveAgent())?.subject),
        _translate = translate ??
            (() => tFor(AtomicLocale.override ??
                PlatformDispatcher.instance.locale.languageCode)),
        supported = supported ??
            (!kIsWeb &&
                (defaultTargetPlatform == TargetPlatform.android ||
                    defaultTargetPlatform == TargetPlatform.iOS));

  static final instance = Notifications();

  final NotificationTray _tray;
  final Future<Map<String, dynamic>> Function() _list;
  final Future<void> Function(int token) _acknowledge;
  final Future<void> Function() _skip;
  final bool Function() _inForeground;
  final Future<String?> Function() _activeAgent;
  final Translate Function() _translate;

  /// Android and iOS only.
  final bool supported;

  void Function(String payload)? _onTap;
  Future<void>? _started;

  /// One look at a time.
  Future<void> _looking = Future.value();

  Future<void> _start() async {
    try {
      await (_started ??= _tray.start((p) => _onTap?.call(p)));
    } catch (_) {
      // The next one tries again.
      _started = null;
      rethrow;
    }
  }

  // ── Looking ──────────────────────────────────────────────────────────────

  /// Shows what is new since the last look. While the person has the app open,
  /// switched this off or does not allow it, all of it counts as told instead:
  /// coming back or switching it on shows nothing old. Never throws.
  Future<void> lookForNews() => _next(() async {
        if (_inForeground() || !await isOn()) return _skip();
        final news = await _list();
        final items = (news['items'] as List).cast<Map<String, dynamic>>();
        final agent = news['agent'] as String;
        if (items.isNotEmpty) {
          final t = _translate();
          for (final item in items) {
            // Left the account, or came back to the app, in the meantime.
            if (!sameAgent(agent, await _activeAgent())) return;
            if (_inForeground()) break;
            await _tray.show(shownNews(item, agent, t), t);
          }
        }
        await _acknowledge(news['token'] as int);
      });

  /// Everything here counts as told: the person leaves the app, having seen
  /// it. Never throws.
  Future<void> seen() => _next(_skip);

  Future<void> _next(Future<void> Function() look) {
    if (!supported) return Future.value();
    return _looking = _looking.then((_) => look()).catchError(
        (Object e) => debugPrint('Looking for news failed: $e'));
  }

  // ── Taking them away ─────────────────────────────────────────────────────

  /// The person looks at [subject]: what was shown about it can go.
  Future<void> opened(String? subject) async {
    if (!supported || subject == null || !_inForeground()) return;
    await _quietly(() => _tray.removeAbout(driveKey(subject)));
  }

  /// Another account, or none: nothing of the one before stays.
  Future<void> clear() async {
    if (supported) await _quietly(_tray.removeAll);
  }

  Future<void> _quietly(Future<void> Function() act) async {
    try {
      await _start();
      await act();
    } catch (e) {
      debugPrint('Notifications: $e');
    }
  }

  // ── Opening one ──────────────────────────────────────────────────────────

  /// Calls [open] with the payload of each notification that is tapped, the one
  /// that started the app included. [pageOf] reads it.
  Future<void> onTap(void Function(String payload) open) async {
    if (!supported) return;
    _onTap = open;
    await _quietly(() async {
      final first = await _tray.openedWith();
      if (first != null) open(first);
    });
  }

  /// What a tapped notification opens; null for one of another account.
  Future<LinkedPage?> pageOf(String payload) async {
    try {
      final p = jsonDecode(payload) as Map<String, dynamic>;
      if (!sameAgent(p['agent'] as String?, await _activeAgent())) return null;
      return (
        drive: p['drive'] as String? ?? '',
        subject: p['open'] as String,
        title: p['title'] as String? ?? '',
        classUrl: p['class'] as String? ?? '',
        task: p['task'] as String?,
        inbox: p['inbox'] as String?,
      );
    } catch (e) {
      debugPrint('Tapped notification not opened: $e');
      return null;
    }
  }

  // ── Whether they are wanted ──────────────────────────────────────────────

  /// Switched on here and allowed by the system.
  Future<bool> isOn() async => await _isEnabled() && await _isAllowed();

  Future<bool> _isEnabled() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getBool(notificationsEnabledKey) ?? true;
  }

  Future<bool> _isAllowed() async {
    await _start();
    return _tray.allowed();
  }

  /// Whether to ask for the permission: once, and not when it is there already
  /// (Android before 13 gives it to every app).
  Future<bool> shouldAsk() async {
    if (!supported) return false;
    final prefs = await SharedPreferences.getInstance();
    if (prefs.getBool(notificationsAskedKey) ?? false) return false;
    return await _isEnabled() && !await _isAllowed();
  }

  Future<void> asked() async =>
      (await SharedPreferences.getInstance()).setBool(notificationsAskedKey, true);

  /// Fires when the switch was used, once the system answered.
  final switched = ValueNotifier(0);

  /// The switch. True when they are on now; false when the system refuses, and
  /// then only its own settings ([openSettings]) can change that.
  Future<bool> setEnabled(bool enabled) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(notificationsEnabledKey, enabled);
    try {
      if (!enabled) {
        await clear();
        return false;
      }
      await asked();
      return await _isAllowed() || await _tray.ask();
    } finally {
      switched.value++;
    }
  }

  Future<void> openSettings() => _quietly(_tray.openSettings);
}

/// [item] of the host's news (`News::list`) in words, for [agent].
ShownNews shownNews(Map<String, dynamic> item, String agent, Translate t) {
  String field(String name) => item[name] as String? ?? '';
  final kind = field('kind');
  final who = field('actor_name');
  final place = field('place');
  final text = field('text');
  final count = item['count'] as int? ?? 1;
  final title = switch (kind) {
    'task' => who.isEmpty
        ? t('You have a new task')
        : t('{name} gave you a task', {'name': who}),
    'mention' => who.isEmpty
        ? t('Someone mentioned you')
        : t('{name} mentioned you', {'name': who}),
    'reply' => who.isEmpty
        ? t('Someone replied to you')
        : t('{name} replied to you', {'name': who}),
    'comment' => who.isEmpty
        ? t('New comment')
        : t('{name} commented', {'name': who}),
    // A chat or a group by its name, a direct message by its sender's.
    _ => [place, who, t('New message')].firstWhere((s) => s.isNotEmpty),
  };
  final isGroup = (kind == 'message' || kind == 'chat') && place.isNotEmpty;
  return (
    id: _stableId(field('id')),
    about: driveKey(field('open')),
    channel: kind == 'task' ? NewsChannel.tasks : NewsChannel.messages,
    title: title,
    body: isGroup && who.isNotEmpty ? '$who: $text' : text,
    note: count > 1
        ? t('{n} new messages', {'n': count})
        : isGroup || place == title
            ? ''
            : place,
    at: item['at'] as int? ?? 0,
    payload: jsonEncode({
      'agent': agent,
      'open': field('open'),
      'drive': field('drive'),
      'class': field('class_url'),
      'title': place,
      if (item['task'] != null) 'task': item['task'],
      if (item['inbox'] != null) 'inbox': item['inbox'],
    }),
  );
}

/// FNV-1a over 31 bits: the same number for [id] in every isolate and run.
int _stableId(String id) {
  var hash = 0x811c9dc5;
  for (final byte in utf8.encode(id)) {
    hash = ((hash ^ byte) * 0x01000193) & 0xffffffff;
  }
  return hash & 0x7fffffff;
}

/// [NotificationTray] over `flutter_local_notifications`.
class PluginTray implements NotificationTray {
  final _plugin = FlutterLocalNotificationsPlugin();

  AndroidFlutterLocalNotificationsPlugin? get _android =>
      _plugin.resolvePlatformSpecificImplementation();
  IOSFlutterLocalNotificationsPlugin? get _ios =>
      _plugin.resolvePlatformSpecificImplementation();

  @override
  Future<void> start(void Function(String payload)? onTap) =>
      _plugin.initialize(
        settings: const InitializationSettings(
          android: AndroidInitializationSettings('ic_notification'),
          // The person is asked later, with a reason.
          iOS: DarwinInitializationSettings(
            requestAlertPermission: false,
            requestBadgePermission: false,
            requestSoundPermission: false,
          ),
        ),
        onDidReceiveNotificationResponse: (response) {
          if (response.payload case final payload?) onTap?.call(payload);
        },
      );

  @override
  Future<String?> openedWith() async {
    final launch = await _plugin.getNotificationAppLaunchDetails();
    return launch?.didNotificationLaunchApp ?? false
        ? launch!.notificationResponse?.payload
        : null;
  }

  @override
  Future<bool> allowed() async =>
      await _android?.areNotificationsEnabled() ??
      (await _ios?.checkPermissions())?.isEnabled ??
      false;

  @override
  Future<bool> ask() async =>
      await _android?.requestNotificationsPermission() ??
      await _ios?.requestPermissions(alert: true, badge: true, sound: true) ??
      false;

  @override
  Future<void> openSettings() async {
    await _android?.openAppNotificationSettings();
    await _ios?.openAppNotificationSettings();
  }

  @override
  Future<void> show(ShownNews news, Translate t) {
    final tasks = news.channel == NewsChannel.tasks;
    return _plugin.show(
      id: news.id,
      title: news.title,
      body: news.body,
      payload: news.payload,
      notificationDetails: NotificationDetails(
        android: AndroidNotificationDetails(
          tasks ? 'tasks' : 'messages',
          tasks ? t('Tasks') : t('Messages'),
          tag: news.about,
          subText: news.note.isEmpty ? null : news.note,
          when: news.at,
          importance: Importance.high,
          priority: Priority.high,
          // A lock screen that hides sensitive content (a setting of the
          // phone) says that there is something, not what. The plugin cannot
          // give it a text without the content in any other case.
          visibility: NotificationVisibility.private,
          category: tasks
              ? AndroidNotificationCategory.reminder
              : AndroidNotificationCategory.message,
          styleInformation: BigTextStyleInformation(news.body),
        ),
        iOS: DarwinNotificationDetails(
          subtitle: news.note.isEmpty ? null : news.note,
          threadIdentifier: tasks ? 'tasks' : 'messages',
        ),
      ),
    );
  }

  @override
  Future<void> removeAbout(String about) async {
    for (final shown in await _plugin.getActiveNotifications()) {
      final id = shown.id;
      if (id == null) continue;
      if (shown.tag == about) {
        await _android?.cancel(id: id, tag: about);
      } else if (shown.payload case final payload? when _ios != null) {
        final open = (jsonDecode(payload) as Map)['open'];
        if (open is String && driveKey(open) == about) {
          await _plugin.cancel(id: id);
        }
      }
    }
  }

  @override
  Future<void> removeAll() => _plugin.cancelAll();
}
