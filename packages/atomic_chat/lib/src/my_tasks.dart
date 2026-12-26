import 'dart:async';

import 'package:atomic_sync_ui/atomic_sync_ui.dart' show AppColorsExt, tOf;
import 'package:flutter/material.dart';
import 'package:flutter/semantics.dart' show CustomSemanticsAction;
import 'package:flutter_svg/flutter_svg.dart';

import 'models.dart';
import 'resource_row.dart' show classLabel;
import 'sidebar_metrics.dart';

/// Two short units keep a running clock readable in a narrow row
/// (`formatElapsed` in the web app's `taskTimer.ts`).
String formatElapsed(int milliseconds) {
  final d = Duration(milliseconds: milliseconds < 0 ? 0 : milliseconds);
  String two(int a, String unit, int b, String sub) =>
      b == 0 ? '$a$unit' : '$a$unit $b$sub';
  if (d.inHours > 0) return two(d.inHours, 'h', d.inMinutes % 60, 'm');
  if (d.inMinutes > 0) return two(d.inMinutes, 'm', d.inSeconds % 60, 's');
  return '${d.inSeconds}s';
}

/// What is under a task's title, in order: its [drive], its project (the table
/// or document it is in; none straight in the drive, as on the web), how many
/// [subtasks] are done, how far a routine is and when it is due. The watch
/// leaves the project out (`Item.details` and `counted` in flutter/wear).
List<String> taskDetails(BuildContext context, TaskItem task,
        {List<Subtask> subtasks = const [],
        String drive = '',
        DateTime? now}) =>
    [
      if (drive.isNotEmpty) drive,
      ..._details(context, task.parentName, task.progress, task.due, now,
          count: subtasks.isEmpty ? '' : subtaskCount(subtasks)),
    ];

/// How many of [subtasks] are done: `2/4`.
String subtaskCount(List<Subtask> subtasks) =>
    '${subtasks.where((s) => s.done).length}/${subtasks.length}';

/// What is under a listed resource's title, for [resourceDetailLine]: what My
/// tasks says of a task, its [drive] first, and whose it is; else its kind (the
/// place it is in when the kind has no name here), then its [drive].
List<String> resourceDetails(
    BuildContext context, String className, ResourcePicture? about,
    {String drive = '', DateTime? now}) {
  final task = about?.task;
  final parent = about?.parentName ?? '';
  final kind = classLabel(className, tOf(context));
  return [
    if (task != null) ...[
      drive,
      ..._details(context, parent, task.progress, task.due, now),
      task.assignees,
    ] else ...[
      kind.isEmpty ? parent : kind,
      drive,
    ],
  ].where((s) => s.isNotEmpty).toList();
}

/// [resourceDetails] on one line, null when there is nothing to say. [drive] is
/// the one given there.
Widget? resourceDetailLine(List<String> details, ResourcePicture? about,
    {String drive = ''}) {
  if (details.isEmpty) return null;
  final task = about?.task != null;
  final project = task ? about!.parentName : '';
  return taskDetailLine(details,
      drive: task ? drive : '',
      project: project,
      // The assignees can be long: the names before them keep some room.
      restShare: drive.isEmpty || project.isEmpty ? 0.75 : 0.6);
}

List<String> _details(BuildContext context, String parentName, String progress,
    String dueDay, DateTime? now,
    {String count = ''}) {
  final t = tOf(context);
  now ??= DateTime.now();
  final date = DateTime.tryParse(dueDay);
  final due = date == null
      ? ''
      : DateUtils.isSameDay(date, now)
          ? t('Today')
          : DateUtils.isSameDay(date, DateUtils.addDaysToDate(now, 1))
              ? t('Tomorrow')
              : MaterialLocalizations.of(context).formatShortMonthDay(date);
  return [parentName, count, progress, due]
      .where((s) => s.isNotEmpty)
      .toList();
}

