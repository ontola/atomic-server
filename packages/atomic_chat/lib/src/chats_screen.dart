import 'package:atomic_sync_ui/atomic_sync_ui.dart'
    show ErrorText, AtomicSpinner;
import 'dart:async';
import 'dart:math' as math;

import 'package:atomic_sync_ui/atomic_sync_ui.dart'
    show
        AppColors,
        AppColorsExt,
        AppScrollPhysics,
        Perf,
        SectionHeaderStyle,
        Translate,
        atomicCheckboxTheme,
        tEn,
        tOf;
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart' show RenderAbstractViewport;
import 'package:flutter/services.dart' show HapticFeedback;
import 'package:shared_preferences/shared_preferences.dart';
import 'app_sidebar_icons.dart';
import 'app_top_bar.dart';
import 'home_panels.dart';
import 'home_sections.dart';
import 'home_sections_dialog.dart';
import 'my_tasks.dart';
import 'onboarding.dart';
import 'live_meeting_banner.dart';

import 'models.dart';
import 'slide_back_route.dart';
import 'app_bottom_bar.dart' show ShellActions, newResourcePath;
import 'app_shell.dart';
import 'assistant_api.dart';
import 'background_activity.dart';
import 'chat_screen.dart';
import 'drive_home.dart';
import 'resource_row.dart';
import 'row_leading.dart';
import 'toast.dart';
import 'sidebar_metrics.dart';
import 'resource_view.dart';
import 'native_views.dart';
import 'new_document_sheet.dart';

/// Items per section on the home; the rest is behind its "Show all" row.
const _homeItems = 3;

/// Most entries the activity feed holds.
const _maxActivity = 100;

/// How long a section's rows take to unfold and to fold (quick, so the home
/// never waits on it), and the curves: out when they appear, in when they go.
const _sectionExpand = Duration(milliseconds: 160);
const _sectionCollapse = Duration(milliseconds: 120);
const _sectionExpandCurve = Curves.easeOutCubic;
const _sectionCollapseCurve = Curves.easeInCubic;

/// How a section folds and what holding its heading does.
typedef _Fold = ({
  bool collapsed,
  VoidCallback onOpen,
  VoidCallback onToggle,
  VoidCallback onHold,
  HomeSection section,
  ValueChanged<int> onCount,
});

/// How an activity row says what happened (`kind` as the host names it).
String activityVerb(String kind) => switch (kind) {
      'changed' => 'edited',
      _ => kind,
    };

/// A page the app is asked to open from outside: a resource, for a [task] when
/// it is one or at a [comment] on it, with the Notification ([inbox]) that
/// opening it reads. With a [list] it is that section's full list instead.
typedef LinkedPage = ({
  String drive,
  String subject,
  String title,
  String classUrl,
  String? task,
  String? comment,
  String? inbox,
  HomeSection? list,
});

/// Home screen: one scrollable page of small sections (Drives, Activity,
/// AI Chats), each with its newest few items. A section's heading folds it on
/// a tap and arranges the sections on a hold. Below the first few items a
/// "Show all" row lists all of them (in the detail pane on a tablet, a page of
/// its own on a phone). Search and New are the bar's. A section is one
/// [_Section]; adding another is one more entry in the list. Every section
/// shows as soon as its own data arrives.
class ChatsScreen extends StatefulWidget {
  final AssistantApi api;

  /// The drive the home opens on; the search looks in it.
  final String drive;

  final VoidCallback? onSignOut;

  /// The user's page; the shell's [ShellController.profile] when null. It
  /// pops with `true` when the person signed out there.
  final WidgetBuilder? profile;

  /// A task to open as a tap on its row does: a link from the watch. Only the
  /// person's own tasks, as any page can make such a link. Read once, then
  /// null again.
  final ValueNotifier<String?>? openTask;

  /// A page to open once the home is there: what a tapped notification is
  /// about. Back to null when it was taken.
  final ValueNotifier<LinkedPage?>? openPage;

  /// The host's own widget above the rows of My tasks, when there are any.
  final Widget? aboveTasks;

  const ChatsScreen({
    super.key,
    required this.drive,
    required this.api,
    this.onSignOut,
    this.profile,
    this.openTask,
    this.openPage,
    this.aboveTasks,
  });

  @override
  State<ChatsScreen> createState() => _ChatsScreenState();
}

class _ChatsScreenState extends State<ChatsScreen> {
  late Future<List<DriveInfo>> _drives = _timed('drives', _loadDrives());
  bool _syncingDrives = BackgroundActivity.instance.value.syncingDrives;
  Timer? _driveRefresh;
  int _readNumber = 0;
  bool _showDriveLoading = true;
  late Future<List<ChatSummary>> _chats = _timed('chats', widget.api.chats());
  late Future<List<RecentResource>> _favorites =
      _timed('favorites', widget.api.favorites());
  late Future<List<ConversationRow>> _conversations =
      _timed('conversations', widget.api.conversations());
  late Future<List<ActivityEntry>> _activity =
      _timed('activity', _loadActivity());
  late Future<List<NotificationItem>> _notifications =
      _timed('notifications', _loadNotifications());
  late Future<List<TaskItem>> _tasks = _timed('tasks', _loadTasks());
  late Future<List<RecentResource>> _shared =
      _timed('shared', widget.api.sharedWithMe());
  late Future<List<RecentResource>> _ontologies =
      _timed('ontologies', widget.api.ontologies(_drive));
  late Future<List<RecentResource>> _apps =
      _timed('apps', widget.api.apps(_drive));

  /// The task timer as last read or set, and the task it is being changed
  /// for right now (its buttons wait).
  TaskTimer? _timer;
  bool _timing = false;

  List<TaskItem> _assigned = const [];

  /// SharedPreferences key: whether My tasks looks through all drives, as last
  /// chosen on its page (per device).
  static const allDrivesKey = 'my_tasks_all_drives';
  bool _allDrives = false;
  late final Future<void> _allDrivesRead = _loadAllDrives();

  Future<void> _loadAllDrives() async {
    try {
      final p = await SharedPreferences.getInstance();
      _allDrives = p.getBool(allDrivesKey) ?? false;
    } catch (_) {}
  }

  /// The choice on a My tasks page the shell opened (New task).
  void _onTaskScope() {
    final all = _shell?.allTaskDrives.value;
    if (all != null) _setAllDrives(all);
  }

  void _setAllDrives(bool all) {
    if (!mounted) return;
    // So the same choice on the next New task page is a change again.
    _shell?.allTaskDrives.value = all;
    if (all == _allDrives) return;
    setState(() {
      _allDrives = all;
      _tasks = _loadTasks();
    });
    SharedPreferences.getInstance()
        .then((p) => p.setBool(allDrivesKey, all))
        .catchError((Object _) => false);
  }

  final _completing = <String>{};

  /// Those of [_completing] whose row still shows its check, for
  /// [_checkShown].
  final _checked = <String>{};
  static const _checkShown = Duration(milliseconds: 420);

  bool _left(String task) =>
      _completing.contains(task) && !_checked.contains(task);
  int _taskRead = 0;

  /// The timed task while it is worth pinning: not once it is done.
  TaskTimer? get _pinned {
    final timer = _timer;
    return timer == null || timer.done || _left(timer.task)
        ? null
        : timer;
  }

  /// The panel's rows: the timed task first, then the others as the host
  /// orders them. Without what is being checked off, even if a refresh
  /// arrives while that is still being saved.
  List<TaskItem> _visibleTasks() {
    final timer = _pinned;
    return [
      if (timer != null)
        _assigned.firstWhere((t) => t.subject == timer.task,
            orElse: () => _bareTask(timer.task, timer.title, drive: timer.drive)),
      for (final task in _assigned)
        if ((_allDrives || driveKey(task.drive) == driveKey(_drive)) &&
            task.subject != timer?.task &&
            !_left(task.subject))
          task,
    ];
  }

  /// The tasks whose subtasks are unfolded.
  final _unfolded = <String>{};

  /// Subtasks ticked or reopened here, shown so until a list read after the
  /// change is in, and which of them are still being saved.
  final _ticks = <String, bool>{};
  final _ticking = <String>{};

  /// A task of which only this is known: a timed one that is not (or no
  /// longer) assigned to me, or a subtask.
  static TaskItem _bareTask(String subject, String title,
          {String drive = ''}) =>
      (
        subject: subject,
        title: title,
        className: '',
        classUrl: '',
        status: '',
        due: '',
        progress: '',
        repeat: false,
        createdAt: 0,
        open: subject,
        drive: drive,
        driveName: '',
        parentName: '',
        emoji: null,
        picture: null,
        subtasks: const [],
        onboarding: null,
      );

  Future<List<TaskItem>> _loadTasks() async {
    final read = ++_taskRead;
    // The list does not wait on a timer that cannot be read.
    final timer =
        widget.api.taskTimer().then<TaskTimer?>((t) => t, onError: (Object e) {
      debugPrint('Task timer not read: $e');
      return _timer;
    });
    final list = await widget.api.myTasks();
    final timed = await timer;
    await _allDrivesRead;
    if (!mounted || read != _taskRead) return _visibleTasks();
    _assigned = list;
    _ticks.removeWhere((s, _) => !_ticking.contains(s));
    if (timed != _timer) setState(() => _timer = timed);
    if (list.any((t) => t.onboarding != null)) unawaited(_syncPractice());
    return _visibleTasks();
  }

  bool _syncingPractice = false;

  /// Checks off the practice tasks the person has done by now (made a table,
  /// say), and reads the list again when that changed it.
  Future<void> _syncPractice() async {
    if (_syncingPractice) return;
    _syncingPractice = true;
    var changed = false;
    try {
      changed = await widget.api.syncOnboarding();
    } catch (e) {
      debugPrint('Practice tasks not updated: $e');
    } finally {
      _syncingPractice = false;
    }
    if (changed && mounted) {
      setState(() {
        _tasks = _loadTasks();
      });
    }
  }

  /// The person's personal drive while they have no practice tasks, to offer
  /// them there; null when they have, or it is not known.
  String? _practiceDrive;
  bool _addingPractice = false;

  /// Adds the practice tasks to an account made on this device, once, and
  /// finds out whether to offer them to any other.
  Future<void> _checkPractice() async {
    try {
      final home = await widget.api.privateDriveSubject();
      if (home == null || !mounted) return;
      final has = await widget.api.hasOnboardingBoard();
      final pending = await PracticeTasks.isPending(home);
      if (has && pending) await PracticeTasks.clearPending(home);
      if (!mounted) return;
      final offer = has ? null : home;
      if (offer != _practiceDrive) setState(() => _practiceDrive = offer);
      if (!has && pending && !_practiceTried) {
        _practiceTried = true;
        await _addPractice(home, unfold: false);
      }
    } catch (e) {
      // No offer while it is not known whether they are there.
      debugPrint('Practice tasks not looked up: $e');
    }
  }

  /// The automatic install runs once per start; after that it is a tap.
  bool _practiceTried = false;

  /// [unfold]: the person asked for them, so My tasks opens to show them. A
  /// new account finds them in its "Start here" document.
  Future<void> _addPractice(String home, {bool unfold = true}) async {
    if (_addingPractice) return;
    setState(() => _addingPractice = true);
    try {
      await PracticeTasks.install(widget.api, home, _shell?.warm);
      if (!mounted) return;
      if (unfold && _layout.collapsed.contains(HomeSection.tasks)) {
        _setLayout(_accordion
            ? _layout.openOnly(HomeSection.tasks)
            : _layout.toggleCollapsed(HomeSection.tasks));
      }
      setState(() {
        _practiceDrive = null;
        _tasks = _loadTasks();
      });
    } catch (e) {
      debugPrint('Practice tasks not added: $e');
      if (mounted) {
        _retry(tOf(context)('Could not add the practice tasks'),
            () => _addPractice(home, unfold: unfold));
      }
    } finally {
      if (mounted) setState(() => _addingPractice = false);
    }
  }

  /// "Add practice tasks" below My tasks, as on the web: on the personal
  /// drive, until they are there. Also while they are being added to a new
  /// account, which opens on its Welcome drive.
  Widget? _practiceRow() {
    final home = _practiceDrive;
    if (home == null) return null;
    if (!_addingPractice && driveKey(home) != driveKey(_drive)) return null;
    final t = tOf(context);
    return ResourceRow(
      key: const Key('add-practice-tasks'),
      icon: Icons.checklist,
      title: _addingPractice ? t('Adding tasks…') : t('Add practice tasks'),
      onTap: _addingPractice ? null : () => _addPractice(home),
    );
  }

  Future<List<NotificationItem>> _loadNotifications() async {
    final list = await widget.api.notifications();
    if (mounted) _notificationList.value = list;
    return list;
  }

  void _readNotifications() {
    if (!mounted) return;
    setState(() {
      _notifications = _loadNotifications();
    });
  }

  /// What [_loadNotifications] read last: the full list shows it while it is
  /// open.
  final _notificationList = ValueNotifier(const <NotificationItem>[]);

  /// Whether the full list is what is looked at, on a phone.
  bool get _notificationsOnTop =>
      _shell?.topKind == ShellPage.listOf(HomeSection.notifications.name);

  void _openNotifications() => _openPage(
      HomeSection.notifications,
      (_) => ValueListenableBuilder(
          valueListenable: _notificationList,
          builder: (context, list, _) => _ListPage(
              title: HomeSection.notifications.label(tOf(context)),
              count: list.length,
              item: (i) => _notificationRow(list[i]),
              empty: tOf(context)('No notifications'))));

  /// How long a home list took, in debug and profile builds (`[perf] home
  /// LIST` in logcat).
  Future<T> _timed<T>(String what, Future<T> future) {
    if (kReleaseMode) return future;
    final watch = Stopwatch()..start();
    return future
        .whenComplete(() => Perf.span('home $what', watch.elapsedMilliseconds));
  }

