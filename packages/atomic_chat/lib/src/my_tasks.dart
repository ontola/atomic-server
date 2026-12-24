import 'dart:async';

import 'package:atomic_sync_ui/atomic_sync_ui.dart' show AppColorsExt, tOf;
import 'package:flutter/material.dart';
import 'package:flutter_svg/flutter_svg.dart';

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

/// What is under a task's title, in order: its project (the table or document
/// it is in; none straight in the drive, as on the web), how far a routine is
/// and when it is due. The watch leaves the project out (`Item.details` in
/// flutter/wear).
List<String> taskDetails(BuildContext context, TaskItem task, {DateTime? now}) {
  final t = tOf(context);
  now ??= DateTime.now();
  final date = DateTime.tryParse(task.due);
  final due = date == null
      ? ''
      : DateUtils.isSameDay(date, now)
          ? t('Today')
          : DateUtils.isSameDay(date, DateUtils.addDaysToDate(now, 1))
              ? t('Tomorrow')
              : MaterialLocalizations.of(context).formatShortMonthDay(date);
  return [task.parentName, task.progress, due]
      .where((s) => s.isNotEmpty)
      .toList();
}

/// [taskDetails] on one line: `Project tasks · 1/2 · Today`. When it does not
/// fit, the [project] is cut off and the rest stays.
Widget taskDetailLine(List<String> details, {required String project}) {
  final named = project.isNotEmpty;
  final rest = details.skip(named ? 1 : 0).map((s) => ' · $s').join();
  Text text(String s) =>
      Text(s, maxLines: 1, overflow: TextOverflow.ellipsis);
  return LayoutBuilder(
    builder: (_, box) => Row(children: [
      if (named) Flexible(child: text(project)),
      ConstrainedBox(
        constraints: BoxConstraints(maxWidth: box.maxWidth),
        child: text(named ? rest : details.join(' · ')),
      ),
    ]),
  );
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