/// [taskDetails] on one line: `Work · Project tasks · 1/2 · Today`. When it does
/// not fit, the [drive] and the [project] are cut off, the drive to at most half
/// of their room, and the rest stays, up to [restShare] of the line. [count]
/// stands in for that of the subtasks in [details].
Widget taskDetailLine(List<String> details,
    {required String project,
    String drive = '',
    Widget? count,
    double restShare = 1}) {
  final names = [drive, project].where((s) => s.isNotEmpty).toList();
  final named = names.isNotEmpty;
  final rest = details.skip(names.length + (count == null ? 0 : 1));
  final tail = rest.map((s) => ' · $s').join();
  Text text(String s) =>
      Text(s, maxLines: 1, overflow: TextOverflow.ellipsis);
  return LayoutBuilder(
    builder: (_, box) => Row(children: [
      if (names.length == 1) Flexible(child: text(names.single)),
      if (names.length == 2)
        Flexible(
          child: LayoutBuilder(
            builder: (_, room) =>
                Row(mainAxisSize: MainAxisSize.min, children: [
              ConstrainedBox(
                  constraints: BoxConstraints(maxWidth: room.maxWidth / 2),
                  child: text(drive)),
              Flexible(child: text(' · $project')),
            ]),
          ),
        ),
      ConstrainedBox(
        constraints:
            BoxConstraints(maxWidth: box.maxWidth * (named ? restShare : 1)),
        child: count == null
            ? text(named ? tail : details.join(' · '))
            : Text.rich(
                TextSpan(children: [
                  if (named) const TextSpan(text: ' · '),
                  WidgetSpan(
                      alignment: PlaceholderAlignment.middle,
                      // The span scales its child with the text already.
                      child: MediaQuery.withNoTextScaling(child: count)),
                  if (tail.isNotEmpty) TextSpan(text: tail),
                ]),
                maxLines: 1,
                overflow: TextOverflow.ellipsis),
      ),
    ]),
  );
}

/// The count of a task's [subtasks] in its detail line, and the button that
/// unfolds them, as on the web. [row] builds the row of the task with the count
/// it is given. The line is less high than a finger, so the button is laid over
/// the row around the count.
class SubtaskUnfold extends StatefulWidget {
  final String subject;
  final String title;
  final List<Subtask> subtasks;
  final bool open;
  final VoidCallback onToggle;
  final Widget Function(Widget count) row;

  const SubtaskUnfold(
      {super.key,
      required this.subject,
      required this.title,
      required this.subtasks,
      required this.open,
      required this.onToggle,
      required this.row});

  @override
  State<SubtaskUnfold> createState() => _SubtaskUnfoldState();
}

class _SubtaskUnfoldState extends State<SubtaskUnfold> {
  final _count = LayerLink();

  @override
  Widget build(BuildContext context) {
    final c = context.appColors;
    final subtasks = widget.subtasks;
    final label = tOf(context)('{done} of {total} subtasks done', {
      'done': subtasks.where((s) => s.done).length,
      'total': subtasks.length
    });
    final count = ExcludeSemantics(
      child: CompositedTransformTarget(
        link: _count,
        child: Builder(builder: (context) {
          final color =
              widget.open ? c.main : DefaultTextStyle.of(context).style.color;
          // An icon keeps it apart from a routine's own `1/2`.
          return Row(mainAxisSize: MainAxisSize.min, children: [
            Icon(Icons.checklist_rounded, size: 14, color: color),
            const SizedBox(width: 3),
            Text(subtaskCount(subtasks), style: TextStyle(color: color)),
          ]);
        }),
      ),
    );
    return Stack(children: [
      widget.row(count),
      PositionedDirectional(
        top: 0,
        start: 0,
        child: CompositedTransformFollower(
          link: _count,
          showWhenUnlinked: false,
          targetAnchor: Alignment.center,
          followerAnchor: Alignment.center,
          // Down to the edge of the row, which leaves the title more room.
          offset: const Offset(0, 1),
          child: Semantics(
            button: true,
            expanded: widget.open,
            label: '$label ${widget.title}',
            onTap: widget.onToggle,
            excludeSemantics: true,
            child: InkResponse(
              key: ValueKey('task-subtasks-${widget.subject}'),
              onTap: widget.onToggle,
              mouseCursor: SystemMouseCursors.click,
              radius: 22,
              child: const SizedBox(width: kMinInteractiveDimension, height: 44),
            ),
          ),
        ),
      ),
    ]);
  }
}

/// The web's `LuUserRoundPen` (lucide.dev, ISC), which Material Icons lacks.
class ReassignIcon extends StatelessWidget {
  final Color color;
  final String label;

  const ReassignIcon({super.key, required this.color, required this.label});