  /// The emojis of the activity's resources, filled in after the list shows.
  Map<String, String> _icons = const {};

  /// The most recent drive: the one the home opened on, else the first.
  String _drive = '';

  /// Which sections show, in which order, and which are folded.
  HomeLayout _layout = HomeLayout.fresh;

  /// Keeps which sections show on the private drive.
  late final HomePanels _panels = HomePanels(widget.api, onChanged: () {
    if (!mounted) return;
    setState(() => _layout = _panels.apply(_layout));
    _publishSections();
  });

  /// The drive the person picked in the switcher (the store's active drive
  /// once set); [ChatsScreen.drive] until then.
  String? _selected;

  final _tree = GlobalKey<DriveTreeState>();

  /// The drives as last listed, for the header.
  List<DriveInfo> _driveList = const [];

  /// The drives that were taken off the list, for the switcher.
  List<DriveInfo> _removed = const [];

  /// The order panels were opened in (the last is the newest), to keep only
  /// the newest open when the window gets compact.
  final List<HomeSection> _openOrder = [];

  @override
  void initState() {
    super.initState();
    _drive = widget.drive;
    RowPictures.loader = widget.api.fileBytes;
    if (!kReleaseMode) _markLoaded();
    // Once the home is drawn: read the search index so the first keystroke is
    // not the first read.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      widget.api.warmSearch().catchError((Object _) {});
      _checkPractice();
      _openLinkedTask();
      _openLinkedPage();
    });
    _panels.load().then((layout) {
      if (mounted) setState(() => _layout = layout);
      _publishSections();
    });
    _loadMine();
    widget.api.storeChanges?.addListener(_storeChanged);
    BackgroundActivity.instance.addListener(_syncChanged);
    widget.openTask?.addListener(_openLinkedTask);
    widget.openPage?.addListener(_openLinkedPage);
  }

  void _syncChanged() {
    final syncing = BackgroundActivity.instance.value.syncingDrives;
    if (_syncingDrives == syncing) return;
    // The avatar can start polling while the shell itself is being built.
    scheduleMicrotask(() {
      if (!mounted) return;
      final active = BackgroundActivity.instance.value.syncingDrives;
      if (_syncingDrives == active) return;
      if (active) {
        setState(() => _syncingDrives = true);
      } else {
        // Read the final list before showing an empty state. A full reload
        // would start another background sync of conversations.
        _refreshDrives();
        _tree.currentState?.reload();
      }
    });
  }

  void _refreshDrives({bool background = false}) {
    _driveRefresh?.cancel();
    _driveRefresh = null;
    // Routine store ticks should not flash a spinner over cached rows.
    _showDriveLoading = !background || _driveList.isEmpty;
    final read = _loadDrives();
    // A cached failure can arrive before FutureBuilder subscribes next frame.
    read.ignore();
    setState(() {
      _drives = read;
      _syncingDrives = BackgroundActivity.instance.value.syncingDrives;
    });
  }

  /// The store may have new conversations, messages or favorites (another
  /// device's, synced in): read those lists again (only while the home is
  /// what is looked at; under the full list of notifications only those).
  void _storeChanged() {
    if (!mounted) return;
    // Store updates may also arrive after the host finished requesting
    // drives. Coalesce bursts while still showing partial results.
    _driveRefresh ??= Timer(const Duration(milliseconds: 250),
        () => _refreshDrives(background: true));
    if (_covered || ModalRoute.of(context)?.isCurrent == false) {
      if (_notificationsOnTop) _readNotifications();
      return;
    }
    setState(() {
      _conversations = widget.api.conversations();
      _favorites = widget.api.favorites();
      _notifications = _loadNotifications();
      // Assigned, unassigned or timed here or on another device.
      _tasks = _loadTasks();
      _readShared();
    });
  }

  /// Reads the lists that have a web page of their own again (inside a
  /// [setState]).
  void _readShared() {
    _shared = widget.api.sharedWithMe();
    _readDriveLists();
  }

  /// The lists of the current drive only.
  void _readDriveLists() {
    _tasks = _timed('tasks', _loadTasks());
    _ontologies = widget.api.ontologies(_drive);
    _apps = widget.api.apps(_drive);
  }

  /// SharedPreferences key: the activity feed's "Show mine" (per device).
  static const showMineKey = 'activity_show_mine';

  /// The activity feed shows the person's own changes too.
  bool _mine = false;

  /// Tells the full activity page (phone) that the feed, its icons or the
  /// "Show mine" setting changed.
  final _feedChanged = _Notifier();

  Future<void> _loadMine() async {
    try {
      final p = await SharedPreferences.getInstance();
      if (mounted && (p.getBool(showMineKey) ?? false)) _setMine(true);
    } catch (_) {}
  }

  void _setMine(bool mine) {
    if (mine == _mine) return;
    setState(() {
      _mine = mine;
      _activity = _loadActivity();
    });
    _feedChanged.notifyListeners();
    _publishActivity();
    SharedPreferences.getInstance()
        .then((p) => p.setBool(showMineKey, mine))
        .catchError((Object _) => false);
  }

  /// `[perf] home data` once every list of the first load is in, and `home
  /// painted` after the frame that shows them.
  void _markLoaded() {
    Perf.once('home start');
    Future.wait<Object?>([
      for (final f in <Future<Object?>>[
        _drives,
        _chats,
        _favorites,
        _conversations,
        _activity,
        _notifications,
        _tasks,
        _shared,
        _ontologies,
        _apps,
      ])
        f.then((_) => null, onError: (Object _) => null),
    ]).then((_) {
      Perf.once('home data');
      WidgetsBinding.instance
          .addPostFrameCallback((_) => Perf.once('home painted'));
    });
  }

  void _setLayout(HomeLayout layout) {
    _panels.changed(_layout, layout);
    setState(() => _layout = layout);
    _publishSections();
  }

  /// Holding a heading: the dialog that turns sections on and off and
  /// arranges them. It applies live; a phone gets a bottom sheet, the tablet
  /// a centred dialog.
  void _customize() {
    HapticFeedback.lightImpact();
    showHomeSectionsDialog(
      context,
      layout: () => _layout,
      onChanged: _setLayout,
      split: ShellScope.layoutOf(context) == ShellLayout.split,
    );
  }

  /// Keys of the sections: to scroll one into view and open its full list.
  final Map<HomeSection, GlobalKey<_SectionState<dynamic>>> _sectionKeys = {};

  /// How many rows each section has (once read), for the Home button's menu.
  final Map<HomeSection, int> _counts = {};

  void _noteCount(HomeSection id, int n) {
    if (_counts[id] == n) return;
    _counts[id] = n;
    _publishSections();
  }

  /// Hands the Home button every section, in the home's order (hidden ones
  /// at their saved places), with whether it is hidden and how many rows it
  /// has once known.
  void _publishSections() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      final shell = _shell;
      if (!mounted || shell == null) return;
      final list = <HomeSectionEntry>[
        for (final s in _layout.order)
          (
            section: s,
            hidden: _layout.hidden.contains(s),
            count: _counts[s],
          ),
      ];
      if (!listEquals(list, shell.homeSections.value)) {
        shell.homeSections.value = list;
      }
    });
  }

  int _handledRequest = 0;

  /// The Home button's menu picked a section: its full list opens. A section
  /// on the home that has rows is unfolded and scrolled into view first; one
  /// that is empty or hidden from the home just opens its page, and stays as
  /// it is.
  void _onSectionRequest() {
    final req = _shell?.sectionRequest.value;
    if (req == null || req.n == _handledRequest) return;
    _handledRequest = req.n;
    final id = req.section;
    final state = _sectionKeys[id]?.currentState;
    if (_layout.visible.contains(id) && state != null && state.hasRows) {
      if (_layout.collapsed.contains(id)) {
        _setLayout(_layout.toggleCollapsed(id));
      }
      _revealSection(id, thenShowAll: true);
    } else {
      _openSectionPage(id);
    }
  }

  /// The section's full list, read from the home's own lists (they load
  /// whether or not the section shows), opened as "Show all" opens it. My
  /// tasks, Shared with me, Ontologies and Apps are the web app's own page.
  Future<void> _openSectionPage(HomeSection id) async {
    final c = context.appColors;
    final t = tOf(context);
    try {
      switch (id) {
        case HomeSection.drives:
          _openDrives();
        case HomeSection.notifications:
          await _notifications;
          _openNotifications();
        case HomeSection.tasks:
          _openWebPage(id, 'my-tasks');
        case HomeSection.sharedWithMe:
          _openWebPage(id, 'shared-with-me');
        case HomeSection.ontologies:
          _openWebPage(id, 'ontologies');
        case HomeSection.apps:
          _openWebPage(id, 'apps');
        case HomeSection.favorites:
          final list = await _favorites;
          _openAll(id, list.length, (i) => _homeRow(list[i]),
              empty: t('No favorites yet'));
        case HomeSection.messages:
          final list = await _conversations;
          _openAll(id, list.length, (i) => _conversationRow(list[i]),
              empty: t('No messages yet'));
        case HomeSection.chats:
          _openAllChats(id, await _chats, c);
        case HomeSection.activity:
          _openActivityPage(id);
      }
    } catch (e) {
      // A list that cannot be read opens as an empty one.
      debugPrint('Home section $id not opened with its rows: $e');
      if (mounted) _openAll(id, 0, (_) => const SizedBox.shrink());
    }
  }

  /// Scrolls the home so the section [id], just unfolded, can be seen: as
  /// little as needed when heading and rows fit in the room above the bottom
  /// bar (none when they already do), and with the heading at the top when
  /// the section is taller than that. Runs after the frame that lays out the
  /// rows. The hold menu and a tap on a chevron both use it. The rows are
  /// still growing then, so the scroll aims at the section's full height
  /// ([growth] more than it has now) and takes as long as the unfolding
  /// ([duration]), so both end together.
  void _revealSection(HomeSection id, {bool thenShowAll = false}) {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      final state = _sectionKeys[id]?.currentState;
      final ctx = _sectionKeys[id]?.currentContext;
      if (ctx != null) {
        _scrollToSection(ctx,
            growth: state?.growth ?? 0,
            duration: state?.expandDuration ?? _sectionExpand);
      }
      if (thenShowAll) state?.showAll();
    });
    WidgetsBinding.instance.scheduleFrame();
  }

  void _scrollToSection(BuildContext ctx,
      {double growth = 0, Duration duration = _sectionExpand}) {
    final ro = ctx.findRenderObject();
    final scrollable = Scrollable.maybeOf(ctx);
    if (ro is! RenderBox || !ro.attached || scrollable == null) return;
    final position = scrollable.position;
    final viewport = RenderAbstractViewport.maybeOf(ro);
    if (viewport == null) return;
    // The list is padded by the bottom bar, but its viewport runs under it.
    final inset = MediaQuery.paddingOf(ctx).bottom;
    final top = viewport.getOffsetToReveal(ro, 0.0).offset;
    final bottom = viewport.getOffsetToReveal(ro, 1.0).offset + inset + growth;
    // `bottom` shows the section's end, `top` its heading at the very top;
    // a section taller than the room gets `top`.
    final lo = bottom < top ? bottom : top;
    final target = position.pixels
        .clamp(lo, top)
        .clamp(position.minScrollExtent, position.maxScrollExtent + growth)
        .toDouble();
    if ((target - position.pixels).abs() < 0.5) return;
    position.animateTo(target, duration: duration, curve: _sectionExpandCurve);
  }

  ShellController? _shell;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final shell = ShellScope.maybeOf(context);
    if (!identical(shell, _shell)) {
      _shell?.removeListener(_onShellChanged);
      _shell?.sectionRequest.removeListener(_onSectionRequest);
      _shell?.drive.removeListener(_onShellDrive);
      _shell?.allTaskDrives.removeListener(_onTaskScope);
      shell?.addListener(_onShellChanged);
      shell?.sectionRequest.addListener(_onSectionRequest);
      shell?.drive.addListener(_onShellDrive);
      shell?.allTaskDrives.addListener(_onTaskScope);
      _handledRequest = shell?.sectionRequest.value?.n ?? 0;
    }
    _shell = shell;
    _publishActivity();
    _publishSections();
    // The profile button of the shell signs out through the home.
    if (_profile != null) _shell?.onUser = _settings;
  }

  /// A page of the bar (search, a new document, a resource opened from
  /// search) covered the home.
  bool _covered = false;

  /// The page the detail pane showed last (split layout).
  Route<dynamic>? _lastTop;

  /// Back on the home after the bar's pages: they can have opened, made or
  /// changed resources, so the lists are read again (the home's own pages
  /// reload in [_push]). Next to the detail pane the home is always in view:
  /// it is read again whenever another page is shown there.
  void _onShellChanged() {
    final shell = _shell;
    if (shell == null) return;
    if (shell.split) {
      if (!identical(shell.top, _lastTop)) {
        _lastTop = shell.top;
        _reload();
      }
      return;
    }
    final moved = !identical(shell.top, _lastTop);
    _lastTop = shell.top;
    if (!shell.atHome) {
      // Back on the full list: it was not read under the page on top of it.
      if (_covered && moved && _notificationsOnTop) _readNotifications();
      _covered = true;
    } else if (_covered) {
      _covered = false;
      _reload();
    }
  }

  /// Another page made a drive the current one (a resource of it was
  /// opened): the home follows.
  void _onShellDrive() {
    final subject = _shell?.drive.value;
    if (subject == null || subject.isEmpty) return;
    if (driveKey(subject) == driveKey(_drive)) return;
    _selectDrive(_driveList.firstWhere(
        (d) => driveKey(d.subject) == driveKey(subject),
        orElse: () =>
            (subject: subject, name: '', emoji: null, picture: null)));
  }

  @override
  void dispose() {
    _panels.dispose();
    widget.api.storeChanges?.removeListener(_storeChanged);
    BackgroundActivity.instance.removeListener(_syncChanged);
    widget.openTask?.removeListener(_openLinkedTask);
    widget.openPage?.removeListener(_openLinkedPage);
    _driveRefresh?.cancel();
    _driveSearch.dispose();
    _shell?.drive.removeListener(_onShellDrive);
    _shell?.allTaskDrives.removeListener(_onTaskScope);
    _shell?.removeListener(_onShellChanged);
    _shell?.sectionRequest.removeListener(_onSectionRequest);
    _shell?.homeSections.value = const [];
    _shell?.activity.value = null;
    if (_shell?.onUser == _settings) _shell?.onUser = null;
    _feedChanged.dispose();
    _notificationList.dispose();
    _ownSwitcher.dispose();
    super.dispose();
  }

  /// The agent's drives; when there are none (not synced yet) just the one
  /// the app opened on.
  Future<List<DriveInfo>> _loadDrives() async {
    final read = ++_readNumber;
    var drives = await widget.api.drives().timeout(const Duration(seconds: 30));
    if (drives.isEmpty) {
      drives = [(subject: widget.drive, name: '', emoji: null, picture: null)];
    }
    final sorted = await sortDrivesByRecent(widget.api, drives)
        .timeout(const Duration(seconds: 5), onTimeout: () => drives);
    final removed =
        await widget.api.removedDrives().catchError((Object _) => _removed);
    if (!mounted || read != _readNumber) return sorted;
    _removed = removed;
    final want = _selected ?? widget.drive;
    final before = _drive;
    _drive = drives.any((d) => driveKey(d.subject) == driveKey(want))
        ? want
        : drives.first.subject;
    if (driveKey(before) != driveKey(_drive)) setState(_readDriveLists);
    _shell?.drive.value = _drive;
    for (final d in drives) {
      if (d.name.isNotEmpty) knownDriveNames[driveKey(d.subject)] = d.name;
    }
    _driveList = sorted;
    _noteCount(HomeSection.drives, sorted.length);
    return sorted;
  }

  /// The activity feed: what other members changed in the person's drives
  /// (the host leaves out the person's own changes; those are in Search). Its
  /// rows do not carry the resources' own icons, so those are looked up after
  /// the list is out (never blocking it).
  Future<List<ActivityEntry>> _loadActivity() async {
    final all = _mine
        ? await widget.api.activityWithMine(_maxActivity)
        : await widget.api.activity(_maxActivity);
    final drives = await _drives.then(
        (ds) => {for (final d in ds) driveKey(d.subject)},
        onError: (Object _) => <String>{});
    final list = drives.isEmpty
        ? all
        : [
            for (final a in all)
              if (drives.contains(driveKey(a.drive))) a
          ];
    widget.api.resourceIcons([for (final a in list) a.subject]).then((icons) {
      if (mounted && !_sameIcons(icons)) {
        setState(() => _icons = icons);
        _feedChanged.notifyListeners();
        _publishActivity();
      }
    }).catchError((Object _) {});
    return list;
  }

  /// Hands the activity feed to the shell, for the detail pane while nothing
  /// is open next to the home (the split layout shows it there, big, also
  /// when the section is off). The rows are the home's own.
  void _publishActivity() {
    final shell = _shell;
    if (shell == null) return;
    final future = _activity;
    future
        .then((list) => list, onError: (Object _) => <ActivityEntry>[])
        .then((list) {
      if (!mounted || !identical(future, _activity)) return;
      shell.activity.value =
          (entries: list, row: _activityRow, mine: _mine, onMine: _setMine);
    });
  }

  bool _sameIcons(Map<String, String> icons) =>
      icons.length == _icons.length &&
      icons.entries.every((e) => _icons[e.key] == e.value);

  bool _reloadQueued = false;

  /// Fetch every section again. Calls in the same frame are one reload; the
  /// sections keep showing what they have until the new data arrives.
  void _reload() {
    if (_reloadQueued) return;
    _reloadQueued = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _reloadQueued = false;
      if (!mounted) return;
      _refreshDrives();
      setState(() {
        _chats = widget.api.chats();
        _favorites = widget.api.favorites();
        _conversations = widget.api.conversations();
        _activity = _loadActivity();
        _notifications = _loadNotifications();
        _tasks = _loadTasks();
        _readShared();
      });
      _feedChanged.notifyListeners();
      _publishActivity();
      _tree.currentState?.reload();
      _checkPractice();
    });
    // A frame must run for the callback to fire.
    WidgetsBinding.instance.scheduleFrame();
  }

  /// Whether `screen` can have changed what the home lists: a section's list
  /// and a settings page only show things (what is opened from a list
  /// reloads by itself when it is closed).
  static bool _changesData(Widget screen) => !(screen is _ListPage ||
      screen is _ActivityPage ||
      (screen is ResourceView && screen.path != null));

  /// Opens [screen]: pushed over the home on a phone, in the detail pane
  /// next to it on a tablet. [subject] is what it shows, to mark its row.
  Future<void> _push(Widget screen,
      {String? subject, VoidCallback? onLeave}) async {
    await openFromList<void>(context, (_) => screen,
        subject: subject, onLeave: onLeave);
    if (mounted && _changesData(screen)) _reload();
  }

  /// Opens [subject] of [drive] and notes the visit once it is left: the
  /// lists (the drives' order) do not move under the finger that
  /// opened it, only when the person goes on. [row] is what marks the row
  /// when that is not [subject].
  Future<void> _visit(Widget screen,
      {required String drive, required String subject, String? row}) async {
    await openFromList<void>(context, (_) => screen, subject: row ?? subject,
        onLeave: () {
      widget.api.noteOpened(drive, subject);
      noteDriveVisited(drive);
    });
    if (mounted && _changesData(screen)) _reload();
  }

  /// Join on the live meeting strip: follow the leader and open the meeting.
  void _joinLive(LiveMeeting live) {
    final shell = _shell;
    if (shell == null) return;
    shell.follow.follow(live.leader.agent,
        session: live.leader.sessionId, meeting: live.meeting);
    _visit(
        openResourceView(api: widget.api, drive: _drive, subject: live.meeting),
        drive: _drive,
        subject: live.meeting);
  }

  WidgetBuilder? get _profile => widget.profile ?? _shell?.profile;

  /// A section's full list: in the detail pane next to the home (where the
  /// resources open), a page of its own on a phone. Opened once. The rows are
  /// built when they scroll into view, from [item].
  void _openAll(HomeSection id, int count, Widget Function(int) item,
          {String? empty}) =>
      _openPage(
          id,
          (_) => _ListPage(
              title: id.label(tOf(context)),
              count: count,
              item: item,
              empty: empty));

  /// A section's full list as the web app shows it, in place of a native one:
  /// the same page as on desktop, with everything it can do. What was changed
  /// there is read again when it closes.
  Future<void> _openWebPage(HomeSection id, String page,
      [Map<String, String> query = const {}]) async {
    await _openPage(
        id,
        (_) => ResourceView(
            api: widget.api,
            drive: _drive,
            path: panelPagePath(page, _drive, query),
            call: _pageCall));
    if (mounted) _reload();
  }

  Future<String> _pageCall(String method, String args) =>
      panelPageCall(widget.api, method, args,
          drive: _drive,
          drives: () => _drives.catchError((_) => _driveList),
          onTaskScope: _setAllDrives);

  Widget? _driveStatus(AsyncSnapshot<List<DriveInfo>> snapshot) {
    if (_syncingDrives) return DriveProgress(tOf(context)('Syncing drives…'));
    if (snapshot.connectionState != ConnectionState.done) {
      return _showDriveLoading ? DriveProgress(tOf(context)('Loading drives…')) : null;
    }
    if (!snapshot.hasError) return null;
    return Wrap(
      crossAxisAlignment: WrapCrossAlignment.center,
      alignment: WrapAlignment.center,
      children: [
        Text(tOf(context)('Couldn’t load drives')),
        TextButton(
            onPressed: _refreshDrives, child: Text(tOf(context)('Retry'))),
      ],
    );
  }

  /// The activity's full page.
  void _openActivityPage(HomeSection id) => _openPage(
      id,
      (_) => _ActivityPage(
            title: id.label(tOf(context)),
            changed: _feedChanged,
            mine: () => _mine,
            onMine: _setMine,
            api: widget.api,
            row: _activityRow,
          ));

  /// The AI chats' full list: pages of chats from the host, the next one
  /// read when the list is scrolled near its end, so every chat is reachable.
  /// [first] is what the home already has.
  void _openAllChats(HomeSection id, List<ChatSummary> first, AppColors c) =>
      _openPage(
          id,
          (_) => _ChatsPage(
                title: id.label(tOf(context)),
                api: widget.api,
                first: first,
                colors: c,
                row: _chatRow,
                onNew: () => _openChat(null),
                // Also the store's own ticks: a chat saved after the
                // home's reload still comes in.
                changed:
                    Listenable.merge([_feedChanged, widget.api.storeChanges]),
              ));

  Future<void> _openPage(HomeSection id, WidgetBuilder page) {
    final shell = _shell;
    if (shell != null && shell.navigatorKey.currentState != null) {
      return shell.openPage<void>(ShellPage.listOf(id.name), page);
    }
    return Navigator.of(context).push(SlideBackRoute<void>(builder: page));
  }

  Future<void> _settings() async {
    final profile = _profile;
    if (profile == null) return;
    // In the shell's navigator, so the bottom bar stays under it.
    // Through the shell when there is one: it is the bar's Profile page,
    // opened once.
    final shell = _shell;
    final signedOut = await (shell != null
            ? shell.openPage<bool>(ShellPage.profile, profile)
            : Navigator.of(context).push<bool>(
                SlideBackRoute<bool>(builder: profile),
              )) ??
        false;
    if (signedOut) {
      widget.onSignOut?.call();
    } else {
      _reload();
    }
  }

  void _openChat(ChatSummary? chat) => _push(
      ChatScreen(
        api: widget.api,
        subject: chat?.subject,
        title: chat?.name ?? '',
      ),
      subject: chat?.subject);

  void _openResource(String drive, RecentResource r) {
    _visit(
        openResourceView(
            api: widget.api,
            drive: drive,
            subject: r.subject,
            title: r.title,
            classUrl: r.classUrl),
        drive: drive,
        subject: r.subject);
  }

  /// The drive's own page, without making it the current drive.
  void _openDrivePage(DriveInfo d) => _push(
      openResourceView(
          api: widget.api, drive: d.subject, subject: d.subject, title: d.name),
      subject: d.subject,
      onLeave: () => noteDriveVisited(d.subject));

  Widget _driveRow(DriveInfo d) => ResourceRow(
        subject: d.subject,
        icon: driveIcon,
        emoji: d.emoji,
        image: ImageSource.of(d.picture),
        title: d.name.isEmpty ? tOf(context)('Untitled drive') : d.name,
        onTap: () => _openDrivePage(d),
      );

  Widget _chatRow(ChatSummary chat) => ResourceRow(
        subject: chat.subject,
        icon: iconForClass('ai-chat'),
        emoji: chat.emoji,
        shape: RowShape.circle,
        title: chat.name.isEmpty ? tOf(context)('Untitled chat') : chat.name,
        onTap: () => _openChat(chat),
      );

  /// What an empty chats list offers instead of saying so.
  Widget _newChatRow() => ResourceRow(
        key: const Key('chats-empty-new'),
        icon: Icons.add,
        shape: RowShape.circle,
        title: tOf(context)('New AI chat'),
        onTap: () => _openChat(null),
      );

  /// Favorites and conversations are not tied to one drive: they open in the
  /// current one.
  Widget _homeRow(RecentResource r) => _resourceRow(
      tOf(context), r, _openResource, _drive);

  /// A notification: its title and excerpt, when it happened and an unread
  /// dot. A tap opens what it is about and marks it read.
  Widget _notificationRow(NotificationItem n) {
    final c = context.appColors;
    final body = n.body.replaceAll(RegExp(r'\s+'), ' ').trim();
    return ResourceRow(
      key: ValueKey('notification-${n.subject}'),
      subject: n.about.isEmpty ? null : n.about,
      icon: homeSectionIcon(HomeSection.notifications),
      image: ImageSource.of(n.actor),
      shape: n.actor == null ? RowShape.square : RowShape.circle,
      showInitial: n.actor != null,
      label: (n.actor?.name ?? '').isEmpty ? n.title : n.actor!.name,
      title: n.title.isEmpty ? tOf(context)('Notification') : n.title,
      detail: body.length > 80 ? '${body.substring(0, 79)}…' : body,
      trailing: Row(mainAxisSize: MainAxisSize.min, children: [
        if (n.occurredAt > 0)
          Text(timeAgo(n.occurredAt, t: tOf(context)),
              style: TextStyle(color: c.textSecondary, fontSize: 12)),
        if (!n.read) ...[
          const SizedBox(width: 8),
          Container(
            key: const Key('notification-unread'),
            width: 10,
            height: 10,
            decoration: BoxDecoration(color: c.main, shape: BoxShape.circle),
          ),
        ],
      ]),
      onTap: () => _openNotification(n),
    );
  }

  void _openNotification(NotificationItem n) {
    // Opening one about a share also lists what was shared, whether or not it
    // was marked read before.
    if (!n.read || n.kind == 'access-granted') {
      widget.api
          .openNotification(n.subject)
          .then((_) => _readNotifications(), onError: (Object _) {});
    }
    if (n.about.isEmpty) return;
    _visit(
        openResourceView(
            api: widget.api,
            drive: _drive,
            subject: n.about,
            comment: n.comment),
        drive: _drive,
        subject: n.about);
  }

  /// Checking the box completes a task. Tapping the title opens its resource
  /// (a message opens what it belongs to) with the task's bar above it. The
  /// count of its subtasks unfolds them below it.
  Widget _taskRow(TaskItem task) => Builder(
      key: ValueKey('task-with-subtasks-${task.subject}'),
      builder: (context) {
        final t = tOf(context);
        final title = task.title.isEmpty ? t('Untitled') : task.title;
        final timer = _timer?.task == task.subject ? _timer : null;
        final subtasks = [
          for (final s in task.subtasks)
            (
              subject: s.subject,
              title: s.title,
              done: _ticks[s.subject] ?? s.done
            )
        ];
        final open = subtasks.isNotEmpty && _unfolded.contains(task.subject);
        void toggle() => setState(() => open
            ? _unfolded.remove(task.subject)
            : _unfolded.add(task.subject));
        final elsewhere = driveKey(task.drive) != driveKey(_drive);
        final drive = elsewhere ? task.driveName : '';
        final details =
            taskDetails(context, task, subtasks: subtasks, drive: drive);
        final timerButton = TaskTimerButton(
          key: ValueKey('task-timer-${task.subject}'),
          timer: timer,
          title: title,
          onPressed: _timing ? null : () => _toggleTimer(task),
        );
        // A desktop sidebar has no detail line: a chevron unfolds there.
        final compact = SidebarMetrics.of(context).compact;
        Widget rowWith(Widget? count) => ResourceRow(
              key: ValueKey('task-${task.subject}'),
              // The task, not what it opens: two comments on one document are
              // two rows.
              subject: task.subject,
              leadingAction: Tooltip(
                message: t('Mark done'),
                child: CheckboxTheme(
                  data: atomicCheckboxTheme(Theme.of(context), task: true),
                  child: Checkbox(
                    key: ValueKey('task-done-${task.subject}'),
                    semanticLabel: '${t('Mark done')} $title',
                    value: _completing.contains(task.subject),
                    onChanged: (_) => _markTaskDone(task),
                  ),
                ),
              ),
              title: title,
              detail: details.isEmpty ? null : details.join(' · '),
              detailWidget: details.isEmpty
                  ? null
                  : taskDetailLine(details,
                      drive: drive,
                      project: task.parentName,
                      count: count,
                      restShare: elsewhere ? 0.75 : 1),
              // The one-line rows of a desktop sidebar have the timer alone, as
              // the web's sidebar.
              trailing: compact
                  ? Row(mainAxisSize: MainAxisSize.min, children: [
                      if (subtasks.isNotEmpty)
                        _subtaskChevron(context, task, title, open, toggle),
                      timerButton,
                    ])
                  : Row(mainAxisSize: MainAxisSize.min, children: [
                      IconButton(
                        key: ValueKey('task-reassign-${task.subject}'),
                        tooltip: t('Reassign'),
                        padding: const EdgeInsetsDirectional.only(end: 6),
                        alignment: AlignmentDirectional.centerEnd,
                        constraints: const BoxConstraints.tightFor(
                            width: 40, height: kMinInteractiveDimension),
                        style: IconButton.styleFrom(
                            tapTargetSize: MaterialTapTargetSize.shrinkWrap),
                        icon: ReassignIcon(
                            color: context.appColors.textSecondary,
                            label: '${t('Reassign')} $title'),
                        onPressed: _completing.contains(task.subject)
                            ? null
                            : () => _reassign(task),
                      ),
                      timerButton,
                    ]),
              onTap: () => _openTaskRow(task),
            );
        final row = subtasks.isEmpty || compact
            ? rowWith(null)
            : SubtaskUnfold(
                subject: task.subject,
                title: title,
                subtasks: subtasks,
                open: open,
                onToggle: toggle,
                row: rowWith);
        // Not a practice task, nor a timed one that is not mine.
        final fixed = task.onboarding != null ||
            !_assigned.any((t) => t.subject == task.subject);
        // Only the task itself: a swipe on a subtask below it does nothing.
        final swiped = fixed
            ? row
            : PostponeSwipe(
                subject: task.subject,
                label: _postponeLabel(task),
                onPostpone: () => _postpone(task),
                child: row,
              );
        if (subtasks.isEmpty) return swiped;
        return Column(children: [
          swiped,
          if (open) ...[
            for (final s in subtasks) _subtaskRow(context, task, s),
            AddSubtaskField(
                count: subtasks.length,
                onAdd: (name) => _addSubtask(task, name)),
          ],
        ]);
      });

  /// The chevron of the drive tree. [context] is the row's: this screen's own
  /// is above the sidebar's metrics.
  Widget _subtaskChevron(BuildContext context, TaskItem task, String title,
      bool open, VoidCallback toggle) {
    final m = SidebarMetrics.of(context);
    final label = tOf(context)('Subtasks');
    return Semantics(
      button: true,
      expanded: open,
      label: '$label $title',
      onTap: toggle,
      excludeSemantics: true,
      child: IconButton(
        key: ValueKey('task-subtasks-${task.subject}'),
        mouseCursor: WidgetStateMouseCursor.clickable,
        tooltip: label,
        padding: EdgeInsets.zero,
        constraints: BoxConstraints.tightFor(
            width: m.chevronSlot, height: m.chevronSlot),
        style: IconButton.styleFrom(
            tapTargetSize: MaterialTapTargetSize.shrinkWrap),
        icon: AnimatedRotation(
          turns: open ? 0 : -0.25,
          duration: const Duration(milliseconds: 120),
          child: Icon(Icons.expand_more,
              size: m.chevronSize, color: context.appColors.textSecondary),
        ),
        onPressed: toggle,
      ),
    );
  }

  Widget _subtaskRow(BuildContext context, TaskItem task, Subtask s) {
    final t = tOf(context);
    final m = SidebarMetrics.of(context);
    final title = s.title.isEmpty ? t('Untitled') : s.title;
    final action = s.done ? t('Reopen') : t('Mark done');
    return Padding(
      key: ValueKey('subtask-${s.subject}'),
      // Compact rows indent themselves.
      padding: EdgeInsetsDirectional.only(start: m.compact ? 0 : m.indent),
      child: ResourceRow(
        subject: s.subject,
        depth: 1,
        leadingAction: Tooltip(
          message: action,
          child: CheckboxTheme(
            data: atomicCheckboxTheme(Theme.of(context), task: true),
            child: Checkbox(
              key: ValueKey('subtask-done-${s.subject}'),
              semanticLabel: '$action $title',
              value: s.done,
              onChanged: (_) => _tickSubtask(s, !s.done),
            ),
          ),
        ),
        title: title,
        done: s.done,
        onTap: () =>
            _openTask(_bareTask(s.subject, s.title, drive: task.drive)),
      ),
    );
  }

  Future<void> _openLinkedTask() async {
    final subject = widget.openTask?.value;
    if (subject == null) return;
    widget.openTask!.value = null;
    await _openMyTask(subject);
  }

  /// Opens [subject] as its row in My tasks does; false when it is not (any
  /// more) an open task of this person.
  Future<bool> _openMyTask(String subject) async {
    try {
      final tasks = await widget.api.myTasks();
      final task = tasks.where((t) => t.subject == subject).firstOrNull;
      if (task == null || !mounted) return false;
      await _openTaskRow(task);
      return true;
    } catch (e) {
      debugPrint('Linked task not opened: $e');
      return false;
    }
  }

  Future<void> _openLinkedPage() async {
    final page = widget.openPage?.value;
    if (page == null) return;
    widget.openPage!.value = null;
    if (page.list case final list?) {
      // What it was tapped for may be newer than what the home has read.
      setState(() {
        _notifications = _loadNotifications();
        _conversations = widget.api.conversations();
      });
      return _openSectionPage(list);
    }
    if (page.inbox case final notification?) {
      widget.api
          .openNotification(notification)
          .then((_) => _readNotifications(), onError: (Object _) {});
    }
    final task = page.task;
    if (task != null && await _openMyTask(task)) return;
    if (!mounted) return;
    final drive = page.drive.isEmpty ? _drive : page.drive;
    _visit(
        openResourceView(
            api: widget.api,
            drive: drive,
            subject: page.subject,
            title: page.title,
            classUrl: page.classUrl,
            task: task,
            comment: page.comment),
        drive: drive,
        subject: page.subject);
  }

  String _postponeLabel(TaskItem task) {
    final t = tOf(context);
    if (task.repeat) return t('Skip this time');
    final tomorrow = DateUtils.addDaysToDate(DateTime.now(), 1);
    return DateUtils.isSameDay(dayLater(task.due), tomorrow)
        ? t('Tomorrow')
        : t('1 day later');
  }

  /// Puts a task off by a day, or skips this time of a repeating one, with a
  /// few seconds to undo it.
  Future<void> _postpone(TaskItem task) async {
    final to = dayLater(task.due);
    final date = to.toIso8601String().substring(0, 10);
    final id = '${DateTime.now().microsecondsSinceEpoch}'
        '-${math.Random().nextInt(1 << 32)}';
    HapticFeedback.lightImpact();
    final t = tOf(context);
    try {
      final changed = task.repeat
          ? await widget.api.skipTask(task.subject, id)
          : await widget.api.snoozeTask(task.subject, from: task.due, to: date);
      if (!mounted) return;
      setState(() {
        _tasks = _loadTasks();
      });
      if (!changed) return;
      final what = task.repeat
          ? t('Skipped')
          : t('Moved to {date}', {
              'date': MaterialLocalizations.of(context).formatShortMonthDay(to)
            });
      ToastScope.maybeOf(context)?.show(
        'task-postponed-$id',
        '$what · ${task.title.isEmpty ? t('Untitled') : task.title}',
        icon: Icons.schedule,
        actionLabel: t('Undo'),
        onAction: () => _undoPostpone(task, date, id),
      );
    } catch (e) {
      debugPrint('Task not put off: $e');
      if (mounted) {
        _retry(
            '${_postponeLabel(task)} · ${task.title}', () => _postpone(task));
      }
    }
  }

  Future<void> _undoPostpone(TaskItem task, String date, String id) async {
    try {
      await (task.repeat
          ? widget.api.undoSkipTask(task.subject, id)
          : widget.api.snoozeTask(task.subject, from: date, to: task.due));
      if (!mounted) return;
      setState(() {
        _tasks = _loadTasks();
      });
    } catch (e) {
      debugPrint('Task not put back: $e');
      if (mounted) {
        _retry('${tOf(context)('Undo')} · ${task.title}',
            () => _undoPostpone(task, date, id));
      }
    }
  }

  /// The web app's Reassign dialog over the home. A task given to someone else
  /// leaves the list.
  Future<void> _reassign(TaskItem task) async {
    await showResourceMenu(
      _shell?.navigatorKey.currentContext ?? context,
      api: widget.api,
      drive: task.drive.isEmpty ? _drive : task.drive,
      subject: task.subject,
      reassign: true,
    );
    if (mounted) _reload();
  }

  /// A practice task leads to the part of the app it teaches, any other task
  /// to what it is about.
  Future<void> _openTaskRow(TaskItem task) async {
    final step = task.onboarding;
    final left = step == null
        ? null
        : openPracticeStep(widget.api, _shell,
            step: step,
            task: task.subject,
            drive: task.drive.isEmpty ? _drive : task.drive,
            push: (page) async => _push(page));
    if (left == null) return _openTask(task);
    await left;
    // What was done there may finish the task.
    if (mounted) _reload();
  }

  /// [webPage]: also when its class has a native view, for the task bar.
  void _openTask(TaskItem task, {bool webPage = false}) {
    final drive = task.drive.isEmpty ? _drive : task.drive;
    final open = task.open.isEmpty ? task.subject : task.open;
    final own = open == task.subject;
    _visit(
        openResourceView(
            api: widget.api,
            drive: drive,
            subject: open,
            title: own ? task.title : '',
            classUrl: own && !webPage ? task.classUrl : '',
            task: task.subject),
        drive: drive,
        subject: open,
        row: task.subject);
  }

  /// Play, pause or resume. The buttons wait for the answer: starting one
  /// task ends the other's interval.
  Future<void> _toggleTimer(TaskItem task) async {
    if (_timing || _completing.contains(task.subject)) return;
    final timer = _timer;
    final pause = timer != null && timer.task == task.subject && !timer.paused;
    HapticFeedback.lightImpact();
    setState(() => _timing = true);
    try {
      if (pause) {
        await widget.api.pauseTaskTimer();
        _setTimer((
          task: timer.task,
          title: timer.title,
          drive: timer.drive,
          startedAt: timer.startedAt,
          endedAt: DateTime.now().millisecondsSinceEpoch,
          paused: true,
          done: timer.done,
        ));
      } else {
        final started = await widget.api.startTaskTimer(task.subject);
        if (started != null) {
          _setTimer(started);
        } else if (mounted) {
          // No time log yet: Play on the task's own page makes it.
          _openTask(task, webPage: true);
        }
      }
    } catch (e) {
      debugPrint('Task timer not changed: $e');
      if (mounted) {
        final t = tOf(context);
        _retry(
            '${pause ? t('Pause task timer') : t('Start task timer')}'
            ' · ${task.title}',
            () => _toggleTimer(task));
      }
    } finally {
      if (mounted) setState(() => _timing = false);
    }
  }

  void _setTimer(TaskTimer timer) {
    if (!mounted) return;
    // A read that started before this must not put the old timer back.
    _taskRead++;
    setState(() {
      _timer = timer;
      _tasks = Future.value(_visibleTasks());
    });
  }

  void _retry(String what, VoidCallback again) =>
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(
        content: Text(what),
        action: SnackBarAction(
          label: tOf(context)('Try again'),
          onPressed: () {
            if (mounted) again();
          },
        ),
      ));

  Future<void> _markTaskDone(TaskItem task) async {
    if (!_completing.add(task.subject)) return;
    HapticFeedback.lightImpact();
    setState(() => _checked.add(task.subject));
    // Saving starts at once; the row leaves when its check has been seen.
    final shown = Future.delayed(_checkShown, () {
      if (!mounted || !_checked.remove(task.subject)) return;
      setState(() {
        _tasks = Future.value(_visibleTasks());
      });
    });
    try {
      await widget.api.setTaskDone(task.subject, true);
      await _endTimerOf(task.subject);
      await shown;
      if (!mounted) return;
      if (_timer?.task == task.subject) _timer = null;
      _completing.remove(task.subject);
      _assigned = _assigned.where((t) => t.subject != task.subject).toList();
      setState(() {
        _tasks = _loadTasks();
      });
    } catch (_) {
      if (!mounted) return;
      _checked.remove(task.subject);
      _completing.remove(task.subject);
      setState(() {
        _tasks = Future.value(_visibleTasks());
      });
      _retry('${tOf(context)('Mark done')} · ${task.title}',
          () => _markTaskDone(task));
    }
  }

  Future<void> _endTimerOf(String task) async {
    final timer = _timer;
    if (timer == null || timer.task != task || timer.paused) return;
    await widget.api.pauseTaskTimer().catchError(
        (Object e) => debugPrint('Timer of a done task not ended: $e'));
  }

  Future<void> _tickSubtask(Subtask subtask, bool done) async {
    final subject = subtask.subject;
    if (!_ticking.add(subject)) return;
    HapticFeedback.lightImpact();
    setState(() => _ticks[subject] = done);
    try {
      await widget.api.setTaskDone(subject, done);
      if (done) await _endTimerOf(subject);
      _ticking.remove(subject);
      if (!mounted) return;
      setState(() {
        _tasks = _loadTasks();
      });
    } catch (e) {
      debugPrint('Subtask not changed: $e');
      _ticking.remove(subject);
      if (!mounted) return;
      setState(() => _ticks.remove(subject));
      final t = tOf(context);
      _retry('${done ? t('Mark done') : t('Reopen')} · ${subtask.title}',
          () => _tickSubtask(subtask, done));
    }
  }

  Future<void> _addSubtask(TaskItem task, String title) async {
    try {
      await widget.api.addSubtask(task.subject, title);
      if (!mounted) return;
      setState(() {
        _tasks = _loadTasks();
      });
    } catch (e) {
      debugPrint('Subtask not added: $e');
      if (!mounted) return;
      _retry('${tOf(context)('Add subtask')} · $title',
          () => _addSubtask(task, title));
    }
  }

  /// A conversation: who is in it, the newest message and when it was sent.
  Widget _conversationRow(ConversationRow c) {
    final r = c.resource;
    final preview = c.lastMessage.replaceAll(RegExp(r'\s+'), ' ').trim();
    final lead = leadingOf(r.picture, r.emoji, 'conversation');
    return ResourceRow(
      subject: r.subject,
      icon: lead.icon,
      image: lead.image,
      shape: lead.shape,
      showInitial: lead.initial,
      label: r.picture?.name,
      title: r.title.isEmpty ? tOf(context)('Untitled') : r.title,
      detail: preview.length > 80 ? '${preview.substring(0, 79)}…' : preview,
      trailing: r.openedAt > 0
          ? Text(timeAgo(r.openedAt, t: tOf(context)),
              style: TextStyle(
                  color: context.appColors.textSecondary, fontSize: 12))
          : null,
      onTap: () => _openResource(_drive, r),
    );
  }

  /// An activity row as the web's Drive Activity: the resource's icon and
  /// title, under it who did it with their avatar ("Polle created"), and at
  /// the right when, after the drive under a feed across drives ("Ontola ·
  /// 16h ago"). A deleted resource is gone, so its row is not tappable.
  Widget _activityRow(ActivityEntry a) => Builder(builder: (context) {
        final showDrive = ActivityDriveFilter.of(context) == null;
        final wide = MediaQuery.sizeOf(context).width >= 600;
        final c = context.appColors;
        final t = tOf(context);
        final who = a.actor ?? t('Unknown member');
        final did = switch (a.kind) {
          'created' => t('{name} created', {'name': who}),
          'deleted' => t('{name} deleted', {'name': who}),
          _ => who,
        };
        final when = shortTimeAgo(a.at.toInt(), t: t);
        final lead = leadingOf(a.picture, _icons[a.subject], a.className);
        final style = TextStyle(color: c.textSecondary, fontSize: 12);
        final driveName = a.driveName ?? '';
        // The drive's own picture or emoji only: the generic drive icon on
        // every row was noise.
        final drivePicture = ImageSource.of(a.drivePicture);
        final driveCaption = showDrive && driveName.isNotEmpty
            ? Row(
                key: const Key('activity-drive'),
                mainAxisSize: MainAxisSize.min,
                children: [
                    if (drivePicture != null) ...[
                      SizedBox(
                          width: 14,
                          height: 14,
                          child: RowLeading(
                              size: 14,
                              iconSize: 12,
                              fallbackIcon: driveIcon,
                              fallbackLabel: driveName,
                              image: drivePicture)),
                      const SizedBox(width: 6),
                    ],
                    Flexible(
                        child: Text(driveName,
                            style: style,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis)),
                  ])
            : null;
        return ResourceRow(
          subject: a.subject,
          icon: lead.icon,
          image: lead.image,
          shape: lead.shape,
          showInitial: lead.initial,
          title: a.name.isEmpty ? t('Untitled') : a.name,
          detailWidget: Row(children: [
            RowLeading(
              key: const Key('activity-actor-avatar'),
              size: 16,
              shape: RowShape.circle,
              showInitial: true,
              fallbackLabel: who,
              fallbackIcon: Icons.person_outline,
              image: ImageSource.of(a.actorPicture),
            ),
            const SizedBox(width: 6),
            Flexible(
                child: Text(did,
                    maxLines: 1, overflow: TextOverflow.ellipsis)),
          ]),
          trailing: Row(mainAxisSize: MainAxisSize.min, children: [
            if (driveCaption != null) ...[
              ConstrainedBox(
                  constraints: BoxConstraints(maxWidth: wide ? 180 : 110),
                  child: driveCaption),
              Text(' · ', style: style),
            ],
            Text(when, key: const Key('activity-when'), style: style),
          ]),
          onTap: a.kind == 'deleted'
              ? null
              : () {
                  _visit(
                      openResourceView(
                          api: widget.api,
                          drive: a.drive,
                          subject: a.subject,
                          title: a.name,
                          classUrl: a.classUrl),
                      drive: a.drive,
                      subject: a.subject);
                },
        );
      });

  /// One panel of the home, with the layout's fold state and hold menu.
  Widget _sectionFor(HomeSection id, AppColors c) {
    final fold = (
      collapsed: _layout.collapsed.contains(id),
      onOpen: () => _openSectionPage(id),
      onToggle: () {
        final opening = _layout.collapsed.contains(id);
        if (opening) {
          _openOrder
            ..remove(id)
            ..add(id);
        }
        // On a compact window one panel is open at a time.
        _setLayout(opening && _accordion
            ? _layout.openOnly(id)
            : _layout.toggleCollapsed(id));
      },
      onHold: _customize,
      section: id,
      onCount: (n) => _noteCount(id, n),
    );
    final key = _sectionKeys[id] ??= GlobalKey<_SectionState<dynamic>>();
    switch (id) {
      case HomeSection.notifications:
        return _Section<NotificationItem>(
          key: key,
          bodyMax: _bodyMaxes[id] ?? 200,
          title: id.label(tOf(context)),
          fold: fold,
          future: _notifications,
          empty: tOf(context)('No notifications'),
          badge: (list) => list.where((n) => !n.read).length,
          rows: (list) => [for (final n in list) _notificationRow(n)],
          onShowAll: (_) => _openNotifications(),
        );
      case HomeSection.tasks:
        return _Section<TaskItem>(
          key: key,
          bodyMax: _bodyMaxes[id] ?? 200,
          title: id.label(tOf(context)),
          fold: fold,
          future: _tasks,
          empty: tOf(context)('No open tasks assigned to you'),
          failed: tOf(context)('Could not load all tasks'),
          // The timed task does not take one of the others' places.
          items: _homeItems + (_pinned == null ? 0 : 1),
          rows: (list) => [
            if (widget.aboveTasks case final above?) above,
            for (final task in list) _taskRow(task),
          ],
          onShowAll: (_) => _openSectionPage(id),
          foldedAction: _foldedTimer(),
          footer: _practiceRow(),
        );
      case HomeSection.drives:
        return _Section<DriveInfo>(
          key: key,
          bodyMax: _bodyMaxes[id] ?? 200,
          title: id.label(tOf(context)),
          fold: fold,
          future: _drives,
          empty: tOf(context)('No drives yet'),
          rows: (list) => [for (final d in list) _driveRow(d)],
          onShowAll: (_) => _openDrives(),
        );
      case HomeSection.activity:
        return _Section<ActivityEntry>(
          key: key,
          bodyMax: _bodyMaxes[id] ?? 200,
          title: id.label(tOf(context)),
          fold: fold,
          future: _activity,
          empty: _mine ? tOf(context)('Nothing changed yet') : tOf(context)('No activity from others yet'),
          rows: (list) => [for (final a in list) _activityRow(a)],
          total: (list) => list.length.clamp(0, _maxActivity),
          onShowAll: (_) => _openActivityPage(id),
        );
      case HomeSection.chats:
        return _Section<ChatSummary>(
          key: key,
          bodyMax: _bodyMaxes[id] ?? 200,
          title: id.label(tOf(context)),
          fold: fold,
          future: _chats,
          empty: tOf(context)('No chats yet'),
          emptyRow: _newChatRow,
          rows: (list) => [for (final chat in list) _chatRow(chat)],
          onShowAll: (list) => _openAllChats(id, list, c),
        );
      case HomeSection.favorites:
        return _Section<RecentResource>(
          key: key,
          bodyMax: _bodyMaxes[id] ?? 200,
          title: id.label(tOf(context)),
          fold: fold,
          future: _favorites,
          empty: tOf(context)('No favorites yet'),
          rows: (list) => [for (final r in list) _homeRow(r)],
          onShowAll: (list) =>
              _openAll(id, list.length, (i) => _homeRow(list[i])),
        );
      case HomeSection.messages:
        return _Section<ConversationRow>(
          key: key,
          bodyMax: _bodyMaxes[id] ?? 200,
          title: id.label(tOf(context)),
          fold: fold,
          future: _conversations,
          empty: tOf(context)('No messages yet'),
          rows: (list) => [for (final r in list) _conversationRow(r)],
          onShowAll: (list) =>
              _openAll(id, list.length, (i) => _conversationRow(list[i])),
        );
      case HomeSection.sharedWithMe:
        return _Section<RecentResource>(
          key: key,
          bodyMax: _bodyMaxes[id] ?? 200,
          title: id.label(tOf(context)),
          fold: fold,
          future: _shared,
          empty: tOf(context)('Nothing has been shared with you yet.'),
          rows: (list) => [for (final r in list) _homeRow(r)],
          onShowAll: (_) => _openSectionPage(id),
        );
      case HomeSection.ontologies:
        return _Section<RecentResource>(
          key: key,
          bodyMax: _bodyMaxes[id] ?? 200,
          title: id.label(tOf(context)),
          fold: fold,
          future: _ontologies,
          scope: driveKey(_drive),
          empty: tOf(context)('No ontologies yet'),
          rows: (list) => [for (final r in list) _homeRow(r)],
          onShowAll: (_) => _openSectionPage(id),
        );
      case HomeSection.apps:
        return _Section<RecentResource>(
          key: key,
          bodyMax: _bodyMaxes[id] ?? 200,
          title: id.label(tOf(context)),
          fold: fold,
          future: _apps,
          scope: driveKey(_drive),
          empty: '',
          // Every app, as on the web: the row below them opens the page that
          // "Show all" would.
          items: null,
          emptyRow: () => _discoverApps(c),
          rows: (list) => [for (final r in list) _homeRow(r), _discoverApps(c)],
          onShowAll: (_) => _openSectionPage(id),
        );
    }
  }

  Widget _discoverApps(AppColors c) => ResourceRow(
        key: const Key('discover-apps'),
        icon: Icons.add,
        title: tOf(context)('Discover apps'),
        onTap: () => _openSectionPage(HomeSection.apps),
      );

  /// The running clock in My tasks' folded heading, to pause it from there.
  Widget? _foldedTimer() {
    final timer = _pinned;
    if (timer == null || timer.paused) return null;
    final task = _visibleTasks().first;
    return TaskTimerButton(
      key: const Key('folded-task-timer'),
      timer: timer,
      title: timer.title,
      onPressed: _timing ? null : () => _toggleTimer(task),
    );
  }

  /// The sections the home lists.
  List<Widget> _shownSections() {
    final c = context.appColors;
    final ids = _layout.visible;
    return [
      for (final id in ids) _sectionFor(id, c),
      // Nothing to hold when every panel is off: this row opens the sections
      // menu instead.
      if (ids.isEmpty)
        SidebarRow(
          key: const Key('home-sections-row'),
          title: tOf(context)('Menu sections'),
          icon: const Icon(Icons.tune),
          onTap: _customize,
        ),
    ];
  }

  /// Whether the panels behave as an accordion: on a compact window (phone)
  /// one is open at a time. Follows the window live.
  bool get _accordion {
    final forced = HomeLayout.accordionOverride;
    if (forced != null) return forced;
    final size = MediaQuery.sizeOf(context);
    return size.width < 600 || size.height < 700;
  }

  /// How tall a panel's rows may get before they scroll inside it.
  final Map<HomeSection, double> _bodyMaxes = {};

  /// Compact window: of several open panels only the one opened last stays.
  void _enforceAccordion() {
    if (!_accordion) return;
    final open = [
      for (final s in HomeSection.values)
        if (!_layout.collapsed.contains(s)) s
    ];
    if (open.length < 2) return;
    final keep = _openOrder.lastWhere(open.contains, orElse: () => open.last);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && _accordion) _setLayout(_layout.openOnly(keep));
    });
  }

  /// The current drive's own list: its tree of children and "New".
  Widget _driveTree() => DriveTree(
        key: _tree,
        api: widget.api,
        drive: _drive,
        syncing: _syncingDrives,
        onNew: _newInDrive,
        onOpen: (child) => _visit(
            openResourceView(
                api: widget.api,
                drive: _drive,
                subject: child.subject,
                title: child.title,
                classUrl: child.classUrl),
            drive: _drive,
            subject: child.subject),
      );

  /// The "New" row: the web app's Create Something New page for the current
  /// drive (the new-document sheet without a shell); what it makes opens.
  Future<void> _newInDrive() async {
    final shell = _shell;
    if (shell != null) {
      await shell.openNewPage((_) => ResourceView(
          api: widget.api, drive: _drive, path: newResourcePath(_drive)));
      if (mounted) _tree.currentState?.reload();
      return;
    }
    final created = await showNewDocumentSheet(context,
        api: widget.api, fallbackDrive: _drive, preferredDrive: _drive);
    if (created == null || !mounted) return;
    widget.api.noteOpened(created.drive, created.subject);
    await _visit(
        openResourceView(
            api: widget.api,
            drive: created.drive,
            subject: created.subject,
            title: created.name),
        drive: created.drive,
        subject: created.subject);
    if (mounted) _tree.currentState?.reload();
  }

  /// A drive picked in the switcher: it becomes the store's active drive and
  /// everything that follows the drive (the tree, the search scope, where New
  /// goes) moves to it.
  Future<void> _selectDrive(DriveInfo d) async {
    if (driveKey(d.subject) == driveKey(_drive)) return;
    try {
      await widget.api.setActiveDrive(d.subject);
    } catch (e) {
      debugPrint('Active drive not set: $e');
    }
    if (!mounted) return;
    setState(() {
      _selected = d.subject;
      _drive = d.subject;
    });
    _shell?.drive.value = d.subject;
    noteDriveVisited(d.subject);
    _reload();
  }

  DriveInfo? get _currentDrive {
    for (final d in _driveList) {
      if (driveKey(d.subject) == driveKey(_drive)) return d;
    }
    return null;
  }

  /// Whether the sidebar shows the drive list in place of its content. The
  /// shell holds it (so Home can close it); without a shell it is ours.
  final ValueNotifier<bool> _ownSwitcher = ValueNotifier(false);
  ValueNotifier<bool> get _switcher => _shell?.driveSwitcher ?? _ownSwitcher;

  final _driveSearch = FocusNode();

  void _openDrives({bool search = false}) {
    _switcher.value = true;
    if (search) _driveSearch.requestFocus();
  }

  void _closeDrives() => _switcher.value = false;

  /// After a removal, the host's list replaces all cached spellings of the
  /// drive. An older in-flight read must not put it back.
  Future<void> _forgetDrive(DriveInfo drive) async {
    await widget.api.forgetDrive(drive.subject);
    if (!mounted) return;
    final key = driveKey(drive.subject);
    _driveList = _driveList.where((d) => driveKey(d.subject) != key).toList();
    knownDriveNames.remove(key);
    _shell?.searchCache = null;
    _refreshDrives(background: true);
  }

  Future<void> _putBackDrive(DriveInfo drive) async {
    await widget.api.putBackDrive(drive.subject);
    if (!mounted) return;
    _shell?.searchCache = null;
    _refreshDrives(background: true);
  }

  Widget _switcherBody(Widget? status) {
    final shell = _shell;
    return PopScope(
      canPop: false,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop) _closeDrives();
      },
      child: DriveSwitcherContent(
        drives: _driveList,
        current: _drive,
        searchFocus: _driveSearch,
        status: status,
        privateDrive: widget.api.privateDriveSubject,
        removed: _removed,
        onRemove: _forgetDrive,
        onPutBack: _putBackDrive,
        onClose: _closeDrives,
        onOpen: (d) {
          _closeDrives();
          _openDrivePage(d);
        },
        onSelect: (d) async {
          _closeDrives();
          await _selectDrive(d);
          if (mounted && ShellScope.layoutOf(context) == ShellLayout.split) {
            _openDrivePage(d);
          }
        },
        onNew: shell == null
            ? null
            : () {
                _closeDrives();
                ShellActions(widget.api, shell).newDrive();
              },
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final c = context.appColors;
    // "Show icons in the sidebar" off: the rows below are text only.
    _enforceAccordion();
    return SidebarMetricsScope(
        child: SidebarIconsScope(
            child: FutureBuilder(
      future: _drives,
      builder: (context, snapshot) => ValueListenableBuilder<bool>(
        valueListenable: _switcher,
        builder: (context, switching, _) {
          if (switching) return _switcherBody(_driveStatus(snapshot));
          final shell = _shell;
          final drive = _currentDrive;
          return Scaffold(
            backgroundColor: c.bgBody,
            appBar: AppTopBar(
              compact: SidebarMetrics.of(context).compact,
              titleWidget: Align(
                alignment: Alignment.centerLeft,
                child: CurrentDriveHeader(
                  drive: drive,
                  onTap: _openDrives,
                  onOpen: drive == null ? null : () => _openDrivePage(drive),
                  onDrop: (d) => _tree.currentState?.moveToRoot(d),
                  recent: _driveList,
                  onPick: _selectDrive,
                  onList: _openDrives,
                  onSearch: () => _openDrives(search: true),
                  onNew: shell == null
                      ? null
                      : ShellActions(widget.api, shell).newDrive,
                ),
              ),
            ),
            body: ScrollConfiguration(
              behavior: ScrollConfiguration.of(context)
                  .copyWith(physics: const AppScrollPhysics()),
              // Sideways the camera cutout is at a side: the rows (ListTiles)
              // keep out of it, and so do the headings.
              child: SafeArea(
                top: false,
                bottom: false,
                child: LayoutBuilder(builder: (context, box) {
                  final shown = _layout.visible;
                  final open = [
                    for (final s in shown)
                      if (!_layout.collapsed.contains(s)) s
                  ];
                  final room = box.maxHeight.isFinite ? box.maxHeight : 600.0;
                  final m = SidebarMetrics.of(context);
                  final scale =
                      math.max(1.0, MediaQuery.textScalerOf(context).scale(1));
                  // Upper bounds of what a panel needs: its heading, up to
                  // _homeItems rows (two lines with a caption on touch) and a
                  // "Show all" row. A panel this tall never scrolls.
                  final lineH = m.rowHeight * scale;
                  final rowH = m.compact ? lineH : 72.0 * scale;
                  final taskItems = _homeItems + (_pinned == null ? 0 : 1);
                  // Unfolded subtasks, each with the field to add one.
                  final taskRows = _visibleTasks()
                      .take(taskItems)
                      .where((t) =>
                          t.subtasks.isNotEmpty &&
                          _unfolded.contains(t.subject))
                      .fold(taskItems, (n, t) => n + t.subtasks.length + 1);
                  double natural(HomeSection s) =>
                      rowH * (s == HomeSection.tasks ? taskRows : _homeItems) +
                      lineH;
                  // The headings and the line above the first one.
                  final headers = lineH * shown.length + 1;
                  // The panels come first, so they never scroll on a
                  // phone; the tree keeps one row and scrolls itself.
                  final minTree = m.rowHeight;
                  final bottomPad = MediaQuery.paddingOf(context).bottom;
                  // In a short window (a phone on its side) the headings
                  // alone would leave the tree no room: the panels then take
                  // half of it and scroll as one list.
                  final short = headers + bottomPad + 2 * minTree > room;
                  final cap = math.max(0.0, short ? room / 2 : room - minTree);
                  final avail = math.max(0.0, cap - headers - bottomPad);
                  _bodyMaxes.clear();
                  for (final s in open) {
                    _bodyMaxes[s] = natural(s);
                  }
                  // When everything fits each panel is as tall as its rows.
                  if (!short &&
                      open.isNotEmpty &&
                      _bodyMaxes.values.fold(0.0, (a, b) => a + b) > avail) {
                    // The panel opened last keeps its whole content, the
                    // others share what is left (and scroll).
                    final last = _openOrder.lastWhere(open.contains,
                        orElse: () => open.last);
                    final others = open.length - 1;
                    final lastMax = math.min(
                        natural(last), math.max(0.0, avail - others * rowH));
                    for (final s in open) {
                      _bodyMaxes[s] = s == last
                          ? lastMax
                          : math.max(0.0, (avail - lastMax) / others);
                    }
                  }
                  final panels = Column(
                      mainAxisSize: MainAxisSize.min,
                      children: _shownSections());
                  return Column(children: [
                    if (_shell != null && _drive.isNotEmpty)
                      LiveMeetingBanner(
                          api: widget.api,
                          drive: _drive,
                          lead: _shell!.lead,
                          follow: _shell!.follow,
                          onJoin: _joinLive),
                    // The tree takes what the panels leave; it scrolls itself.
                    Expanded(child: _driveTree()),
                    // Bottom-anchored panels, just above the bottom bar.
                    Container(
                      key: const Key('home-panels'),
                      constraints: BoxConstraints(maxHeight: cap),
                      // The one line between the documents and the sections.
                      decoration: BoxDecoration(
                          border: Border(
                              top: BorderSide(color: c.sectionDivider))),
                      padding: EdgeInsets.only(
                          bottom: MediaQuery.paddingOf(context).bottom),
                      child:
                          short ? SingleChildScrollView(child: panels) : panels,
                    ),
                  ]);
                }),
              ),
            ),
          );
        },
      ),
    )));
  }
}

