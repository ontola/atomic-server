import 'dart:async';

import 'package:atomic_sync_ui/atomic_sync_ui.dart' show AppColorsExt, tOf;
import 'package:flutter/material.dart';

import 'models.dart';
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

/// The line under a task's title: `1/2 · ☑ 2/4 · Today`, a routine's own
/// progress, how many [subtasks] are done (with the icon the web has there)
/// and the due date. The watch shows the same without the subtasks
/// (`Item.details` in flutter/wear). Null when there is none of them.
InlineSpan? taskDetails(
    BuildContext context, TaskItem task, List<Subtask> subtasks) {
  final t = tOf(context);
  final now = DateTime.now();
  final date = DateTime.tryParse(task.due);
  final due = date == null
      ? ''
      : DateUtils.isSameDay(date, now)
          ? t('Today')
          : DateUtils.isSameDay(date, DateUtils.addDaysToDate(now, 1))
              ? t('Tomorrow')
              : MaterialLocalizations.of(context).formatShortMonthDay(date);
  final done = subtasks.where((s) => s.done).length;
  final parts = [
    if (task.progress.isNotEmpty) TextSpan(text: task.progress),
    if (subtasks.isNotEmpty)
      TextSpan(children: [
        WidgetSpan(
          alignment: PlaceholderAlignment.middle,
          child: Padding(
            padding: const EdgeInsetsDirectional.only(end: 3),
            child: Builder(
                builder: (context) => Icon(Icons.checklist_rounded,
                    size: 14, color: DefaultTextStyle.of(context).style.color)),
          ),
        ),
        TextSpan(
          text: '$done/${subtasks.length}',
          semanticsLabel: t('{done} of {total} subtasks done',
              {'done': done, 'total': subtasks.length}),
        ),
      ]),
    if (due.isNotEmpty) TextSpan(text: due),
  ];
  if (parts.isEmpty) return null;
  return TextSpan(children: [
    for (final (i, part) in parts.indexed) ...[
      if (i > 0) const TextSpan(text: ' · '),
      part,
    ],
  ]);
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