  @override
  Widget build(BuildContext context) => SvgPicture.string(
        '<svg viewBox="0 0 24 24" fill="none" stroke="#000" stroke-width="2" '
        'stroke-linecap="round" stroke-linejoin="round">'
        '<path d="M2 21a8 8 0 0 1 10.821-7.487"/>'
        '<path d="M21.378 16.626a1 1 0 0 0-3.004-3.004l-4.01 4.012a2 2 0 0 0'
        '-.506.854l-.837 2.87a.5.5 0 0 0 .62.62l2.87-.837a2 2 0 0 0 .854-.506z'
        '"/><circle cx="10" cy="8" r="5"/></svg>',
        width: 18,
        height: 18,
        colorFilter: ColorFilter.mode(color, BlendMode.srcIn),
        semanticsLabel: label,
      );
}

/// Where a snooze of one day leads (`dateChoices` in the web app): a later
/// date keeps its lead time, an overdue or undated task goes to tomorrow.
DateTime dayLater(String due, {DateTime? now}) {
  final today = DateUtils.dateOnly(now ?? DateTime.now());
  final date = DateTime.tryParse(due);
  return DateUtils.addDaysToDate(
      date != null && date.isAfter(today) ? date : today, 1);
}

/// A row of My tasks that a swipe to the left puts off. The row itself stays:
/// the list moves it once that is saved.
class PostponeSwipe extends StatelessWidget {
  final String subject;

  /// What the swipe does, shown behind the row.
  final String label;
  final VoidCallback onPostpone;
  final Widget child;

  const PostponeSwipe(
      {super.key,
      required this.subject,
      required this.label,
      required this.onPostpone,
      required this.child});

  @override
  Widget build(BuildContext context) {
    final c = context.appColors;
    return Semantics(
      customSemanticsActions: {CustomSemanticsAction(label: label): onPostpone},
      child: Dismissible(
        key: ValueKey('task-postpone-$subject'),
        direction: DismissDirection.endToStart,
        confirmDismiss: (_) async {
          onPostpone();
          return false;
        },
        background: ColoredBox(
          color: c.mainSelectedBg,
          child: Align(
            alignment: AlignmentDirectional.centerEnd,
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16),
              child: Text(label,
                  style: TextStyle(
                      color: c.mainSelectedFg, fontWeight: FontWeight.w500)),
            ),
          ),
        ),
        child: child,
      ),
    );
  }
}

/// The last line of a task's unfolded subtasks: a name and Enter add one, and
/// the field stays for the next. On the grid of the rows above it.
class AddSubtaskField extends StatefulWidget {
  final ValueChanged<String> onAdd;

  /// How many subtasks are above it.
  final int count;

  const AddSubtaskField({super.key, required this.onAdd, required this.count});

  @override
  State<AddSubtaskField> createState() => _AddSubtaskFieldState();
}

class _AddSubtaskFieldState extends State<AddSubtaskField> {
  final _name = TextEditingController();
  final _focus = FocusNode();

  /// A subtask just added pushes the field down, out of a full panel: keep it
  /// in view for the next one.
  @override
  void didUpdateWidget(AddSubtaskField old) {
    super.didUpdateWidget(old);
    if (widget.count <= old.count || !_focus.hasFocus) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && _focus.hasFocus) {
        Scrollable.ensureVisible(context,
            alignmentPolicy: ScrollPositionAlignmentPolicy.keepVisibleAtEnd);
      }
    });
  }

  @override
  void dispose() {
    _name.dispose();
    _focus.dispose();
    super.dispose();
  }

  void _add() {
    final title = _name.text.trim();
    if (title.isEmpty) return _focus.unfocus();
    _name.clear();
    widget.onAdd(title);
  }

  @override
  Widget build(BuildContext context) {
    final c = context.appColors;
    final m = SidebarMetrics.of(context);
    final label = tOf(context)('Add subtask');
    return Padding(
      padding:
          EdgeInsetsDirectional.only(start: m.hPad + m.indent, end: m.hPad),
      child: Row(children: [
        SizedBox(
            width: m.iconSlot,
            child: Icon(Icons.add, size: m.iconSize, color: c.textSecondary)),
        SizedBox(width: m.gap),
        Expanded(
          child: TextField(
            controller: _name,
            focusNode: _focus,
            textCapitalization: TextCapitalization.sentences,
            textInputAction: TextInputAction.done,
            onEditingComplete: _add,
            // The letter spacing of the names above it, not of a text field.
            style: TextStyle(
                color: c.textPrimary,
                fontSize: m.textSize,
                height: m.compact ? 1.2 : null,
                letterSpacing: 0),
            decoration: InputDecoration(
              hintText: label,
              hintStyle: TextStyle(color: c.textSecondary, letterSpacing: 0),
              border: InputBorder.none,
              isDense: m.compact,
              contentPadding:
                  m.compact ? const EdgeInsets.symmetric(vertical: 6) : null,
              constraints: BoxConstraints(
                  minHeight:
                      m.compact ? m.rowHeight : kMinInteractiveDimension),
            ),
          ),
        ),
      ]),
    );
  }
}