ResourceRow _resourceRow(Translate t, RecentResource r,
    void Function(String drive, RecentResource) onOpen, String drive,
    {String? driveName}) {
  final lead = leadingOf(r.picture, r.emoji, r.className);
  return ResourceRow(
    subject: r.subject,
    icon: lead.icon,
    image: lead.image,
    shape: lead.shape,
    showInitial: lead.initial,
    label: r.picture?.name,
    taskDone: r.picture?.task?.done,
    title: r.title.isEmpty ? t('Untitled') : r.title,
    detail: [
      if (driveName != null) driveName,
      if (r.openedAt > 0) timeAgo(r.openedAt, t: t)
    ].where((s) => s.isNotEmpty).join(' · '),
    onTap: () => onOpen(drive, r),
  );
}

/// One home section: a heading, the first [_Section.items] rows, a "Show all"
/// row when there are more, and the loading, error or empty state while
/// there is nothing to list.
///
/// Stale while revalidating: when [future] is replaced, the rows of the
/// previous one stay until the new data is there, so a refresh neither
/// flashes a spinner nor moves the page. The spinner shows only for the very
/// first load, and a refresh that fails keeps the old rows without an error.
///
/// Kept alive while scrolled out of view. Otherwise the list disposes it, and
/// when it scrolls back in it is built afresh with a spinner for a frame (its
/// future's answer arrives a microtask later), so the list places it at the
/// wrong height and then corrects: scrolling back up the page jumped, and
/// at the top went down again.
class _Section<T> extends StatefulWidget {
  final String title;
  final _Fold fold;
  final Future<List<T>> future;
  final String empty;

