import 'dart:async';
import 'dart:convert';

import 'package:atomic_chat/atomic_chat.dart' show HomeSection, LinkedPage, driveKey;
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

  /// The list of the home it is in; null when it is in none.
  HomeSection? list,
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
/// messages, chats, comments addressed to them, tasks others gave them and what
/// others shared with them.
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

  /// What a tapped notification opens; null for one of another account, and for
  /// several at once that no one list has.
  Future<LinkedPage?> pageOf(String payload) async {
    try {
      final p = jsonDecode(payload) as Map<String, dynamic>;
      if (!sameAgent(p['agent'] as String?, await _activeAgent())) return null;
      if (p.containsKey('list')) {
        final list = HomeSection.byName(p['list'] as String? ?? '');
        if (list == null) return null;
        return (
          drive: '',
          subject: '',
          title: '',
          classUrl: '',
          task: null,
          comment: null,
          inbox: null,
          list: list,
        );
      }
      return (
        drive: p['drive'] as String? ?? '',
        subject: p['open'] as String,
        title: p['title'] as String? ?? '',
        classUrl: p['class'] as String? ?? '',
        task: p['task'] as String?,
        comment: p['comment'] as String?,
        inbox: p['inbox'] as String?,
        list: null,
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
    'access-granted' => who.isEmpty
        ? t('Someone shared something with you')
        : t('{name} shared something with you', {'name': who}),
    // A chat or a group by its name, a direct message by its sender's.
    _ => [place, who, t('New message')].firstWhere((s) => s.isNotEmpty),
  };
  final isGroup = (kind == 'message' || kind == 'chat') && place.isNotEmpty;
  return (
    id: _stableId(field('id')),
    about: driveKey(field('open')),
    list: switch (kind) {
      'task' => HomeSection.tasks,
      'message' => HomeSection.messages,
      'mention' ||
      'reply' ||
      'comment' ||
      'access-granted' =>
        HomeSection.notifications,
      _ => null,
    },
    channel: kind == 'task' ? NewsChannel.tasks : NewsChannel.messages,
    title: title,
    body: isGroup && who.isNotEmpty ? '$who: $text' : text,
    note: count > 1
        ? t('{n} new messages', {'n': count})
        : isGroup || place == title || place == text
            ? ''
            : place,
    at: item['at'] as int? ?? 0,
    payload: jsonEncode({
      'agent': agent,
      'open': field('open'),
      'drive': field('drive'),
      'class': field('class_url'),
      // A direct message has no name of its own: who it is with.
      'title': place.isEmpty && kind == 'message' ? who : place,
      if (item['task'] != null) 'task': item['task'],
      if (item['comment'] != null) 'comment': item['comment'],
      if (item['inbox'] != null) 'inbox': item['inbox'],
    }),
  );
}

/// The tag of [news] on Android: its list and page, which is all that can be
/// read back of one that is shown.
String newsTag(ShownNews news) => '${news.list?.name ?? ''} ${news.about}';

/// The page of [newsTag] (or of a tag from before it had the list).
String _aboutOf(String tag) => tag.split(' ').last;

/// What a tap on the group of [news] and the ones with the tags [others] opens:
/// the page when all are about one, else the list they are in. In a mix the
/// Notifications go first, as a message or a task is also easy to find on the
/// home.
String groupPayload(ShownNews news, Iterable<String> others) {
  if (others.every((tag) => _aboutOf(tag) == news.about)) return news.payload;
  final lists = {
    news.list?.name ?? '',
    for (final tag in others) tag.split(' ').first,
  };
  final list = [
    HomeSection.notifications,
    HomeSection.tasks,
    HomeSection.messages,
  ].where((l) => lists.contains(l.name)).firstOrNull;
  return jsonEncode({
    'agent': (jsonDecode(news.payload) as Map)['agent'],
    'list': list?.name,
  });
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
///
/// On Android all notifications are one group with a summary of our own. The
/// lines of a folded group are not separate buttons: a tap anywhere on it is a
/// tap on the summary, and without one Android makes its own, which only starts
/// the app and takes all of them away.
class PluginTray implements NotificationTray {
  final _plugin = FlutterLocalNotificationsPlugin();

  static const _group = 'news';
  static const _summaryId = 0;
  static const _summaryTag = 'summary';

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
  Future<void> show(ShownNews news, Translate t) async {
    final tasks = news.channel == NewsChannel.tasks;
    await _plugin.show(
      id: news.id,
      title: news.title,
      body: news.body,
      payload: news.payload,
      notificationDetails: NotificationDetails(
        android: AndroidNotificationDetails(
          tasks ? 'tasks' : 'messages',
          tasks ? t('Tasks') : t('Messages'),
          tag: newsTag(news),
          groupKey: _group,
          groupAlertBehavior: GroupAlertBehavior.children,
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
    if (_android != null) await _showSummary(news, t);
  }

  /// The notification that holds the others together, once there are two. It
  /// makes no sound, and a tap on it takes nothing away: each one goes when its
  /// page is opened ([removeAbout]).
  Future<void> _showSummary(ShownNews news, Translate t) async {
    final others = <String>[];
    for (final shown in await _plugin.getActiveNotifications()) {
      final (id, tag) = (shown.id, shown.tag);
      if (id == null || tag == null || !_isLine(shown)) continue;
      if (id != news.id) {
        others.add(tag);
      } else if (tag != newsTag(news)) {
        // The older one of the same chat, which was in another list.
        await _android?.cancel(id: id, tag: tag);
      }
    }
    if (others.isEmpty) return;
    final tasks = news.channel == NewsChannel.tasks;
    await _plugin.show(
      id: _summaryId,
      payload: groupPayload(news, others),
      notificationDetails: NotificationDetails(
        android: AndroidNotificationDetails(
          tasks ? 'tasks' : 'messages',
          tasks ? t('Tasks') : t('Messages'),
          tag: _summaryTag,
          groupKey: _group,
          setAsGroupSummary: true,
          groupAlertBehavior: GroupAlertBehavior.children,
          autoCancel: false,
          when: news.at,
          importance: Importance.high,
          priority: Priority.high,
          visibility: NotificationVisibility.private,
        ),
      ),
    );
  }

  /// One of ours that is not the summary.
  bool _isLine(ActiveNotification shown) =>
      shown.groupKey == _group && shown.tag != _summaryTag;

  @override
  Future<void> removeAbout(String about) async {
    var left = 0;
    var summary = false;
    for (final shown in await _plugin.getActiveNotifications()) {
      final id = shown.id;
      if (id == null) continue;
      if (shown.tag == _summaryTag) {
        summary = true;
        continue;
      }
      if (shown.tag case final tag? when _aboutOf(tag) == about) {
        await _android?.cancel(id: id, tag: tag);
      } else if (shown.payload case final payload? when _ios != null) {
        final open = (jsonDecode(payload) as Map)['open'];
        if (open is String && driveKey(open) == about) {
          await _plugin.cancel(id: id);
        }
      } else if (_isLine(shown)) {
        left++;
      }
    }
    // Android keeps an empty group's summary when the app empties it.
    if (summary && left == 0) {
      await _android?.cancel(id: _summaryId, tag: _summaryTag);
    }
  }

  @override
  Future<void> removeAll() => _plugin.cancelAll();
}