/// The time on [timer]. Only this widget ticks, on the interval's own full
/// seconds, and only while it can be seen: not under another page, not with
/// the app in the background.
class TaskClock extends StatefulWidget {
  final TaskTimer timer;
  final TextStyle style;

  const TaskClock({super.key, required this.timer, required this.style});

  @override
  State<TaskClock> createState() => _TaskClockState();
}

class _TaskClockState extends State<TaskClock> {
  Timer? _tick;
  late final AppLifecycleListener _lifecycle;
  bool _hidden = false;
  bool _covered = false;

  @override
  void initState() {
    super.initState();
    _lifecycle = AppLifecycleListener(
      onHide: () => _show(hidden: true),
      onShow: () => _show(hidden: false),
    );
  }

  void _show({required bool hidden}) {
    _hidden = hidden;
    if (mounted) setState(_schedule);
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _covered = !TickerMode.valuesOf(context).enabled;
    _schedule();
  }

  @override
  void didUpdateWidget(TaskClock old) {
    super.didUpdateWidget(old);
    _schedule();
  }

  int get _elapsed =>
      (widget.timer.endedAt ?? DateTime.now().millisecondsSinceEpoch) -
      widget.timer.startedAt;

  void _schedule() {
    _tick?.cancel();
    if (_hidden || _covered || widget.timer.paused) return;
    _tick = Timer(Duration(milliseconds: 1000 - _elapsed % 1000),
        () => setState(_schedule));
  }

  @override
  void dispose() {
    _tick?.cancel();
    _lifecycle.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) =>
      Text(formatElapsed(_elapsed), maxLines: 1, style: widget.style);
}

/// Play, or the clock with pause or resume when [timer] is this task's: the
/// web's `TaskTimerButton`. The touch target is 48 dp; its icon ends at the
/// edge the headings' chevrons end at.
class TaskTimerButton extends StatelessWidget {
  final TaskTimer? timer;

  /// Null while a change is being saved.
  final VoidCallback? onPressed;

  /// What the button is for, read out after its action.
  final String title;

  const TaskTimerButton(
      {super.key, this.timer, required this.title, required this.onPressed});

  @override
  Widget build(BuildContext context) {
    final t = tOf(context);
    final c = context.appColors;
    final m = SidebarMetrics.of(context);
    final timer = this.timer;
    final running = timer != null && !timer.paused;
    final label = running
        ? t('Pause task timer')
        : timer != null
            ? t('Resume task timer')
            : t('Start task timer');
    final color = running ? c.main : c.textSecondary;
    final target = m.compact ? m.chevronSlot : kMinInteractiveDimension;
    return Tooltip(
      message: label,
      child: Semantics(
        button: true,
        enabled: onPressed != null,
        label: '$label $title',
        onTap: onPressed,
        excludeSemantics: true,
        child: InkWell(
          mouseCursor: WidgetStateMouseCursor.clickable,
          borderRadius: BorderRadius.circular(8),
          onTap: onPressed,
          child: ConstrainedBox(
            constraints: BoxConstraints(minWidth: target, minHeight: target),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              mainAxisAlignment: MainAxisAlignment.end,
              children: [
                if (timer != null) ...[
                  TaskClock(
                    timer: timer,
                    style: TextStyle(
                        color: color,
                        fontSize: 13,
                        fontWeight: FontWeight.w600,
                        fontFeatures: const [FontFeature.tabularFigures()]),
                  ),
                  const SizedBox(width: 6),
                ],
                Icon(running ? Icons.pause_rounded : Icons.play_arrow_rounded,
                    size: m.compact ? m.iconSize : 22, color: color),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