  /// One quiet line, like [empty], for when the first load failed; null shows
  /// the error itself.
  final String? failed;

  /// A row to show in place of [empty] while the list is empty.
  final Widget Function()? emptyRow;
  final List<Widget> Function(List<T>) rows;
  final void Function(List<T>) onShowAll;

  /// How many rows the full list holds, when fewer than the section has.
  final int Function(List<T>)? total;

  /// Rows shown before "Show all"; null for all of them.
  final int? items;

  /// What the list is of (a drive). With another one the old rows go at once
  /// instead of staying until the new ones are there.
  final String? scope;

  /// A row below the others, also when there are none.
  final Widget? footer;

  /// A control in the heading while the section is folded.
  final Widget? foldedAction;

  /// How tall the open rows get before they scroll inside the panel.
  final double bodyMax;

  /// A count shown as a pill before the chevron (unread notifications);
  /// nothing at 0.
  final int Function(List<T>)? badge;

  const _Section({
    super.key,
    required this.title,
    required this.fold,
    required this.future,
    required this.empty,
    this.failed,
    this.emptyRow,
    required this.rows,
    required this.onShowAll,
    this.total,
    this.items = _homeItems,
    this.scope,
    this.foldedAction,
    this.footer,
    this.bodyMax = double.infinity,
    this.badge,
  });

  @override
  State<_Section<T>> createState() => _SectionState<T>();
}

class _SectionState<T> extends State<_Section<T>>
    with AutomaticKeepAliveClientMixin, SingleTickerProviderStateMixin {
  List<T>? _list;

  /// 0 folded, 1 unfolded; [_shape] is it with the expand/collapse curves.
  /// The rows live in one clipped, faded box of this height factor (one
  /// animated thing, not one per row) and are not built at all once folded.
  late final AnimationController _open;
  late final Animation<double> _shape;
  final GlobalKey _bodyKey = GlobalKey();

  // The automatic layout still sets the upper bound when the window shrinks.
  // A drag on this panel's header can reserve less room for its rows.
  double? _height;
  double _dragBottom = 0;
  String get _heightKey => 'home_panel_height_${widget.fold.section.name}';

  Future<void> _restoreHeight() async {
    final prefs = await SharedPreferences.getInstance();
    if (!mounted || _height != null) return;
    final saved = prefs.getDouble(_heightKey);
    if (saved != null && saved.isFinite && saved > 0) {
      setState(() => _height = saved);
    }
  }

  void _startResize(DragStartDetails details) {
    final box = _bodyKey.currentContext?.findRenderObject();
    final height = box is RenderBox && box.hasSize ? box.size.height : 0.0;
    _dragBottom = details.globalPosition.dy + height;
  }

  void _resize(DragUpdateDetails details) {
    final min = SidebarMetrics.of(context).rowHeight;
    final height = math.max(min, _dragBottom - details.globalPosition.dy);
    setState(() => _height = height >= widget.bodyMax ? null : height);
  }

  Future<void> _saveHeight(DragEndDetails _) async {
    final key = _heightKey;
    final height = _height;
    final prefs = await SharedPreferences.getInstance();
    if (height == null) {
      await prefs.remove(key);
    } else {
      await prefs.setDouble(key, height);
    }
  }

  /// How long unfolding takes now (none with reduced motion).
  Duration get expandDuration => _reduced ? Duration.zero : _sectionExpand;

  bool get _reduced => MediaQuery.maybeDisableAnimationsOf(context) ?? false;

  /// How much taller the rows will get before the unfolding is done.
  double get growth {
    final box = _bodyKey.currentContext?.findRenderObject();
    if (box is! RenderBox || !box.hasSize) return 0;
    return box.size.height * (1 - _shape.value);
  }

  @override
  void dispose() {
    _open.dispose();
    super.dispose();
  }

  @override
  bool get wantKeepAlive => true;
  Object? _error;

  @override
  void initState() {
    super.initState();
    _restoreHeight();
    _open =
        AnimationController(vsync: this, value: widget.fold.collapsed ? 0 : 1);
    _shape = CurvedAnimation(
        parent: _open,
        curve: _sectionExpandCurve,
        reverseCurve: _sectionCollapseCurve);
    _follow(widget.future);
  }

  @override
  void didUpdateWidget(_Section<T> old) {
    super.didUpdateWidget(old);
    if (old.scope != widget.scope) _list = _error = null;
    if (old.future != widget.future) _follow(widget.future);
    if (old.fold.collapsed != widget.fold.collapsed) {
      final reduced = _reduced;
      if (widget.fold.collapsed) {
        _open.animateBack(0,
            duration: reduced ? Duration.zero : _sectionCollapse,
            curve: Curves.linear);
      } else {
        _open.animateTo(1,
            duration: reduced ? Duration.zero : _sectionExpand,
            curve: Curves.linear);
      }
    }
  }

  void _follow(Future<List<T>> future) {
    future.then((list) {
      if (!mounted || widget.future != future) return;
      setState(() {
        _list = list;
        _error = null;
      });
      widget.fold.onCount(list.length);
    }, onError: (Object e) {
      if (!mounted || widget.future != future) return;
      // Keep what is on screen; an error shows only when there is nothing.
      if (_list == null) setState(() => _error = e);
    });
  }

  /// Whether the section has rows to list.
  bool get hasRows => _list?.isNotEmpty ?? false;

  /// Opens the section's full list (the "Show all" row), if it has rows.
  void showAll() {
    final list = _list;
    if (list != null && list.isNotEmpty) widget.onShowAll(list);
  }

  /// The heading: a row like the documents'. The icon and title open the
  /// full list. Only the chevron folds the panel. Holding or dragging either
  /// part still customizes the sidebar.
  Widget _foldHeading(BuildContext context) {
    final unread = _list == null ? 0 : (widget.badge?.call(_list!) ?? 0);
    final c = context.appColors;
    final fold = widget.fold;
    final label = unread > 0
        ? '${widget.title}, ${tOf(context)('{n} unread', {'n': unread})}'
        : widget.title;
    final m = SidebarMetrics.of(context);
    final compact = m.compact;
    final icon = homeSectionIcon(fold.section);
    final chevron = RotationTransition(
      turns: Tween<double>(begin: -0.25, end: 0).animate(_shape),
      child: Icon(Icons.expand_more,
          size: m.chevronSize, color: c.textSecondary),
    );
    final content = Row(children: [
      if (SidebarIconsScope.of(context)) ...[
        SizedBox(
          width: m.iconSlot,
          child: compact
              ? Icon(icon, size: m.iconSize, color: c.textSecondary)
              : GlyphStart(
                  icon: icon, size: m.iconSize, color: c.textSecondary),
        ),
        SizedBox(width: m.gap),
      ],
      Expanded(
        child: Text(widget.title,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            strutStyle: SidebarRow.strut(m.textSize),
            style: SidebarRow.text(c.textPrimary, m.textSize)),
      ),
      if (unread > 0) ...[
        const SizedBox(width: 8),
        Container(
          key: const Key('notifications-badge'),
          constraints: BoxConstraints(
              minWidth: compact ? 16 : 20, minHeight: compact ? 16 : 20),
          padding: EdgeInsets.symmetric(horizontal: compact ? 5 : 6),
          alignment: Alignment.center,
          decoration: BoxDecoration(
              color: c.main,
              borderRadius: BorderRadius.circular(compact ? 8 : 10)),
          child: Text(unread > 99 ? '99+' : '$unread',
              style: const TextStyle(
                  color: Colors.white,
                  fontSize: 12,
                  height: 1.1,
                  fontWeight: FontWeight.w600)),
        ),
      ],
    ]);
    final heading = Material(
      type: MaterialType.transparency,
      child: Row(children: [
        Expanded(
          child: Semantics(
            container: true,
            button: true,
            label: label,
            onTap: fold.onOpen,
            onLongPress: fold.onHold,
            excludeSemantics: true,
            child: InkWell(
              // Flutter's default is the platform's: a plain arrow on
              // desktop. The app points at everything a click opens.
              mouseCursor: WidgetStateMouseCursor.clickable,
              onTap: fold.onOpen,
              onLongPress: fold.onHold,
              child: Container(
                constraints: BoxConstraints(minHeight: m.rowHeight),
                padding: EdgeInsetsDirectional.only(start: m.hPad),
                child: content,
              ),
            ),
          ),
        ),
        if (fold.collapsed && widget.foldedAction != null) widget.foldedAction!,
        Semantics(
          key: ValueKey('home-panel-toggle-${fold.section.name}'),
          container: true,
          button: true,
          expanded: !fold.collapsed,
          label: fold.collapsed
              ? tOf(context)('Expand {section}', {'section': widget.title})
              : tOf(context)('Collapse {section}', {'section': widget.title}),
          onTap: fold.onToggle,
          onLongPress: fold.onHold,
          excludeSemantics: true,
          child: InkWell(
            mouseCursor: WidgetStateMouseCursor.clickable,
            onTap: fold.onToggle,
            onLongPress: fold.onHold,
            child: Padding(
              // Keep the glyph on the same grid as the drive tree while
              // making the entire trailing area a touch target.
              padding: EdgeInsetsDirectional.only(
                  start: compact ? 4 : m.hPad, end: m.hPad),
              child: SizedBox(
                height: m.rowHeight,
                child: Center(
                  widthFactor: 1,
                  child: compact
                      ? SizedBox.square(
                          key: const Key('panel-chevron'),
                          dimension: m.chevronSlot,
                          child: Center(child: chevron))
                      : chevron,
                ),
              ),
            ),
          ),
        ),
      ]),
    );
    return GestureDetector(
      key: ValueKey('home-panel-${fold.section.name}'),
      onVerticalDragStart: fold.collapsed || !hasRows ? null : _startResize,
      onVerticalDragUpdate: fold.collapsed || !hasRows ? null : _resize,
      onVerticalDragEnd: fold.collapsed || !hasRows ? null : _saveHeight,
      child: heading,
    );
  }

  @override
  Widget build(BuildContext context) {
    super.build(context);
    final list = _list;
    final error = list == null ? _error : null;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _foldHeading(context),
        AnimatedBuilder(
          animation: _open,
          // Folded away: nothing is built, so the section costs its heading.
          builder: (context, _) => _open.isDismissed
              ? const SizedBox.shrink()
              // Fully open: the rows alone. The clip, the height factor and
              // the fade only exist while folding, so a section at rest has
              // no opacity layer (a repaint boundary with an alpha layer
              // even at 1.0) over its rows while the list scrolls.
              : _open.isCompleted
                  ? RepaintBoundary(
                      key: _bodyKey,
                      child: _body(context, list, error),
                    )
                  : ClipRect(
                      // Top start: an empty section's one short line would
                      // sit centred while folding and jump left when open.
                      child: Align(
                        alignment: AlignmentDirectional.topStart,
                        heightFactor: _shape.value,
                        child: FadeTransition(
                          opacity: _shape,
                          child: RepaintBoundary(
                            key: _bodyKey,
                            child: _body(context, list, error),
                          ),
                        ),
                      ),
                    ),
        ),
      ],
    );
  }

  /// The rows below the heading (what folds).
  Widget _body(BuildContext context, List<T>? list, Object? error) {
    final c = context.appColors;
    final items = widget.items;
    final body = Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (error != null)
          widget.failed == null
              ? Padding(
                  padding: const EdgeInsets.all(16),
                  child: ErrorText('$error', color: c.alert),
                )
              : _Empty(widget.failed!, c)
        else if (list == null)
          const _Loading()
        else if (list.isEmpty)
          widget.emptyRow?.call() ?? _Empty(widget.empty, c)
        else
          ...widget.rows(list.take(items ?? list.length).toList()),
        if (error == null &&
            list != null &&
            items != null &&
            list.length > items)
          _ShowAllRow(
            key: ValueKey('section-show-all-${widget.fold.section.name}'),
            count: widget.total?.call(list) ?? list.length,
            onTap: () => widget.onShowAll(list),
          ),
        if (list != null && widget.footer != null) widget.footer!,
      ],
    );
    // Indented like the children of an open folder.
    final rows = Padding(
        padding: EdgeInsetsDirectional.only(
            start: SidebarMetrics.of(context).indent),
        child: body);
    if (!widget.bodyMax.isFinite) return rows;
    // A bottom panel: its rows scroll inside the room it has.
    return ConstrainedBox(
      constraints: BoxConstraints(
          maxHeight: math.min(_height ?? widget.bodyMax, widget.bodyMax)),
      child: SingleChildScrollView(
          key: ValueKey('home-panel-body-${widget.fold.section.name}'),
          child: rows),
    );
  }
}

/// The last row of a section with more rows than it shows: "Show all (N)",
/// as high as the rows and in line with their titles.
class _ShowAllRow extends StatelessWidget {
  final int count;
  final VoidCallback onTap;

  const _ShowAllRow({super.key, required this.count, required this.onTap});

  @override
  Widget build(BuildContext context) {
    final m = SidebarMetrics.of(context);
    final c = context.appColors;
    return SidebarRow(
      title: tOf(context)('Show all ({n})', {'n': count}),
      slot: SidebarIconsScope.of(context),
      titleStyle: SidebarRow.text(c.main, m.textSize, weight: FontWeight.w600),
      onTap: onTap,
    );
  }
}

/// A full-height page listing everything of one section: [count] rows, each
/// built by [item] only when it scrolls into view.
class _ListPage extends StatelessWidget {
  final String title;
  final int count;
  final Widget Function(int index) item;

  /// What an empty list says; "Nothing here yet" when null.
  final String? empty;

  const _ListPage(
      {required this.title,
      required this.count,
      required this.item,
      this.empty});

  @override
  Widget build(BuildContext context) {
    final c = context.appColors;
    return Scaffold(
      backgroundColor: c.bgBody,
      appBar: AppTopBar(title: title),
      body: SafeArea(
          top: false,
          bottom: false,
          child: count == 0
              ? Align(
                  alignment: Alignment.topLeft,
                  child: _Empty(empty ?? tOf(context)('Nothing here yet'), c,
                      key: const Key('list-empty')))
              : ListView.builder(
                  itemCount: count, itemBuilder: (_, i) => item(i))),
    );
  }
}

class _Notifier extends ChangeNotifier {
  @override
  // ignore: unnecessary_overrides
  void notifyListeners() => super.notifyListeners();
}

/// The activity's full list on a phone: the feed paged back in time (newest
/// first, [AssistantApi.activityPageSize] at a time as the end comes near,
/// under a spinner row, then a "You're all caught up" footer), with the "Show
/// mine" chip in the bar. The setting is the home's own.
class _ActivityPage extends StatefulWidget {
  final String title;
  final AssistantApi api;
  final Listenable changed;
  final bool Function() mine;
  final ValueChanged<bool> onMine;
  final Widget Function(ActivityEntry) row;

  const _ActivityPage({
    required this.title,
    required this.api,
    required this.changed,
    required this.mine,
    required this.onMine,
    required this.row,
  });

  @override
  State<_ActivityPage> createState() => _ActivityPageState();
}

class _ActivityPageState extends State<_ActivityPage> {
  List<ActivityEntry> _all = [];

  /// The entries of the chosen drive (every drive when none is chosen).
  List<ActivityEntry> get _entries => _drive == null
      ? _all
      : [
          for (final a in _all)
            if (driveKey(a.drive) == _drive) a
        ];
  set _entries(List<ActivityEntry> v) => _all = v;

  /// The chosen drive's [driveKey]; null for every drive.
  String? _drive;
  List<DriveInfo> _driveList = const [];
  bool _done = false;
  bool _loading = false;
  bool _failed = false;

  /// Bumped when the feed starts over, so a page read for the old one is
  /// dropped.
  int _generation = 0;

  @override
  void initState() {
    super.initState();
    widget.changed.addListener(_restart);
    widget.api.drives().then((ds) {
      if (mounted) setState(() => _driveList = visibleDrives(ds));
    }).catchError((Object _) {});
    _loadMore();
  }

  @override
  void dispose() {
    widget.changed.removeListener(_restart);
    super.dispose();
  }

  void _restart() {
    _generation++;
    setState(() {
      _entries = [];
      _done = false;
      _loading = false;
      _failed = false;
    });
    _loadMore();
  }

  Future<void> _loadMore() async {
    if (_loading || _done) return;
    _loading = true;
    final generation = _generation;
    try {
      final page = await widget.api.activityPage(
          before: _all.isEmpty ? null : _all.last, includeOwn: widget.mine());
      if (!mounted || generation != _generation) return;
      final known = {for (final a in _all) '${a.subject}@${a.at}'};
      setState(() {
        _all = [
          ..._all,
          for (final a in page)
            if (known.add('${a.subject}@${a.at}')) a
        ];
        if (page.length < AssistantApi.activityPageSize) _done = true;
      });
    } catch (_) {
      // Keep what is shown; do not ask again in a loop.
      if (mounted && generation == _generation) {
        setState(() {
          _done = true;
          _failed = true;
        });
      }
    } finally {
      if (generation == _generation) _loading = false;
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = context.appColors;
    final t = tOf(context);
    final entries = _entries;
    final empty = entries.isEmpty && _done;
    return Scaffold(
      backgroundColor: c.bgBody,
      appBar: AppTopBar(title: widget.title, actions: [
        Padding(
            padding: const EdgeInsets.only(right: 8),
            child: Center(
                child: ShowMineChip(
                    value: widget.mine(), onChanged: widget.onMine))),
      ]),
      body: SafeArea(
        top: false,
        bottom: false,
        child: empty
            ? Padding(
                padding: const EdgeInsets.fromLTRB(16, 16, 16, 0),
                child: Text(
                    _failed
                        ? t('Could not read the activity')
                        : widget.mine()
                            ? t('Nothing changed yet')
                            : t('No activity from others yet'),
                    style: TextStyle(color: c.textSecondary)),
              )
            : ActivityDriveFilter(
                drive: _drive,
                child: Column(children: [
                  if (_driveList.length > 1) _driveChips(c),
                  Expanded(
                      child: entries.isEmpty && _all.isEmpty
                          ? const Center(child: AtomicSpinner())
                          : ListView.builder(
                              key: const Key('activity-all-list'),
                              // The rows, then a spinner while more may come
                              // or the end marker.
                              itemCount: entries.length + 1,
                              itemBuilder: (context, i) {
                                if (i >= entries.length - _chatsPrefetch) {
                                  _loadMore();
                                }
                                if (i < entries.length) {
                                  return widget.row(entries[i]);
                                }
                                if (!_done) {
                                  return const Padding(
                                    key: ValueKey('activity-loading'),
                                    padding: EdgeInsets.all(16),
                                    child: Center(
                                        child: SizedBox(
                                            width: 20,
                                            height: 20,
                                            child: AtomicSpinner())),
                                  );
                                }
                                return Padding(
                                  key: const ValueKey('activity-end'),
                                  padding: const EdgeInsets.all(24),
                                  child: Center(
                                      child: Text(
                                          entries.isEmpty
                                              ? t('Nothing in this drive yet')
                                              : t("You're all caught up"),
                                          style: TextStyle(
                                              color: c.textSecondary))),
                                );
                              })),
                ]),
              ),
      ),
    );
  }

  /// "All" and one chip per drive, filtering the feed.
  Widget _driveChips(AppColors c) => SizedBox(
        height: 48,
        child: ListView(
          key: const Key('activity-drive-chips'),
          scrollDirection: Axis.horizontal,
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
          children: [
            for (final (key, label) in [
              (null, tOf(context)('All drives')),
              for (final d in _driveList)
                (
                  driveKey(d.subject),
                  d.name.isEmpty ? tOf(context)('Untitled drive') : d.name
                ),
            ])
              Padding(
                padding: const EdgeInsets.only(right: 8),
                child: ChoiceChip(
                  mouseCursor: WidgetStateMouseCursor.clickable,
                  key: Key('activity-drive-${key ?? 'all'}'),
                  label: Text(label),
                  selected: _drive == key,
                  onSelected: (_) => setState(() => _drive = key),
                ),
              ),
          ],
        ),
      );
}

/// The drive an activity list is limited to (its [driveKey]); null for a feed
/// across drives, whose rows then say which drive each change is in.
class ActivityDriveFilter extends InheritedWidget {
  final String? drive;

  const ActivityDriveFilter(
      {super.key, required this.drive, required super.child});

  static String? of(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<ActivityDriveFilter>()?.drive;

  @override
  bool updateShouldNotify(ActivityDriveFilter old) => old.drive != drive;
}

/// How close to the end of the chats (in rows) the next page is read.
const _chatsPrefetch = 10;

/// The AI chats' full list: [first] (what the home read), then pages from the
/// host as the list is scrolled within [_chatsPrefetch] rows of its end, under
/// headings by age. Only the rows in view are built.
class _ChatsPage extends StatefulWidget {
  final String title;
  final AssistantApi api;
  final List<ChatSummary> first;
  final AppColors colors;
  final Widget Function(ChatSummary) row;

  /// Starts a new chat (the bar's + New).
  final VoidCallback onNew;

  /// Fires when the home read its lists again (a chat opened from here, or a
  /// new one, was closed): the first page is read again.
  final Listenable? changed;

  const _ChatsPage({
    required this.title,
    required this.api,
    required this.first,
    required this.colors,
    required this.row,
    required this.onNew,
    this.changed,
  });

  @override
  State<_ChatsPage> createState() => _ChatsPageState();
}

/// A row of the list: a heading (a String) or a chat.
typedef _ChatEntry = Object;

class _ChatsPageState extends State<_ChatsPage> {
  /// Since the page was made, for the `chats all painted` mark.
  final Stopwatch _opened = Stopwatch()..start();

  @override
  void initState() {
    super.initState();
    widget.changed?.addListener(_refresh);
    WidgetsBinding.instance.addPostFrameCallback((_) => Perf.span(
        'chats all painted ${_chats.length}', _opened.elapsedMilliseconds));
  }

  @override
  void dispose() {
    widget.changed?.removeListener(_refresh);
    super.dispose();
  }

  /// Reads the first page again: a new chat comes in on top, a renamed or
  /// newly answered one moves; the pages read after it stay.
  Future<void> _refresh() async {
    try {
      final fresh = await widget.api.chats();
      if (!mounted) return;
      final known = {for (final c in fresh) c.subject};
      setState(() {
        _chats = [
          ...fresh,
          for (final c in _chats)
            if (known.add(c.subject)) c
        ];
        _entries = _entriesOf(_chats);
      });
    } catch (_) {
      // Keep what is shown.
    }
  }

  late List<ChatSummary> _chats = widget.first;
  late List<_ChatEntry> _entries = _entriesOf(_chats);

  /// No more pages: the last one was short, or reading one failed.
  late bool _done = widget.first.length < AssistantApi.chatsPageSize;
  bool _loading = false;

  static List<_ChatEntry> _entriesOf(List<ChatSummary> chats) => [
        for (final (label, group) in groupChatsByAge(chats)) ...[
          label,
          ...group
        ],
      ];

  Future<void> _loadMore() async {
    if (_loading || _done) return;
    _loading = true;
    final watch = Stopwatch()..start();
    try {
      final page = await widget.api
          .chatsPage(offset: _chats.length, limit: AssistantApi.chatsPageSize);
      Perf.span('chats page ${_chats.length}+${page.length}',
          watch.elapsedMilliseconds);
      if (!mounted) return;
      final known = {for (final c in _chats) c.subject};
      setState(() {
        _chats = [
          ..._chats,
          for (final c in page)
            if (known.add(c.subject)) c
        ];
        _entries = _entriesOf(_chats);
        if (page.length < AssistantApi.chatsPageSize) _done = true;
      });
    } catch (_) {
      // Keep what is shown; do not ask again in a loop.
      if (mounted) setState(() => _done = true);
    } finally {
      _loading = false;
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = context.appColors;
    // A spinner row while more may come.
    final count = _entries.length + (_done ? 0 : 1);
    return Scaffold(
      backgroundColor: c.bgBody,
      appBar: AppTopBar(title: widget.title, actions: [
        Padding(
          padding: const EdgeInsets.only(right: 8),
          child: TextButton.icon(
            key: const Key('chats-new'),
            onPressed: widget.onNew,
            icon: const Icon(Icons.add),
            label: Text(tOf(context)('New')),
          ),
        ),
      ]),
      body: SafeArea(
        top: false,
        bottom: false,
        child: _entries.isEmpty && _done
            ? Align(
                alignment: Alignment.topLeft,
                child: ResourceRow(
                    key: const Key('list-empty'),
                    icon: Icons.add,
                    shape: RowShape.circle,
                    title: tOf(context)('New AI chat'),
                    onTap: widget.onNew))
            : ListView.builder(
                key: const Key('chats-all-list'),
                itemCount: count,
                findChildIndexCallback: (key) {
                  if (key is! ValueKey<String>) return null;
                  final i = _entries.indexWhere((e) => switch (e) {
                        final ChatSummary chat =>
                          'chat-${chat.subject}' == key.value,
                        final String label => 'heading-$label' == key.value,
                        _ => false,
                      });
                  return i < 0 ? null : i;
                },
                itemBuilder: (context, i) {
                  if (i >= count - _chatsPrefetch) _loadMore();
                  if (i >= _entries.length) {
                    return const Padding(
                      key: ValueKey('chats-loading'),
                      padding: EdgeInsets.all(16),
                      child: Center(
                          child: SizedBox(
                              width: 20, height: 20, child: AtomicSpinner())),
                    );
                  }
                  return switch (_entries[i]) {
                    final ChatSummary chat => KeyedSubtree(
                        key: ValueKey('chat-${chat.subject}'),
                        child: widget.row(chat)),
                    final String label => KeyedSubtree(
                        key: ValueKey('heading-$label'),
                        child: _Heading(
                            _ageLabel(tOf(context), label), widget.colors)),
                    _ => const SizedBox.shrink(),
                  };
                },
              ),
      ),
    );
  }
}

class _Heading extends StatelessWidget {
  final String text;
  final AppColors c;

  const _Heading(this.text, this.c);

  @override
  Widget build(BuildContext context) {
    final hPad = SidebarMetrics.of(context).hPad;
    return Padding(
      padding: EdgeInsets.fromLTRB(hPad, 12, hPad, 4),
      child: Text(text,
          style: TextStyle(
              color: c.textSecondary,
              fontSize: 13,
              fontWeight: FontWeight.w600)),
    );
  }
}

/// A section still being read: a small spinner where the first row (or the
/// empty line) will start, so nothing moves when the list arrives.
class _Loading extends StatelessWidget {
  const _Loading();

  @override
  Widget build(BuildContext context) {
    final m = SidebarMetrics.of(context);
    return Padding(
      padding: EdgeInsets.fromLTRB(m.hPad, 8, m.hPad, 8),
      child: const Align(
        alignment: Alignment.centerLeft,
        child: SizedBox(width: 18, height: 18, child: AtomicSpinner()),
      ),
    );
  }
}

class _Empty extends StatelessWidget {
  final String text;
  final AppColors c;

  const _Empty(this.text, this.c, {super.key});

  /// One quiet line under the heading, in the first row's place: as tall as
  /// a row and with its text where a row's text starts. A centred block with
  /// 32 px around it made an empty section taller than a full one.
  @override
  Widget build(BuildContext context) {
    final m = SidebarMetrics.of(context);
    return SidebarRow(
      title: text,
      slot: SidebarIconsScope.of(context),
      titleStyle: SidebarRow.text(c.textSecondary, m.textSize),
    );
  }
}

/// [chats] (newest first) under small headings by how long ago they were
/// last active: Today, Yesterday, This week, This month, Earlier. A heading
/// appears only when it has chats; a chat without any activity goes last.
List<(String, List<ChatSummary>)> groupChatsByAge(List<ChatSummary> chats,
    {DateTime? now}) {
  final today = now ?? DateTime.now();
  final start = DateTime(today.year, today.month, today.day);
  String label(ChatSummary chat) {
    if (chat.lastActivity == 0) return 'Earlier';
    final then = DateTime.fromMillisecondsSinceEpoch(chat.lastActivity);
    final day = DateTime(then.year, then.month, then.day);
    final days = start.difference(day).inDays;
    if (days <= 0) return 'Today';
    if (days == 1) return 'Yesterday';
    if (days < 7) return 'This week';
    if (days < 31) return 'This month';
    return 'Earlier';
  }

  const order = ['Today', 'Yesterday', 'This week', 'This month', 'Earlier'];
  final groups = <String, List<ChatSummary>>{};
  for (final chat in chats) {
    groups.putIfAbsent(label(chat), () => []).add(chat);
  }
  return [
    for (final name in order)
      if (groups[name] != null) (name, groups[name]!),
  ];
}

/// A heading of [groupChatsByAge], in the language of [t].
String _ageLabel(Translate t, String label) => switch (label) {
      'Today' => t('Today'),
      'Yesterday' => t('Yesterday'),
      'This week' => t('This week'),
      'This month' => t('This month'),
      _ => t('Earlier'),
    };

/// The web's short relative time: "just now", "5m ago", "16h ago", "1d ago",
/// "3w ago", then the date after eight weeks.
String shortTimeAgo(int ms, {DateTime? now, Translate t = tEn}) {
  final then = DateTime.fromMillisecondsSinceEpoch(ms);
  final diff = (now ?? DateTime.now()).difference(then);
  if (diff.inMinutes < 1) return t('just now');
  if (diff.inHours < 1) return t('{n}m ago', {'n': diff.inMinutes});
  if (diff.inDays < 1) return t('{n}h ago', {'n': diff.inHours});
  if (diff.inDays < 7) return t('{n}d ago', {'n': diff.inDays});
  if (diff.inDays < 56) return t('{n}w ago', {'n': diff.inDays ~/ 7});
  return then.toIso8601String().substring(0, 10);
}

/// "just now", "5 min ago", "3 h ago", "2 d ago", then the date.
String timeAgo(int ms, {DateTime? now, Translate t = tEn}) {
  final then = DateTime.fromMillisecondsSinceEpoch(ms);
  final diff = (now ?? DateTime.now()).difference(then);
  if (diff.inMinutes < 1) return t('just now');
  if (diff.inHours < 1) return t('{n} min ago', {'n': diff.inMinutes});
  if (diff.inDays < 1) return t('{n} h ago', {'n': diff.inHours});
  if (diff.inDays < 7) return t('{n} d ago', {'n': diff.inDays});
  return then.toIso8601String().substring(0, 10);
}
